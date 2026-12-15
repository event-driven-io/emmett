import { EmmettTelemetryNaming } from '@event-driven-io/emmett';
import {
  InMemorySQLiteDatabase,
  sqlite3Pool,
  tableExists,
  type Sqlite3Pool,
} from '@event-driven-io/dumbo/sqlite3';
import { sqliteTableName } from '@event-driven-io/dumbo/sqlite';
import { SQL } from '@event-driven-io/dumbo';
import {
  ObservabilitySpec,
  testObservabilityContextGenerator,
  spanDefinition,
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
  JSONSerializer,
  MessagingAttributes,
  projections,
  setupEmmettObservability,
  type EmmettObservabilityConfig,
  type ProjectionHandlerContext,
  type ReadEvent,
  type Event,
  type RecordedMessage,
} from '@event-driven-io/emmett';
import path from 'path';
import { fileURLToPath } from 'url';
import { v4 as uuid } from 'uuid';
import { afterEach, beforeEach, describe, it, onTestFinished } from 'vitest';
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
import { readMessagesBatch } from '../../../eventStore/schema';

const naming = {
  ...EmmettTelemetryNaming,
  externalNames: ['app.update'],
};

void describe('SQLiteEventStore', () => {
  it('creates individual projection scopes and preserves matching-only event delivery', async () => {
    // Given
    const handled: string[][] = [];
    await ObservabilitySpec.for({ naming })((config) =>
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
              await observabilityScope.scope(spanDefinition('app.update'), () =>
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
        assertDeepEqual([['ItemAdded'], ['CartOpened']], handled);
        for (const index of [0, 1]) {
          spans
            .hasSingleSpanNamed('emmett.stream.append')
            .hasChildNamed(`emmett.projection.handle projection_${index}`)
            .hasNoError()
            .hasAttributes({
              [EmmettAttributes.projection.name]: `projection_${index}`,
              [EmmettAttributes.projection.version]: 2,
              [EmmettAttributes.projection.handlingType]: 'inline',
              [EmmettAttributes.projection.event.count]: 1,
            })
            .hasChildNamed('app.update')
            .hasNoError();
        }
      });
  });
  const given = ObservabilitySpec.for({ naming });
  const testDatabasePath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '..',
    'testing',
  );
  const fileName = path.resolve(testDatabasePath, 'test.db');
  let eventStore: SQLiteEventStore;

  beforeEach(() => {
    onTestFinished(() => deleteSQLiteDatabaseFiles(fileName));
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

      onTestFinished(() => eventStore.close());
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

      onTestFinished(() => pool.close());

      await pool.withTransaction((transaction) =>
        eventStore.withSession(
          ({ eventStore: session }) =>
            session.appendToStream(streamName, [added]),
          { transaction },
        ),
      );

      const { events } = await eventStore.readStream(streamName);
      assertDeepEqual(
        [added],
        events.map(({ type, data }) => ({ type, data })),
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

      onTestFinished(() => pool.close());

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
    await using eventStore = getSQLiteEventStore({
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

  void it('leaves a pool it was given open when it is closed', async () => {
    const pool = sqlite3Pool({ fileName });
    onTestFinished(() => pool.close());

    await using store = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName,
      pool,
    });

    await store.close();

    const { rows } = await pool.execute.query<{ one: number }>(
      SQL`SELECT 1 AS one`,
    );
    assertDeepEqual([{ one: 1 }], rows);
  });

  void it('runs the close hook within the store close span when it is closed', async () => {
    let closeHookCalls = 0;

    await given((observability) =>
      getSQLiteEventStore({
        driver: sqlite3EventStoreDriver,
        fileName,
        observability,
        hooks: {
          onClose: () => {
            closeHookCalls++;
          },
        },
      }),
    )
      .when((store) => store.close())
      .then(({ spans }) => {
        assertEqual(1, closeHookCalls);
        spans
          .hasSingleSpanNamed('emmett.event_store.close')
          .hasChildNamed('emmett.event_store.hooks.on_close');
      });
  });

  void it('closes the store when it leaves an await using block', async () => {
    let closeHookCalls = 0;
    {
      await using _store = getSQLiteEventStore({
        driver: sqlite3EventStoreDriver,
        fileName,
        hooks: {
          onClose: () => {
            closeHookCalls++;
          },
        },
      });
    }

    assertEqual(1, closeHookCalls);
  });

  void it('closes the consumers it created before it closes its pool', async () => {
    const calls: string[] = [];
    await using store = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName,
      hooks: {
        onClose: () => {
          calls.push('store');
        },
      },
    });
    const consumer = store.consumer({
      hooks: {
        onClose: async () => {
          await store.streamExists(uuid());
          calls.push('consumer');
        },
      },
    });
    await consumer.init();

    await store.close();

    assertDeepEqual(['consumer', 'store'], calls);
  });

  void it('runs the init and close hooks given to a consumer it created', async () => {
    const calls: string[] = [];
    await using store = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName,
    });
    const consumer = store.consumer({
      hooks: {
        onInit: () => {
          calls.push('init');
          return Promise.resolve();
        },
        onClose: () => {
          calls.push('close');
          return Promise.resolve();
        },
      },
    });

    await consumer.init();
    await consumer.close();

    assertDeepEqual(['init', 'close'], calls);
  });

  void it('should create the sqlite connection in memory, and not close the connection', async () => {
    await using eventStore = getSQLiteEventStore({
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
    await using eventStore = getSQLiteEventStore({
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
    await using sameEventStore = getSQLiteEventStore({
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
    await using eventStore = getSQLiteEventStore({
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

    assertEqual(1, savedEvents.length);
  });

  void it('should pass the stream positions of the appended events to the onBeforeCommit hook', async () => {
    const streamPositions: bigint[] = [];
    await using eventStore = getSQLiteEventStore({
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

    assertDeepEqual([1n, 2n, 3n], streamPositions);
  });

  void it('should pass the stream positions of the appended events to inline projections', async () => {
    const streamPositions: bigint[] = [];
    await using eventStore = getSQLiteEventStore({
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

    assertDeepEqual([1n, 2n, 3n], streamPositions);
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
    await using eventStore = getSQLiteEventStore({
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
      [2, 1, 2],
      events.map((event) => event.schemaVersion),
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
    assertDeepEqual(beforeCommit, projected);
    assertDeepEqual(beforeCommit, hooked);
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
        spans.hasSingleSpanNamed('emmett.stream.append').hasAttributes({
          [EmmettAttributes.stream.operation]: 'append',
          [EmmettAttributes.stream.name]: shoppingCartId,
          [EmmettAttributes.stream.append.message.count]: 1,
          [EmmettAttributes.stream.version.after]: 1,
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
          {
            messageId: 'appended-message',
            correlationId: 'generated-correlation',
            // an unseeded causation roots itself on the correlation
            causationId: 'generated-correlation',
            traceId: 'append-trace',
            spanId: 'append-span',
          },
          { messageId, correlationId, causationId, traceId, spanId },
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
          {
            correlationId: 'seeded-correlation',
            causationId: 'triggering-message',
          },
          { correlationId, causationId },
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
        spans.hasSingleSpanNamed('emmett.stream.read').hasAttributes({
          [EmmettAttributes.stream.operation]: 'read',
          [EmmettAttributes.stream.name]: shoppingCartId,
          [EmmettAttributes.stream.read.message.count]: 1,
          [EmmettAttributes.stream.read.message.types]: ['ProductItemAdded'],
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
          .hasSingleSpanNamed('emmett.stream.append')
          .hasAttributes({
            [EmmettAttributes.scope.main]: true,
            [EmmettAttributes.stream.operation]: 'append',
            [EmmettAttributes.stream.name]: shoppingCartId,
            [EmmettAttributes.stream.append.message.count]: 1,
            [EmmettAttributes.stream.version.after]: 1,
          });

        appendSpan
          .hasChildNamed(
            'emmett.projection.handle sqlite_observability_projection',
          )
          .hasAttributes({
            [EmmettAttributes.scope.main]: undefined,
            [EmmettAttributes.stream.name]: shoppingCartId,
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
          .hasSingleSpanNamed('emmett.stream.aggregate')
          .hasAttributes({
            [EmmettAttributes.scope.main]: true,
            [EmmettAttributes.stream.operation]: 'aggregate',
            [EmmettAttributes.stream.name]: shoppingCartId,
            [EmmettAttributes.stream.version.after]: 1,
          });

        aggregateSpan.hasChildNamed('emmett.stream.read').hasAttributes({
          [EmmettAttributes.scope.main]: undefined,
          [EmmettAttributes.stream.operation]: 'read',
          [EmmettAttributes.stream.name]: shoppingCartId,
          [EmmettAttributes.stream.read.message.count]: 1,
          [EmmettAttributes.stream.read.message.types]: ['ProductItemAdded'],
        });
      });
  });

  void describe('create spans', () => {
    type ProductAdded = Event<'ProductItemAdded', { productId: string }>;
    type ProductRemoved = Event<'ProductItemRemoved', { productId: string }>;
    const A = EmmettAttributes;
    const M = MessagingAttributes;

    const givenCreateSpans = ObservabilitySpec.for({
      naming: {
        ...EmmettTelemetryNaming,
        externalNames: ['shop.message.kind'],
      },
    });

    afterEach(() => setupEmmettObservability(undefined));

    const storeWith = (
      observability: EmmettObservabilityConfig,
      databaseSchemaName?: string,
    ) =>
      getSQLiteEventStore({
        driver: sqlite3EventStoreDriver,
        schema: { autoMigration: 'CreateOrUpdate', databaseSchemaName },
        fileName,
        observability,
      });

    const appendTwo = (store: SQLiteEventStore, streamName: string) =>
      store.appendToStream<ProductAdded | ProductRemoved>(streamName, [
        { type: 'ProductItemAdded', data: { productId: 'p-1' } },
        { type: 'ProductItemRemoved', data: { productId: 'p-1' } },
      ]);

    const traceContextsOf = (events: ReadEvent<Event>[]) =>
      events.map(({ metadata: { traceId, spanId } }) => ({ traceId, spanId }));

    void it('records a PRODUCER create span for each appended message, with the messages table and the default partition', async () => {
      const streamName = `shopping_cart-${uuid()}`;
      const [first, second] = [uuid(), uuid()];

      await givenCreateSpans((observability) =>
        storeWith({
          ...observability,
          contextGenerator: testObservabilityContextGenerator({
            traceIds: 'unused-trace',
            spanIds: 'unused-span',
            messageIds: [first, second],
          }),
        }),
      )
        .when((store) =>
          store.appendToStream<ProductAdded | ProductRemoved>(
            streamName,
            [
              { type: 'ProductItemAdded', data: { productId: 'p-1' } },
              { type: 'ProductItemRemoved', data: { productId: 'p-1' } },
            ],
            {
              observability: {
                context: { correlationId: 'corr-1', causationId: 'cmd-1' },
              },
            },
          ),
        )
        .then(({ spans }) => {
          for (const [type, messageId] of [
            ['ProductItemAdded', first],
            ['ProductItemRemoved', second],
          ] as const)
            spans
              .hasSingleSpanNamed(`emmett.stream.message.append ${type}`)
              .hasParentSpanNamed('emmett.stream.append')
              .hasKind('producer')
              .hasAttributes({
                [A.message.id]: messageId,
                [A.message.type]: type,
                [A.stream.name]: streamName,
                [A.message.correlationId]: 'corr-1',
                [A.message.causationId]: 'cmd-1',
                [M.system.name]: 'emmett',
                [M.operation.name]: 'append',
                [M.operation.type]: 'create',
                [M.message.id]: messageId,
                [M.destination.name]: 'emt_messages',
                [M.destination.partition.id]: 'emt:default',
              })
              .hasNoAttributeStartingWith('emmett.message.data.');
        });
    });

    void it('stores the trace and span id of its own create span in each message', async () => {
      const streamName = `shopping_cart-${uuid()}`;

      await givenCreateSpans((observability) => storeWith(observability))
        .when(async (store, { tracer }) => {
          await appendTwo(store, streamName);
          const { events } = await store.readStream(streamName);
          return { events, spans: tracer.spans };
        })
        .then(({ result: { events, spans } }) => {
          const createSpanOf = (type: string) =>
            spans.find(
              (span) => span.name === `emmett.stream.message.append ${type}`,
            )!.ownContext;
          assertDeepEqual(
            [
              createSpanOf('ProductItemAdded'),
              createSpanOf('ProductItemRemoved'),
            ],
            traceContextsOf(events),
          );
        });
    });

    void it('keeps the trace context a message already holds and records no create span for it', async () => {
      const streamName = `shopping_cart-${uuid()}`;

      await givenCreateSpans((observability) => storeWith(observability))
        .when(async (store) => {
          await store.appendToStream<
            Event<
              'ProductItemAdded',
              { productId: string },
              { traceId: string; spanId: string }
            >
          >(streamName, [
            {
              type: 'ProductItemAdded',
              data: { productId: 'p-1' },
              metadata: { traceId: 'user-trace', spanId: 'user-span' },
            },
          ]);
          return store.readStream(streamName);
        })
        .then(({ spans, result: { events } }) => {
          spans
            .haveSpansNamed('emmett.stream.message.append ProductItemAdded')
            .hasCount(0);
          assertDeepEqual(
            [{ traceId: 'user-trace', spanId: 'user-span' }],
            traceContextsOf(events),
          );
        });
    });

    void it("records no create spans and stores the append span's ids when the store setup turns them off, whatever the instrumentation says", async () => {
      const streamName = `shopping_cart-${uuid()}`;

      await givenCreateSpans((observability) => {
        setupEmmettObservability({ spanPerAppendedMessage: true });
        return storeWith({ ...observability, spanPerAppendedMessage: false });
      })
        .when(async (store, { tracer }) => {
          await appendTwo(store, streamName);
          const { events } = await store.readStream(streamName);
          return { events, spans: tracer.spans };
        })
        .then(({ spans, result }) => {
          for (const type of ['ProductItemAdded', 'ProductItemRemoved'])
            spans
              .haveSpansNamed(`emmett.stream.message.append ${type}`)
              .hasCount(0);
          const append = result.spans.find(
            (span) => span.name === 'emmett.stream.append',
          )!.ownContext;
          assertDeepEqual([append, append], traceContextsOf(result.events));
        });
    });

    void it("puts the message fields and the messageAttributes output on its create span from the store's setup, with the instrumentation's off", async () => {
      const streamName = `shopping_cart-${uuid()}`;

      await givenCreateSpans((observability) => {
        setupEmmettObservability({ includeMessagePayloads: false });
        return storeWith({
          ...observability,
          includeMessagePayloads: true,
          messageAttributes: (message) => ({
            'shop.message.kind': message.type,
          }),
        });
      })
        .when((store) =>
          store.appendToStream<ProductAdded>(streamName, [
            { type: 'ProductItemAdded', data: { productId: 'p-1' } },
          ]),
        )
        .then(({ spans }) => {
          spans
            .hasSingleSpanNamed('emmett.stream.message.append ProductItemAdded')
            .hasAttributes({
              'emmett.message.data.productId': 'p-1',
              'shop.message.kind': 'ProductItemAdded',
            });
        });
    });

    void it('puts the stored form of a downcast message on its create span', async () => {
      const streamName = `shopping_cart-${uuid()}`;

      await givenCreateSpans((observability) =>
        storeWith({ ...observability, includeMessagePayloads: true }),
      )
        .when((store) =>
          store.appendToStream<ProductAdded>(
            streamName,
            [{ type: 'ProductItemAdded', data: { productId: 'p-1' } }],
            {
              schema: {
                versioning: {
                  downcast: (event: ProductAdded) => ({
                    ...event,
                    data: { productId: `stored-${event.data.productId}` },
                  }),
                },
              },
            },
          ),
        )
        .then(({ spans }) =>
          spans
            .hasSingleSpanNamed('emmett.stream.message.append ProductItemAdded')
            .hasAttributes({ 'emmett.message.data.productId': 'stored-p-1' }),
        );
    });

    void it('runs an in-place downcast once per appended message and keeps a timestamp it sets', async () => {
      const streamName = `shopping_cart-${uuid()}`;
      const downcastTimestamp = new Date('2026-12-01T08:00:00Z');
      let calls = 0;

      await givenCreateSpans((observability) =>
        getSQLiteEventStore({
          driver: sqlite3EventStoreDriver,
          schema: { autoMigration: 'CreateOrUpdate' },
          fileName,
          clock: { now: () => new Date('2026-12-09T10:00:00Z').getTime() },
          observability: { ...observability, includeMessagePayloads: true },
        }),
      )
        .when(async (store) => {
          await store.appendToStream<ProductAdded>(
            streamName,
            [{ type: 'ProductItemAdded', data: { productId: 'p-1' } }],
            {
              schema: {
                versioning: {
                  downcast: (event: ProductAdded) => {
                    calls += 1;
                    event.data.productId = `stored-${event.data.productId}`;
                    return {
                      ...event,
                      metadata: { timestamp: downcastTimestamp },
                    };
                  },
                },
              },
            },
          );
          return store.readStream<ProductAdded>(streamName);
        })
        .then(({ spans, result: { events } }) => {
          assertEqual(1, calls);
          assertDeepEqual(
            [{ productId: 'stored-p-1', timestamp: downcastTimestamp }],
            events.map((event) => ({
              productId: event.data.productId,
              timestamp: event.metadata.timestamp,
            })),
          );
          spans
            .hasSingleSpanNamed('emmett.stream.message.append ProductItemAdded')
            .hasAttributes({ 'emmett.message.data.productId': 'stored-p-1' });
        });
    });

    void it('records the schema-prefixed messages table on the create spans of a store with a schema', async () => {
      const streamName = `shopping_cart-${uuid()}`;

      await givenCreateSpans((observability) =>
        storeWith(observability, 'events'),
      )
        .when((store) =>
          store.appendToStream<ProductAdded>(streamName, [
            { type: 'ProductItemAdded', data: { productId: 'p-1' } },
          ]),
        )
        .then(({ spans }) =>
          spans
            .hasSingleSpanNamed('emmett.stream.message.append ProductItemAdded')
            .hasAttributes({
              [M.destination.name]: 'events.emt_messages',
              [M.destination.partition.id]: 'emt:default',
            }),
        );
    });
  });

  void describe('timestamp', () => {
    const appendedAt = new Date('2026-12-09T10:00:00Z');
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    const storeAt = (time: Date) =>
      getSQLiteEventStore({
        driver: sqlite3EventStoreDriver,
        schema: { autoMigration: 'CreateOrUpdate' },
        fileName,
        clock: { now: () => time.getTime() },
      });

    const storedRows = async (streamName: string) => {
      const pool = sqlite3Pool({ fileName });
      onTestFinished(() => pool.close());

      return (
        await pool.execute.query<{
          created: string;
          message_metadata: string;
        }>(
          SQL`SELECT created, message_metadata FROM emt_messages WHERE stream_id = ${streamName} ORDER BY stream_position`,
        )
      ).rows.map(({ created, message_metadata }) => ({
        created,
        hasMetadataTimestamp:
          'timestamp' in (JSON.parse(message_metadata) as object),
      }));
    };

    const storeRow = async (
      streamName: string,
      metadata: Record<string, unknown>,
      created: string,
    ) => {
      const pool = sqlite3Pool({ fileName });
      onTestFinished(() => pool.close());

      await pool.execute.command(
        SQL`INSERT INTO emt_messages (stream_id, stream_position, partition, message_kind, message_data, message_metadata, message_schema_version, message_type, message_id, is_archived, created)
              VALUES (${streamName}, 1, 'emt:default', 'E', ${JSON.stringify({ productItem })}, ${JSON.stringify(metadata)}, 1, 'ProductItemAdded', ${uuid()}, false, ${created})`,
      );
    };

    const appendAndRead = async (
      metadata: Record<string, unknown> | undefined,
    ) => {
      await using store = storeAt(appendedAt);
      const streamName = `shopping_cart-${uuid()}`;

      await store.appendToStream(streamName, [
        {
          type: 'ProductItemAdded',
          data: { productItem },
          ...(metadata ? { metadata } : {}),
        },
      ]);
      const { events } = await store.readStream(streamName);
      const { messages } = await readAllMessages();
      return {
        rows: await storedRows(streamName),
        timestamps: events.map((event) => event.metadata.timestamp),
        batchTimestamps: messages
          .filter((message) => message.metadata.streamName === streamName)
          .map((message) => message.metadata.timestamp),
      };
    };

    const readAllMessages = async () => {
      const pool = sqlite3Pool({ fileName });
      onTestFinished(() => pool.close());

      return await readMessagesBatch(pool.execute, {
        from: 0n,
        batchSize: 100,
        serializer: JSONSerializer.from({}),
      });
    };

    void it('stores the store clock time as the created time and reads it back as the timestamp', async () => {
      const result = await appendAndRead(undefined);

      assertDeepEqual(
        {
          rows: [
            { created: '2026-12-09 10:00:00.000', hasMetadataTimestamp: false },
          ],
          timestamps: [appendedAt],
          batchTimestamps: [appendedAt],
        },
        result,
      );
    });

    void it('stores the timestamp passed in the message metadata as the created time', async () => {
      const passedIn = new Date('2026-12-01T08:00:00Z');

      const result = await appendAndRead({ timestamp: passedIn });

      assertDeepEqual(
        {
          rows: [
            { created: '2026-12-01 08:00:00.000', hasMetadataTimestamp: false },
          ],
          timestamps: [passedIn],
          batchTimestamps: [passedIn],
        },
        result,
      );
    });

    void it('stores an ISO 8601 string timestamp passed in the message metadata as the created time', async () => {
      const result = await appendAndRead({
        timestamp: '2026-12-01T08:00:00.000Z',
      });

      assertDeepEqual(
        {
          rows: [
            { created: '2026-12-01 08:00:00.000', hasMetadataTimestamp: false },
          ],
          timestamps: [new Date('2026-12-01T08:00:00Z')],
          batchTimestamps: [new Date('2026-12-01T08:00:00Z')],
        },
        result,
      );
    });

    void it('stores the store clock time when the timestamp passed in the message metadata is not a date', async () => {
      const result = await appendAndRead({ timestamp: 'not a date' });

      assertDeepEqual(
        {
          rows: [
            { created: '2026-12-09 10:00:00.000', hasMetadataTimestamp: false },
          ],
          timestamps: [appendedAt],
          batchTimestamps: [appendedAt],
        },
        result,
      );
    });

    void it('reads the timestamp a stored row keeps in its metadata before its created time', async () => {
      await using store = storeAt(appendedAt);
      const streamName = `shopping_cart-${uuid()}`;

      await store.schema.migrate();
      await storeRow(
        streamName,
        { timestamp: '2026-12-01T08:00:00.000Z' },
        '2026-12-05 09:00:00',
      );

      const { events } = await store.readStream(streamName);
      const { messages } = await readAllMessages();

      assertDeepEqual(
        [new Date('2026-12-01T08:00:00Z')],
        events.map((event) => event.metadata.timestamp),
      );
      assertDeepEqual(
        [new Date('2026-12-01T08:00:00Z')],
        messages
          .filter((message) => message.metadata.streamName === streamName)
          .map((message) => message.metadata.timestamp),
      );
    });

    void it('reads the created time of a row the database timestamped as UTC', async () => {
      await using store = storeAt(appendedAt);
      const streamName = `shopping_cart-${uuid()}`;

      await store.schema.migrate();
      await storeRow(streamName, {}, '2026-12-05 09:00:00');

      const { events } = await store.readStream(streamName);

      assertDeepEqual(
        [new Date('2026-12-05T09:00:00Z')],
        events.map((event) => event.metadata.timestamp),
      );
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

    onTestFinished(async () => {
      await eventStore.close();
      deleteSQLiteDatabaseFiles(fileName);
    });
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

    assertEqual(1n, appendResult.nextExpectedStreamVersion);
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

    onTestFinished(() => pool.close());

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
    await using eventStore = getSQLiteEventStore({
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

    assertEqual(2n, currentStreamVersion);
    assertDeepEqual(new Date(openedAtString), state.openedAt);
    assertEqual(BigInt(loyaltyPointsString), state.loyaltyPoints);
    assertEqual(productItem.price * productItem.quantity, state.totalAmount);
  });
});
