import {
  assertDeepEqual,
  assertEqual,
  assertMatches,
  assertNotEqual,
  assertTrue,
  Clock,
  type ReadEvent,
  Scheduler,
} from '@event-driven-io/emmett';
import {
  pongoClient,
  type PongoClient,
  type PongoCollection,
} from '@event-driven-io/pongo';
import { v4 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, it, onTestFinished } from 'vitest';
import {
  sharedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../../testing/postgreSQLTestDatabase';
import type {
  ProductItemAdded,
  ShoppingCartConfirmed,
  ShoppingCartEvent,
} from '../../testing/shoppingCart.domain';
import {
  getPostgreSQLEventStore,
  type PostgresEventStore,
} from '../postgreSQLEventStore';
import { pongoSingleStreamProjection } from '../projections';
import { postgreSQLEventStoreConsumer } from './postgreSQLEventStoreConsumer';
import type { PostgreSQLProjectorOptions } from './postgreSQLProcessor';
import { pgEventStoreDriver } from '../../pg';

const withDeadline = { timeout: 30000 };

void describe('PostgreSQL event store started consumer', () => {
  let database: PostgreSQLTestDatabase;
  let connectionString: string;
  let eventStore: PostgresEventStore;
  let pongo: PongoClient;
  let summaries: PongoCollection<ShoppingCartSummary>;
  const productItem = { price: 10, productId: uuid(), quantity: 10 };
  const confirmedAt = Clock.nowDate();

  beforeAll(async () => {
    database = await sharedPostgreSQLDatabase();
    connectionString = database.connectionString;
    eventStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: connectionString,
    });
    pongo = pongoClient({
      connectionString,
      driver: pgEventStoreDriver.pongoDriver,
      connectionOptions: {
        transactionOptions: {
          allowNestedTransactions: true,
        },
      },
    });
    summaries = pongo.db().collection(shoppingCartsSummaryCollectionName);
    await eventStore.schema.migrate();
  });

  afterAll(async () => {
    await eventStore?.close();
    await pongo?.close();
    await database?.close();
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

        // When
        await using consumer = postgreSQLEventStoreConsumer<ShoppingCartEvent>({
          scheduler,
          connectionString,
        });
        consumer.projector<ShoppingCartSummaryEvent>({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
          stopAfter: (event) =>
            event.metadata.globalPosition ===
            appendResult.lastEventGlobalPosition,
        });

        await scheduler.advanceUntil(consumer.start());

        const summary = await summaries.findOne({ _id: streamName });

        assertDeepEqual(
          {
            _id: streamName,
            status: 'confirmed',
            _version: 1n, // because it captures the whole batch of events as one operation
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
        await using consumer = postgreSQLEventStoreConsumer({
          scheduler: Scheduler.fixed(),
          connectionString,
        });
        consumer.projector({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
        });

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

        const summary = await summaries.findOne({ _id: streamName });

        assertDeepEqual(
          {
            _id: streamName,
            status: 'confirmed',
            _version: 1n, // because it captures the whole batch of events as one operation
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

        // When
        await using consumer = postgreSQLEventStoreConsumer({
          scheduler: Scheduler.fixed(),
          connectionString,
        });
        consumer.projector({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
          startFrom: {
            lastCheckpoint: startPosition,
          },
        });

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await consumer.whenCaughtUp();

        const summary = await summaries.findOne({ _id: streamName });

        assertDeepEqual(
          {
            _id: streamName,
            status: 'confirmed',
            _version: 1n, // because it captures the whole batch of events as one operation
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

        // When
        await using consumer = postgreSQLEventStoreConsumer({
          scheduler: Scheduler.fixed(),
          connectionString,
        });
        consumer.projector({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
          startFrom: 'CURRENT',
        });

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await consumer.whenCaughtUp();

        const summary = await summaries.findOne({ _id: streamName });

        // _version is not asserted here because the pre-existing events and
        // the ones appended after start may land in one or two poll batches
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
        const { lastEventGlobalPosition: startPosition } =
          await eventStore.appendToStream(streamName, initialEvents);

        const events: ShoppingCartSummaryEvent[] = [
          { type: 'ProductItemAdded', data: { productItem } },
          {
            type: 'ShoppingCartConfirmed',
            data: { confirmedAt },
          },
        ];

        // When
        await using consumer = postgreSQLEventStoreConsumer({
          scheduler,
          connectionString,
        });
        consumer.projector({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
          startFrom: 'CURRENT',
          stopAfter: (event) => event.metadata.globalPosition === startPosition,
        });

        await scheduler.advanceUntil(consumer.start());
        await consumer.stop();

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await consumer.whenCaughtUp();

        const summary = await summaries.findOne({ _id: streamName });

        assertDeepEqual(
          {
            _id: streamName,
            status: 'confirmed',
            _version: 2n, // because it captures the whole batch of events as one operation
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
        const { lastEventGlobalPosition: startPosition } =
          await eventStore.appendToStream(streamName, initialEvents);

        const events: ShoppingCartSummaryEvent[] = [
          { type: 'ProductItemAdded', data: { productItem } },
          {
            type: 'ShoppingCartConfirmed',
            data: { confirmedAt },
          },
        ];

        const processorOptions: PostgreSQLProjectorOptions<ShoppingCartSummaryEvent> =
          {
            processorId: uuid(),
            projection: shoppingCartsSummaryProjection,
            startFrom: 'CURRENT',
            stopAfter: (event) =>
              event.metadata.globalPosition === startPosition,
          };

        // When
        await using consumer = postgreSQLEventStoreConsumer({
          scheduler,
          connectionString,
        });

        consumer.projector<ShoppingCartSummaryEvent>(processorOptions);

        await scheduler.advanceUntil(consumer.start());

        await consumer.close();

        await using newConsumer = postgreSQLEventStoreConsumer({
          scheduler: Scheduler.fixed(),
          connectionString,
        });
        newConsumer.projector<ShoppingCartSummaryEvent>(processorOptions);

        void newConsumer.start();
        await newConsumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await newConsumer.whenCaughtUp();

        const summary = await summaries.findOne({ _id: streamName });

        assertDeepEqual(
          {
            _id: streamName,
            status: 'confirmed',
            _version: 2n, // because it captures the whole batch of events as one operation
            productItemsCount: productItem.quantity * 3,
          },
          summary,
        );
      },
    );
  });

  void describe('created by the event store', () => {
    void it(
      'catches up with events appended before it was started',
      withDeadline,
      async () => {
        // Given
        const shoppingCartId = `shoppingCart:${uuid()}`;
        const streamName = `shopping_cart-${shoppingCartId}`;
        const events: ShoppingCartSummaryEvent[] = [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
        ];
        await eventStore.appendToStream(streamName, events);

        // When
        await using consumer = eventStore.consumer({
          scheduler: Scheduler.fixed(),
        });
        consumer.projector<ShoppingCartSummaryEvent>({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
        });

        void consumer.start();

        await consumer.whenCaughtUp();

        const summary = await summaries.findOne({ _id: streamName });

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
      'leaves the event store usable after it was closed',
      withDeadline,
      async () => {
        // Given
        await using store = getPostgreSQLEventStore({
          driver: pgEventStoreDriver,
          connectionString: connectionString,
        });
        const shoppingCartId = `shoppingCart:${uuid()}`;
        const streamName = `shopping_cart-${shoppingCartId}`;

        const consumer = store.consumer({ scheduler: Scheduler.fixed() });
        consumer.reactor<ShoppingCartSummaryEvent>({
          processorId: uuid(),
          eachMessage: () => {},
        });

        // When
        void consumer.start();
        await consumer.whenStarted();

        // Then
        await store.appendToStream(streamName, [
          { type: 'ProductItemAdded', data: { productItem } },
        ] as ShoppingCartSummaryEvent[]);

        const { events, streamExists } =
          await store.readStream<ShoppingCartSummaryEvent>(streamName);

        assertTrue(streamExists);
        assertEqual(1, events.length);

        await store.close();
      },
    );

    void it('is a separate instance on each call', withDeadline, async () => {
      const scheduler = Scheduler.fixed();
      // Given
      const shoppingCartId = `shoppingCart:${uuid()}`;
      const streamName = `shopping_cart-${shoppingCartId}`;

      await using first = eventStore.consumer({ scheduler });
      await using second = eventStore.consumer({ scheduler });

      assertNotEqual(first.consumerId, second.consumerId);

      const firstHandled: string[] = [];
      const secondHandled: string[] = [];

      first.reactor<ShoppingCartSummaryEvent>({
        processorId: uuid(),
        eachMessage: (message) => {
          if (message.metadata.streamName === streamName)
            firstHandled.push(message.type);
        },
      });
      second.reactor<ShoppingCartSummaryEvent>({
        processorId: uuid(),
        eachMessage: (message) => {
          if (message.metadata.streamName === streamName)
            secondHandled.push(message.type);
        },
      });

      const firstPromise = scheduler.advanceUntil(first.start());
      const secondPromise = scheduler.advanceUntil(second.start());
      onTestFinished(async () => {
        await Promise.all([firstPromise, secondPromise]);
      });
      await first.whenStarted();
      await second.whenStarted();

      await eventStore.appendToStream(streamName, [
        { type: 'ProductItemAdded', data: { productItem } },
      ] as ShoppingCartSummaryEvent[]);

      await first.whenCaughtUp();
      await second.whenCaughtUp();

      assertDeepEqual(['ProductItemAdded'], firstHandled);
      assertDeepEqual(['ProductItemAdded'], secondHandled);

      // Then closing the first one leaves the second one consuming
      await first.close();
      await firstPromise;

      await eventStore.appendToStream(streamName, [
        { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
      ] as ShoppingCartSummaryEvent[]);

      await second.whenCaughtUp();

      assertDeepEqual(['ProductItemAdded'], firstHandled);
      assertDeepEqual(
        ['ProductItemAdded', 'ShoppingCartConfirmed'],
        secondHandled,
      );
    });
  });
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

const shoppingCartsSummaryProjection = pongoSingleStreamProjection({
  collectionName: shoppingCartsSummaryCollectionName,
  evolve,
  canHandle: ['ProductItemAdded', 'ShoppingCartConfirmed'],
  initialState: () => ({
    status: 'pending',
    productItemsCount: 0,
  }),
});
