import {
  ObservabilitySpec,
  ObservabilityScope,
  collectingMeter,
  assertThatMetrics,
} from '@event-driven-io/almanac';
import { dumbo, SQL } from '@event-driven-io/dumbo';
import { pgDumboDriver, type PgPool } from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertEqual,
  assertThrowsAsync,
  CommandHandler,
  defaultTag,
  EmmettAttributes,
  EmmettMetrics,
  hashText,
  projections,
  ProcessorCheckpoint,
  noopScope,
  type Event,
  type ReadEvent,
} from '@event-driven-io/emmett';
import { pongoClient, type PongoClient } from '@event-driven-io/pongo';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgEventStoreDriver, type PgEventStoreDriver } from '../../pg';
import {
  sharedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../../testing/postgreSQLTestDatabase';
import {
  getPostgreSQLEventStore,
  type PostgresEventStore,
  type PostgresReadEventMetadata,
  type PostgresEventStoreConnectionStringOptions,
  type PostgresEventStoreOptions,
  type PostgreSQLProjectionsOptions,
} from '../postgreSQLEventStore';
import {
  isInlineProjectionLockNotAcquiredError,
  isInlineProjectionNotActiveError,
  toProjectionLockKey,
} from './locks';
import { createEventStoreSchema } from '../schema';
import { pongoSingleStreamProjection } from './pongo';
import {
  handleProjections,
  type PostgreSQLProjectionDefinition,
  transactionToPostgreSQLProjectionHandlerContext,
} from './postgreSQLProjection';

type ItemAdded = Event<'ItemAdded', { quantity: number }>;
type CartSummary = { quantity: number };
const event: ItemAdded = { type: 'ItemAdded', data: { quantity: 3 } };

const summaryProjection = () => {
  const projection = pongoSingleStreamProjection<CartSummary, ItemAdded>({
    collectionName: `summary_${randomUUID().replaceAll('-', '')}`,
    version: 2,
    canHandle: ['ItemAdded'],
    initialState: () => ({ quantity: 0 }),
    evolve: (document: CartSummary, { data }: ItemAdded) => ({
      quantity: document.quantity + data.quantity,
    }),
  });
  return { ...projection, name: projection.name! };
};

describe('Inline projection lock handling during appends', () => {
  let database: PostgreSQLTestDatabase;
  let connectionString: string;
  let pool: PgPool;
  let pongo: PongoClient;

  beforeAll(async () => {
    database = await sharedPostgreSQLDatabase();
    connectionString = database.connectionString;
    pool = dumbo({
      driver: pgDumboDriver,
      connectionString,
      transactionOptions: { allowNestedTransactions: true },
    });
    await createEventStoreSchema({ pool });
    pongo = pongoClient({
      driver: pgEventStoreDriver.pongoDriver,
      connectionString,
    });
  });

  afterAll(async () => {
    await pool?.close();
    await pongo?.close();
    await database?.close();
  });

  const migratedStore = async (
    options: PostgresEventStoreOptions<PgEventStoreDriver>,
  ) => {
    const store = getPostgreSQLEventStore(options);
    try {
      await store.schema.migrate();
      return store;
    } catch (error) {
      await store.close();
      throw error;
    }
  };

  const withExclusiveLock = async <Result>(
    projectionName: string,
    handle: () => Promise<Result>,
  ): Promise<Result> => {
    const key = (
      await hashText(
        toProjectionLockKey({
          projectionName,
          partition: defaultTag,
          version: 2,
        }),
      )
    ).toString();

    return pool.withConnection(async (connection) => {
      await connection.execute.command(
        SQL`SELECT pg_advisory_lock(${key}::bigint)`,
      );
      try {
        return await handle();
      } finally {
        await connection.execute.command(
          SQL`SELECT pg_advisory_unlock(${key}::bigint)`,
        );
      }
    });
  };

  const summariesIn = (name: string) =>
    pongo.db().collection<CartSummary>(name).find({});

  const skipConfigurations: {
    description: string;
    configure: (
      register: Extract<PostgreSQLProjectionsOptions, unknown[]>,
    ) => PostgreSQLProjectionsOptions;
  }[] = [
    {
      description: 'the existing registration array',
      configure: (register) => register,
    },
    {
      description: 'the advanced configuration without a lock setting',
      configure: (register) => ({ register }),
    },
    {
      description: 'explicit skip handling',
      configure: (register) => ({ register, onInlineLockNotAcquired: 'skip' }),
    },
  ];

  for (const { description, configure } of skipConfigurations) {
    it(`commits events and updates other projections when a projection is blocked using ${description}`, async () => {
      // Given
      const blocked = summaryProjection();
      const available = summaryProjection();
      const stream = `cart-${randomUUID()}`;
      const store = await migratedStore({
        driver: pgEventStoreDriver,
        connectionString,
        projections: configure(projections.inline([blocked, available])),
      });

      try {
        // When
        await withExclusiveLock(blocked.name, () =>
          store.appendToStream(stream, [event]),
        );

        // Then
        assertEqual(1, (await store.readStream(stream)).events.length);
        assertDeepEqual(await summariesIn(blocked.name), []);
        assertDeepEqual(await summariesIn(available.name), [
          { _id: stream, _version: 1n, quantity: 3 },
        ]);
      } finally {
        await store.close();
      }
    });
  }

  const appendScenarios: {
    description: string;
    append: (store: PostgresEventStore, stream: string) => Promise<unknown>;
  }[] = [
    {
      description: 'direct append',
      append: (store, stream) => store.appendToStream(stream, [event]),
    },
    {
      description: 'a session',
      append: (store, stream) =>
        store.withSession(({ eventStore }) =>
          eventStore.appendToStream(stream, [event]),
        ),
    },
    {
      description: 'a session transaction',
      append: (store, stream) =>
        store.withSession(
          ({ eventStore }) => eventStore.appendToStream(stream, [event]),
          { transaction: true },
        ),
    },
    {
      description: 'an existing connection',
      append: (store, stream) =>
        pool.withConnection((connection) =>
          store.withSession(
            ({ eventStore }) => eventStore.appendToStream(stream, [event]),
            { connection },
          ),
        ),
    },
    {
      description: 'an existing transaction',
      append: (store, stream) =>
        pool.withTransaction((transaction) =>
          store.withSession(
            ({ eventStore }) => eventStore.appendToStream(stream, [event]),
            { transaction },
          ),
        ),
    },
  ];

  for (const { description, append } of appendScenarios) {
    it(`rolls back events and earlier projection writes through ${description}, then allows a retry after the lock is released`, async () => {
      // Given
      const first = summaryProjection();
      const blocked = summaryProjection();
      const later = summaryProjection();
      let laterHandled = 0;
      const recordingLater: typeof later = {
        ...later,
        handle: (events, context) => {
          laterHandled++;
          return later.handle(events, context);
        },
      };
      const stream = `cart-${randomUUID()}`;
      const store = await migratedStore({
        driver: pgEventStoreDriver,
        connectionString,
        projections: {
          register: projections.inline([first, blocked, recordingLater]),
          onInlineLockNotAcquired: 'fail',
        },
      });

      try {
        // When the second projection is blocked
        await withExclusiveLock(blocked.name, () =>
          assertThrowsAsync(
            () => append(store, stream),
            isInlineProjectionLockNotAcquiredError,
          ),
        );

        // Then the events and the first projection's writes are rolled back
        assertEqual(0, laterHandled);
        assertEqual(0, (await store.readStream(stream)).events.length);
        assertDeepEqual(await summariesIn(first.name), []);
        assertDeepEqual(await summariesIn(blocked.name), []);

        // When the caller retries after the lock is released
        await append(store, stream);

        // Then the event and both projections are written once
        assertEqual(1, laterHandled);
        assertEqual(1, (await store.readStream(stream)).events.length);
        assertDeepEqual(await summariesIn(first.name), [
          { _id: stream, _version: 1n, quantity: 3 },
        ]);
        assertDeepEqual(await summariesIn(blocked.name), [
          { _id: stream, _version: 1n, quantity: 3 },
        ]);
      } finally {
        await store.close();
      }
    });
  }

  it('lets a command handler retry an append blocked by the lock until the lock is released', async () => {
    // Given
    const projection = summaryProjection();
    const stream = `cart-${randomUUID()}`;
    const store = await migratedStore({
      driver: pgEventStoreDriver,
      connectionString,
      projections: {
        register: projections.inline([projection]),
        onInlineLockNotAcquired: 'fail',
      },
    });
    const handle = CommandHandler<null, ItemAdded>({
      evolve: (state) => state,
      initialState: () => null,
    });

    let releaseLock!: () => void;
    let lockTaken!: () => void;
    const locked = new Promise<void>((resolve) => (lockTaken = resolve));
    const holdingLock = withExclusiveLock(projection.name, () => {
      lockTaken();
      return new Promise<void>((resolve) => (releaseLock = resolve));
    });
    await locked;
    let attempts = 0;

    try {
      // When
      await handle(store, stream, async () => {
        attempts++;
        if (attempts === 2) {
          releaseLock();
          await holdingLock;
        }
        return event;
      });

      // Then
      assertEqual(2, attempts);
      assertEqual(1, (await store.readStream(stream)).events.length);
      assertDeepEqual(await summariesIn(projection.name), [
        { _id: stream, _version: 1n, quantity: 3 },
      ]);
    } finally {
      releaseLock();
      await holdingLock;
      await store.close();
    }
  });

  it('fails and identifies an inactive projection even when its advisory lock is free', async () => {
    // Given
    const projection = summaryProjection();
    const stream = `cart-${randomUUID()}`;
    const store = await migratedStore({
      driver: pgEventStoreDriver,
      connectionString,
      projections: {
        register: projections.inline([projection]),
        onInlineLockNotAcquired: 'fail',
      },
    });

    try {
      await pool.execute.command(
        SQL`UPDATE emt_projections SET status = 'rebuilding' WHERE name = ${projection.name} AND version = 2`,
      );

      // When / Then
      await assertThrowsAsync(
        () => store.appendToStream(stream, [event]),
        isInlineProjectionNotActiveError,
      );
      assertEqual(0, (await store.readStream(stream)).events.length);
      assertDeepEqual(await summariesIn(projection.name), []);
    } finally {
      await store.close();
    }
  });

  it('does not let a command handler retry an append to an inactive projection', async () => {
    // Given
    const projection = summaryProjection();
    const stream = `cart-${randomUUID()}`;
    const store = await migratedStore({
      driver: pgEventStoreDriver,
      connectionString,
      projections: {
        register: projections.inline([projection]),
        onInlineLockNotAcquired: 'fail',
      },
    });
    const handle = CommandHandler<null, ItemAdded>({
      evolve: (state) => state,
      initialState: () => null,
    });
    let attempts = 0;

    try {
      await pool.execute.command(
        SQL`UPDATE emt_projections SET status = 'rebuilding' WHERE name = ${projection.name} AND version = 2`,
      );

      // When / Then
      await assertThrowsAsync(
        () =>
          handle(store, stream, () => {
            attempts++;
            return event;
          }),
        isInlineProjectionNotActiveError,
      );
      assertEqual(1, attempts);
    } finally {
      await store.close();
    }
  });

  it('preserves skip handling for an inactive projection', async () => {
    // Given
    const projection = summaryProjection();
    const stream = `cart-${randomUUID()}`;
    const store = await migratedStore({
      driver: pgEventStoreDriver,
      connectionString,
      projections: {
        register: projections.inline([projection]),
        onInlineLockNotAcquired: 'skip',
      },
    });

    try {
      await pool.execute.command(
        SQL`UPDATE emt_projections SET status = 'rebuilding' WHERE name = ${projection.name} AND version = 2`,
      );

      // When
      await store.appendToStream(stream, [event]);

      // Then
      assertEqual(1, (await store.readStream(stream)).events.length);
      assertDeepEqual(await summariesIn(projection.name), []);
    } finally {
      await store.close();
    }
  });

  it('applies the lock setting to inline projections while accepting async registrations', async () => {
    // Given
    const shoppingCartSummary = summaryProjection();
    const salesReport = summaryProjection();
    // #region postgresql-inline-projection-lock
    const eventStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString,
      projections: {
        register: [
          ...projections.inline([shoppingCartSummary]),
          ...projections.async([salesReport]),
        ],
        onInlineLockNotAcquired: 'fail',
      },
    });
    // #endregion postgresql-inline-projection-lock

    try {
      await eventStore.schema.migrate();

      // When an async projection's lock is held
      const stream = `cart-${randomUUID()}`;
      await withExclusiveLock(salesReport.name, () =>
        eventStore.appendToStream(stream, [event]),
      );

      // Then the inline projection is updated and the async projection is left to its processor
      assertDeepEqual(await summariesIn(shoppingCartSummary.name), [
        { _id: stream, _version: 1n, quantity: 3 },
      ]);
      assertDeepEqual(await summariesIn(salesReport.name), []);

      // When / Then an inline projection's lock is held, the append fails
      await withExclusiveLock(shoppingCartSummary.name, () =>
        assertThrowsAsync(
          () => eventStore.appendToStream(`cart-${randomUUID()}`, [event]),
          isInlineProjectionLockNotAcquiredError,
        ),
      );
    } finally {
      await eventStore.close();
    }
  });

  it('does not fail an append when the locked projection does not handle its events', async () => {
    // Given
    const projection = summaryProjection();
    const stream = `cart-${randomUUID()}`;
    const store = await migratedStore({
      driver: pgEventStoreDriver,
      connectionString,
      projections: {
        register: projections.inline([projection]),
        onInlineLockNotAcquired: 'fail',
      },
    });

    try {
      // When
      await withExclusiveLock(projection.name, () =>
        store.appendToStream(stream, [{ type: 'CartOpened', data: {} }]),
      );

      // Then
      assertEqual(1, (await store.readStream(stream)).events.length);
    } finally {
      await store.close();
    }
  });

  it('accepts advanced projection options through the connection-string overload', async () => {
    // Given
    const projection = summaryProjection();
    const options: PostgresEventStoreConnectionStringOptions = {
      projections: {
        register: projections.inline([projection]),
        onInlineLockNotAcquired: 'fail',
      },
    };
    const store = getPostgreSQLEventStore(connectionString, options);

    try {
      await store.schema.migrate();

      // When / Then
      await withExclusiveLock(projection.name, () =>
        assertThrowsAsync(
          () => store.appendToStream(`cart-${randomUUID()}`, [event]),
          isInlineProjectionLockNotAcquiredError,
        ),
      );
    } finally {
      await store.close();
    }
  });

  it('handles unnamed projections through the existing handler', async () => {
    // Given
    const handled: string[] = [];
    const store = await migratedStore({
      driver: pgEventStoreDriver,
      connectionString,
      projections: {
        register: projections.inline([
          {
            canHandle: ['ItemAdded'],
            handle: (
              events: ReadEvent<ItemAdded, PostgresReadEventMetadata>[],
            ) => {
              handled.push(...events.map(({ type }) => type));
              return Promise.resolve();
            },
          },
        ]),
        onInlineLockNotAcquired: 'fail',
      },
    });

    try {
      // When
      await store.appendToStream(`cart-${randomUUID()}`, [event]);

      // Then
      assertDeepEqual(handled, ['ItemAdded']);
    } finally {
      await store.close();
    }
  });

  it('identifies the requested partition and version when the public handler cannot acquire its lock', async () => {
    // Given
    const projection = summaryProjection();
    const identity = {
      projectionName: projection.name,
      partition: 'tenant',
      version: 3,
    };
    const key = (await hashText(toProjectionLockKey(identity))).toString();

    // When / Then
    await pool.withConnection(async (connection) => {
      await connection.execute.command(
        SQL`SELECT pg_advisory_lock(${key}::bigint)`,
      );
      try {
        await pool.withTransaction((transaction) =>
          assertThrowsAsync(
            () =>
              handleProjections({
                ...transactionToPostgreSQLProjectionHandlerContext(
                  { pool, driver: pgEventStoreDriver },
                  transaction,
                ),
                projections: [{ ...projection, version: 3 }],
                partition: 'tenant',
                observabilityScope: noopScope,
                onInlineLockNotAcquired: 'fail',
                events: [
                  {
                    ...event,
                    kind: 'Event',
                    schemaVersion: 1,
                    metadata: {
                      messageId: randomUUID(),
                      streamName: 'cart-1',
                      streamPosition: 1n,
                      globalPosition: '1:1',
                      checkpoint: ProcessorCheckpoint('1:1'),
                    },
                  },
                ],
              }),
            (error) => {
              expect(error).toMatchObject({
                details: identity,
              });
              return isInlineProjectionLockNotAcquiredError(error);
            },
          ),
        );
      } finally {
        await connection.execute.command(
          SQL`SELECT pg_advisory_unlock(${key}::bigint)`,
        );
      }
    });
  });

  it('truncates projection documents registered through the advanced form', async () => {
    // Given
    const projection = summaryProjection();
    const stream = `cart-${randomUUID()}`;
    const store = await migratedStore({
      driver: pgEventStoreDriver,
      connectionString,
      projections: {
        register: projections.inline([projection]),
        onInlineLockNotAcquired: 'fail',
      },
    });
    try {
      await store.appendToStream(stream, [event]);
      assertDeepEqual(await summariesIn(projection.name), [
        { _id: stream, _version: 1n, quantity: 3 },
      ]);

      // When
      await store.schema.dangerous.truncate({ truncateProjections: true });

      // Then
      assertDeepEqual(await summariesIn(projection.name), []);
      assertEqual(0, (await store.readStream(stream)).events.length);
    } finally {
      await store.close();
    }
  });

  it('runs async projections from the advanced registrations alongside inline projections', async () => {
    // Given
    const inline = summaryProjection();
    const async = summaryProjection();
    const stream = `cart-${randomUUID()}`;
    const store = await migratedStore({
      driver: pgEventStoreDriver,
      connectionString,
      projections: {
        register: [
          ...projections.inline([inline]),
          ...projections.async([async]),
        ],
        onInlineLockNotAcquired: 'fail',
      },
    });
    const consumer = store.consumer<ItemAdded>({
      includeAsyncProjections: true,
    });
    try {
      void consumer.start();
      await consumer.whenStarted();

      // When
      await store.appendToStream(stream, [event]);
      await consumer.whenCaughtUp();

      // Then
      assertDeepEqual(await summariesIn(inline.name), [
        { _id: stream, _version: 1n, quantity: 3 },
      ]);
      assertDeepEqual(await summariesIn(async.name), [
        { _id: stream, _version: 1n, quantity: 3 },
      ]);
    } finally {
      await consumer.close();
      await store.close();
    }
  });

  describe('observability', () => {
    const given = ObservabilitySpec.for();
    const A = EmmettAttributes;

    it('warns on the inline projection span and records a skip metric when another connection holds the lock', async () => {
      const projection = summaryProjection();
      const stream = `cart-${randomUUID()}`;

      await given((config) =>
        migratedStore({
          driver: pgEventStoreDriver,
          connectionString,
          projections: projections.inline([projection]),
          observability: config,
        }),
      )
        .when(async (store) => {
          await withExclusiveLock(projection.name, () =>
            store.appendToStream<Event>(stream, [
              event,
              { type: 'CartOpened', data: {} },
              event,
            ]),
          );
          const { events } = await store.readStream(stream);
          return events.filter(({ type }) => type === 'ItemAdded');
        })
        .then(({ result, spans, metrics }) => {
          assertEqual(2, result.length);
          const messageAttributes = {
            [A.projection.messageIds]: result.map(
              ({ metadata }) => metadata.messageId,
            ),
            [A.projection.streamNames]: [stream, stream],
            [A.projection.streamPositions]: ['1', '3'],
          };
          spans
            .hasSingleSpanNamed('eventStore.appendToStream')
            .hasNoError()
            .hasChildNamed('eventStore.inlineProjection')
            .hasNoError()
            .hasChildNamed(`projection.handle.${projection.name}`)
            .hasNoError()
            .hasAttributes(messageAttributes)
            .logged(
              'warn',
              'Inline projection skipped because its lock was not acquired',
              {
                ...messageAttributes,
                [A.projection.name]: projection.name,
                [A.projection.version]: 2,
                [A.projection.partition]: defaultTag,
                [A.projection.eventCount]: 2,
                [A.projection.lock.failureReason]: 'lock_not_acquired',
              },
            )
            .loggedCount(1);
          metrics
            .haveCounterNamed(EmmettMetrics.projection.lockNotAcquiredCount)
            .recordedTimes(1)
            .hasValue(1)
            .hasAttributes({
              [A.projection.name]: projection.name,
              [A.projection.version]: 2,
              [A.projection.partition]: defaultTag,
              [A.projection.handlingType]: 'inline',
              [A.projection.lock.action]: 'skip',
              [A.projection.lock.failureReason]: 'lock_not_acquired',
            })
            .hasAttribute(A.stream.name, undefined)
            .hasAttribute(A.projection.eventCount, undefined)
            .hasAttribute(A.projection.messageIds, undefined)
            .hasAttribute(A.projection.streamNames, undefined)
            .hasAttribute(A.projection.streamPositions, undefined);
        });
    });

    it('records the lock error on the append, batch and individual projection spans when rejected', async () => {
      const projection = summaryProjection();
      const stream = `cart-${randomUUID()}`;
      const messageId = randomUUID();

      await given((config) =>
        migratedStore({
          driver: pgEventStoreDriver,
          connectionString,
          projections: {
            register: projections.inline([projection]),
            onInlineLockNotAcquired: 'fail',
          },
          observability: config,
        }),
      )
        .when((store) =>
          withExclusiveLock(projection.name, () =>
            store.appendToStream(stream, [
              { ...event, metadata: { messageId } },
            ]),
          ),
        )
        .thenThrows(({ error, spans, metrics }) => {
          expect(error).toMatchObject({
            details: {
              projectionName: projection.name,
              version: 2,
              partition: defaultTag,
            },
          });
          expect(isInlineProjectionLockNotAcquiredError(error)).toBe(true);
          spans
            .hasSingleSpanNamed('eventStore.appendToStream')
            .hasError(error)
            .hasChildNamed('eventStore.inlineProjection')
            .hasError(error)
            .hasChildNamed(`projection.handle.${projection.name}`)
            .hasError(error)
            .hasAttributes({
              [A.projection.messageIds]: [messageId],
              [A.projection.streamNames]: [stream],
              [A.projection.streamPositions]: ['1'],
            })
            .noLogs();
          metrics
            .haveCounterNamed(EmmettMetrics.projection.lockNotAcquiredCount)
            .recordedTimes(1)
            .hasValue(1)
            .hasAttributes({
              [A.projection.name]: projection.name,
              [A.projection.lock.action]: 'fail',
            });
        });
    });

    for (const action of ['skip', 'fail'] as const) {
      it(`records ${action} telemetry for an inactive projection`, async () => {
        const projection = summaryProjection();
        const stream = `cart-${randomUUID()}`;
        const messageId = randomUUID();
        const messageAttributes = {
          [A.projection.messageIds]: [messageId],
          [A.projection.streamNames]: [stream],
          [A.projection.streamPositions]: ['1'],
        };
        const when = given(async (config) => {
          const store = await migratedStore({
            driver: pgEventStoreDriver,
            connectionString,
            projections: {
              register: projections.inline([projection]),
              onInlineLockNotAcquired: action,
            },
            observability: config,
          });
          await pool.execute.command(
            SQL`UPDATE emt_projections SET status = 'rebuilding' WHERE name = ${projection.name} AND version = 2`,
          );
          return store;
        }).when((store) =>
          store.appendToStream(stream, [{ ...event, metadata: { messageId } }]),
        );

        if (action === 'skip') {
          await when.then(({ spans, metrics }) => {
            spans
              .hasSingleSpanNamed('eventStore.appendToStream')
              .hasNoError()
              .hasChildNamed('eventStore.inlineProjection')
              .hasNoError()
              .hasChildNamed(`projection.handle.${projection.name}`)
              .hasNoError()
              .hasAttributes({
                ...messageAttributes,
                [A.projection.lock.action]: 'skip',
                [A.projection.lock.failureReason]: 'projection_inactive',
              })
              .logged(
                'warn',
                'Inline projection skipped because it is not active',
                {
                  ...messageAttributes,
                  [A.projection.name]: projection.name,
                  [A.projection.eventCount]: 1,
                },
              )
              .loggedCount(1);
            metrics
              .haveCounterNamed(EmmettMetrics.projection.lockNotAcquiredCount)
              .recordedTimes(1)
              .hasValue(1)
              .hasAttributes({
                [A.projection.lock.action]: 'skip',
                [A.projection.lock.failureReason]: 'projection_inactive',
              })
              .hasAttribute(A.projection.messageIds, undefined)
              .hasAttribute(A.projection.streamNames, undefined)
              .hasAttribute(A.projection.streamPositions, undefined);
          });
        } else {
          await when.thenThrows(({ error, spans, metrics }) => {
            expect(isInlineProjectionNotActiveError(error)).toBe(true);
            spans
              .hasSingleSpanNamed('eventStore.appendToStream')
              .hasError(error)
              .hasChildNamed('eventStore.inlineProjection')
              .hasError(error)
              .hasChildNamed(`projection.handle.${projection.name}`)
              .hasError(error)
              .hasAttributes({
                ...messageAttributes,
                [A.projection.lock.action]: 'fail',
                [A.projection.lock.failureReason]: 'projection_inactive',
              })
              .noLogs();
            metrics
              .haveCounterNamed(EmmettMetrics.projection.lockNotAcquiredCount)
              .recordedTimes(1)
              .hasValue(1)
              .hasAttributes({
                [A.projection.lock.action]: 'fail',
                [A.projection.lock.failureReason]: 'projection_inactive',
              })
              .hasAttribute(A.projection.messageIds, undefined)
              .hasAttribute(A.projection.streamNames, undefined)
              .hasAttribute(A.projection.streamPositions, undefined);
          });
        }
      });
    }

    for (const { description, events } of [
      { description: 'the lock is acquired', events: [event] },
      {
        description: 'the projection does not handle these events',
        events: [{ type: 'CartOpened', data: {} }],
      },
    ]) {
      it(`does not warn or count a refusal when ${description}`, async () => {
        const projection = summaryProjection();
        await given((config) =>
          migratedStore({
            driver: pgEventStoreDriver,
            connectionString,
            projections: {
              register: projections.inline([projection]),
              onInlineLockNotAcquired: 'fail',
            },
            observability: config,
          }),
        )
          .when((store) =>
            store.appendToStream<Event>(`cart-${randomUUID()}`, events),
          )
          .then(({ spans, metrics }) => {
            spans
              .hasSingleSpanNamed('eventStore.inlineProjection')
              .hasNoError()
              .noLogs();
            if (description === 'the lock is acquired') {
              spans
                .hasSingleSpanNamed(`projection.handle.${projection.name}`)
                .hasParentSpanNamed('eventStore.inlineProjection')
                .hasNoError()
                .hasAttributes({
                  [A.projection.name]: projection.name,
                  [A.projection.version]: 2,
                  [A.projection.partition]: defaultTag,
                  [A.projection.handlingType]: 'inline',
                  [A.projection.eventCount]: 1,
                })
                .noLogs();
            } else {
              spans
                .haveSpansNamed(`projection.handle.${projection.name}`)
                .hasCount(0);
            }
            metrics.haveNoCounterNamed(
              EmmettMetrics.projection.lockNotAcquiredCount,
            );
          });
      });
    }

    it('preserves each blocked projection and its matching messages on separate spans', async () => {
      // Given
      const first = summaryProjection();
      const second: PostgreSQLProjectionDefinition<Event> = {
        name: `cart_opened_${randomUUID().replaceAll('-', '')}`,
        version: 2,
        canHandle: ['CartOpened'],
        handle: () => Promise.resolve(),
      };
      const stream = `cart-${randomUUID()}`;
      await given((config) =>
        migratedStore({
          driver: pgEventStoreDriver,
          connectionString,
          projections: projections.inline([first, second]),
          observability: config,
        }),
      )
        .when(async (store) => {
          // When
          await withExclusiveLock(first.name, () =>
            withExclusiveLock(second.name!, () =>
              store.appendToStream<Event>(stream, [
                event,
                { type: 'CartOpened', data: {} },
              ]),
            ),
          );
          return store.readStream(stream);
        })
        .then(({ result, spans, metrics }) => {
          // Then
          spans.hasSingleSpanNamed('eventStore.inlineProjection').noLogs();
          for (const [index, projection] of [first, second].entries()) {
            const attributes = {
              [A.projection.name]: projection.name,
              [A.projection.messageIds]: [
                result.events[index]!.metadata.messageId,
              ],
              [A.projection.streamNames]: [stream],
              [A.projection.streamPositions]: [(index + 1).toString()],
              [A.projection.eventCount]: 1,
            };
            spans
              .hasSingleSpanNamed(`projection.handle.${projection.name}`)
              .hasParentSpanNamed('eventStore.inlineProjection')
              .hasNoError()
              .hasAttributes(attributes)
              .logged('warn', undefined, attributes)
              .loggedCount(1);
          }
          metrics
            .haveCounterNamed(EmmettMetrics.projection.lockNotAcquiredCount)
            .recordedTimes(2)
            .recordedValues([1, 1])
            .hasValue(2);
        });
    });

    for (const named of [true, false]) {
      it(`passes the individual scope to a ${named ? 'named' : 'unnamed'} projection handler`, async () => {
        // Given
        const name = named
          ? `handler_${randomUUID().replaceAll('-', '')}`
          : undefined;
        const projection: PostgreSQLProjectionDefinition<ItemAdded> = {
          name,
          canHandle: ['ItemAdded'],
          handle: (_events, { observabilityScope }) =>
            observabilityScope.scope('app.update', () => Promise.resolve()),
        };
        await given((config) =>
          migratedStore({
            driver: pgEventStoreDriver,
            connectionString,
            projections: projections.inline([projection]),
            observability: config,
          }),
        )
          .when((store) => {
            // When
            return store.appendToStream(`cart-${randomUUID()}`, [event]);
          })
          .then(({ spans, metrics }) => {
            // Then
            spans
              .hasSingleSpanNamed('eventStore.inlineProjection')
              .hasChildNamed(`projection.handle.${name ?? 'unnamed'}`)
              .hasNoError()
              .hasAttribute(A.projection.eventCount, 1)
              .hasChildNamed('app.update')
              .hasNoError();
            metrics.haveNoCounterNamed(
              EmmettMetrics.projection.lockNotAcquiredCount,
            );
          });
      });
    }

    it('records a projection handler exception on its individual span and rejects the append', async () => {
      // Given
      const failure = new Error('projection update failed');
      const name = `handler_${randomUUID().replaceAll('-', '')}`;
      const projection: PostgreSQLProjectionDefinition<ItemAdded> = {
        name,
        canHandle: ['ItemAdded'],
        handle: () => Promise.reject(failure),
      };
      await given((config) =>
        migratedStore({
          driver: pgEventStoreDriver,
          connectionString,
          projections: projections.inline([projection]),
          observability: config,
        }),
      )
        .when((store) => {
          // When
          return store.appendToStream(`cart-${randomUUID()}`, [event]);
        })
        .thenThrows(({ error, spans, metrics }) => {
          // Then
          expect(error).toBe(failure);
          spans
            .hasSingleSpanNamed('eventStore.appendToStream')
            .hasError(failure)
            .hasChildNamed('eventStore.inlineProjection')
            .hasError(failure)
            .hasChildNamed(`projection.handle.${name}`)
            .hasError(failure);
          metrics.haveNoCounterNamed(
            EmmettMetrics.projection.lockNotAcquiredCount,
          );
        });
    });

    for (const parentKind of ['noop', 'other meter'] as const) {
      it(`records refusals in the configured store meter with a ${parentKind} operation scope`, async () => {
        const projection = summaryProjection();
        const parentMeter = collectingMeter();
        await given((config) =>
          migratedStore({
            driver: pgEventStoreDriver,
            connectionString,
            projections: projections.inline([projection]),
            observability: config,
          }),
        )
          .when((store, config) => {
            const append = (scope: ObservabilityScope) =>
              withExclusiveLock(projection.name, () =>
                store.appendToStream(`cart-${randomUUID()}`, [event], {
                  observability: { scope },
                }),
              );
            if (parentKind === 'other meter')
              return ObservabilityScope({
                tracer: config.tracer,
                meter: parentMeter,
              }).startScope('request', append);
            return append(noopScope);
          })
          .then(({ metrics }) => {
            metrics
              .haveCounterNamed(EmmettMetrics.projection.lockNotAcquiredCount)
              .recordedTimes(1)
              .hasValue(1)
              .hasAttributes({
                [A.projection.name]: projection.name,
                [A.projection.lock.action]: 'skip',
              });
            assertThatMetrics(parentMeter).haveNoCounterNamed(
              EmmettMetrics.projection.lockNotAcquiredCount,
            );
          });
      });
    }

    it('counts each blocked retry once and stops counting after the lock becomes available', async () => {
      const projection = summaryProjection();
      const stream = `cart-${randomUUID()}`;
      await given((config) =>
        migratedStore({
          driver: pgEventStoreDriver,
          connectionString,
          projections: {
            register: projections.inline([projection]),
            onInlineLockNotAcquired: 'fail',
          },
          observability: config,
        }),
      )
        .when(async (store) => {
          await withExclusiveLock(projection.name, async () => {
            await assertThrowsAsync(
              () => store.appendToStream(stream, [event, event]),
              isInlineProjectionLockNotAcquiredError,
            );
            await assertThrowsAsync(
              () => store.appendToStream(stream, [event, event]),
              isInlineProjectionLockNotAcquiredError,
            );
          });
          await store.appendToStream(stream, [event, event]);
          return store.readStream(stream);
        })
        .then(({ result, metrics }) => {
          assertEqual(2, result.events.length);
          metrics
            .haveCounterNamed(EmmettMetrics.projection.lockNotAcquiredCount)
            .recordedTimes(2)
            .recordedValues([1, 1])
            .hasValue(2)
            .hasAttributes({
              [A.projection.name]: projection.name,
              [A.projection.lock.action]: 'fail',
            });
          metrics
            .haveCounterNamed(EmmettMetrics.event.appendingCount)
            .hasValue(2);
        });
    });

    it('propagates a database failure during lock acquisition without warning or counting a refusal', async () => {
      const projection = summaryProjection();
      const schemaName = `broken_lock_${randomUUID().replaceAll('-', '')}`;
      await given(async (config) => {
        const store = await migratedStore({
          driver: pgEventStoreDriver,
          connectionString,
          schema: { databaseSchemaName: schemaName },
          projections: projections.inline([projection]),
          observability: config,
        });
        await pool.execute.command(
          SQL`DROP FUNCTION ${SQL.identifier(schemaName)}.emt_try_acquire_projection_lock(bigint, text, text, integer)`,
        );
        return store;
      })
        .when((store) => store.appendToStream(`cart-${randomUUID()}`, [event]))
        .thenThrows(({ error, spans, metrics }) => {
          expect(isInlineProjectionLockNotAcquiredError(error)).toBe(false);
          expect(error).toMatchObject({ innerError: { code: '42883' } });
          spans
            .hasSingleSpanNamed('eventStore.appendToStream')
            .hasError(error)
            .hasChildNamed('eventStore.inlineProjection')
            .hasError(error)
            .hasChildNamed(`projection.handle.${projection.name}`)
            .hasError(error)
            .noLogs();
          metrics.haveNoCounterNamed(
            EmmettMetrics.projection.lockNotAcquiredCount,
          );
        });
    });
  });
});
