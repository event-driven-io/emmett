import type { DurableObjectStorage } from '@cloudflare/workers-types';
import {
  cloudflareDurableObjectSQLitePool,
  type CloudflareDurableObjectSQLiteConnectionPool,
} from '@event-driven-io/dumbo/cloudflare';
import {
  assertDeepEqual,
  assertRejects,
  bigIntProcessorCheckpoint,
  type Event,
  Scheduler,
} from '@event-driven-io/emmett';
import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { v4 as uuid } from 'uuid';
import { aroundEach, describe, it } from 'vitest';
import {
  durableObjectEventStoreDriver,
  type DurableObjectEventStoreOptions,
} from '../..';
import { createEventStoreSchema } from '../../../../eventStore/schema';
import {
  getSQLiteEventStore,
  type SQLiteEventStore,
} from '../../../../eventStore/SQLiteEventStore';
import { sqliteEventStoreConsumer } from '../../../../eventStore/consumers/sqliteEventStoreConsumer';

type GuestStayEvent = Event<
  'GuestCheckedIn' | 'GuestCheckedOut',
  { guestId: string }
>;

const withDeadline = { timeout: 30000 };

void describe('waiting for a SQLite consumer to catch up in a test', () => {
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
      const config: DurableObjectEventStoreOptions = {
        driver: durableObjectEventStoreDriver,
        schema: { autoMigration: 'None' },
        storage,
      };
      eventStore = getSQLiteEventStore({ ...config, pool });
      await createEventStoreSchema({
        pool: cloudflareDurableObjectSQLitePool({ storage }),
      });

      try {
        await runTest();
      } finally {
        await eventStore.close();
        await pool.close();
      }
    });
  });

  void it(
    'lets a test append after start and assert once the consumer has caught up',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      // Given
      const processed: GuestStayEvent[] = [];
      await using consumer = sqliteEventStoreConsumer({
        scheduler,
        driver: durableObjectEventStoreDriver,
        storage,
      });
      consumer.reactor<GuestStayEvent>({
        processorId: uuid(),
        eachMessage: (event) => {
          processed.push(event);
        },
      });

      const guestId = uuid();
      const events: GuestStayEvent[] = [
        { type: 'GuestCheckedIn', data: { guestId } },
        { type: 'GuestCheckedOut', data: { guestId } },
      ];

      // When
      void consumer.start();
      await consumer.whenStarted();

      await eventStore.appendToStream(`guestStay-${guestId}`, events);

      await scheduler.advanceUntil(consumer.whenCaughtUp());

      // Then
      const { events: stored } = await eventStore.readStream<GuestStayEvent>(
        `guestStay-${guestId}`,
      );
      assertDeepEqual(stored, processed);
    },
  );

  void it(
    'lets a test wait for a specific appended position',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      // Given
      const processed: GuestStayEvent[] = [];
      await using consumer = sqliteEventStoreConsumer({
        scheduler,
        driver: durableObjectEventStoreDriver,
        storage,
      });
      consumer.reactor<GuestStayEvent>({
        processorId: uuid(),
        eachMessage: (event) => {
          processed.push(event);
        },
      });

      const guestId = uuid();
      const events: GuestStayEvent[] = [
        { type: 'GuestCheckedIn', data: { guestId } },
        { type: 'GuestCheckedOut', data: { guestId } },
      ];

      // When
      void consumer.start();
      await consumer.whenStarted();

      const appendResult = await eventStore.appendToStream(
        `guestStay-${guestId}`,
        events,
      );

      await scheduler.advanceUntil(
        consumer.whenProcessed(appendResult.lastEventGlobalPosition),
      );

      // Then
      const { events: stored } = await eventStore.readStream<GuestStayEvent>(
        `guestStay-${guestId}`,
      );
      assertDeepEqual(stored, processed);
    },
  );

  void it(
    'fails fast with a clear error instead of hanging when the point is never reached',
    withDeadline,
    async () => {
      // Given
      const scheduler = Scheduler.fixed();
      await using consumer = sqliteEventStoreConsumer({
        scheduler,
        driver: durableObjectEventStoreDriver,
        storage,
      });
      consumer.reactor<GuestStayEvent>({
        processorId: uuid(),
        eachMessage: () => {},
      });

      const guestId = uuid();
      await eventStore.appendToStream(`guestStay-${guestId}`, [
        { type: 'GuestCheckedIn', data: { guestId } },
      ]);

      void consumer.start();
      await consumer.whenStarted();

      // When
      await assertRejects(
        // When
        scheduler.advanceUntil(
          consumer.whenProcessed(bigIntProcessorCheckpoint(9_999_999_999n), {
            timeout: 200,
          }),
        ),
      );
    },
  );
});
