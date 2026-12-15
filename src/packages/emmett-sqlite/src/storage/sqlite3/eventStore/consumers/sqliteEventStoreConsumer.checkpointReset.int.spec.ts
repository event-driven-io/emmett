import { JSONSerializer } from '@event-driven-io/dumbo';
import {
  InMemorySQLiteDatabase,
  sqlite3Pool,
  type SQLite3Connection,
  type SQLitePool,
} from '@event-driven-io/dumbo/sqlite3';
import { beforeEach, describe, onTestFinished } from 'vitest';
import {
  getSQLiteEventStore,
  type SQLiteEventStore,
} from '../../../../eventStore/SQLiteEventStore';
import { createEventStoreSchema } from '../../../../eventStore/schema';
import {
  sqlite3EventStoreDriver,
  type SQLite3EventStoreDriver,
} from '../../../../sqlite3';
import { registerSQLiteCheckpointResetTests } from '../../../../testing/sqliteCheckpointResetSuite';

void describe('SQLite3 checkpoint reset and live MISMATCH rollback', () => {
  let pool: SQLitePool<SQLite3Connection>;
  let eventStore: SQLiteEventStore<SQLite3EventStoreDriver>;

  beforeEach(async () => {
    pool = sqlite3Pool({
      fileName: InMemorySQLiteDatabase,
      serializer: JSONSerializer,
      transactionOptions: {
        allowNestedTransactions: true,
      },
    });
    onTestFinished(() => pool.close());
    await createEventStoreSchema({ pool });
    eventStore = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      pool,
      schema: { autoMigration: 'None' },
    });
    onTestFinished(() => eventStore.close());
  });

  registerSQLiteCheckpointResetTests<SQLite3EventStoreDriver>({
    getDriver: () => sqlite3EventStoreDriver,
    getPool: () => pool,
    getEventStore: () => eventStore,
    getConsumerConnectionOptions: () => ({ fileName: InMemorySQLiteDatabase }),
    supportsTransactionRollback: true,
  });
});
