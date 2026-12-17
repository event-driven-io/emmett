import { v4 as uuid } from 'uuid';
import { beforeEach, describe, it, onTestFinished } from 'vitest';
import {
  getInMemoryDatabase,
  type InMemoryDocumentsCollection,
} from '../../database';
import { inMemoryProjector } from '../../processors';
import { assertDeepEqual, assertMatches } from '../../testing';
import type { Event, ReadEvent } from '../../typing';
import {
  getInMemoryEventStore,
  type InMemoryEventStore,
} from '../inMemoryEventStore';
import { inMemorySingleStreamProjection } from '../projections';
import { Clock, Scheduler } from '../../utils';

const withDeadline = { timeout: 30000 };

void describe('In-memory event store started consumer', () => {
  const productItem = { price: 10, productId: uuid(), quantity: 10 };
  const confirmedAt = Clock.nowDate();
  const database = getInMemoryDatabase();

  let eventStore: InMemoryEventStore;
  let summaries: InMemoryDocumentsCollection<ShoppingCartSummary>;

  beforeEach(() => {
    eventStore = getInMemoryEventStore();
    onTestFinished(() => eventStore.close());
    summaries = database.collection(shoppingCartsSummaryCollectionName);
  });

  void describe('eachMessage', () => {
    void it(
      'handles all events appended to event store BEFORE projector was started',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const streamName = `shopping_cart-shoppingCart:${uuid()}`;
        const appendResult = await eventStore.appendToStream(streamName, [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
        ] as ShoppingCartSummaryEvent[]);

        const inMemoryProcessor = inMemoryProjector<ShoppingCartSummaryEvent>({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
          connectionOptions: { database },
          stopAfter: (event) =>
            event.metadata.globalPosition ===
            appendResult.lastEventGlobalPosition,
        });

        await using consumer = eventStore.consumer({
          scheduler,
          processors: [inMemoryProcessor],
        });

        await scheduler.advanceUntil(consumer.start());

        assertMatches(
          {
            _id: streamName,
            status: 'confirmed',
            productItemsCount: productItem.quantity,
          },
          await summaries.findOne((d) => d._id === streamName),
        );
      },
    );

    void it(
      'handles all events appended to event store AFTER projector was started',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const streamName = `shopping_cart-shoppingCart:${uuid()}`;
        const inMemoryProcessor = inMemoryProjector<ShoppingCartSummaryEvent>({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
          connectionOptions: { database },
        });
        await using consumer = eventStore.consumer({
          scheduler,
          processors: [inMemoryProcessor],
        });

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
        ] as ShoppingCartSummaryEvent[]);

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        assertMatches(
          {
            _id: streamName,
            status: 'confirmed',
            productItemsCount: productItem.quantity,
          },
          await summaries.findOne((d) => d._id === streamName),
        );
      },
    );

    void it(
      'handles ONLY events AFTER provided global position',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const streamName = `shopping_cart-shoppingCart:${uuid()}`;
        const { lastEventGlobalPosition: startPosition } =
          await eventStore.appendToStream(streamName, [
            { type: 'ProductItemAdded', data: { productItem } },
            { type: 'ProductItemAdded', data: { productItem } },
          ] as ShoppingCartSummaryEvent[]);

        const inMemoryProcessor = inMemoryProjector<ShoppingCartSummaryEvent>({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
          connectionOptions: { database },
          startFrom: { lastCheckpoint: startPosition },
        });
        await using consumer = eventStore.consumer({
          scheduler,
          processors: [inMemoryProcessor],
        });

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
        ] as ShoppingCartSummaryEvent[]);

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        assertMatches(
          {
            _id: streamName,
            status: 'confirmed',
            productItemsCount: productItem.quantity,
          },
          await summaries.findOne((d) => d._id === streamName),
        );
      },
    );

    void it(
      'handles all events when CURRENT position is NOT stored',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const streamName = `shopping_cart-shoppingCart:${uuid()}`;
        await eventStore.appendToStream(streamName, [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ProductItemAdded', data: { productItem } },
        ] as ShoppingCartSummaryEvent[]);

        const inMemoryProcessor = inMemoryProjector<ShoppingCartSummaryEvent>({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
          connectionOptions: { database },
          startFrom: 'CURRENT',
        });
        await using consumer = eventStore.consumer({
          scheduler,
          processors: [inMemoryProcessor],
        });

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
        ] as ShoppingCartSummaryEvent[]);

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        assertMatches(
          {
            _id: streamName,
            status: 'confirmed',
            productItemsCount: productItem.quantity * 3,
          },
          await summaries.findOne((d) => d._id === streamName),
        );
      },
    );

    void it(
      'handles only new events when CURRENT position is stored for restarted consumer',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const streamName = `shopping_cart-shoppingCart:${uuid()}`;
        const { lastEventGlobalPosition: startPosition } =
          await eventStore.appendToStream(streamName, [
            { type: 'ProductItemAdded', data: { productItem } },
            { type: 'ProductItemAdded', data: { productItem } },
          ] as ShoppingCartSummaryEvent[]);

        const inMemoryProcessor = inMemoryProjector<ShoppingCartSummaryEvent>({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
          connectionOptions: { database },
          startFrom: 'CURRENT',
          stopAfter: (event) => event.metadata.globalPosition === startPosition,
        });
        await using consumer = eventStore.consumer({
          scheduler,
          processors: [inMemoryProcessor],
        });

        await scheduler.advanceUntil(consumer.start());
        await consumer.stop();

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
        ] as ShoppingCartSummaryEvent[]);

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        assertMatches(
          {
            _id: streamName,
            status: 'confirmed',
            productItemsCount: productItem.quantity * 3,
          },
          await summaries.findOne((d) => d._id === streamName),
        );
      },
    );

    void it(
      'handles only new events when CURRENT position is stored for a new consumer',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const streamName = `shopping_cart-shoppingCart:${uuid()}`;
        const { lastEventGlobalPosition: startPosition } =
          await eventStore.appendToStream(streamName, [
            { type: 'ProductItemAdded', data: { productItem } },
            { type: 'ProductItemAdded', data: { productItem } },
          ] as ShoppingCartSummaryEvent[]);

        const processorId = uuid();
        const inMemoryProcessor = () =>
          inMemoryProjector<ShoppingCartSummaryEvent>({
            processorId,
            projection: shoppingCartsSummaryProjection,
            connectionOptions: { database },
            startFrom: 'CURRENT',
            stopAfter: (event) =>
              event.metadata.globalPosition === startPosition,
          });

        await using consumer = eventStore.consumer({
          scheduler,
          processors: [inMemoryProcessor()],
        });

        await scheduler.advanceUntil(consumer.start());

        await consumer.close();

        await using newConsumer = eventStore.consumer({
          scheduler,
          processors: [inMemoryProcessor()],
        });

        void newConsumer.start();
        await newConsumer.whenStarted();

        await eventStore.appendToStream(streamName, [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
        ] as ShoppingCartSummaryEvent[]);

        await scheduler.advanceUntil(newConsumer.whenCaughtUp());

        assertMatches(
          {
            _id: streamName,
            status: 'confirmed',
            productItemsCount: productItem.quantity * 3,
          },
          await summaries.findOne((d) => d._id === streamName),
        );
      },
    );
  });

  void it(
    'removes documents left from a previous run when projection is rebuilt with truncateOnStart',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const rebuiltDatabase = getInMemoryDatabase();
      const rebuiltSummaries = rebuiltDatabase.collection<ShoppingCartSummary>(
        shoppingCartsSummaryCollectionName,
      );
      const staleStreamName = `shopping_cart-shoppingCart:${uuid()}`;
      await rebuiltSummaries.insertOne({
        _id: staleStreamName,
        status: 'pending',
        productItemsCount: 1,
      });

      const streamName = `shopping_cart-shoppingCart:${uuid()}`;
      const appendResult = await eventStore.appendToStream(streamName, [
        { type: 'ProductItemAdded', data: { productItem } },
      ] as ShoppingCartSummaryEvent[]);

      const inMemoryProcessor = inMemoryProjector<ShoppingCartSummaryEvent>({
        processorId: uuid(),
        projection: shoppingCartsSummaryProjection,
        connectionOptions: { database: rebuiltDatabase },
        truncateOnStart: true,
        stopAfter: (event) =>
          event.metadata.globalPosition ===
          appendResult.lastEventGlobalPosition,
      });

      await using consumer = eventStore.consumer({
        scheduler,
        processors: [inMemoryProcessor],
      });

      await scheduler.advanceUntil(consumer.start());

      assertDeepEqual(
        [
          {
            _id: streamName,
            _version: 1n,
            status: 'pending',
            productItemsCount: productItem.quantity,
          } as ShoppingCartSummary,
        ],
        await rebuiltSummaries.find(),
      );
    },
  );
});

type ProductItemAdded = Event<
  'ProductItemAdded',
  { productItem: { price: number; productId: string; quantity: number } }
>;
type ShoppingCartConfirmed = Event<
  'ShoppingCartConfirmed',
  { confirmedAt: Date }
>;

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
      return { ...document, status: 'confirmed' };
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
