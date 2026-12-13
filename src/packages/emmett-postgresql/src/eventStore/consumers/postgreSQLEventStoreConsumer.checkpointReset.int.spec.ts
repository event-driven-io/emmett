import { dumbo, SQL } from '@event-driven-io/dumbo';
import { pgDumboDriver, type PgPool } from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  asyncAwaiter,
  defaultTag,
  type Event,
  type EventStoreBehaviour,
  type ProcessorCheckpoint,
  type StoreProcessorCheckpointResult,
} from '@event-driven-io/emmett';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { pgEventStoreDriver } from '../../pg';
import {
  isolatedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../../testing/postgreSQLTestDatabase';
import {
  getPostgreSQLEventStore,
  type PostgresEventStore,
} from '../postgreSQLEventStore';
import { postgreSQLEventStoreConsumer } from './postgreSQLEventStoreConsumer';
import {
  postgreSQLCheckpointer,
  type PostgreSQLProcessorHandlerContext,
} from './postgreSQLProcessor';

type OrderPlaced = Event<'OrderPlaced', { seq: number }>;

void describe('PostgreSQL consumer live checkpoint reset MISMATCH rollback and replay', () => {
  let database: PostgreSQLTestDatabase;
  let connectionString: string;
  let pool: PgPool;
  let eventStore: PostgresEventStore;

  beforeAll(async () => {
    database = await isolatedPostgreSQLDatabase();
    connectionString = database.connectionString;
    pool = dumbo({
      driver: pgDumboDriver,
      connectionString,
      transactionOptions: { allowNestedTransactions: true },
    });
    eventStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString,
      pool,
      schema: { autoMigration: 'CreateOrUpdate' },
    });
    await eventStore.schema.migrate();
    await pool.execute.command(
      SQL`CREATE TABLE IF NOT EXISTS test_reset_mismatch_projections (id SERIAL PRIMARY KEY, seq INT NOT NULL)`,
    );
  });

  afterAll(async () => {
    try {
      await eventStore?.close();
      await pool?.close();
      await database?.close();
    } catch (error) {
      console.log(error);
    }
  });

  void it('rolls back batch transaction and stops without retrying or advancing checkpoint on live MISMATCH, then replays from reset position on restart', async () => {
    const processorId = 'pg-live-mismatch-reset';
    const checkpointer = postgreSQLCheckpointer<OrderPlaced>();
    const context = {
      execute: pool.execute,
    } as unknown as PostgreSQLProcessorHandlerContext;

    await pool.execute.command(
      SQL`TRUNCATE TABLE test_reset_mismatch_projections`,
    );

    await eventStore.appendToStream<OrderPlaced>('orders-reset-1', [
      { type: 'OrderPlaced', data: { seq: 1 } },
      { type: 'OrderPlaced', data: { seq: 2 } },
      { type: 'OrderPlaced', data: { seq: 3 } },
    ]);

    let checkpointOfMessage1: ProcessorCheckpoint | null = null;
    let checkpointOfMessage3: ProcessorCheckpoint | null = null;
    let checkpointOfMessage5: ProcessorCheckpoint | null = null;
    const processedInitial: number[] = [];
    const enteredSecondBatch = asyncAwaiter<void>();
    const releaseSecondBatch = asyncAwaiter<void>();
    let secondBatchAttempts = 0;
    const storeResults: StoreProcessorCheckpointResult[] = [];
    const recordStoreResults: EventStoreBehaviour = {
      decorateCheckpoints: (checkpoints) => ({
        ...checkpoints,
        store: async (options, ctx) => {
          const result = await checkpoints.store(options, ctx);
          storeResults.push(result);
          return result;
        },
      }),
    };

    const consumer1 = postgreSQLEventStoreConsumer<OrderPlaced>({
      connectionString,
      pulling: { pullingFrequencyInMs: 20, batchSize: 10 },
      behaviours: [recordStoreResults],
    });

    const processor1 = consumer1.reactor<OrderPlaced>({
      processorId,
      retry: { retries: 3, minTimeout: 5 },
      eachMessage: async (message, ctx) => {
        if (message.data.seq === 1) {
          checkpointOfMessage1 = message.metadata.checkpoint ?? null;
        }
        if (message.data.seq === 3) {
          checkpointOfMessage3 = message.metadata.checkpoint ?? null;
        }
        if (message.data.seq === 4) {
          secondBatchAttempts++;
        }
        if (message.data.seq === 5) {
          checkpointOfMessage5 = message.metadata.checkpoint ?? null;
        }
        processedInitial.push(message.data.seq);
        await ctx.execute.command(
          SQL`INSERT INTO test_reset_mismatch_projections (seq) VALUES (${message.data.seq})`,
        );
        if (message.data.seq === 5) {
          enteredSecondBatch.resolve();
          await releaseSecondBatch.wait;
        }
      },
    });

    const consumer1Run = consumer1.start();
    await consumer1.whenStarted();

    const waitUntilThree = async () => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if (checkpointOfMessage3 !== null) {
          const current = await checkpointer.read({ processorId }, context);
          if (current.lastCheckpoint === checkpointOfMessage3) return;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('Timed out waiting for initial batch checkpoint');
    };

    await waitUntilThree();

    await eventStore.appendToStream<OrderPlaced>('orders-reset-1', [
      { type: 'OrderPlaced', data: { seq: 4 } },
      { type: 'OrderPlaced', data: { seq: 5 } },
    ]);

    await enteredSecondBatch.wait;

    await checkpointer.reset(
      { processorId, toPosition: checkpointOfMessage1! },
      context,
    );

    const processorRowAfterReset = await pool.execute.query<{
      processor_instance_id: string;
      status: string;
    }>(
      SQL`SELECT processor_instance_id, status FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${defaultTag} AND version = 1`,
    );
    assertEqual(
      processorRowAfterReset.rows[0]?.processor_instance_id,
      processor1.instanceId,
    );
    assertEqual(processorRowAfterReset.rows[0]?.status, 'running');

    releaseSecondBatch.resolve();
    await consumer1Run;
    await consumer1.close();

    assertDeepEqual(storeResults[storeResults.length - 1], {
      success: false,
      reason: 'MISMATCH',
    });
    assertEqual(secondBatchAttempts, 1);
    assertFalse(processor1.isActive);
    assertDeepEqual(await checkpointer.read({ processorId }, context), {
      lastCheckpoint: checkpointOfMessage1,
    });

    const rowsAfterRollback = await pool.execute.query<{ seq: number }>(
      SQL`SELECT seq FROM test_reset_mismatch_projections ORDER BY id ASC`,
    );
    assertDeepEqual(
      rowsAfterRollback.rows.map((r) => r.seq),
      [1, 2, 3],
    );

    const replayed: number[] = [];
    const consumer2 = postgreSQLEventStoreConsumer<OrderPlaced>({
      connectionString,
      pulling: { pullingFrequencyInMs: 20, batchSize: 10 },
      until: { noMessagesLeft: true },
    });

    consumer2.reactor<OrderPlaced>({
      processorId,
      eachMessage: async (message, ctx) => {
        replayed.push(message.data.seq);
        await ctx.execute.command(
          SQL`INSERT INTO test_reset_mismatch_projections (seq) VALUES (${message.data.seq})`,
        );
      },
    });

    await consumer2.start();
    await consumer2.close();

    assertDeepEqual(replayed, [2, 3, 4, 5]);
    assertDeepEqual(await checkpointer.read({ processorId }, context), {
      lastCheckpoint: checkpointOfMessage5,
    });

    const rowsAfterReplay = await pool.execute.query<{ seq: number }>(
      SQL`SELECT seq FROM test_reset_mismatch_projections ORDER BY id ASC`,
    );
    assertDeepEqual(
      rowsAfterReplay.rows.map((r) => r.seq),
      [1, 2, 3, 2, 3, 4, 5],
    );
  });
});
