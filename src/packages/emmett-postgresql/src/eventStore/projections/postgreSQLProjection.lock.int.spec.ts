import { ObservabilitySpec } from '@event-driven-io/almanac';
import { dumbo, SQL } from '@event-driven-io/dumbo';
import { pgDumboDriver, type PgPool } from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertEqual,
  assertThrowsAsync,
  defaultTag,
  EmmettAttributes,
  EmmettMetrics,
  hashText,
  projections,
  type Event,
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
  type PostgresEventStoreConnectionStringOptions,
  type PostgresEventStoreOptions,
  type PostgreSQLProjectionsOptions,
} from '../postgreSQLEventStore';
import {
  isInlineProjectionLockNotAcquiredError,
  toProjectionLockKey,
} from './locks';
import { pongoSingleStreamProjection } from './pongo';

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
      const stream = `cart-${randomUUID()}`;
      const store = await migratedStore({
        driver: pgEventStoreDriver,
        connectionString,
        projections: {
          register: projections.inline([first, blocked]),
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
        assertEqual(0, (await store.readStream(stream)).events.length);
        assertDeepEqual(await summariesIn(first.name), []);
        assertDeepEqual(await summariesIn(blocked.name), []);

        // When the caller retries after the lock is released
        await append(store, stream);

        // Then the event and both projections are written once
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
        (error) =>
          isInlineProjectionLockNotAcquiredError(error) &&
          error.details.reason === 'projection_inactive',
      );
      assertEqual(0, (await store.readStream(stream)).events.length);
      assertDeepEqual(await summariesIn(projection.name), []);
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
        .when((store) =>
          withExclusiveLock(projection.name, () =>
            store.appendToStream(stream, [event]),
          ),
        )
        .then(({ spans, metrics }) => {
          spans
            .hasSingleSpanNamed('eventStore.appendToStream')
            .hasNoError()
            .hasChildNamed('eventStore.inlineProjection')
            .hasNoError()
            .logged(
              'warn',
              'Inline projection skipped because its lock was not acquired',
              {
                [A.projection.name]: projection.name,
                [A.projection.version]: 2,
                [A.projection.partition]: defaultTag,
                [A.projection.eventCount]: 1,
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
              [A.projection.lock.action]: 'skip',
              [A.projection.lock.failureReason]: 'lock_not_acquired',
            });
        });
    });

    it('records the lock error on both spans and a fail metric when the append is rejected', async () => {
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
          withExclusiveLock(projection.name, () =>
            store.appendToStream(`cart-${randomUUID()}`, [event]),
          ),
        )
        .thenThrows(({ error, spans, metrics }) => {
          expect(error).toMatchObject({
            details: {
              projectionName: projection.name,
              version: 2,
              partition: defaultTag,
              reason: 'lock_not_acquired',
            },
          });
          expect(isInlineProjectionLockNotAcquiredError(error)).toBe(true);
          spans
            .hasSingleSpanNamed('eventStore.appendToStream')
            .hasError(error)
            .hasChildNamed('eventStore.inlineProjection')
            .hasError(error);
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
  });
});
