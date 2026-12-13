import type { DurableObjectStorage } from '@cloudflare/workers-types';
import { JSONSerializer } from '@event-driven-io/dumbo';
import {
  cloudflareDurableObjectSQLitePool,
  type CloudflareDurableObjectSQLiteConnectionPool,
} from '@event-driven-io/dumbo/cloudflare';
import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { aroundEach, describe } from 'vitest';
import {
  getSQLiteEventStore,
  type SQLiteEventStore,
} from '../../../../eventStore/SQLiteEventStore';
import { createEventStoreSchema } from '../../../../eventStore/schema';
import { registerSQLiteCheckpointResetTests } from '../../../../testing/sqliteCheckpointResetSuite';
import {
  durableObjectEventStoreDriver,
  type DurableObjectEventStoreDriver,
} from '../..';

void describe('Cloudflare Durable Object checkpoint reset and live MISMATCH rollback', () => {
  let storage: DurableObjectStorage;
  let pool: CloudflareDurableObjectSQLiteConnectionPool;
  let eventStore: SQLiteEventStore<DurableObjectEventStoreDriver>;

  aroundEach(async (runTest) => {
    const stub = env.TEST_OBJECT.get(env.TEST_OBJECT.newUniqueId());

    await runInDurableObject(stub, async (_instance, state) => {
      storage = state.storage;
      pool = cloudflareDurableObjectSQLitePool({
        storage,
        serialization: { serializer: JSONSerializer },
        transactionOptions: {
          allowNestedTransactions: true,
        },
      });
      await createEventStoreSchema({ pool });
      eventStore = getSQLiteEventStore({
        driver: durableObjectEventStoreDriver,
        storage,
        pool,
        schema: { autoMigration: 'None' },
      });

      try {
        await runTest();
      } finally {
        await eventStore.close();
        await pool.close();
      }
    });
  });

  registerSQLiteCheckpointResetTests<DurableObjectEventStoreDriver>({
    getDriver: () => durableObjectEventStoreDriver,
    getPool: () => pool,
    getEventStore: () => eventStore,
    getConsumerConnectionOptions: () => ({ storage }),
    supportsTransactionRollback: true,
  });
});
