import { JSONSerializer } from '@event-driven-io/dumbo';
import {
  sqlite3Pool,
  type SQLite3Connection,
  type SQLitePool,
} from '@event-driven-io/dumbo/sqlite3';
import {
  assertDeepEqual,
  assertMatches,
  assertOk,
  bigIntProcessorCheckpoint,
  Clock,
  getInMemoryDatabase,
  type InMemoryDocumentsCollection,
  inMemoryProjector,
  inMemoryReactor,
  inMemorySingleStreamProjection,
  projections,
  type ReadEvent,
  Scheduler,
} from '@event-driven-io/emmett';
import path from 'path';
import { fileURLToPath } from 'url';
import { v4 as uuid } from 'uuid';
import { beforeEach, describe, it, onTestFinished } from 'vitest';
import { sqlite3EventStoreDriver } from '../../../../sqlite3';
import type {
  ProductItemAdded,
  ShoppingCartConfirmed,
} from '../../../../testing/shoppingCart.domain';
import { deleteSQLiteDatabaseFiles } from '../../testing/sqliteTestDatabase';
import { createEventStoreSchema } from '../../../../eventStore/schema';
import {
  getSQLiteEventStore,
  type SQLiteEventStore,
} from '../../../../eventStore/SQLiteEventStore';
import { sqliteEventStoreConsumer } from '../../../../eventStore/consumers/sqliteEventStoreConsumer';
import { sqliteProjection } from '../../../../eventStore/projections';

const withDeadline = { timeout: 30000 };

void describe('SQLite event store started consumer', () => {
  const testDatabasePath = path.dirname(fileURLToPath(import.meta.url));
  const fileName = path.resolve(
    testDatabasePath,
    'inMemory.projections.test.db',
  );
  const productItem = { price: 10, productId: uuid(), quantity: 10 };
  const confirmedAt = Clock.nowDate();
  const database = getInMemoryDatabase();

  let pool: SQLitePool<SQLite3Connection>;
  let eventStore: SQLiteEventStore;
  let summaries: InMemoryDocumentsCollection<ShoppingCartSummary>;

  beforeEach(async () => {
    pool = sqlite3Pool({
      fileName,
      transactionOptions: { allowNestedTransactions: true },
    });
    eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      schema: { autoMigration: 'None' },
      fileName,
      pool,
    });
    summaries = database.collection(shoppingCartsSummaryCollectionName);
    await createEventStoreSchema({
      pool: sqlite3Pool({ fileName, serializer: JSONSerializer }),
    });

    onTestFinished(async () => {
      await eventStore.close();
      await pool.close();
      deleteSQLiteDatabaseFiles(fileName);
    });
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

        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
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
        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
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
        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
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
        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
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
        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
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

        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
          processors: [inMemoryProcessor()],
        });

        await scheduler.advanceUntil(consumer.start());

        await consumer.close();

        await using newConsumer = sqliteEventStoreConsumer({
          scheduler,
          driver: sqlite3EventStoreDriver,
          fileName,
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

      await using consumer = sqliteEventStoreConsumer({
        scheduler,
        driver: sqlite3EventStoreDriver,
        fileName,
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
            globalPosition: bigIntProcessorCheckpoint(2n),
            checkpoint: bigIntProcessorCheckpoint(2n),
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
          globalPosition: metadata.globalPosition,
          checkpoint: metadata.checkpoint,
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
      const { lastEventGlobalPosition } = await eventStore.appendToStream(
        streamName,
        [
          { type: 'ProductItemAdded', data: { productItem } },
        ] as ProductItemAdded[],
      );
      const inlineProjected: ReadEvent<ProductItemAdded>[] = [];
      await using storeWithInlineProjection = getSQLiteEventStore({
        driver: sqlite3EventStoreDriver,
        schema: { autoMigration: 'None' },
        fileName,
        pool,
        projections: projections.inline([
          sqliteProjection<ProductItemAdded>({
            name: `orders-${uuid()}`,
            canHandle: ['ProductItemAdded'],
            handle: (events) => {
              inlineProjected.push(...events);
            },
          }),
        ]),
      });

      const inMemoryProcessor = inMemoryReactor<ProductItemAdded>({
        processorId: uuid(),
        eachMessage: async (message, context) => {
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

      await using consumer = storeWithInlineProjection.consumer({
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
