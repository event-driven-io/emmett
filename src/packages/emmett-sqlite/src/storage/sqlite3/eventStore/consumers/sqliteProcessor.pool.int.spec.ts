import { dumbo, single, SQL, type Dumbo } from '@event-driven-io/dumbo';
import { sqlite3DumboDriver } from '@event-driven-io/dumbo/sqlite3';
import {
  fastPolling,
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertRejects,
  assertThrowsAsync,
  assertTrue,
  type Event,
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

    await using consumer = sqliteEventStoreConsumer<
      GuestCheckedIn,
      SQLite3EventStoreDriver
    >({
      pulling: fastPolling,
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

    await consumer.start();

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

  void it(
    'keeps a processor own pool open across stop and closes it on close',
    withDeadline,
    async () => {
      // Given
      const streamName = `guestStay-${uuid()}`;
      const handled: string[] = [];
      let processorPool: Dumbo | undefined;
      let onCloseQueryResult: number | undefined;

      await using consumer = sqliteEventStoreConsumer<
        GuestCheckedIn,
        SQLite3EventStoreDriver
      >({
        pulling: fastPolling,
        driver: sqlite3EventStoreDriver,
        fileName,
      });
      consumer.reactor<GuestCheckedIn>({
        processorId: `own-pool-${uuid()}`,
        startFrom: 'BEGINNING',
        canHandle: ['GuestCheckedIn'],
        connectionOptions: { fileName: otherFileName },
        eachMessage: (message, context) => {
          if (message.metadata.streamName !== streamName) return;
          processorPool = context.session.pool;
          handled.push(message.data.guestId);
        },
        hooks: {
          onClose: async ({ execute }) => {
            const { one } = await single(
              execute.query<{ one: number }>(SQL`SELECT 1 AS one`),
            );
            onCloseQueryResult = one;
          },
        },
      });

      // When
      const firstAppend = await eventStore.appendToStream<GuestCheckedIn>(
        streamName,
        [{ type: 'GuestCheckedIn', data: { guestId: 'guest-1' } }],
      );
      void consumer.start();
      await consumer.whenProcessed(firstAppend.lastEventGlobalPosition);
      await consumer.stop();

      const secondAppend = await eventStore.appendToStream<GuestCheckedIn>(
        streamName,
        [{ type: 'GuestCheckedIn', data: { guestId: 'guest-2' } }],
      );
      void consumer.start();
      await consumer.whenProcessed(secondAppend.lastEventGlobalPosition);
      await consumer.close();

      // Then
      assertDeepEqual(['guest-1', 'guest-2'], handled);
      assertEqual(1, onCloseQueryResult);
      assertTrue(processorPool !== undefined);
      await assertThrowsAsync(() =>
        processorPool!.execute.query(SQL`SELECT 1 AS one`),
      );
    },
  );

  void it(
    'closes the processor own pool even when processor hooks.onClose throws and rejects with the hook error',
    withDeadline,
    async () => {
      // Given
      const hookError = new Error('sqlite processor onClose failed');
      let processorPool: Dumbo | undefined;

      const consumer = sqliteEventStoreConsumer<
        GuestCheckedIn,
        SQLite3EventStoreDriver
      >({
        pulling: fastPolling,
        driver: sqlite3EventStoreDriver,
        fileName,
      });
      onTestFinished(() =>
        consumer.close().catch((error: unknown) => {
          if (error !== hookError) throw error;
        }),
      );
      consumer.reactor<GuestCheckedIn>({
        processorId: `own-pool-err-${uuid()}`,
        startFrom: 'BEGINNING',
        canHandle: ['GuestCheckedIn'],
        connectionOptions: { fileName: otherFileName },
        eachMessage: () => {},
        hooks: {
          onInit: ({ session }) => {
            processorPool = session.pool;
            return Promise.resolve();
          },
          onClose: () => Promise.reject(hookError),
        },
      });
      await consumer.init();

      // When
      await assertRejects(consumer.close(), (error) => error === hookError);

      // Then
      assertTrue(processorPool !== undefined);
      await assertThrowsAsync(() =>
        processorPool!.execute.query(SQL`SELECT 1 AS one`),
      );
    },
  );

  const appendedThroughMessageStore = async (options: {
    consumer: (
      messageStore: SQLiteEventStore,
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

    await using consumer = options.consumer(store);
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

    await consumer.start();

    return { guestId, orderStreamName, committedInConsumerStore, seenPool };
  };

  void it(
    'appends through its own message store when the processor has connection options of another database',
    withDeadline,
    async () => {
      const { guestId, orderStreamName, committedInConsumerStore } =
        await appendedThroughMessageStore({
          consumer: (store) =>
            store.consumer<GuestCheckedIn>({
              pulling: fastPolling,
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
          consumer: (messageStore) =>
            sqliteEventStoreConsumer<GuestCheckedIn, SQLite3EventStoreDriver>({
              pulling: fastPolling,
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
          consumer: (messageStore) =>
            sqliteEventStoreConsumer<GuestCheckedIn, SQLite3EventStoreDriver>({
              pulling: fastPolling,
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
      const guestIds = [uuid(), uuid(), uuid()];
      const handled: string[] = [];

      await using consumer = sqliteEventStoreConsumer<
        GuestCheckedIn,
        SQLite3EventStoreDriver
      >({
        pulling: fastPolling,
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

      await consumer.start();

      assertEqual(guestIds.length, handled.length);
    },
  );
});
