import { EmmettTelemetryNaming, Scheduler } from '@event-driven-io/emmett';
import { EmmettAttributes, MessagingAttributes } from '@event-driven-io/emmett';
import { ObservabilitySpec, spanDefinition } from '@event-driven-io/almanac';
import type { D1Database } from '@cloudflare/workers-types';
import type { ExpectedVersionConflictError } from '@event-driven-io/emmett';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertIsNotNull,
  assertThrowsAsync,
  assertTrue,
  projections,
  type ProjectionHandlerContext,
  type ReadEvent,
  type Event,
} from '@event-driven-io/emmett';
import { Miniflare } from 'miniflare';
import { v4 as uuid } from 'uuid';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  it,
  onTestFinished,
} from 'vitest';
import {
  d1Pool,
  sqliteTableName,
  tableExists,
} from '@event-driven-io/dumbo/cloudflare';
import { d1EventStoreDriver, type D1EventStoreDriver } from '..';
import type {
  DiscountApplied,
  PricedProductItem,
  ProductItemAdded,
  ShoppingCartEvent,
} from '../../../testing/shoppingCart.domain';
import { sqliteProjection } from '../../../eventStore/projections';
import { readProcessorCheckpoint } from '../../../eventStore/schema';
import {
  getSQLiteEventStore,
  type SQLiteEventStore,
  type SQLiteEventStoreOptions,
} from '../../../eventStore/SQLiteEventStore';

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
        driver: d1EventStoreDriver,
        database,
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

  it('records a PRODUCER create span with the messages table for each appended message and stores its ids and the store clock time in the message', async () => {
    const streamName = `shopping_cart-${uuid()}`;
    const appendedAt = new Date('2026-12-09T10:00:00Z');

    await ObservabilitySpec.for({ naming })((observability) =>
      getSQLiteEventStore({
        driver: d1EventStoreDriver,
        database,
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

  let mf: Miniflare;
  let database: D1Database;
  let eventStore: SQLiteEventStore;
  let config: SQLiteEventStoreOptions<D1EventStoreDriver>;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } }',
      d1Databases: { DB: 'test-db-id' },
    });
    database = await mf.getD1Database('DB');
    config = {
      driver: d1EventStoreDriver,
      schema: {
        autoMigration: 'None',
      },
      database,
    };
  });

  afterAll(async () => {
    await mf.dispose();
  });

  void describe('With manual Schema Creation', () => {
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
      driver: d1EventStoreDriver,
      schema: {
        autoMigration: 'CreateOrUpdate',
      },
      database,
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
      driver: d1EventStoreDriver,
      database,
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
      driver: d1EventStoreDriver,
      schema: {
        autoMigration: 'CreateOrUpdate',
      },
      database,
    });

    const stream = await sameEventStore.readStream(shoppingCartId);

    assertIsNotNull(stream.events);
    assertEqual(1, stream.events.length);
  });

  void it('should allow events to be processed in the onBeforeCommit hook', async () => {
    const savedEvents = [];
    await using eventStore = getSQLiteEventStore({
      driver: d1EventStoreDriver,
      schema: {
        autoMigration: 'CreateOrUpdate',
      },
      database,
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
      driver: d1EventStoreDriver,
      schema: {
        autoMigration: 'CreateOrUpdate',
      },
      database,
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
      driver: d1EventStoreDriver,
      schema: {
        autoMigration: 'CreateOrUpdate',
      },
      database,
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
});

void describe('SQLiteEventStore with a database schema configured by the user', () => {
  let mf: Miniflare;
  let database: D1Database;
  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } }',
      d1Databases: { DB: 'test-db-id' },
    });
    database = await mf.getD1Database('DB');
  });

  afterAll(async () => {
    await mf.dispose();
  });

  void it('should append and read events from the configured schema', async () => {
    await using eventStore = getSQLiteEventStore({
      driver: d1EventStoreDriver,
      schema: {
        autoMigration: 'CreateOrUpdate',
        databaseSchemaName: 'events',
      },
      database,
    });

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
    await using eventStore = getSQLiteEventStore({
      driver: d1EventStoreDriver,
      schema: {
        autoMigration: 'CreateOrUpdate',
        databaseSchemaName: 'events',
      },
      database,
    });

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

    const pool = d1Pool({ database });

    onTestFinished(() => pool.close());

    const { lastProcessedCheckpoint } = await readProcessorCheckpoint(
      pool.execute,
      { processorId, databaseSchemaName: 'events' },
    );

    assertIsNotNull(lastProcessedCheckpoint);
    assertFalse(await tableExists(pool.execute, 'emt_processors'));
  });

  void it('should keep the default schema tables uncreated', async () => {
    await using eventStore = getSQLiteEventStore({
      driver: d1EventStoreDriver,
      schema: {
        autoMigration: 'CreateOrUpdate',
        databaseSchemaName: 'events',
      },
      database,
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

    const pool = d1Pool({ database });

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

void describe('SQLiteEventStore upcasting', () => {
  let mf: Miniflare;
  let database: D1Database;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } }',
      d1Databases: { DB: 'test-db-id' },
    });
    database = await mf.getD1Database('DB');
  });

  afterAll(async () => {
    await mf.dispose();
  });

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
      driver: d1EventStoreDriver,
      schema: { autoMigration: 'CreateOrUpdate' },
      database,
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
