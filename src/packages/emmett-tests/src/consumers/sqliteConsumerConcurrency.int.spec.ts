import { sqlite3Pool } from '@event-driven-io/dumbo/sqlite3';
import {
  getSQLiteEventStore,
  sqliteEventStoreConsumer,
} from '@event-driven-io/emmett-sqlite';
import { sqlite3EventStoreDriver } from '@event-driven-io/emmett-sqlite/sqlite3';
import path from 'path';
import { fileURLToPath } from 'url';
import { v4 as uuid } from 'uuid';
import { describe } from 'vitest';
import { deleteSQLiteDatabaseFiles } from '../testing/sqliteTestDatabase';
import {
  testConsumerHandlesConcurrentWrites,
  testProcessorTakeoverUnderConcurrentWrites,
  type ConcurrencyConsumer,
  type ConsumerConcurrencyFactory,
} from './consumerConcurrency.features';

const testDatabasePath = path.dirname(fileURLToPath(import.meta.url));

const sqliteConsumerFactory: ConsumerConcurrencyFactory = () => {
  const fileName = path.resolve(
    testDatabasePath,
    `consumerConcurrency-${uuid()}.db`,
  );

  // the consumers and the event store share a pool, so a reactor appending to
  // the store does not deadlock against the connection pulling its messages
  const pool = sqlite3Pool({
    fileName,
    transactionOptions: { allowNestedTransactions: true },
  });

  const eventStore = getSQLiteEventStore({
    driver: sqlite3EventStoreDriver,
    fileName,
    pool,
  });

  return Promise.resolve({
    eventStore,
    consumer: () =>
      sqliteEventStoreConsumer({
        driver: sqlite3EventStoreDriver,
        fileName,
        pool,
      }) as unknown as ConcurrencyConsumer,
    waitingForLock: {
      lock: {
        acquisitionPolicy: {
          type: 'retry',
          retries: 400,
          minTimeout: 25,
          maxTimeout: 25,
        },
      },
    },
    teardown: async () => {
      await eventStore.close();
      await pool.close();
      deleteSQLiteDatabaseFiles(fileName);
    },
  });
};

void describe('SQLite consumer', () => {
  testConsumerHandlesConcurrentWrites(sqliteConsumerFactory);
  testProcessorTakeoverUnderConcurrentWrites(sqliteConsumerFactory);
});
