import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertMatches,
  assertNotEqual,
  assertOk,
  assertThrowsAsync,
  Clock,
  type Closeable,
  getInMemoryDatabase,
  type InMemoryDocumentsCollection,
  inMemoryProjector,
  inMemoryReactor,
  inMemorySingleStreamProjection,
  type ProcessorCheckpoint,
  projections,
  type ReadEvent,
  Scheduler,
} from '@event-driven-io/emmett';
import { afterAll, beforeAll, describe, it, onTestFinished } from 'vitest';
import { v4 as uuid } from 'uuid';
import {
  sharedMongoDBDatabase,
  type SharedMongoDBDatabase,
} from '../../testing/sharedMongoDBDatabase';
import type {
  ProductItemAdded,
  ShoppingCartConfirmed,
} from '../../testing/shoppingCart.domain';
import {
  getMongoDBEventStore,
  type MongoDBEventStore,
} from '../mongoDBEventStore';
import { mongoDBInlineProjection } from '../projections';
import { mongoDBEventStoreConsumer } from './mongoDBEventStoreConsumer';

const withDeadline = { timeout: 30000 };

void describe('mongoDB event store started consumer', () => {
  let sharedDatabase: SharedMongoDBDatabase;
  let connectionString: string;
  let eventStore: MongoDBEventStore & Closeable;
  let summaries: InMemoryDocumentsCollection<ShoppingCartSummary>;
  const productItem = { price: 10, productId: uuid(), quantity: 10 };
  const confirmedAt = Clock.nowDate();
  const database = getInMemoryDatabase();

  beforeAll(() => {
    sharedDatabase = sharedMongoDBDatabase();
    connectionString = sharedDatabase.connectionString;
    eventStore = getMongoDBEventStore({
      connectionString,
      clientOptions: { directConnection: true },
    });
    summaries = database.collection(shoppingCartsSummaryCollectionName);
  });

  afterAll(async () => {
    await eventStore.close();
    await sharedDatabase.close();
  });

  void describe('eachMessage', () => {
    void it(
      'handles all events appended to event store BEFORE projector was started',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const shoppingCartId = `shoppingCart:${uuid()}`;
        const streamName = `shopping_cart-${shoppingCartId}`;
        const events: ShoppingCartSummaryEvent[] = [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
        ];
        const appendResult = await eventStore.appendToStream(
          streamName,
          events,
        );

        const inMemoryProcessor = inMemoryProjector<ShoppingCartSummaryEvent>({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
          connectionOptions: { database },
          stopAfter: (event) =>
            event.metadata.streamName === streamName &&
            event.metadata.streamPosition ===
              appendResult.nextExpectedStreamVersion,
        });

        // When
        await using consumer =
          mongoDBEventStoreConsumer<ShoppingCartSummaryEvent>({
            scheduler,
            connectionString,
            clientOptions: { directConnection: true },
            processors: [inMemoryProcessor],
          });

        await scheduler.advanceUntil(consumer.start());

        const summary = await summaries.findOne((d) => d._id === streamName);

        assertMatches(
          {
            _id: streamName,
            status: 'confirmed',
            productItemsCount: productItem.quantity,
          },
          summary,
        );
      },
    );

    void it(
      'handles all events appended to event store AFTER projector was started',
      withDeadline,
      async () => {
        // Given
        const shoppingCartId = `shoppingCart:${uuid()}`;
        const streamName = `shopping_cart-${shoppingCartId}`;

        const inMemoryProcessor = inMemoryProjector<ShoppingCartSummaryEvent>({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
          connectionOptions: { database },
        });
        await using consumer =
          mongoDBEventStoreConsumer<ShoppingCartSummaryEvent>({
            scheduler: Scheduler.fixed(),
            connectionString,
            clientOptions: { directConnection: true },
            processors: [inMemoryProcessor],
          });

        const events: ShoppingCartSummaryEvent[] = [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
        ];

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await consumer.whenCaughtUp();

        const summary = await summaries.findOne((d) => d._id === streamName);

        assertMatches(
          {
            _id: streamName,
            status: 'confirmed',
            productItemsCount: productItem.quantity,
          },
          summary,
        );
      },
    );

    void it(
      'handles ONLY events AFTER provided checkpoint',
      withDeadline,
      async () => {
        // Given
        const shoppingCartId = `shoppingCart:${uuid()}`;
        const streamName = `shopping_cart-${shoppingCartId}`;

        const initialEvents: ShoppingCartSummaryEvent[] = [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ProductItemAdded', data: { productItem } },
        ];
        await eventStore.appendToStream(streamName, initialEvents);

        // Capture the checkpoint of the last initial event without projecting it,
        // as MongoDB checkpoints are resume tokens that cannot be synthesised.
        let startCheckpoint: ProcessorCheckpoint | undefined;
        await using capturingConsumer = mongoDBEventStoreConsumer({
          scheduler: Scheduler.fixed(),
          connectionString,
          clientOptions: { directConnection: true },
          processors: [
            inMemoryReactor<ShoppingCartSummaryEvent>({
              processorId: uuid(),
              eachMessage: (event) => {
                if (event.metadata.streamName !== streamName) return;
                startCheckpoint = event.metadata
                  .checkpoint as ProcessorCheckpoint;
              },
            }),
          ],
        });

        void capturingConsumer.start();
        await capturingConsumer.whenCaughtUp();

        await capturingConsumer.close();

        const events: ShoppingCartSummaryEvent[] = [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
        ];

        // When
        const inMemoryProcessor = inMemoryProjector<ShoppingCartSummaryEvent>({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
          connectionOptions: { database },
          startFrom: {
            lastCheckpoint: startCheckpoint as ProcessorCheckpoint,
          },
        });
        await using consumer =
          mongoDBEventStoreConsumer<ShoppingCartSummaryEvent>({
            scheduler: Scheduler.fixed(),
            connectionString,
            clientOptions: { directConnection: true },
            processors: [inMemoryProcessor],
          });

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await consumer.whenCaughtUp();

        const summary = await summaries.findOne((d) => d._id === streamName);

        assertMatches(
          {
            _id: streamName,
            status: 'confirmed',
            productItemsCount: productItem.quantity,
          },
          summary,
        );
      },
    );

    void it(
      'handles all events when CURRENT position is NOT stored',
      withDeadline,
      async () => {
        // Given
        const shoppingCartId = `shoppingCart:${uuid()}`;
        const streamName = `shopping_cart-${shoppingCartId}`;

        const initialEvents: ShoppingCartSummaryEvent[] = [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ProductItemAdded', data: { productItem } },
        ];

        await eventStore.appendToStream(streamName, initialEvents);

        const events: ShoppingCartSummaryEvent[] = [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
        ];

        const inMemoryProcessor = inMemoryProjector<ShoppingCartSummaryEvent>({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
          connectionOptions: { database },
          startFrom: 'CURRENT',
        });

        await using consumer =
          mongoDBEventStoreConsumer<ShoppingCartSummaryEvent>({
            scheduler: Scheduler.fixed(),
            connectionString,
            clientOptions: { directConnection: true },
            processors: [inMemoryProcessor],
          });

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await consumer.whenCaughtUp();

        const summary = await summaries.findOne((d) => d._id === streamName);

        assertMatches(
          {
            _id: streamName,
            status: 'confirmed',
            productItemsCount: productItem.quantity * 3,
          },
          summary,
        );
      },
    );

    void it(
      'handles only new events when CURRENT position is stored for restarted consumer',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const shoppingCartId = `shoppingCart:${uuid()}`;
        const streamName = `shopping_cart-${shoppingCartId}`;

        const initialEvents: ShoppingCartSummaryEvent[] = [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ProductItemAdded', data: { productItem } },
        ];
        const { nextExpectedStreamVersion: startPosition } =
          await eventStore.appendToStream(streamName, initialEvents);

        const events: ShoppingCartSummaryEvent[] = [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
        ];

        const inMemoryProcessor = inMemoryProjector<ShoppingCartSummaryEvent>({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
          connectionOptions: { database },
          startFrom: 'CURRENT',
          stopAfter: (event) =>
            event.metadata.streamName === streamName &&
            event.metadata.streamPosition === startPosition,
        });

        await using consumer =
          mongoDBEventStoreConsumer<ShoppingCartSummaryEvent>({
            scheduler,
            connectionString,
            clientOptions: { directConnection: true },
            processors: [inMemoryProcessor],
          });

        // When
        await scheduler.advanceUntil(consumer.start());
        await consumer.stop();

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await consumer.whenCaughtUp();

        const summary = await summaries.findOne((d) => d._id === streamName);

        assertMatches(
          {
            _id: streamName,
            status: 'confirmed',
            productItemsCount: productItem.quantity * 3,
          },
          summary,
        );
      },
    );

    void it(
      'handles only new events when CURRENT position is stored for a new consumer',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const shoppingCartId = `shoppingCart:${uuid()}`;
        const streamName = `shopping_cart-${shoppingCartId}`;

        const initialEvents: ShoppingCartSummaryEvent[] = [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ProductItemAdded', data: { productItem } },
        ];
        const { nextExpectedStreamVersion: startPosition } =
          await eventStore.appendToStream(streamName, initialEvents);

        const events: ShoppingCartSummaryEvent[] = [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
        ];

        const processorId = uuid();
        const inMemoryProcessor = inMemoryProjector<ShoppingCartSummaryEvent>({
          processorId,
          projection: shoppingCartsSummaryProjection,
          connectionOptions: { database },
          startFrom: 'CURRENT',
          stopAfter: (event) =>
            event.metadata.streamName === streamName &&
            event.metadata.streamPosition === startPosition,
        });

        // When
        await using consumer =
          mongoDBEventStoreConsumer<ShoppingCartSummaryEvent>({
            scheduler,
            connectionString,
            clientOptions: { directConnection: true },
            processors: [inMemoryProcessor],
          });

        await scheduler.advanceUntil(consumer.start());

        await consumer.close();

        const newInMemoryProcessor =
          inMemoryProjector<ShoppingCartSummaryEvent>({
            processorId,
            projection: shoppingCartsSummaryProjection,
            connectionOptions: { database },
            startFrom: 'CURRENT',
          });
        await using newConsumer =
          mongoDBEventStoreConsumer<ShoppingCartSummaryEvent>({
            scheduler: Scheduler.fixed(),
            connectionString,
            clientOptions: { directConnection: true },
            processors: [newInMemoryProcessor],
          });

        void newConsumer.start();
        await newConsumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await newConsumer.whenCaughtUp();

        const summary = await summaries.findOne((d) => d._id === streamName);

        assertMatches(
          {
            _id: streamName,
            status: 'confirmed',
            productItemsCount: productItem.quantity * 3,
          },
          summary,
        );
      },
    );
  });

  void describe('created by the event store', () => {
    void it(
      'catches up with events appended BEFORE it was started',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const shoppingCartId = `shoppingCart:${uuid()}`;
        const streamName = `shopping_cart-${shoppingCartId}`;
        const events: ShoppingCartSummaryEvent[] = [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
        ];
        const appendResult = await eventStore.appendToStream(
          streamName,
          events,
        );

        // When
        await using consumer = eventStore.consumer<ShoppingCartSummaryEvent>({
          scheduler,
          processors: [
            inMemoryProjector<ShoppingCartSummaryEvent>({
              processorId: uuid(),
              projection: shoppingCartsSummaryProjection,
              connectionOptions: { database },
              stopAfter: (event) =>
                event.metadata.streamName === streamName &&
                event.metadata.streamPosition ===
                  appendResult.nextExpectedStreamVersion,
            }),
          ],
        });

        await scheduler.advanceUntil(consumer.start());

        const summary = await summaries.findOne((d) => d._id === streamName);

        assertMatches(
          {
            _id: streamName,
            status: 'confirmed',
            productItemsCount: productItem.quantity,
          },
          summary,
        );
      },
    );

    void it(
      'BORROWS the event store connection, so closing it keeps the store usable',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        await using ownEventStore = getMongoDBEventStore({
          connectionString,
          clientOptions: { directConnection: true },
        });
        const shoppingCartId = `shoppingCart:${uuid()}`;
        const streamName = `shopping_cart-${shoppingCartId}`;
        const appendResult = await ownEventStore.appendToStream(streamName, [
          { type: 'ProductItemAdded', data: { productItem } },
        ]);

        const consumer = ownEventStore.consumer<ShoppingCartSummaryEvent>({
          scheduler,
          processors: [
            inMemoryReactor<ShoppingCartSummaryEvent>({
              processorId: uuid(),
              stopAfter: (event) =>
                event.metadata.streamName === streamName &&
                event.metadata.streamPosition ===
                  appendResult.nextExpectedStreamVersion,
              eachMessage: () => {},
            }),
          ],
        });

        // When
        await scheduler.advanceUntil(consumer.start());
        await consumer.close();

        // Then
        await ownEventStore.appendToStream(streamName, [
          { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
        ]);
        const { events } = await ownEventStore.readStream(streamName);

        assertEqual(2, events.length);

        await ownEventStore.close();

        await assertThrowsAsync(() => ownEventStore.readStream(streamName));
      },
    );

    void it(
      'returns INDEPENDENT consumers on each call',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const shoppingCartId = `shoppingCart:${uuid()}`;
        const streamName = `shopping_cart-${shoppingCartId}`;

        const first: ShoppingCartSummaryEvent[] = [];
        const second: ShoppingCartSummaryEvent[] = [];

        const firstConsumer = eventStore.consumer<ShoppingCartSummaryEvent>({
          scheduler,
          processors: [
            inMemoryReactor<ShoppingCartSummaryEvent>({
              processorId: uuid(),
              eachMessage: (event) => {
                if (event.metadata.streamName !== streamName) return;
                first.push(event);
              },
            }),
          ],
        });
        const secondConsumer = eventStore.consumer<ShoppingCartSummaryEvent>({
          scheduler: Scheduler.fixed(),
          processors: [
            inMemoryReactor<ShoppingCartSummaryEvent>({
              processorId: uuid(),
              eachMessage: (event) => {
                if (event.metadata.streamName !== streamName) return;
                second.push(event);
              },
            }),
          ],
        });

        assertFalse(firstConsumer === secondConsumer);
        assertNotEqual(firstConsumer.consumerId, secondConsumer.consumerId);

        // When
        let firstPromise: Promise<void> | undefined;
        onTestFinished(async () => {
          await firstConsumer.close();
          await firstPromise;
          await secondConsumer.close();
        });

        firstPromise = scheduler.advanceUntil(firstConsumer.start());
        void secondConsumer.start();
        await Promise.all([
          firstConsumer.whenStarted(),
          secondConsumer.whenStarted(),
        ]);

        await eventStore.appendToStream(streamName, [
          { type: 'ProductItemAdded', data: { productItem } },
        ]);
        await Promise.all([
          firstConsumer.whenCaughtUp(),
          secondConsumer.whenCaughtUp(),
        ]);

        assertEqual(1, first.length);
        assertEqual(1, second.length);

        // Then closing the first one doesn't stop the second one
        await firstConsumer.close();
        await firstPromise;
        firstPromise = undefined;

        await eventStore.appendToStream(streamName, [
          { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
        ]);
        await secondConsumer.whenCaughtUp();

        assertEqual(1, first.length);
        assertEqual(2, second.length);
      },
    );
  });

  void it(
    `in-memory reactor appends through the session's message store`,
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const streamName = `shopping_cart-shoppingCart:${uuid()}`;
      const orderStreamName = `order-${uuid()}`;
      await eventStore.appendToStream(streamName, [
        { type: 'ProductItemAdded', data: { productItem } },
      ] as ProductItemAdded[]);

      const inMemoryProcessor = inMemoryReactor<ProductItemAdded>({
        processorId: uuid(),
        eachMessage: async (message, context) => {
          if (message.metadata.streamName !== streamName) return;

          const messageStore = context.session.messageStore;
          await messageStore.appendToStream(orderStreamName, [
            {
              type: 'ProductItemAdded',
              data: { productItem: message.data.productItem },
            },
          ]);
        },
        stopAfter: (event) =>
          event.metadata.streamName === streamName &&
          event.metadata.streamPosition === 1n,
      });

      await using consumer = mongoDBEventStoreConsumer({
        scheduler,
        connectionString,
        clientOptions: { directConnection: true },
        processors: [inMemoryProcessor],
      });

      await scheduler.advanceUntil(consumer.start());

      const {
        events: [handled],
      } = await eventStore.readStream<ProductItemAdded>(streamName);
      const { events } =
        await eventStore.readStream<ProductItemAdded>(orderStreamName);
      assertOk(handled);
      assertDeepEqual(
        [
          {
            type: 'ProductItemAdded',
            kind: 'Event',
            schemaVersion: 1,
            data: { productItem },
            streamName: orderStreamName,
            streamPosition: 1n,
            correlationId: handled.metadata.correlationId,
            causationId: handled.metadata.messageId,
          },
        ],
        events.map(({ type, kind, schemaVersion, data, metadata }) => ({
          type,
          kind,
          schemaVersion,
          data,
          streamName: metadata.streamName,
          streamPosition: metadata.streamPosition,
          correlationId: metadata.correlationId,
          causationId: metadata.causationId,
        })),
      );
    },
  );
  void it(
    `in-memory reactor on the event store's consumer appends through that event store`,
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const streamName = `shopping_cart-shoppingCart:${uuid()}`;
      const orderStreamName = `order-${uuid()}`;
      await eventStore.appendToStream(streamName, [
        { type: 'ProductItemAdded', data: { productItem } },
      ] as ProductItemAdded[]);
      const inlineProjected: ReadEvent<ProductItemAdded>[] = [];
      await using storeWithInlineProjection = getMongoDBEventStore({
        connectionString,
        clientOptions: { directConnection: true },
        projections: projections.inline([
          mongoDBInlineProjection<{ count: number }, ProductItemAdded>({
            name: `orders-${uuid()}`,
            canHandle: ['ProductItemAdded'],
            initialState: () => ({ count: 0 }),
            evolve: (
              document: { count: number },
              event: ReadEvent<ProductItemAdded>,
            ) => {
              inlineProjected.push(event);
              return { count: document.count + 1 };
            },
          }),
        ]),
      });

      const inMemoryProcessor = inMemoryReactor<ProductItemAdded>({
        processorId: uuid(),
        eachMessage: async (message, context) => {
          if (message.metadata.streamName !== streamName) return;

          await context.session.messageStore.appendToStream(orderStreamName, [
            {
              type: 'ProductItemAdded',
              data: { productItem: message.data.productItem },
            },
          ]);
        },
        stopAfter: (event) =>
          event.metadata.streamName === streamName &&
          event.metadata.streamPosition === 1n,
      });

      const consumer = storeWithInlineProjection.consumer({
        scheduler,
        processors: [inMemoryProcessor],
      });

      await scheduler.advanceUntil(consumer.start());

      const {
        events: [stored],
      } = await eventStore.readStream<ProductItemAdded>(orderStreamName);
      assertOk(stored);
      assertDeepEqual(
        [
          {
            type: 'ProductItemAdded',
            kind: 'Event',
            schemaVersion: 1,
            data: { productItem },
            metadata: {
              streamName: orderStreamName,
              streamPosition: 1n,
              messageId: stored.metadata.messageId,
              correlationId: stored.metadata.correlationId,
              causationId: stored.metadata.causationId,
              traceId: stored.metadata.traceId,
              spanId: stored.metadata.spanId,
              timestamp: stored.metadata.timestamp,
            },
          },
        ],
        inlineProjected,
      );
    },
  );
});

type ShoppingCartSummary = {
  _id?: string;
  productItemsCount: number;
  status: string;
};

const shoppingCartsSummaryCollectionName = 'shoppingCartsSummary';

export type ShoppingCartSummaryEvent = ProductItemAdded | ShoppingCartConfirmed;

const evolve = (
  document: ShoppingCartSummary,
  { type, data }: ReadEvent<ShoppingCartSummaryEvent>,
): ShoppingCartSummary => {
  switch (type) {
    case 'ProductItemAdded':
      return {
        ...document,
        productItemsCount:
          document.productItemsCount + data.productItem.quantity,
      };
    case 'ShoppingCartConfirmed':
      return {
        ...document,
        status: 'confirmed',
      };
    default:
      return document;
  }
};

const shoppingCartsSummaryProjection = inMemorySingleStreamProjection({
  collectionName: shoppingCartsSummaryCollectionName,
  evolve,
  canHandle: ['ProductItemAdded', 'ShoppingCartConfirmed'],
  initialState: () => ({
    status: 'pending',
    productItemsCount: 0,
  }),
});
