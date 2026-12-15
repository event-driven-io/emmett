import type { DurableObjectStorage } from '@cloudflare/workers-types';
import { dumbo, SQL } from '@event-driven-io/dumbo';
import { cloudflareDurableObjectSQLiteDumboDriver } from '@event-driven-io/dumbo/cloudflare';
import { assertEqual } from '@event-driven-io/emmett';
import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { aroundEach, describe, it, onTestFinished } from 'vitest';

void describe('Durable Object test runner', () => {
  let storage: DurableObjectStorage;

  aroundEach(async (runTest) => {
    const stub = env.TEST_OBJECT.get(env.TEST_OBJECT.newUniqueId());

    await runInDurableObject(stub, async (_instance, state) => {
      storage = state.storage;
      await runTest();
    });
  });

  void it('opens a pool on the storage handed out by runInDurableObject', async () => {
    const pool = dumbo({
      driver: cloudflareDurableObjectSQLiteDumboDriver,
      storage,
    });

    onTestFinished(() => pool.close());

    const result = await pool.execute.query<{ value: number }>(
      SQL`SELECT ${1} AS value`,
    );

    assertEqual(1, result.rowCount);
    assertEqual(1, result.rows[0]?.value);
  });
});
