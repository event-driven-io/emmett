import type { DurableObjectStorage } from '@cloudflare/workers-types';
import { JSONSerializer } from '@event-driven-io/dumbo';
import {
  cloudflareDurableObjectSQLitePool,
  type CloudflareDurableObjectSQLiteConnectionPool,
} from '@event-driven-io/dumbo/cloudflare';
import {
  assertDeepEqual,
  assertMatches,
  Clock,
  type ReadEvent,
  Scheduler,
} from '@event-driven-io/emmett';
import { pongoClient } from '@event-driven-io/pongo';
import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { v4 as uuid } from 'uuid';
import { aroundEach, describe, it } from 'vitest';
import {
  durableObjectEventStoreDriver,
  type DurableObjectEventStoreDriver,
} from '../..';
import type {
  ProductItemAdded,
  ShoppingCartConfirmed,
} from '../../../../testing/shoppingCart.domain';
import { createEventStoreSchema } from '../../../../eventStore/schema';
import {
  getSQLiteEventStore,
  type SQLiteEventStore,
} from '../../../../eventStore/SQLiteEventStore';
import { pongoSingleStreamProjection } from '../../../../eventStore/projections';
import { sqliteEventStoreConsumer } from '../../../../eventStore/consumers/sqliteEventStoreConsumer';
import type { SQLiteProjectorOptions } from '../../../../eventStore/consumers/sqliteProcessor';
import { pongoDriverOf } from '../../../../eventStore/eventStoreDriver';

const withDeadline = { timeout: 30000 };

void describe('SQLite event store started consumer', () => {
  const productItem = { price: 10, productId: uuid(), quantity: 10 };
  const confirmedAt = Clock.nowDate();

  let storage: DurableObjectStorage;
  let pool: CloudflareDurableObjectSQLiteConnectionPool;
  let eventStore: SQLiteEventStore;

  aroundEach(async (runTest) => {
    const stub = env.TEST_OBJECT.get(env.TEST_OBJECT.newUniqueId());

    await runInDurableObject(stub, async (_instance, state) => {
      storage = state.storage;
      pool = cloudflareDurableObjectSQLitePool({
        storage,
        transactionOptions: { allowNestedTransactions: true },
      });
      eventStore = getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        schema: { autoMigration: 'None' },
        storage,
        pool,
      });

      try {
        await createEventStoreSchema({
          pool: cloudflareDurableObjectSQLitePool({
            storage,
            serialization: { serializer: JSONSerializer },
          }),
        });
        await runTest();
      } finally {
        await eventStore.close();
        await pool.close();
      }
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

        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: durableObjectEventStoreDriver,
          storage,
        });
        consumer.projector<ShoppingCartSummaryEvent>({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
          stopAfter: (event) =>
            event.metadata.globalPosition ===
            appendResult.lastEventGlobalPosition,
        });

        await scheduler.advanceUntil(consumer.start());

        assertDeepEqual(
          {
            _id: streamName,
            status: 'confirmed',
            _version: 1n,
            productItemsCount: productItem.quantity,
          },
          await summaryFor(streamName),
        );
      },
    );

    void it(
      'handles all events appended to event store AFTER projector was started',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const streamName = `shopping_cart-shoppingCart:${uuid()}`;
        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: durableObjectEventStoreDriver,
          storage,
        });
        consumer.projector<ShoppingCartSummaryEvent>({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
        });

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
        ] as ShoppingCartSummaryEvent[]);

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        assertDeepEqual(
          {
            _id: streamName,
            status: 'confirmed',
            _version: 1n,
            productItemsCount: productItem.quantity,
          },
          await summaryFor(streamName),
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

        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: durableObjectEventStoreDriver,
          storage,
        });
        consumer.projector<ShoppingCartSummaryEvent>({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
          startFrom: { lastCheckpoint: startPosition },
        });

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
        ] as ShoppingCartSummaryEvent[]);

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        assertDeepEqual(
          {
            _id: streamName,
            status: 'confirmed',
            _version: 1n,
            productItemsCount: productItem.quantity,
          },
          await summaryFor(streamName),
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

        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: durableObjectEventStoreDriver,
          storage,
        });
        consumer.projector<ShoppingCartSummaryEvent>({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
          startFrom: 'CURRENT',
        });

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
        ] as ShoppingCartSummaryEvent[]);

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        // _version is not asserted here because the pre-existing events and
        // the ones appended after start may land in one or two poll batches
        assertMatches(
          {
            _id: streamName,
            status: 'confirmed',
            productItemsCount: productItem.quantity * 3,
          },
          await summaryFor(streamName),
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

        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: durableObjectEventStoreDriver,
          storage,
        });
        consumer.projector<ShoppingCartSummaryEvent>({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
          startFrom: 'CURRENT',
          stopAfter: (event) => event.metadata.globalPosition === startPosition,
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

        assertDeepEqual(
          {
            _id: streamName,
            status: 'confirmed',
            _version: 2n,
            productItemsCount: productItem.quantity * 3,
          },
          await summaryFor(streamName),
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

        const processorOptions: SQLiteProjectorOptions<
          ShoppingCartSummaryEvent,
          ShoppingCartSummaryEvent,
          DurableObjectEventStoreDriver
        > = {
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
          startFrom: 'CURRENT',
          stopAfter: (event) => event.metadata.globalPosition === startPosition,
        };

        await using consumer = sqliteEventStoreConsumer({
          scheduler,
          driver: durableObjectEventStoreDriver,
          storage,
        });

        consumer.projector<ShoppingCartSummaryEvent>(processorOptions);

        await scheduler.advanceUntil(consumer.start());

        await consumer.close();

        await using newConsumer = sqliteEventStoreConsumer({
          scheduler,
          driver: durableObjectEventStoreDriver,
          storage,
        });
        newConsumer.projector<ShoppingCartSummaryEvent>(processorOptions);

        void newConsumer.start();
        await newConsumer.whenStarted();

        await eventStore.appendToStream(streamName, [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
        ] as ShoppingCartSummaryEvent[]);

        await scheduler.advanceUntil(newConsumer.whenCaughtUp());

        assertDeepEqual(
          {
            _id: streamName,
            status: 'confirmed',
            _version: 2n,
            productItemsCount: productItem.quantity * 3,
          },
          await summaryFor(streamName),
        );
      },
    );
  });

  void describe('created by the event store', () => {
    void it(
      'catches up with events appended before it was started',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const streamName = `shopping_cart-shoppingCart:${uuid()}`;
        await eventStore.appendToStream(streamName, [
          { type: 'ProductItemAdded', data: { productItem } },
          { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
        ] as ShoppingCartSummaryEvent[]);

        await using consumer = eventStore.consumer({
          scheduler,
          schema: { autoMigration: 'CreateOrUpdate' },
        });
        consumer.projector<ShoppingCartSummaryEvent>({
          processorId: uuid(),
          projection: shoppingCartsSummaryProjection,
        });

        void consumer.start();

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        assertMatches(
          {
            _id: streamName,
            status: 'confirmed',
            productItemsCount: productItem.quantity,
          },
          await summaryFor(streamName),
        );
      },
    );
  });

  const summaryFor = (streamName: string) =>
    pool.withConnection(async (connection) => {
      const driver = pongoDriverOf(durableObjectEventStoreDriver);
      const pongo = pongoClient({ driver, connectionOptions: { connection } });
      try {
        return await pongo
          .db()
          .collection<ShoppingCartSummary>(shoppingCartsSummaryCollectionName)
          .findOne({ _id: streamName });
      } finally {
        await pongo.close();
      }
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
      return { ...document, status: 'confirmed' };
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
