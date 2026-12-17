import { EmmettTelemetryNaming, Scheduler } from '@event-driven-io/emmett';
import type { DurableObjectStorage } from '@cloudflare/workers-types';
import {
  cloudflareDurableObjectSQLitePool,
  sqliteTableName,
  tableExists,
} from '@event-driven-io/dumbo/cloudflare';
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
  MessagingAttributes,
  projections,
  type ProjectionHandlerContext,
  type ReadEvent,
  type Event,
} from '@event-driven-io/emmett';
import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { v4 as uuid } from 'uuid';
import { aroundEach, describe, it, onTestFinished } from 'vitest';
import {
  durableObjectEventStoreDriver,
  type DurableObjectEventStoreDriver,
} from '..';
import type {
  DiscountApplied,
  PricedProductItem,
  ProductItemAdded,
  ShoppingCartEvent,
} from '../../../testing/shoppingCart.domain';
import { readProcessorCheckpoint } from '../../../eventStore/schema';
import {
  getSQLiteEventStore,
  type SQLiteEventStore,
  type SQLiteEventStoreOptions,
} from '../../../eventStore/SQLiteEventStore';
import { sqliteProjection } from '../../../eventStore/projections';

const naming = {
  ...EmmettTelemetryNaming,
  externalNames: ['app.update'],
};

const withDurableObjectStorage = async (
  runTest: (storage: DurableObjectStorage) => Promise<void>,
): Promise<void> => {
  const stub = env.TEST_OBJECT.get(env.TEST_OBJECT.newUniqueId());

  await runInDurableObject(stub, (_instance, state) => runTest(state.storage));
};

void describe('SQLiteEventStore', () => {
  it('creates individual projection scopes and preserves matching-only event delivery', async () => {
    // Given
    const handled: string[][] = [];
    await ObservabilitySpec.for({ naming })((config) =>
      getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        storage,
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
  let storage: DurableObjectStorage;
  let eventStore: SQLiteEventStore;

  aroundEach((runTest) =>
    withDurableObjectStorage(async (durableObjectStorage) => {
      storage = durableObjectStorage;
      await runTest();
    }),
  );

  void describe('With manual Schema Creation', () => {
    aroundEach(async (runTest) => {
      const config: SQLiteEventStoreOptions<DurableObjectEventStoreDriver> = {
        driver: durableObjectEventStoreDriver,
        schema: {
          autoMigration: 'None',
        },
        storage,
      };
      eventStore = getSQLiteEventStore(config);

      try {
        await eventStore.schema.migrate();
        await runTest();
      } finally {
        await eventStore.close();
      }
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
      driver: durableObjectEventStoreDriver,
      schema: {
        autoMigration: 'CreateOrUpdate',
      },
      storage,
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
      driver: durableObjectEventStoreDriver,
      storage,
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
      driver: durableObjectEventStoreDriver,
      schema: {
        autoMigration: 'CreateOrUpdate',
      },
      storage,
    });

    const stream = await sameEventStore.readStream(shoppingCartId);

    assertIsNotNull(stream.events);
    assertEqual(1, stream.events.length);
  });

  void it('should allow events to be processed in the onBeforeCommit hook', async () => {
    const savedEvents = [];
    await using eventStore = getSQLiteEventStore({
      driver: durableObjectEventStoreDriver,
      schema: {
        autoMigration: 'CreateOrUpdate',
      },
      storage,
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
      driver: durableObjectEventStoreDriver,
      schema: {
        autoMigration: 'CreateOrUpdate',
      },
      storage,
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
      driver: durableObjectEventStoreDriver,
      schema: {
        autoMigration: 'CreateOrUpdate',
      },
      storage,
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

  void it('should record observability while appending', async () => {
    const shoppingCartId = `shopping_cart-${uuid()}`;
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    await given((observability) =>
      getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        schema: {
          autoMigration: 'CreateOrUpdate',
        },
        storage,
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

  void it('records a PRODUCER create span with the messages table for each appended message and stores its ids and the store clock time in the message', async () => {
    const streamName = `shopping_cart-${uuid()}`;
    const appendedAt = new Date('2026-12-09T10:00:00Z');

    await given((observability) =>
      getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        schema: {
          autoMigration: 'CreateOrUpdate',
        },
        storage,
        observability,
        clock: { now: () => appendedAt.getTime() },
      }),
    )
      .when(async (store, { tracer }) => {
        await store.appendToStream<Event>(streamName, [
          { type: 'ItemAdded', data: {} },
          { type: 'CartOpened', data: {} },
        ]);
        const { events } = await store.readStream(streamName);
        return { events, spans: tracer.spans };
      })
      .then(({ spans, result }) => {
        for (const type of ['ItemAdded', 'CartOpened'])
          spans
            .hasSingleSpanNamed(`emmett.stream.message.append ${type}`)
            .hasParentSpanNamed('emmett.stream.append')
            .hasKind('producer')
            .hasAttributes({
              [MessagingAttributes.destination.name]: 'emt_messages',
              [MessagingAttributes.destination.partition.id]: 'emt:default',
            });
        const createSpanOf = (type: string) =>
          result.spans.find(
            (span) => span.name === `emmett.stream.message.append ${type}`,
          )!.ownContext;
        assertDeepEqual(
          [
            { ...createSpanOf('ItemAdded'), timestamp: appendedAt },
            { ...createSpanOf('CartOpened'), timestamp: appendedAt },
          ],
          result.events.map(({ metadata: { traceId, spanId, timestamp } }) => ({
            traceId,
            spanId,
            timestamp,
          })),
        );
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
          driver: durableObjectEventStoreDriver,
          schema: {
            autoMigration: 'CreateOrUpdate',
          },
          storage,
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
        driver: durableObjectEventStoreDriver,
        schema: {
          autoMigration: 'CreateOrUpdate',
        },
        storage,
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
        driver: durableObjectEventStoreDriver,
        schema: {
          autoMigration: 'CreateOrUpdate',
        },
        storage,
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
        driver: durableObjectEventStoreDriver,
        schema: {
          autoMigration: 'CreateOrUpdate',
        },
        storage,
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
        driver: durableObjectEventStoreDriver,
        schema: {
          autoMigration: 'CreateOrUpdate',
        },
        storage,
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
  let storage: DurableObjectStorage;
  let eventStore: SQLiteEventStore;

  aroundEach((runTest) =>
    withDurableObjectStorage(async (durableObjectStorage) => {
      storage = durableObjectStorage;
      eventStore = getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        schema: {
          autoMigration: 'CreateOrUpdate',
          databaseSchemaName: 'events',
        },
        storage,
      });

      try {
        await runTest();
      } finally {
        await eventStore.close();
      }
    }),
  );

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

  void it('should keep processor checkpoints in the configured schema', async () => {
    const scheduler = Scheduler.fixed();
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };
    const shoppingCartId = `shopping_cart-${uuid()}`;
    const processorId = `processor:${uuid()}`;

    await eventStore.appendToStream<ShoppingCartEvent>(shoppingCartId, [
      { type: 'ProductItemAdded', data: { productItem } },
    ]);

    await using consumer = eventStore.consumer<ShoppingCartEvent>({
      scheduler,
      stopWhen: { noMessagesLeft: true },
    });
    consumer.reactor({
      processorId,
      canHandle: ['ProductItemAdded'],
      eachMessage: () => {},
    });

    await scheduler.advanceUntil(consumer.start());

    const pool = cloudflareDurableObjectSQLitePool({ storage });

    onTestFinished(() => pool.close());

    const { lastProcessedCheckpoint } = await readProcessorCheckpoint(
      pool.execute,
      { processorId, databaseSchemaName: 'events' },
    );

    assertIsNotNull(lastProcessedCheckpoint);
    assertFalse(await tableExists(pool.execute, 'emt_processors'));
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

    const pool = cloudflareDurableObjectSQLitePool({ storage });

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

  let storage: DurableObjectStorage;

  aroundEach((runTest) =>
    withDurableObjectStorage(async (durableObjectStorage) => {
      storage = durableObjectStorage;
      await runTest();
    }),
  );

  void it('should upcast ISO string to Date and string to BigInt when aggregating', async () => {
    await using eventStore = getSQLiteEventStore({
      driver: durableObjectEventStoreDriver,
      schema: { autoMigration: 'CreateOrUpdate' },
      storage,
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
