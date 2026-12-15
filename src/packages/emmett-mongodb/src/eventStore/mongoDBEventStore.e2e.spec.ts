import { EmmettTelemetryNaming } from '@event-driven-io/emmett';
import {
  ObservabilitySpec,
  testObservabilityContextGenerator,
  spanDefinition,
} from '@event-driven-io/almanac';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertIsNotNull,
  assertTrue,
  type Closeable,
  EmmettAttributes,
  type EmmettObservabilityConfig,
  type Event,
  EventStoreBehaviours,
  MessagingAttributes,
  type ProjectionHandlerContext,
  projections,
  type ReadEvent,
  setupEmmettObservability,
  STREAM_DOES_NOT_EXIST,
  WrapEventStore,
} from '@event-driven-io/emmett';
import { MongoClient, type Collection } from 'mongodb';
import { v4 as uuid } from 'uuid';
import { afterAll, afterEach, beforeAll, describe, it } from 'vitest';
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
  type MongoDBEventStoreStorageOptions,
} from './';

const naming = {
  ...EmmettTelemetryNaming,
  externalNames: ['app.update'],
};

void describe('MongoDBEventStore', () => {
  it('creates individual projection scopes and preserves whole-batch event delivery', async () => {
    // Given
    const handled: string[][] = [];
    await ObservabilitySpec.for({ naming })((config) =>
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
        assertDeepEqual(
          [
            ['ItemAdded', 'CartOpened'],
            ['ItemAdded', 'CartOpened'],
          ],
          handled,
        );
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
  let database: SharedMongoDBDatabase;
  let eventStore: MongoDBEventStore & Closeable;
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
    await eventStore.close();
    await client.close();
    await database.close();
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
        spans.hasSingleSpanNamed('emmett.stream.append').hasAttributes({
          [EmmettAttributes.stream.operation]: 'append',
          [EmmettAttributes.stream.name]: streamName,
          [EmmettAttributes.stream.append.message.count]: 1,
          [EmmettAttributes.stream.version.after]: 1,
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
          {
            correlationId: 'seeded-correlation',
            causationId: 'triggering-message',
          },
          { correlationId, causationId },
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
        spans.hasSingleSpanNamed('emmett.stream.read').hasAttributes({
          [EmmettAttributes.stream.operation]: 'read',
          [EmmettAttributes.stream.name]: streamName,
          [EmmettAttributes.stream.read.message.count]: 1,
          [EmmettAttributes.stream.read.message.types]: ['ProductItemAdded'],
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
          .hasSingleSpanNamed('emmett.stream.append')
          .hasAttributes({
            [EmmettAttributes.scope.main]: true,
            [EmmettAttributes.stream.operation]: 'append',
            [EmmettAttributes.stream.name]: streamName,
            [EmmettAttributes.stream.append.message.count]: 1,
            [EmmettAttributes.stream.version.after]: 1,
          });

        appendSpan
          .hasChildNamed(`emmett.projection.handle ${projectionName}`)
          .hasAttributes({
            [EmmettAttributes.scope.main]: undefined,
            [EmmettAttributes.stream.name]: streamName,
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
          .hasSingleSpanNamed('emmett.stream.aggregate')
          .hasAttributes({
            [EmmettAttributes.scope.main]: true,
            [EmmettAttributes.stream.operation]: 'aggregate',
            [EmmettAttributes.stream.name]: streamName,
            [EmmettAttributes.stream.version.after]: 1,
          });

        aggregateSpan.hasChildNamed('emmett.stream.read').hasAttributes({
          [EmmettAttributes.scope.main]: undefined,
          [EmmettAttributes.stream.operation]: 'read',
          [EmmettAttributes.stream.name]: streamName,
          [EmmettAttributes.stream.read.message.count]: 1,
          [EmmettAttributes.stream.read.message.types]: ['ProductItemAdded'],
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
      [{ type: 'ProductItemAdded', data: { productItem } }],
      events.map(({ type, data }) => ({ type, data })),
    );
    assertTrue(await wrapped.streamExists(streamName));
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
      storage?: MongoDBEventStoreStorageOptions,
    ) => getMongoDBEventStore({ client, observability, storage });

    const appendTwo = (store: MongoDBEventStore, streamName: string) =>
      store.appendToStream<ProductAdded | ProductRemoved>(streamName, [
        { type: 'ProductItemAdded', data: { productId: 'p-1' } },
        { type: 'ProductItemRemoved', data: { productId: 'p-1' } },
      ]);

    const traceContextsOf = (events: ReadEvent<Event>[]) =>
      events.map(({ metadata: { traceId, spanId } }) => ({ traceId, spanId }));

    void it('records a PRODUCER create span for each appended message, with the collection it is written to', async () => {
      const streamName = toStreamName('shopping_cart', uuid());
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
                [M.destination.name]: 'emt:shopping_cart',
                [M.destination.partition.id]: undefined,
              })
              .hasNoAttributeStartingWith('emmett.message.data.');
        });
    });

    void it('records the single collection on the create spans of a store that keeps all streams in one collection', async () => {
      const streamName = toStreamName('shopping_cart', uuid());

      await givenCreateSpans((observability) =>
        storeWith(observability, 'SINGLE_COLLECTION'),
      )
        .when((store) =>
          store.appendToStream<ProductAdded>(streamName, [
            { type: 'ProductItemAdded', data: { productId: 'p-1' } },
          ]),
        )
        .then(({ spans }) =>
          spans
            .hasSingleSpanNamed('emmett.stream.message.append ProductItemAdded')
            .hasAttributes({ [M.destination.name]: 'emt:streams' }),
        );
    });

    void it('stores the trace and span id of its own create span in each message', async () => {
      const streamName = toStreamName('shopping_cart', uuid());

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
      const streamName = toStreamName('shopping_cart', uuid());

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
      const streamName = toStreamName('shopping_cart', uuid());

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
      const streamName = toStreamName('shopping_cart', uuid());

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

    void it('records the stored form of a downcast message on its create span, running downcast once', async () => {
      const streamName = toStreamName('shopping_cart', uuid());
      const downcastMessageId = uuid();
      const downcastTimestamp = new Date('2026-12-01T08:00:00Z');
      let calls = 0;

      await givenCreateSpans((observability) =>
        getMongoDBEventStore({
          client,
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
                      metadata: {
                        ...(event as { metadata?: Record<string, unknown> })
                          .metadata,
                        messageId: downcastMessageId,
                        timestamp: downcastTimestamp,
                      },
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
            [
              {
                productId: 'stored-p-1',
                messageId: downcastMessageId,
                timestamp: downcastTimestamp,
              },
            ],
            events.map((event) => ({
              productId: event.data.productId,
              messageId: event.metadata.messageId,
              timestamp: event.metadata.timestamp,
            })),
          );
          spans
            .hasSingleSpanNamed('emmett.stream.message.append ProductItemAdded')
            .hasAttributes({
              [A.message.id]: downcastMessageId,
              [M.message.id]: downcastMessageId,
              'emmett.message.data.productId': 'stored-p-1',
            });
        });
    });
  });

  void describe('timestamp', () => {
    const appendedAt = new Date('2026-12-09T10:00:00Z');
    const productItem: PricedProductItem = {
      productId: '123',
      quantity: 10,
      price: 3,
    };

    const appendAndRead = async (
      metadata: Record<string, unknown> | undefined,
    ) => {
      await using store = getMongoDBEventStore({
        client,
        clock: { now: () => appendedAt.getTime() },
      });
      const streamName = toStreamName('shopping_cart', uuid());
      await store.appendToStream(streamName, [
        {
          type: 'ProductItemAdded',
          data: { productItem },
          ...(metadata ? { metadata } : {}),
        },
      ]);
      const { events } = await store.readStream(streamName);
      return events.map((event) => event.metadata.timestamp);
    };

    void it('stores the store clock time in the message metadata', async () => {
      assertDeepEqual([appendedAt], await appendAndRead(undefined));
    });

    void it('keeps the timestamp passed in the message metadata', async () => {
      const passedIn = new Date('2026-12-01T08:00:00Z');

      assertDeepEqual([passedIn], await appendAndRead({ timestamp: passedIn }));
    });

    void it('stores an ISO 8601 string timestamp passed in the message metadata as a date', async () => {
      assertDeepEqual(
        [new Date('2026-12-01T08:00:00Z')],
        await appendAndRead({ timestamp: '2026-12-01T08:00:00.000Z' }),
      );
    });

    void it('stores the store clock time when the timestamp passed in the message metadata is not a date', async () => {
      assertDeepEqual(
        [appendedAt],
        await appendAndRead({ timestamp: 'not a date' }),
      );
    });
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

      assertEqual(2n, currentStreamVersion);
      assertDeepEqual(new Date(openedAtString), state.openedAt);
      assertEqual(BigInt(loyaltyPointsString), state.loyaltyPoints);
      assertEqual(productItem.price * productItem.quantity, state.totalAmount);
    });
  });
});
