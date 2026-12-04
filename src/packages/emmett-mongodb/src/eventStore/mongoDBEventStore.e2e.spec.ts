import {
  MessagingAttributes,
  ObservabilitySpec,
  testObservabilityContextGenerator,
  type MessageIdGenerationContext,
} from '@event-driven-io/almanac';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertIsNotNull,
  assertTrue,
  EmmettAttributes,
  EventStoreBehaviours,
  MessagingSystemName,
  projections,
  STREAM_DOES_NOT_EXIST,
  WrapEventStore,
  type ProjectionHandlerContext,
  type ReadEvent,
  type Event,
} from '@event-driven-io/emmett';
import { MongoClient, type Collection } from 'mongodb';
import { v4 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, it } from 'vitest';
import type { PricedProductItem, ShoppingCartEvent } from '../testing';
import {
  sharedMongoDBDatabase,
  type SharedMongoDBDatabase,
} from '../testing/sharedMongoDBDatabase';
import {
  getMongoDBEventStore,
  toStreamCollectionName,
  toStreamName,
  type EventStream,
  type MongoDBEventStore,
} from './';

void describe('MongoDBEventStore', () => {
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
    const streamName = `account-${uuid()}`;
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
    const store = getMongoDBEventStore({ client, observability });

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
  });

  it('creates individual projection scopes and preserves whole-batch event delivery', async () => {
    // Given
    const handled: string[][] = [];
    await ObservabilitySpec.for()((config) =>
      getMongoDBEventStore({
        client,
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
        assertDeepEqual(handled, [
          ['ItemAdded', 'CartOpened'],
          ['ItemAdded', 'CartOpened'],
        ]);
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
  let database: SharedMongoDBDatabase;
  let eventStore: MongoDBEventStore;
  let client: MongoClient;
  let collection: Collection<EventStream>;

  beforeAll(async () => {
    database = sharedMongoDBDatabase();
    client = new MongoClient(database.connectionString, {
      directConnection: true,
    });

    await client.connect();
    const db = client.db();
    collection = db.collection<EventStream>(
      toStreamCollectionName('shopping_cart'),
    );

    eventStore = getMongoDBEventStore({
      client,
    });
    return eventStore;
  });

  afterAll(async () => {
    try {
      await client.close();
      await database.close();
    } catch (error) {
      console.log(error);
    }
  });

  void it('should create a new stream with metadata with appendToStream', async () => {
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };
    const shoppingCartId = uuid();
    const streamType = 'shopping_cart';
    const streamName = toStreamName(streamType, shoppingCartId);

    await eventStore.appendToStream<ShoppingCartEvent>(
      streamName,
      [{ type: 'ProductItemAdded', data: { productItem } }],
      { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
    );

    const stream = await collection.findOne(
      { streamName },
      { useBigInt64: true },
    );
    assertIsNotNull(stream);
    assertEqual(1n, stream.metadata.streamPosition);
    assertEqual(shoppingCartId, stream.metadata.streamId);
    assertEqual(streamType, stream.metadata.streamType);
    assertTrue(stream.metadata.createdAt instanceof Date);
    assertTrue(stream.metadata.updatedAt instanceof Date);
  });

  void it('should return createdNewStream true when appendToStream creates the stream', async () => {
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };
    const streamName = toStreamName('shopping_cart', uuid());

    const result = await eventStore.appendToStream<ShoppingCartEvent>(
      streamName,
      [{ type: 'ProductItemAdded', data: { productItem } }],
    );

    assertTrue(result.createdNewStream);
  });

  void it('should return createdNewStream false when appendToStream appends to an existing stream', async () => {
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };
    const streamName = toStreamName('shopping_cart', uuid());

    await eventStore.appendToStream<ShoppingCartEvent>(streamName, [
      { type: 'ProductItemAdded', data: { productItem } },
    ]);

    const result = await eventStore.appendToStream<ShoppingCartEvent>(
      streamName,
      [{ type: 'ProductItemAdded', data: { productItem } }],
    );

    assertFalse(result.createdNewStream);
  });

  void it('should append events correctly using appendEvent function', async () => {
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };
    const discount = 10;
    const shoppingCartId = uuid();
    const streamType = 'shopping_cart';
    const streamName = toStreamName(streamType, shoppingCartId);

    await eventStore.appendToStream<ShoppingCartEvent>(
      streamName,
      [
        { type: 'ProductItemAdded', data: { productItem } },
        { type: 'ProductItemAdded', data: { productItem } },
        {
          type: 'DiscountApplied',
          data: { percent: discount, couponId: uuid() },
        },
      ],
      { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
    );

    const stream = await collection.findOne(
      { streamName },
      { useBigInt64: true },
    );
    assertIsNotNull(stream);
    assertEqual(3n, stream.metadata.streamPosition);
  });

  void it('should record observability while appending', async () => {
    const streamType = 'shopping_cart';
    const shoppingCartId = uuid();
    const streamName = toStreamName(streamType, shoppingCartId);
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    await given((observability) =>
      getMongoDBEventStore({
        client,
        observability,
      }),
    )
      .when((eventStore) =>
        eventStore.appendToStream<ShoppingCartEvent>(
          streamName,
          [{ type: 'ProductItemAdded', data: { productItem } }],
          { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
        ),
      )
      .then(({ spans }) => {
        spans.hasSingleSpanNamed('eventStore.appendToStream').hasAttributes({
          [EmmettAttributes.eventStore.operation]: 'appendToStream',
          [EmmettAttributes.stream.name]: streamName,
          [EmmettAttributes.eventStore.append.batchSize]: 1,
          [EmmettAttributes.eventStore.append.status]: 'success',
          [EmmettAttributes.stream.versionAfter]: 1,
          [M.operation.type]: 'send',
          [M.batch.messageCount]: 1,
          [M.destination.name]: streamName,
          [M.system]: MessagingSystemName,
        });
      });
  });

  void it('roots the persisted causationId on the correlationId when unset', async () => {
    const streamType = 'shopping_cart';
    const shoppingCartId = uuid();
    const streamName = toStreamName(streamType, shoppingCartId);
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    await given(
      async (observability) => {
        const eventStore = getMongoDBEventStore({
          client,
          observability,
        });
        await eventStore.appendToStream<ShoppingCartEvent>(
          streamName,
          [{ type: 'ProductItemAdded', data: { productItem } }],
          { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
        );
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
      .when((eventStore) =>
        eventStore.readStream<ShoppingCartEvent>(streamName),
      )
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
    const streamType = 'shopping_cart';
    const shoppingCartId = uuid();
    const streamName = toStreamName(streamType, shoppingCartId);
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    await given(async (observability) => {
      const eventStore = getMongoDBEventStore({
        client,
        observability,
      });
      await eventStore.appendToStream<ShoppingCartEvent>(
        streamName,
        [{ type: 'ProductItemAdded', data: { productItem } }],
        {
          expectedStreamVersion: STREAM_DOES_NOT_EXIST,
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
      .when((eventStore) =>
        eventStore.readStream<ShoppingCartEvent>(streamName),
      )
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
    const streamType = 'shopping_cart';
    const shoppingCartId = uuid();
    const streamName = toStreamName(streamType, shoppingCartId);
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    await given(async (observability) => {
      const eventStore = getMongoDBEventStore({
        client,
        observability,
      });
      await eventStore.appendToStream<ShoppingCartEvent>(
        streamName,
        [{ type: 'ProductItemAdded', data: { productItem } }],
        { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
      );
      return eventStore;
    })
      .when((eventStore) =>
        eventStore.readStream<ShoppingCartEvent>(streamName),
      )
      .then(({ spans }) => {
        spans.hasSingleSpanNamed('eventStore.readStream').hasAttributes({
          [EmmettAttributes.eventStore.operation]: 'readStream',
          [EmmettAttributes.stream.name]: streamName,
          [EmmettAttributes.eventStore.read.status]: 'success',
          [EmmettAttributes.eventStore.read.eventCount]: 1,
          [EmmettAttributes.eventStore.read.eventTypes]: ['ProductItemAdded'],
          [M.operation.type]: 'receive',
          [M.destination.name]: streamName,
          [M.system]: MessagingSystemName,
        });
      });
  });

  void it('should record observability while handling inline projections', async () => {
    const projectionName = `mongo_observability_projection_${uuid()}`;
    const streamType = 'shopping_cart';
    const shoppingCartId = uuid();
    const streamName = toStreamName(streamType, shoppingCartId);
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    await given((observability) =>
      getMongoDBEventStore({
        client,
        observability,
        projections: projections.inline([
          {
            name: projectionName,
            canHandle: ['ProductItemAdded'],
            handle: () => undefined,
          },
        ]),
      }),
    )
      .when((eventStore) =>
        eventStore.appendToStream<ShoppingCartEvent>(
          streamName,
          [{ type: 'ProductItemAdded', data: { productItem } }],
          { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
        ),
      )
      .then(({ spans }) => {
        const appendSpan = spans
          .hasSingleSpanNamed('eventStore.appendToStream')
          .hasAttributes({
            [EmmettAttributes.scope.main]: true,
            [EmmettAttributes.eventStore.operation]: 'appendToStream',
            [EmmettAttributes.stream.name]: streamName,
            [EmmettAttributes.eventStore.append.batchSize]: 1,
            [EmmettAttributes.eventStore.append.status]: 'success',
            [EmmettAttributes.stream.versionAfter]: 1,
            [M.operation.type]: 'send',
            [M.batch.messageCount]: 1,
            [M.destination.name]: streamName,
            [M.system]: MessagingSystemName,
          });

        appendSpan.hasChildNamed('eventStore.inlineProjection').hasAttributes({
          [EmmettAttributes.scope.main]: undefined,
          [EmmettAttributes.eventStore.operation]: 'inlineProjection',
          [EmmettAttributes.stream.name]: streamName,
          [M.operation.type]: 'process',
          [M.destination.name]: streamName,
          [M.system]: MessagingSystemName,
        });
      });
  });

  void it('should record observability while aggregating stream', async () => {
    const streamType = 'shopping_cart';
    const shoppingCartId = uuid();
    const streamName = toStreamName(streamType, shoppingCartId);
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    await given(async (observability) => {
      const eventStore = getMongoDBEventStore({
        client,
        observability,
      });
      await eventStore.appendToStream<ShoppingCartEvent>(
        streamName,
        [{ type: 'ProductItemAdded', data: { productItem } }],
        { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
      );
      return eventStore;
    })
      .when((eventStore) =>
        eventStore.aggregateStream<
          { productItemsCount: number },
          ShoppingCartEvent
        >(streamName, {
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
            [EmmettAttributes.stream.name]: streamName,
            [M.operation.type]: 'process',
            [M.destination.name]: streamName,
            [M.system]: MessagingSystemName,
            [EmmettAttributes.eventStore.aggregate.status]: 'success',
            [EmmettAttributes.stream.versionAfter]: 1,
          });

        aggregateSpan.hasChildNamed('eventStore.readStream').hasAttributes({
          [EmmettAttributes.scope.main]: undefined,
          [EmmettAttributes.eventStore.operation]: 'readStream',
          [EmmettAttributes.stream.name]: streamName,
          [EmmettAttributes.eventStore.read.status]: 'success',
          [EmmettAttributes.eventStore.read.eventCount]: 1,
          [EmmettAttributes.eventStore.read.eventTypes]: ['ProductItemAdded'],
          [M.operation.type]: 'receive',
          [M.destination.name]: streamName,
          [M.system]: MessagingSystemName,
        });
      });
  });

  void it('should only return a subset of stream events based on expectedStreamVersion', async () => {
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };
    const discount = 10;
    const shoppingCartId = uuid();
    const streamName = toStreamName('shopping_cart', shoppingCartId);

    await eventStore.appendToStream<ShoppingCartEvent>(
      streamName,
      [
        { type: 'ProductItemAdded', data: { productItem } },
        { type: 'ProductItemAdded', data: { productItem } },
        {
          type: 'DiscountApplied',
          data: { percent: discount, couponId: uuid() },
        },
      ],
      { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
    );

    const expectedStreamVersion = 3n;
    const expectedNumEvents = 2;
    const stream = await eventStore.readStream<ShoppingCartEvent>(streamName, {
      from: 0n,
      to: BigInt(expectedNumEvents),
      expectedStreamVersion,
    });

    assertTrue(stream.streamExists);
    assertEqual(expectedStreamVersion, stream.currentStreamVersion);
    assertEqual(expectedNumEvents, stream.events.length);
  });

  void it('wrapped with a behaviour, reads the streams it appends and finds that they exist', async () => {
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };
    const streamName = toStreamName('shopping_cart', uuid());
    const wrapped = WrapEventStore(eventStore, {
      behaviours: [EventStoreBehaviours.conflictsOnTheNextAppends()],
    });

    await wrapped.appendToStream<ShoppingCartEvent>(streamName, [
      { type: 'ProductItemAdded', data: { productItem } },
    ]);

    const { events } = await wrapped.readStream<ShoppingCartEvent>(streamName);
    assertDeepEqual(
      events.map(({ type, data }) => ({ type, data })),
      [{ type: 'ProductItemAdded', data: { productItem } }],
    );
    assertTrue(await wrapped.streamExists(streamName));
  });

  void describe('upcasting', () => {
    type ShoppingCartOpenedFromDB = Event<
      'ShoppingCartOpened',
      { openedAt: string; loyaltyPoints: string }
    >;

    type ShoppingCartOpened = Event<
      'ShoppingCartOpened',
      { openedAt: Date; loyaltyPoints: bigint }
    >;

    type ShoppingCartEventFromDB = ShoppingCartEvent | ShoppingCartOpenedFromDB;

    type ShoppingCartEventWithDatesAndBigInt =
      ShoppingCartEvent | ShoppingCartOpened;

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
            totalAmount: state.totalAmount * (1 - data.percent / 100),
          };
        case 'ShoppingCartConfirmed':
        case 'DeletedShoppingCart':
          return state;
      }
    };

    const initialState = (): ShoppingCartState => ({
      productItems: [],
      totalAmount: 0,
      openedAt: null,
      loyaltyPoints: 0n,
    });

    void it('should upcast ISO string to Date and string to BigInt when aggregating', async () => {
      const openedAtString = '2024-01-15T10:30:00.000Z';
      const loyaltyPointsString = '9007199254740993';
      const productItem: PricedProductItem = {
        productId: '123',
        quantity: 10,
        price: 3,
      };
      const shoppingCartId = uuid();
      const streamName = toStreamName('shopping_cart', shoppingCartId);

      await eventStore.appendToStream<ShoppingCartEventFromDB>(
        streamName,
        [
          {
            type: 'ShoppingCartOpened',
            data: {
              openedAt: openedAtString,
              loyaltyPoints: loyaltyPointsString,
            },
          },
          { type: 'ProductItemAdded', data: { productItem } },
        ],
        { expectedStreamVersion: STREAM_DOES_NOT_EXIST },
      );

      const { state, currentStreamVersion } = await eventStore.aggregateStream<
        ShoppingCartState,
        ShoppingCartEventWithDatesAndBigInt
      >(streamName, {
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
});
