import { JSONSerializer } from '@event-driven-io/dumbo';
import {
  sqlite3Pool,
  type SQLite3Connection,
  type SQLitePool,
} from '@event-driven-io/dumbo/sqlite3';
import {
  assertDeepEqual,
  assertRejects,
  bigIntProcessorCheckpoint,
  type Event,
  Scheduler,
} from '@event-driven-io/emmett';
import path from 'path';
import { fileURLToPath } from 'url';
import { v4 as uuid } from 'uuid';
import { beforeEach, describe, it, onTestFinished } from 'vitest';
import {
  sqlite3EventStoreDriver,
  type SQLite3EventStoreOptions,
} from '../../../../sqlite3';
import { deleteSQLiteDatabaseFiles } from '../../testing/sqliteTestDatabase';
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
  const testDatabasePath = path.dirname(fileURLToPath(import.meta.url));
  const fileName = path.resolve(testDatabasePath, `awaiters.test.db`);

  let pool: SQLitePool<SQLite3Connection>;

  const config: SQLite3EventStoreOptions = {
    driver: sqlite3EventStoreDriver,
    schema: { autoMigration: 'None' },
    fileName,
  };

  let eventStore: SQLiteEventStore;

  beforeEach(() => {
    pool = sqlite3Pool({
      fileName,
      transactionOptions: { allowNestedTransactions: true },
    });
    eventStore = getSQLiteEventStore({ ...config, pool });
    onTestFinished(async () => {
      await eventStore.close();
      await pool.close();
      deleteSQLiteDatabaseFiles(fileName);
    });
    return createEventStoreSchema({
      pool: sqlite3Pool({ fileName, serializer: JSONSerializer }),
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
        driver: sqlite3EventStoreDriver,
        fileName,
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
        driver: sqlite3EventStoreDriver,
        fileName,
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
        driver: sqlite3EventStoreDriver,
        fileName,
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
