import { dumbo, type Dumbo } from '@event-driven-io/dumbo';
import { sqlite3DumboDriver } from '@event-driven-io/dumbo/sqlite3';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertTrue,
  type Event,
  Scheduler,
} from '@event-driven-io/emmett';
import path from 'path';
import { fileURLToPath } from 'url';
import { v4 as uuid } from 'uuid';
import { beforeEach, describe, it, onTestFinished } from 'vitest';
import {
  sqlite3EventStoreDriver,
  type SQLite3EventStoreDriver,
} from '../../../../sqlite3';
import { deleteSQLiteDatabaseFiles } from '../../testing/sqliteTestDatabase';
import {
  getSQLiteEventStore,
  type SQLiteEventStore,
} from '../../../../eventStore/SQLiteEventStore';
import {
  sqliteEventStoreConsumer,
  type SQLiteEventStoreConsumer,
} from '../../../../eventStore/consumers/sqliteEventStoreConsumer';
import type { SQLiteProcessorConnectionOptions } from '../../../../eventStore/consumers/sqliteProcessor';

const withDeadline = { timeout: 30000 };

type GuestCheckedIn = Event<'GuestCheckedIn', { guestId: string }>;
type GuestCheckedOut = Event<'GuestCheckedOut', { guestId: string }>;

void describe('SQLite processor pool', () => {
  const testDatabasePath = path.dirname(fileURLToPath(import.meta.url));
  const fileName = path.resolve(testDatabasePath, 'processorPool.test.db');
  const otherFileName = path.resolve(
    testDatabasePath,
    'processorPool.other.test.db',
  );

  let eventStore: SQLiteEventStore;
  let otherEventStore: SQLiteEventStore;

  beforeEach(async () => {
    eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName,
    });
    await eventStore.schema.migrate();

    otherEventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName: otherFileName,
    });
    await otherEventStore.schema.migrate();

    onTestFinished(async () => {
      await eventStore.close();
      await otherEventStore.close();
      deleteSQLiteDatabaseFiles(fileName);
      deleteSQLiteDatabaseFiles(otherFileName);
    });
  });

  const poolSeenBy = async (
    processorFileName?: string,
  ): Promise<{
    consumerPool: Dumbo;
    seenPool: Dumbo | undefined;
    handled: number;
  }> => {
    const consumerPool = dumbo({
      driver: sqlite3DumboDriver,
      fileName,
      transactionOptions: { allowNestedTransactions: true },
    });
    onTestFinished(() => consumerPool.close());

    let seenPool: Dumbo | undefined;
    let handled = 0;

    const scheduler = Scheduler.fixed();
    await using consumer = sqliteEventStoreConsumer<
      GuestCheckedIn,
      SQLite3EventStoreDriver
    >({
      scheduler,
      driver: sqlite3EventStoreDriver,
      pool: consumerPool,
      stopWhen: { noMessagesLeft: true },
    });

    consumer.reactor<GuestCheckedIn>({
      processorId: uuid(),
      startFrom: 'BEGINNING',
      canHandle: ['GuestCheckedIn'],
      connectionOptions: processorFileName
        ? { fileName: processorFileName }
        : undefined,
      eachMessage: (_message, context) => {
        seenPool = context.session.pool;
        handled++;
      },
    });

    await eventStore.appendToStream(`guestStay-${uuid()}`, [
      { type: 'GuestCheckedIn', data: { guestId: uuid() } },
    ]);

    await scheduler.advanceUntil(consumer.start());

    return { consumerPool, seenPool, handled };
  };

  void it(
    'uses the consumer pool when the processor has no connection options',
    withDeadline,
    async () => {
      const { consumerPool, seenPool, handled } = await poolSeenBy();

      assertEqual(1, handled);
      assertTrue(seenPool === consumerPool);
    },
  );

  void it(
    'opens its own pool when the processor has connection options',
    withDeadline,
    async () => {
      const { consumerPool, seenPool, handled } =
        await poolSeenBy(otherFileName);

      assertEqual(1, handled);
      assertTrue(seenPool !== undefined);
      assertFalse(seenPool === consumerPool);
    },
  );

  const appendedThroughMessageStore = async (options: {
    consumer: (
      messageStore: SQLiteEventStore,
      scheduler: Scheduler,
    ) => SQLiteEventStoreConsumer<GuestCheckedIn, SQLite3EventStoreDriver>;
    processorConnection: SQLiteProcessorConnectionOptions<SQLite3EventStoreDriver>;
  }) => {
    const guestId = uuid();
    const streamName = `guestStay-${guestId}`;
    const orderStreamName = `order-${uuid()}`;
    const committedInConsumerStore: string[] = [];
    let seenPool: Dumbo | undefined;
    await using store = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName,
      hooks: {
        onBeforeCommit: (messages) => {
          committedInConsumerStore.push(
            ...messages.map((message) => message.metadata.streamName),
          );
        },
      },
    });

    await eventStore.appendToStream<GuestCheckedIn>(streamName, [
      { type: 'GuestCheckedIn', data: { guestId } },
    ]);

    const scheduler = Scheduler.fixed();
    await using consumer = options.consumer(store, scheduler);
    consumer.reactor<GuestCheckedIn>({
      processorId: uuid(),
      startFrom: 'BEGINNING',
      canHandle: ['GuestCheckedIn'],
      connectionOptions: options.processorConnection,
      eachMessage: async (message, context) => {
        if (message.metadata.streamName !== streamName) return;

        seenPool = context.session.pool;
        await context.session.messageStore.appendToStream<GuestCheckedOut>(
          orderStreamName,
          [{ type: 'GuestCheckedOut', data: message.data }],
        );
      },
    });

    await scheduler.advanceUntil(consumer.start());

    return { guestId, orderStreamName, committedInConsumerStore, seenPool };
  };

  void it(
    'appends through its own message store when the processor has connection options of another database',
    withDeadline,
    async () => {
      const { guestId, orderStreamName, committedInConsumerStore } =
        await appendedThroughMessageStore({
          consumer: (store, scheduler) =>
            store.consumer<GuestCheckedIn>({
              scheduler,
              stopWhen: { noMessagesLeft: true },
            }),
          processorConnection: { fileName: otherFileName },
        });

      const { events } =
        await otherEventStore.readStream<GuestCheckedOut>(orderStreamName);
      assertDeepEqual(
        [{ type: 'GuestCheckedOut', data: { guestId } }],
        events.map(({ type, data }) => ({ type, data })),
      );
      assertDeepEqual([], committedInConsumerStore);
    },
  );

  void it(
    'uses the consumer pool and appends through the consumer message store when the processor has the consumer pool',
    withDeadline,
    async () => {
      const consumerPool = dumbo({
        driver: sqlite3DumboDriver,
        fileName,
        transactionOptions: { allowNestedTransactions: true },
      });

      onTestFinished(() => consumerPool.close());

      const { orderStreamName, committedInConsumerStore, seenPool } =
        await appendedThroughMessageStore({
          consumer: (messageStore, scheduler) =>
            sqliteEventStoreConsumer<GuestCheckedIn, SQLite3EventStoreDriver>({
              scheduler,
              driver: sqlite3EventStoreDriver,
              pool: consumerPool,
              messageStore,
              stopWhen: { noMessagesLeft: true },
            }),
          processorConnection: { pool: consumerPool },
        });

      assertTrue(seenPool === consumerPool);
      assertDeepEqual([orderStreamName], committedInConsumerStore);
    },
  );

  void it(
    'appends through the consumer message store when the processor has the file name of the consumer',
    withDeadline,
    async () => {
      const { orderStreamName, committedInConsumerStore } =
        await appendedThroughMessageStore({
          consumer: (messageStore, scheduler) =>
            sqliteEventStoreConsumer<GuestCheckedIn, SQLite3EventStoreDriver>({
              scheduler,
              driver: sqlite3EventStoreDriver,
              fileName,
              messageStore,
              stopWhen: { noMessagesLeft: true },
            }),
          processorConnection: { fileName },
        });

      assertDeepEqual([orderStreamName], committedInConsumerStore);
    },
  );

  void it(
    'handles messages on a file based database without pinning a connection',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const guestIds = [uuid(), uuid(), uuid()];
      const handled: string[] = [];

      await using consumer = sqliteEventStoreConsumer<
        GuestCheckedIn,
        SQLite3EventStoreDriver
      >({
        scheduler,
        driver: sqlite3EventStoreDriver,
        fileName,
        stopWhen: { noMessagesLeft: true },
      });

      consumer.reactor<GuestCheckedIn>({
        processorId: uuid(),
        startFrom: 'BEGINNING',
        canHandle: ['GuestCheckedIn'],
        eachMessage: (message) => {
          handled.push(message.data.guestId);
        },
      });

      for (const guestId of guestIds)
        await eventStore.appendToStream(`guestStay-${guestId}`, [
          { type: 'GuestCheckedIn', data: { guestId } },
        ]);

      await scheduler.advanceUntil(consumer.start());

      assertEqual(guestIds.length, handled.length);
    },
  );
});
