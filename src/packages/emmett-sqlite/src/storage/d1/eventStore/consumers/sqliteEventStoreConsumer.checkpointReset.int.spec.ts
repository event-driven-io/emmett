import type { D1Database } from '@cloudflare/workers-types';
import { JSONSerializer } from '@event-driven-io/dumbo';
import {
  d1Pool,
  type D1ConnectionPool,
} from '@event-driven-io/dumbo/cloudflare';
import { Miniflare } from 'miniflare';
import { beforeEach, describe, onTestFinished } from 'vitest';
import {
  getSQLiteEventStore,
  type SQLiteEventStore,
} from '../../../../eventStore/SQLiteEventStore';
import { createEventStoreSchema } from '../../../../eventStore/schema';
import { registerSQLiteCheckpointResetTests } from '../../../../testing/sqliteCheckpointResetSuite';
import { d1EventStoreDriver, type D1EventStoreDriver } from '../..';

void describe('Cloudflare D1 checkpoint reset and live MISMATCH handling', () => {
  let mf: Miniflare;
  let database: D1Database;
  let pool: D1ConnectionPool;
  let eventStore: SQLiteEventStore<D1EventStoreDriver>;

  beforeEach(async () => {
    mf = new Miniflare({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } }',
      d1Databases: { DB: 'test-db-id' },
    });
    onTestFinished(() => mf.dispose());
    database = await mf.getD1Database('DB');
    pool = d1Pool({
      database,
      serialization: { serializer: JSONSerializer },
      transactionOptions: {
        allowNestedTransactions: true,
        mode: 'session_based',
      },
    });
    onTestFinished(() => pool.close());
    await createEventStoreSchema({ pool });
    eventStore = getSQLiteEventStore({
      driver: d1EventStoreDriver,
      database,
      pool,
      schema: { autoMigration: 'None' },
    });
    onTestFinished(() => eventStore.close());
  });

  registerSQLiteCheckpointResetTests<D1EventStoreDriver>({
    getDriver: () => d1EventStoreDriver,
    getPool: () => pool,
    getEventStore: () => eventStore,
    getConsumerConnectionOptions: () => ({ database }),
    supportsTransactionRollback: false,
  });
});
