import {
  InMemorySQLiteDatabase,
  sqlite3Pool,
  tableExists,
  type Sqlite3Pool,
} from '@event-driven-io/dumbo/sqlite3';
import { sqliteTableName } from '@event-driven-io/dumbo/sqlite';
import {
  MessagingAttributes,
  ObservabilitySpec,
  testObservabilityContextGenerator,
  type MessageIdGenerationContext,
} from '@event-driven-io/almanac';
import type { ExpectedVersionConflictError } from '@event-driven-io/emmett';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertIsNotNull,
  assertThrowsAsync,
  assertTrue,
  EmmettAttributes,
  MessagingSystemName,
  projections,
  type ProjectionHandlerContext,
  type ReadEvent,
  type Event,
  type RecordedMessage,
} from '@event-driven-io/emmett';
import path from 'path';
import { fileURLToPath } from 'url';
import { v4 as uuid } from 'uuid';
import { afterEach, beforeEach, describe, it } from 'vitest';
import { sqlite3EventStoreDriver, type SQLite3EventStoreDriver } from '..';
import type {
  DiscountApplied,
  PricedProductItem,
  ProductItemAdded,
  ShoppingCartEvent,
} from '../../../testing/shoppingCart.domain';
import { deleteSQLiteDatabaseFiles } from '../testing/sqliteTestDatabase';
import {
  getSQLiteEventStore,
  type SQLiteEventStore,
  type SQLiteEventStoreOptions,
} from '../../../eventStore/SQLiteEventStore';
import { sqliteProjection } from '../../../eventStore/projections';

void describe('SQLiteEventStore', () => {
  it('generates each appended id from its stream and original message', async () => {
    type AmountRecorded = Event<
      'AmountRecorded',
      { amount: number },
      { tenant: string },
      2
    >;
    type StoredAmountRecorded = Event<
      'AmountRecorded',
      { amount: string },
      { tenant: string }
    >;
    const streamName = 'account-123';
    const firstEvent: AmountRecorded = {
      type: 'AmountRecorded',
      data: { amount: 10 },
      metadata: { tenant: 'tenant-1' },
      schemaVersion: 2,
    };
    const secondEvent: AmountRecorded = {
      type: 'AmountRecorded',
      data: { amount: 20 },
      metadata: { tenant: 'tenant-2' },
      schemaVersion: 2,
    };
    const receivedContexts: (MessageIdGenerationContext | undefined)[] = [];
    const observability = {
      contextGenerator: {
        ...testObservabilityContextGenerator({
          traceIds: 'trace',
          spanIds: 'span',
        }),
        generateMessageId: (context?: MessageIdGenerationContext) => {
          receivedContexts.push(context);
          return `${context?.streamName}-${String(context?.message.metadata?.tenant)}`;
        },
      },
    };
    const store = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName: ':memory:',
      observability,
    });

    try {
      await store.appendToStream<AmountRecorded, StoredAmountRecorded>(
        streamName,
        [firstEvent, secondEvent],
        {
          schema: {
            versioning: {
              downcast: (message) => ({
                ...message,
                data: { amount: String(message.data.amount) },
                metadata: { ...message.metadata, tenant: 'stored-tenant' },
                schemaVersion: 1,
              }),
            },
          },
        },
      );

      const { events } = await store.readStream(streamName);
      assertDeepEqual(
        events.map((event) => event.metadata.messageId),
        [`${streamName}-tenant-1`, `${streamName}-tenant-2`],
      );
      assertDeepEqual(receivedContexts, [
        { streamName, message: firstEvent },
        { streamName, message: secondEvent },
      ]);
    } finally {
      await store.close();
    }
  });
  it('creates individual projection scopes and preserves matching-only event delivery', async () => {
    // Given
    const handled: string[][] = [];
    await ObservabilitySpec.for()((config) =>
      getSQLiteEventStore({
        driver: sqlite3EventStoreDriver,
        fileName: ':memory:',
        projections: projections.inline(
          ['ItemAdded', 'CartOpened'].map((type, index) => ({
            name: `projection_${index}`,
            version: 2,
            canHandle: [type],
            handle: async (
              events: ReadEvent<Event>[],
              { observabilityScope }: ProjectionHandlerContext,
            ) => {
              handled.push(events.map((event) => event.type));
              await observabilityScope.scope('app.update', () =>
                Promise.resolve(),
              );
            },
          })),
        ),
        observability: config,
      }),
    )
      .when((store) => {
        // When
        return store.appendToStream<Event>('shopping_cart-projection-spans', [
          { type: 'ItemAdded', data: {} },
          { type: 'CartOpened', data: {} },
        ]);
      })
      .then(({ spans }) => {
        // Then
        assertDeepEqual(handled, [['ItemAdded'], ['CartOpened']]);
        for (const index of [0, 1]) {
          spans
            .hasSingleSpanNamed('eventStore.inlineProjection')
            .hasChildNamed(`projection.handle.projection_${index}`)
            .hasNoError()
            .hasAttributes({
              [EmmettAttributes.projection.name]: `projection_${index}`,
              [EmmettAttributes.projection.version]: 2,
              [EmmettAttributes.projection.handlingType]: 'inline',
              [EmmettAttributes.projection.eventCount]: 1,
            })
            .hasChildNamed('app.update')
            .hasNoError();
        }
      });
  });

  const M = MessagingAttributes;
  const given = ObservabilitySpec.for();
  const testDatabasePath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '..',
    'testing',
  );
  const fileName = path.resolve(testDatabasePath, 'test.db');
  let eventStore: SQLiteEventStore;

  afterEach(() => {
    deleteSQLiteDatabaseFiles(fileName);
  });

  void describe('With manual Schema Creation', () => {
    const config: SQLiteEventStoreOptions<SQLite3EventStoreDriver> = {
      driver: sqlite3EventStoreDriver,
      schema: {
        autoMigration: 'None',
      },
      fileName,
    };

    beforeEach(async () => {
      eventStore = getSQLiteEventStore(config);
      await eventStore.schema.migrate();
    });

    afterEach(async () => {
      await eventStore.close();
    });

    void it('should append events', async () => {
      const productItem: PricedProductItem = {
        productId: '123',
        quantity: 10,
        price: 3,
      };
      const discount = 10;
      const shoppingCartId = `shopping_cart-${uuid()}`;

      const result = await eventStore.appendToStream<ShoppingCartEvent>(
        shoppingCartId,
        [{ type: 'ProductItemAdded', data: { productItem } }],
      );

      const result2 = await eventStore.appendToStream<ShoppingCartEvent>(
        shoppingCartId,
        [{ type: 'ProductItemAdded', data: { productItem } }],
        { expectedStreamVersion: result.nextExpectedStreamVersion },
      );

      await eventStore.appendToStream<ShoppingCartEvent>(
        shoppingCartId,
        [
          {
            type: 'DiscountApplied',
            data: { percent: discount, couponId: uuid() },
          },
        ],
        { expectedStreamVersion: result2.nextExpectedStreamVersion },
      );

      const { events } = await eventStore.readStream(shoppingCartId);

      assertIsNotNull(events);
      assertEqual(3, events.length);
    });

    void it('should tell whether a stream exists', async () => {
      const productItem: PricedProductItem = {
        productId: '123',
        quantity: 10,
        price: 3,
      };
      const shoppingCartId = `shopping_cart-${uuid()}`;

      assertFalse(await eventStore.streamExists(shoppingCartId));

      await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartId, [
        { type: 'ProductItemAdded', data: { productItem } },
      ]);

      assertTrue(await eventStore.streamExists(shoppingCartId));
    });

    void it('should aggregate stream', async () => {
      const productItem: PricedProductItem = {
        productId: '123',
        quantity: 10,
        price: 3,
      };
      const discount = 10;
      const shoppingCartId = `shopping_cart-${uuid()}`;

      const result = await eventStore.appendToStream<ShoppingCartEvent>(
        shoppingCartId,
        [{ type: 'ProductItemAdded', data: { productItem } }],
      );

      const result2 = await eventStore.appendToStream<ShoppingCartEvent>(
        shoppingCartId,
        [{ type: 'ProductItemAdded', data: { productItem } }],
        { expectedStreamVersion: result.nextExpectedStreamVersion },
      );

      await eventStore.appendToStream<ShoppingCartEvent>(
        shoppingCartId,
        [
          {
            type: 'DiscountApplied',
            data: { percent: discount, couponId: uuid() },
          },
        ],
        { expectedStreamVersion: result2.nextExpectedStreamVersion },
      );

      const aggregation = await eventStore.aggregateStream(shoppingCartId, {
        evolve,
        initialState: () => null,
      });

      assertDeepEqual(
        { totalAmount: 54, productItemsCount: 20 },
        aggregation.state,
      );
    });

    void it('commits the appends of a session that joined a transaction together with that transaction', async () => {
      const pool = sqlite3Pool({
        fileName,
        transactionOptions: { allowNestedTransactions: true },
      });
      const streamName = `shopping_cart-${uuid()}`;
      const added: ProductItemAdded = {
        type: 'ProductItemAdded',
        data: { productItem: { productId: '123', quantity: 10, price: 3 } },
      };

      try {
        await pool.withTransaction((transaction) =>
          eventStore.withSession(
            ({ eventStore: session }) =>
              session.appendToStream(streamName, [added]),
            { transaction },
          ),
        );
      } finally {
        await pool.close();
      }

      const { events } = await eventStore.readStream(streamName);
      assertDeepEqual(
        events.map(({ type, data }) => ({ type, data })),
        [added],
      );
    });

    void it('rolls back the appends of a session that joined a transaction together with that transaction', async () => {
      const pool = sqlite3Pool({
        fileName,
        transactionOptions: { allowNestedTransactions: true },
      });
      const streamName = `shopping_cart-${uuid()}`;
      const added: ProductItemAdded = {
        type: 'ProductItemAdded',
        data: { productItem: { productId: '123', quantity: 10, price: 3 } },
      };

      try {
        await assertThrowsAsync(
          () =>
            pool.withTransaction(async (transaction) => {
              await eventStore.withSession(
                ({ eventStore: session }) =>
                  session.appendToStream(streamName, [added]),
                { transaction },
              );

              throw new Error('You shall not pass!');
            }),
          (error) => error.message === 'You shall not pass!',
        );
      } finally {
        await pool.close();
      }

      const { events } = await eventStore.readStream(streamName);
      assertEqual(0, events.length);
    });

    void it('commits the appends to many streams of a session that opened its own transaction together', async () => {
      const cartId = `shopping_cart-${uuid()}`;
      const otherCartId = `shopping_cart-${uuid()}`;
      const added: ProductItemAdded = {
        type: 'ProductItemAdded',
        data: { productItem: { productId: '123', quantity: 10, price: 3 } },
      };

      await eventStore.withSession(
        async ({ eventStore: session }) => {
          await session.appendToStream(cartId, [added]);
          await session.appendToStream(otherCartId, [added]);
        },
        { transaction: true },
      );

      const cart = await eventStore.readStream(cartId);
      const otherCart = await eventStore.readStream(otherCartId);
      assertEqual(1, cart.events.length);
      assertEqual(1, otherCart.events.length);
    });

    void it('rolls back the appends to many streams of a session that opened its own transaction when it fails', async () => {
      const cartId = `shopping_cart-${uuid()}`;
      const otherCartId = `shopping_cart-${uuid()}`;
      const added: ProductItemAdded = {
        type: 'ProductItemAdded',
        data: { productItem: { productId: '123', quantity: 10, price: 3 } },
      };

      await assertThrowsAsync(
        () =>
          eventStore.withSession(
            async ({ eventStore: session }) => {
              await session.appendToStream(cartId, [added]);
              await session.appendToStream(otherCartId, [added]);

              throw new Error('You shall not pass!');
            },
            { transaction: true },
          ),
        (error) => error.message === 'You shall not pass!',
      );

      const cart = await eventStore.readStream(cartId);
      const otherCart = await eventStore.readStream(otherCartId);
      assertEqual(0, cart.events.length);
      assertEqual(0, otherCart.events.length);
    });

    void it('should throw an error if concurrency check has failed when appending stream', async () => {
      const productItem: PricedProductItem = {
        productId: '123',
        quantity: 10,
        price: 3,
      };

      const shoppingCartId = `shopping_cart-${uuid()}`;

      await assertThrowsAsync<ExpectedVersionConflictError>(async () => {
        await eventStore.appendToStream<ShoppingCartEvent>(
          shoppingCartId,
          [
            {
              type: 'ProductItemAdded',
              data: { productItem },
            },
          ],
          {
            expectedStreamVersion: 5n,
          },
        );
      });
    });
  });

  void it('should automatically create schema', async () => {
    const eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      schema: {
        autoMigration: 'CreateOrUpdate',
      },
      fileName,
    });

    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    const shoppingCartId = `shopping_cart-${uuid()}`;

    await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartId, [
      { type: 'ProductItemAdded', data: { productItem } },
    ]);

    const { events } = await eventStore.readStream(shoppingCartId);

    assertIsNotNull(events);
    assertEqual(1, events.length);
  });

  void it('should create the sqlite connection in memory, and not close the connection', async () => {
    const eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      schema: {
        autoMigration: 'CreateOrUpdate',
      },
      fileName: InMemorySQLiteDatabase,
    });
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    const shoppingCartId = `shopping_cart-${uuid()}`;

    await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartId, [
      { type: 'ProductItemAdded', data: { productItem } },
    ]);

    const { events } = await eventStore.readStream(shoppingCartId);

    assertIsNotNull(events);
    assertEqual(1, events.length);
  });

  void it('should not overwrite event store if it exists', async () => {
    const eventStore = getSQLiteEventStore({
      schema: {
        autoMigration: 'CreateOrUpdate',
      },
      driver: sqlite3EventStoreDriver,
      fileName,
    });

    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    const shoppingCartId = `shopping_cart-${uuid()}`;

    await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartId, [
      { type: 'ProductItemAdded', data: { productItem } },
    ]);

    const { events } = await eventStore.readStream(shoppingCartId);

    assertIsNotNull(events);
    assertEqual(1, events.length);
    const sameEventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      schema: {
        autoMigration: 'CreateOrUpdate',
      },
      fileName,
    });

    const stream = await sameEventStore.readStream(shoppingCartId);

    assertIsNotNull(stream.events);
    assertEqual(1, stream.events.length);
  });

  void it('should allow events to be processed in the onBeforeCommit hook', async () => {
    const savedEvents = [];
    const eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      schema: {
        autoMigration: 'CreateOrUpdate',
      },
      fileName,
      hooks: {
        onBeforeCommit: (messages): void => {
          savedEvents.push(...messages);
        },
      },
    });

    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    const shoppingCartId = `shopping_cart-${uuid()}`;

    await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartId, [
      { type: 'ProductItemAdded', data: { productItem } },
    ]);

    assertEqual(savedEvents.length, 1);
  });

  void it('should pass the stream positions of the appended events to the onBeforeCommit hook', async () => {
    const streamPositions: bigint[] = [];
    const eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      schema: {
        autoMigration: 'CreateOrUpdate',
      },
      fileName,
      hooks: {
        onBeforeCommit: (messages): void => {
          streamPositions.push(
            ...messages.map(({ metadata }) => metadata.streamPosition),
          );
        },
      },
    });

    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    const shoppingCartId = `shopping_cart-${uuid()}`;

    await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartId, [
      { type: 'ProductItemAdded', data: { productItem } },
      { type: 'ProductItemAdded', data: { productItem } },
    ]);

    await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartId, [
      { type: 'DiscountApplied', data: { percent: 10, couponId: uuid() } },
    ]);

    assertDeepEqual(streamPositions, [1n, 2n, 3n]);
  });

  void it('should pass the stream positions of the appended events to inline projections', async () => {
    const streamPositions: bigint[] = [];
    const eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      schema: {
        autoMigration: 'CreateOrUpdate',
      },
      fileName,
      projections: projections.inline([
        sqliteProjection<ShoppingCartEvent>({
          name: 'stream_positions_projection',
          canHandle: ['ProductItemAdded', 'DiscountApplied'],
          handle: (events) => {
            streamPositions.push(
              ...events.map(({ metadata }) => metadata.streamPosition),
            );
            return Promise.resolve();
          },
        }),
      ]),
    });

    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    const shoppingCartId = `shopping_cart-${uuid()}`;

    await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartId, [
      { type: 'ProductItemAdded', data: { productItem } },
      { type: 'ProductItemAdded', data: { productItem } },
    ]);

    await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartId, [
      { type: 'DiscountApplied', data: { percent: 10, couponId: uuid() } },
    ]);

    assertDeepEqual(streamPositions, [1n, 2n, 3n]);
  });

  void it('inline projections and the onBeforeCommit hook receive the appended messages with their top-level schema version', async () => {
    type ClientMetadata = { clientId: string; schemaVersion?: string };
    type ClientProductItemAdded = Event<
      'ProductItemAdded',
      { productItem: PricedProductItem },
      ClientMetadata
    >;
    type VersionedProductItemAdded = Event<
      'ProductItemAdded',
      { productItem: PricedProductItem },
      ClientMetadata,
      2
    >;
    const projected: RecordedMessage[] = [];
    const hooked: RecordedMessage[] = [];
    const eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      schema: {
        autoMigration: 'CreateOrUpdate',
      },
      fileName,
      projections: projections.inline([
        sqliteProjection<ClientProductItemAdded>({
          name: 'schema_version_projection',
          canHandle: ['ProductItemAdded'],
          handle: (events) => {
            projected.push(...events);
            return Promise.resolve();
          },
        }),
      ]),
      hooks: {
        onBeforeCommit: (messages) => {
          hooked.push(...messages);
        },
      },
    });
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };
    const shoppingCartId = `shopping_cart-${uuid()}`;
    const versioned: VersionedProductItemAdded = {
      type: 'ProductItemAdded',
      data: { productItem },
      metadata: { clientId: 'versioned' },
      schemaVersion: 2,
    };
    const unversioned: ClientProductItemAdded = {
      type: 'ProductItemAdded',
      data: { productItem },
      metadata: { clientId: 'unversioned' },
    };
    const versionedInMetadata: ClientProductItemAdded = {
      type: 'ProductItemAdded',
      data: { productItem },
      metadata: { clientId: 'metadata', schemaVersion: '2' },
    };

    await eventStore.appendToStream(shoppingCartId, [
      versioned,
      unversioned,
      versionedInMetadata,
    ]);
    const { events } = await eventStore.readStream(shoppingCartId);

    assertDeepEqual(
      events.map((event) => event.schemaVersion),
      [2, 1, 2],
    );
    assertTrue(events.every((event) => !('schemaVersion' in event.metadata)));
    const beforeCommit = events.map(
      ({
        metadata: {
          globalPosition: _globalPosition,
          checkpoint: _checkpoint,
          ...metadata
        },
        ...event
      }) => ({
        ...event,
        metadata,
      }),
    );
    assertDeepEqual(projected, beforeCommit);
    assertDeepEqual(hooked, beforeCommit);
  });

  void it('should record observability while appending', async () => {
    const shoppingCartId = `shopping_cart-${uuid()}`;
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    await given((observability) =>
      getSQLiteEventStore({
        driver: sqlite3EventStoreDriver,
        schema: {
          autoMigration: 'CreateOrUpdate',
        },
        fileName,
        observability,
      }),
    )
      .when((eventStore) =>
        eventStore.appendToStream<ProductItemAdded>(shoppingCartId, [
          { type: 'ProductItemAdded', data: { productItem } },
        ]),
      )
      .then(({ spans }) => {
        spans.hasSingleSpanNamed('eventStore.appendToStream').hasAttributes({
          [EmmettAttributes.eventStore.operation]: 'appendToStream',
          [EmmettAttributes.stream.name]: shoppingCartId,
          [EmmettAttributes.eventStore.append.batchSize]: 1,
          [EmmettAttributes.eventStore.append.status]: 'success',
          [EmmettAttributes.stream.versionAfter]: 1,
          [M.operation.type]: 'send',
          [M.batch.messageCount]: 1,
          [M.destination.name]: shoppingCartId,
          [M.system]: MessagingSystemName,
        });
      });
  });

  void it('roots the persisted causationId on the correlationId when unset', async () => {
    const shoppingCartId = `shopping_cart-${uuid()}`;
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    await given(
      async (observability) => {
        const eventStore = getSQLiteEventStore({
          driver: sqlite3EventStoreDriver,
          schema: {
            autoMigration: 'CreateOrUpdate',
          },
          fileName,
          observability,
        });
        await eventStore.appendToStream<ProductItemAdded>(shoppingCartId, [
          { type: 'ProductItemAdded', data: { productItem } },
        ]);
        return eventStore;
      },
      {
        contextGenerator: testObservabilityContextGenerator({
          traceIds: 'append-trace',
          spanIds: 'append-span',
          messageIds: 'appended-message',
          correlationIds: 'generated-correlation',
        }),
      },
    )
      .when((eventStore) => eventStore.readStream(shoppingCartId))
      .then(({ result }) => {
        const { messageId, correlationId, causationId, traceId, spanId } =
          result.events[0]!.metadata;

        assertDeepEqual(
          { messageId, correlationId, causationId, traceId, spanId },
          {
            messageId: 'appended-message',
            correlationId: 'generated-correlation',
            // an unseeded causation roots itself on the correlation
            causationId: 'generated-correlation',
            traceId: 'append-trace',
            spanId: 'append-span',
          },
        );
      });
  });

  void it('persists the triggering messageId as causationId when seeded', async () => {
    const shoppingCartId = `shopping_cart-${uuid()}`;
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    await given(async (observability) => {
      const eventStore = getSQLiteEventStore({
        driver: sqlite3EventStoreDriver,
        schema: {
          autoMigration: 'CreateOrUpdate',
        },
        fileName,
        observability,
      });
      await eventStore.appendToStream<ProductItemAdded>(
        shoppingCartId,
        [{ type: 'ProductItemAdded', data: { productItem } }],
        {
          observability: {
            context: {
              correlationId: 'seeded-correlation',
              causationId: 'triggering-message',
            },
          },
        },
      );
      return eventStore;
    })
      .when((eventStore) => eventStore.readStream(shoppingCartId))
      .then(({ result }) => {
        const { correlationId, causationId } = result.events[0]!.metadata;

        assertDeepEqual(
          { correlationId, causationId },
          {
            correlationId: 'seeded-correlation',
            causationId: 'triggering-message',
          },
        );
      });
  });

  void it('should record observability while reading', async () => {
    const shoppingCartId = `shopping_cart-${uuid()}`;
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    await given(async (observability) => {
      const eventStore = getSQLiteEventStore({
        driver: sqlite3EventStoreDriver,
        schema: {
          autoMigration: 'CreateOrUpdate',
        },
        fileName,
        observability,
      });
      await eventStore.appendToStream<ProductItemAdded>(shoppingCartId, [
        { type: 'ProductItemAdded', data: { productItem } },
      ]);
      return eventStore;
    })
      .when((eventStore) => eventStore.readStream(shoppingCartId))
      .then(({ spans }) => {
        spans.hasSingleSpanNamed('eventStore.readStream').hasAttributes({
          [EmmettAttributes.eventStore.operation]: 'readStream',
          [EmmettAttributes.stream.name]: shoppingCartId,
          [EmmettAttributes.eventStore.read.status]: 'success',
          [EmmettAttributes.eventStore.read.eventCount]: 1,
          [EmmettAttributes.eventStore.read.eventTypes]: ['ProductItemAdded'],
          [M.operation.type]: 'receive',
          [M.destination.name]: shoppingCartId,
          [M.system]: MessagingSystemName,
        });
      });
  });

  void it('should record observability while handling inline projections', async () => {
    const shoppingCartId = `shopping_cart-${uuid()}`;
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    await given((observability) =>
      getSQLiteEventStore({
        driver: sqlite3EventStoreDriver,
        schema: {
          autoMigration: 'CreateOrUpdate',
        },
        fileName,
        observability,
        projections: projections.inline([
          sqliteProjection<ProductItemAdded>({
            name: 'sqlite_observability_projection',
            canHandle: ['ProductItemAdded'],
            handle: () => undefined,
          }),
        ]),
      }),
    )
      .when((eventStore) =>
        eventStore.appendToStream<ProductItemAdded>(shoppingCartId, [
          { type: 'ProductItemAdded', data: { productItem } },
        ]),
      )
      .then(({ spans }) => {
        const appendSpan = spans
          .hasSingleSpanNamed('eventStore.appendToStream')
          .hasAttributes({
            [EmmettAttributes.scope.main]: true,
            [EmmettAttributes.eventStore.operation]: 'appendToStream',
            [EmmettAttributes.stream.name]: shoppingCartId,
            [EmmettAttributes.eventStore.append.batchSize]: 1,
            [EmmettAttributes.eventStore.append.status]: 'success',
            [EmmettAttributes.stream.versionAfter]: 1,
            [M.operation.type]: 'send',
            [M.batch.messageCount]: 1,
            [M.destination.name]: shoppingCartId,
            [M.system]: MessagingSystemName,
          });

        appendSpan.hasChildNamed('eventStore.inlineProjection').hasAttributes({
          [EmmettAttributes.scope.main]: undefined,
          [EmmettAttributes.eventStore.operation]: 'inlineProjection',
          [EmmettAttributes.stream.name]: shoppingCartId,
          [M.operation.type]: 'process',
          [M.destination.name]: shoppingCartId,
          [M.system]: MessagingSystemName,
        });
      });
  });

  void it('should record observability while aggregating stream', async () => {
    const shoppingCartId = `shopping_cart-${uuid()}`;
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    await given(async (observability) => {
      const eventStore = getSQLiteEventStore({
        driver: sqlite3EventStoreDriver,
        schema: {
          autoMigration: 'CreateOrUpdate',
        },
        fileName,
        observability,
      });
      await eventStore.appendToStream<ProductItemAdded>(shoppingCartId, [
        { type: 'ProductItemAdded', data: { productItem } },
      ]);
      return eventStore;
    })
      .when((eventStore) =>
        eventStore.aggregateStream<
          { productItemsCount: number },
          ProductItemAdded
        >(shoppingCartId, {
          initialState: () => ({ productItemsCount: 0 }),
          evolve: (state: { productItemsCount: number }) => ({
            productItemsCount: state.productItemsCount + 1,
          }),
        }),
      )
      .then(({ spans }) => {
        const aggregateSpan = spans
          .hasSingleSpanNamed('eventStore.aggregateStream')
          .hasAttributes({
            [EmmettAttributes.scope.main]: true,
            [EmmettAttributes.eventStore.operation]: 'aggregateStream',
            [EmmettAttributes.stream.name]: shoppingCartId,
            [M.operation.type]: 'process',
            [M.destination.name]: shoppingCartId,
            [M.system]: MessagingSystemName,
            [EmmettAttributes.eventStore.aggregate.status]: 'success',
            [EmmettAttributes.stream.versionAfter]: 1,
          });

        aggregateSpan.hasChildNamed('eventStore.readStream').hasAttributes({
          [EmmettAttributes.scope.main]: undefined,
          [EmmettAttributes.eventStore.operation]: 'readStream',
          [EmmettAttributes.stream.name]: shoppingCartId,
          [EmmettAttributes.eventStore.read.status]: 'success',
          [EmmettAttributes.eventStore.read.eventCount]: 1,
          [EmmettAttributes.eventStore.read.eventTypes]: ['ProductItemAdded'],
          [M.operation.type]: 'receive',
          [M.destination.name]: shoppingCartId,
          [M.system]: MessagingSystemName,
        });
      });
  });
});

type ShoppingCartShortInfo = {
  productItemsCount: number;
  totalAmount: number;
};

const evolve = (
  document: ShoppingCartShortInfo | null,
  { type, data: event }: ProductItemAdded | DiscountApplied,
): ShoppingCartShortInfo => {
  document = document ?? { productItemsCount: 0, totalAmount: 0 };

  switch (type) {
    case 'ProductItemAdded':
      return {
        totalAmount:
          document.totalAmount +
          event.productItem.price * event.productItem.quantity,
        productItemsCount:
          document.productItemsCount + event.productItem.quantity,
      };
    case 'DiscountApplied':
      return {
        ...document,
        totalAmount: (document.totalAmount * (100 - event.percent)) / 100,
      };
    default:
      return document;
  }
};

void describe('SQLiteEventStore with a database schema configured by the user', () => {
  const testDatabasePath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '..',
    'testing',
  );
  const fileName = path.resolve(testDatabasePath, 'configured-schema.db');
  let eventStore: SQLiteEventStore;

  beforeEach(() => {
    eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      schema: {
        autoMigration: 'CreateOrUpdate',
        databaseSchemaName: 'events',
      },
      fileName,
    });
  });

  afterEach(async () => {
    await eventStore.close();
    deleteSQLiteDatabaseFiles(fileName);
  });

  void it('should append and read events from the configured schema', async () => {
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };
    const shoppingCartId = `shopping_cart-${uuid()}`;

    const appendResult = await eventStore.appendToStream<ShoppingCartEvent>(
      shoppingCartId,
      [{ type: 'ProductItemAdded', data: { productItem } }],
    );

    const { events, streamExists } =
      await eventStore.readStream<ShoppingCartEvent>(shoppingCartId);

    assertEqual(appendResult.nextExpectedStreamVersion, 1n);
    assertTrue(streamExists);
    assertEqual(1, events.length);
    assertTrue(await eventStore.streamExists(shoppingCartId));
  });

  void it('should keep the default schema tables uncreated', async () => {
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };
    const shoppingCartId = `shopping_cart-${uuid()}`;

    await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartId, [
      { type: 'ProductItemAdded', data: { productItem } },
    ]);

    const pool: Sqlite3Pool = sqlite3Pool({ fileName });

    try {
      assertTrue(
        await tableExists(
          pool.execute,
          sqliteTableName({
            databaseSchemaName: 'events',
            tableName: 'emt_messages',
          }),
        ),
      );
      assertFalse(await tableExists(pool.execute, 'emt_messages'));
    } finally {
      await pool.close();
    }
  });
});

void describe('SQLiteEventStore upcasting', () => {
  type ShoppingCartOpenedFromDB = Event<
    'ShoppingCartOpened',
    { openedAt: string; loyaltyPoints: string }
  >;

  type ShoppingCartOpened = Event<
    'ShoppingCartOpened',
    { openedAt: Date; loyaltyPoints: bigint }
  >;

  type ShoppingCartEventFromDB =
    ProductItemAdded | DiscountApplied | ShoppingCartOpenedFromDB;

  type ShoppingCartEventWithDatesAndBigInt =
    ProductItemAdded | DiscountApplied | ShoppingCartOpened;

  type ShoppingCartState = {
    productItems: PricedProductItem[];
    totalAmount: number;
    openedAt: Date | null;
    loyaltyPoints: bigint;
  };

  const upcast = (event: Event): ShoppingCartEventWithDatesAndBigInt => {
    switch (event.type) {
      case 'ShoppingCartOpened': {
        const e = event as ShoppingCartOpenedFromDB;
        return {
          ...e,
          data: {
            openedAt: new Date(e.data.openedAt),
            loyaltyPoints: BigInt(e.data.loyaltyPoints),
          },
        };
      }
      default:
        return event as ShoppingCartEventWithDatesAndBigInt;
    }
  };

  const evolveState = (
    state: ShoppingCartState,
    { type, data }: ShoppingCartEventWithDatesAndBigInt,
  ): ShoppingCartState => {
    switch (type) {
      case 'ShoppingCartOpened':
        return {
          ...state,
          openedAt: data.openedAt,
          loyaltyPoints: data.loyaltyPoints,
        };
      case 'ProductItemAdded':
        return {
          ...state,
          productItems: [...state.productItems, data.productItem],
          totalAmount:
            state.totalAmount +
            data.productItem.price * data.productItem.quantity,
        };
      case 'DiscountApplied':
        return {
          ...state,
          totalAmount: (state.totalAmount * (100 - data.percent)) / 100,
        };
    }
  };

  const initialState = (): ShoppingCartState => ({
    productItems: [],
    totalAmount: 0,
    openedAt: null,
    loyaltyPoints: 0n,
  });

  void it('should upcast ISO string to Date and string to BigInt when aggregating', async () => {
    const eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      schema: { autoMigration: 'CreateOrUpdate' },
      fileName: InMemorySQLiteDatabase,
    });

    const openedAtString = '2024-01-15T10:30:00.000Z';
    const loyaltyPointsString = '9007199254740993';
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };
    const shoppingCartId = `shopping_cart-${uuid()}`;

    await eventStore.appendToStream<ShoppingCartEventFromDB>(shoppingCartId, [
      {
        type: 'ShoppingCartOpened',
        data: { openedAt: openedAtString, loyaltyPoints: loyaltyPointsString },
      },
      { type: 'ProductItemAdded', data: { productItem } },
    ]);

    const { state, currentStreamVersion } = await eventStore.aggregateStream<
      ShoppingCartState,
      ShoppingCartEventWithDatesAndBigInt
    >(shoppingCartId, {
      evolve: evolveState,
      initialState,
      read: { schema: { versioning: { upcast } } },
    });

    assertEqual(currentStreamVersion, 2n);
    assertDeepEqual(state.openedAt, new Date(openedAtString));
    assertEqual(state.loyaltyPoints, BigInt(loyaltyPointsString));
    assertEqual(state.totalAmount, productItem.price * productItem.quantity);
  });
});
