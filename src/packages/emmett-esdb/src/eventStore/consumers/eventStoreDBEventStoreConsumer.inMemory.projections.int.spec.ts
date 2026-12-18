import { testObservabilityContextGenerator } from '@event-driven-io/almanac';
import {
  assertDeepEqual,
  assertEqual,
  assertMatches,
  assertOk,
  Clock,
  getInMemoryDatabase,
  type InMemoryDocumentsCollection,
  inMemoryProjector,
  inMemoryReactor,
  inMemorySingleStreamProjection,
  projection,
  type ReadEvent,
  Scheduler,
} from '@event-driven-io/emmett';
import { v4 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, it, onTestFinished } from 'vitest';
import {
  getSharedEventStoreDB,
  type SharedEventStoreDB,
} from '../../testing/sharedEventStoreDB';
import type {
  ProductItemAdded,
  ShoppingCartConfirmed,
} from '../../testing/shoppingCart.domain';
import {
  getEventStoreDBEventStore,
  type EventStoreDBEventStore,
} from '../eventstoreDBEventStore';
import { eventStoreDBEventStoreConsumer } from './eventStoreDBEventStoreConsumer';

const withDeadline = { timeout: 30000 };

void describe('EventStoreDB event store started consumer', () => {
  let eventStoreDB: SharedEventStoreDB;
  let connectionString: string;
  let eventStore: EventStoreDBEventStore;
  let summaries: InMemoryDocumentsCollection<ShoppingCartSummary>;
  const productItem = { price: 10, productId: uuid(), quantity: 10 };
  const confirmedAt = Clock.nowDate();
  const database = getInMemoryDatabase();

  beforeAll(() => {
    eventStoreDB = getSharedEventStoreDB();
    connectionString = eventStoreDB.connectionString;
    eventStore = getEventStoreDBEventStore(eventStoreDB.getClient());
    summaries = database.collection(shoppingCartsSummaryCollectionName);
  });

  afterAll(() => eventStore.close());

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
            event.metadata.globalPosition ===
            appendResult.lastEventGlobalPosition,
        });

        // When
        await using consumer =
          eventStoreDBEventStoreConsumer<ShoppingCartSummaryEvent>({
            scheduler,
            connectionString,
            processors: [inMemoryProcessor],
          });

        await scheduler.advanceUntil(consumer.start());

        const summary = await summaries.findOne((d) => d._id === streamName);

        assertMatches(
          {
            _id: streamName,
            status: 'confirmed',
            // TODO: ensure that _version and _id works like in Pongo
            //_version: 2n,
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
        const inMemoryProcessor = inMemoryProjector<ShoppingCartSummaryEvent>({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
          connectionOptions: { database },
        });
        await using consumer =
          eventStoreDBEventStoreConsumer<ShoppingCartSummaryEvent>({
            scheduler: Scheduler.fixed(),
            connectionString,
            processors: [inMemoryProcessor],
          });

        // When
        const shoppingCartId = `shoppingCart:${uuid()}`;
        const streamName = `shopping_cart-${shoppingCartId}`;
        const events: ShoppingCartSummaryEvent[] = [
          {
            type: 'ProductItemAdded',
            data: {
              productItem,
            },
          },
          {
            type: 'ShoppingCartConfirmed',
            data: { confirmedAt },
          },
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
            //_version: 2n,
            productItemsCount: productItem.quantity,
          },
          summary,
        );
      },
    );

    void it(
      'handles ONLY events AFTER provided global position',
      withDeadline,
      async () => {
        // Given
        const shoppingCartId = `shoppingCart:${uuid()}`;
        const streamName = `shopping_cart-${shoppingCartId}`;

        const initialEvents: ShoppingCartSummaryEvent[] = [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ProductItemAdded', data: { productItem } },
        ];
        const { lastEventGlobalPosition: startPosition } =
          await eventStore.appendToStream(streamName, initialEvents);

        const events: ShoppingCartSummaryEvent[] = [
          { type: 'ProductItemAdded', data: { productItem } },
          {
            type: 'ShoppingCartConfirmed',
            data: { confirmedAt },
          },
        ];

        const inMemoryProcessor = inMemoryProjector<ShoppingCartSummaryEvent>({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
          connectionOptions: { database },
          startFrom: {
            lastCheckpoint: startPosition,
          },
        });

        await using consumer =
          eventStoreDBEventStoreConsumer<ShoppingCartSummaryEvent>({
            scheduler: Scheduler.fixed(),
            connectionString,
            processors: [inMemoryProcessor],
          });

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await consumer.whenCaughtUp({ timeout: 30000 });

        const summary = await summaries.findOne((d) => d._id === streamName);

        assertMatches(
          {
            _id: streamName,
            status: 'confirmed',
            _version: 2n,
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
          {
            type: 'ShoppingCartConfirmed',
            data: { confirmedAt },
          },
        ];

        const inMemoryProcessor = inMemoryProjector<ShoppingCartSummaryEvent>({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
          connectionOptions: { database },
          startFrom: 'CURRENT',
        });

        await using consumer =
          eventStoreDBEventStoreConsumer<ShoppingCartSummaryEvent>({
            scheduler: Scheduler.fixed(),
            connectionString,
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
            // _version: 4n,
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
        await eventStore.appendToStream(streamName, initialEvents);

        const events: ShoppingCartSummaryEvent[] = [
          { type: 'ProductItemAdded', data: { productItem } },
          {
            type: 'ShoppingCartConfirmed',
            data: { confirmedAt },
          },
        ];

        const inMemoryProcessor = inMemoryProjector<ShoppingCartSummaryEvent>({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
          connectionOptions: { database },
          startFrom: 'CURRENT',
        });

        await using consumer =
          eventStoreDBEventStoreConsumer<ShoppingCartSummaryEvent>({
            scheduler,
            connectionString,
            processors: [inMemoryProcessor],
          });

        // When
        let consumerPromise: Promise<void> | undefined = scheduler.advanceUntil(
          consumer.start(),
        );
        await consumer.whenCaughtUp();
        await consumer.stop();
        await consumerPromise;

        onTestFinished(async () => {
          await consumerPromise;
        });

        consumerPromise = scheduler.advanceUntil(consumer.start());
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await consumer.whenCaughtUp();

        const summary = await summaries.findOne((d) => d._id === streamName);

        assertMatches(
          {
            _id: streamName,
            status: 'confirmed',
            //_version: 4n,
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
          {
            type: 'ShoppingCartConfirmed',
            data: { confirmedAt },
          },
        ];

        const inMemoryProcessor = inMemoryProjector<ShoppingCartSummaryEvent>({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
          connectionOptions: { database },
          startFrom: 'CURRENT',
        });

        await using consumer =
          eventStoreDBEventStoreConsumer<ShoppingCartSummaryEvent>({
            scheduler: Scheduler.fixed(),
            connectionString,
            processors: [inMemoryProcessor],
          });

        // When
        void consumer.start();
        await consumer.whenCaughtUp();

        await consumer.close();

        await using newConsumer = eventStoreDBEventStoreConsumer({
          scheduler: Scheduler.fixed(),
          connectionString,
          processors: [inMemoryProcessor],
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
            //_version: 4n,
            productItemsCount: productItem.quantity * 3,
          },
          summary,
        );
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
      const { lastEventGlobalPosition } = await eventStore.appendToStream(
        streamName,
        [
          { type: 'ProductItemAdded', data: { productItem } },
        ] as ProductItemAdded[],
      );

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
          event.metadata.globalPosition === lastEventGlobalPosition,
      });

      await using consumer = eventStoreDBEventStoreConsumer({
        scheduler,
        connectionString,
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
            streamPosition: 0n,
            isAfterHandled: true,
            isCheckpointAtGlobalPosition: true,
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
          isAfterHandled:
            metadata.globalPosition > handled.metadata.globalPosition,
          isCheckpointAtGlobalPosition:
            metadata.checkpoint === metadata.globalPosition,
          correlationId: metadata.correlationId,
          causationId: metadata.causationId,
        })),
      );
    },
  );

  void it(
    'in-memory projector created through the consumer sees the session client',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const streamName = `shopping_cart-shoppingCart:${uuid()}`;
      const { lastEventGlobalPosition } = await eventStore.appendToStream(
        streamName,
        [
          { type: 'ProductItemAdded', data: { productItem } },
        ] as ProductItemAdded[],
      );
      const client = eventStoreDB.getClient();
      const seenClients: unknown[] = [];

      await using consumer = eventStoreDBEventStoreConsumer({
        scheduler,
        client,
      });
      consumer.projector<ProductItemAdded>({
        processorId: uuid(),
        projection: projection<ProductItemAdded>({
          name: `session-client-${uuid()}`,
          canHandle: ['ProductItemAdded'],
          handle: (events, context) => {
            if (
              events.some((event) => event.metadata.streamName === streamName)
            )
              seenClients.push(context.session.client);
          },
        }),
        stopAfter: (event) =>
          event.metadata.globalPosition === lastEventGlobalPosition,
      });

      await scheduler.advanceUntil(consumer.start());

      assertEqual(1, seenClients.length);
      assertEqual(client, seenClients[0]);
    },
  );

  void it(
    `in-memory reactor on the event store's consumer appends through that event store`,
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const streamName = `shopping_cart-shoppingCart:${uuid()}`;
      const orderStreamName = `order-${uuid()}`;
      const appendedMessageId = uuid();
      const { lastEventGlobalPosition } = await eventStore.appendToStream(
        streamName,
        [
          { type: 'ProductItemAdded', data: { productItem } },
        ] as ProductItemAdded[],
      );
      await using storeWithContextGenerator = getEventStoreDBEventStore(
        eventStoreDB.getClient(),
        {
          observability: {
            contextGenerator: testObservabilityContextGenerator({
              traceIds: 'append-trace',
              spanIds: 'append-span',
              // EventStoreDB rejects an event id that isn't a UUID
              messageIds: appendedMessageId,
            }),
          },
        },
      );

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
          event.metadata.globalPosition === lastEventGlobalPosition,
      });

      await using consumer = storeWithContextGenerator.consumer({
        scheduler,
        processors: [inMemoryProcessor],
      });

      await scheduler.advanceUntil(consumer.start());

      const {
        events: [stored],
      } = await eventStore.readStream<ProductItemAdded>(orderStreamName);
      assertOk(stored);
      assertEqual(appendedMessageId, stored.metadata.messageId);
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
