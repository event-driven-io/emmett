import { dumbo, SQL } from '@event-driven-io/dumbo';
import { pgDumboDriver, type PgPool } from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  asyncAwaiter,
  type Event,
  type ProcessorCheckpoint,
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

void describe('PostgreSQL consumer checkpoint reset', () => {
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
      SQL`CREATE TABLE IF NOT EXISTS test_reset_projections (id SERIAL PRIMARY KEY, processor_id TEXT NOT NULL, seq INT NOT NULL)`,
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

  const checkpointerContext = () =>
    ({ execute: pool.execute }) as unknown as PostgreSQLProcessorHandlerContext;

  void it('rolls back the in-flight batch and stops without retrying on live checkpoint reset', async () => {
    const processorId = 'pg-live-reset-rollback';
    const streamId = `orders-${processorId}`;
    const checkpointer = postgreSQLCheckpointer<OrderPlaced>();

    const firstAppend = await eventStore.appendToStream<OrderPlaced>(streamId, [
      { type: 'OrderPlaced', data: { seq: 1 } },
      { type: 'OrderPlaced', data: { seq: 2 } },
      { type: 'OrderPlaced', data: { seq: 3 } },
    ]);

    const firstEvents = (await eventStore.readStream<OrderPlaced>(streamId))
      .events;
    const checkpoint1 = firstEvents[0]!.metadata.checkpoint!;
    const checkpoint3 = firstAppend.lastEventGlobalPosition;

    const enteredSecondBatch = asyncAwaiter<void>();
    const releaseSecondBatch = asyncAwaiter<void>();
    let secondBatchAttempts = 0;

    const consumer = postgreSQLEventStoreConsumer<OrderPlaced>({
      connectionString,
      pulling: { pullingFrequencyInMs: 20, batchSize: 10 },
    });

    const processor = consumer.reactor<OrderPlaced>({
      processorId,
      retry: { retries: 3, minTimeout: 5 },
      eachMessage: async (message, ctx) => {
        if (message.metadata.streamName !== streamId) return;
        if (message.data.seq === 4) secondBatchAttempts++;
        await ctx.execute.command(
          SQL`INSERT INTO test_reset_projections (processor_id, seq) VALUES (${processorId}, ${message.data.seq})`,
        );
        if (message.data.seq === 5) {
          enteredSecondBatch.resolve();
          await releaseSecondBatch.wait;
        }
      },
    });

    const run = consumer.start();
    await consumer.whenStarted();
    await consumer.whenProcessed(checkpoint3);

    await eventStore.appendToStream<OrderPlaced>(streamId, [
      { type: 'OrderPlaced', data: { seq: 4 } },
      { type: 'OrderPlaced', data: { seq: 5 } },
    ]);

    await enteredSecondBatch.wait;
    await checkpointer.reset(
      { processorId, toPosition: checkpoint1 },
      checkpointerContext(),
    );
    releaseSecondBatch.resolve();

    await run;
    await consumer.close();

    const stored = await checkpointer.read(
      { processorId },
      checkpointerContext(),
    );
    const rows = await pool.execute.query<{ seq: number }>(
      SQL`SELECT seq FROM test_reset_projections WHERE processor_id = ${processorId} ORDER BY id ASC`,
    );

    assertEqual(secondBatchAttempts, 1);
    assertFalse(processor.isActive);
    assertDeepEqual(stored, { lastCheckpoint: checkpoint1 });
    assertDeepEqual(
      rows.rows.map((r) => r.seq),
      [1, 2, 3],
    );
  });

  void it('replays events after the reset position when restarted', async () => {
    const processorId = 'pg-reset-replay';
    const streamId = `orders-${processorId}`;
    const checkpointer = postgreSQLCheckpointer<OrderPlaced>();

    const appended = await eventStore.appendToStream<OrderPlaced>(streamId, [
      { type: 'OrderPlaced', data: { seq: 1 } },
      { type: 'OrderPlaced', data: { seq: 2 } },
      { type: 'OrderPlaced', data: { seq: 3 } },
      { type: 'OrderPlaced', data: { seq: 4 } },
    ]);

    const events = (await eventStore.readStream<OrderPlaced>(streamId)).events;
    const checkpoint1: ProcessorCheckpoint = events[0]!.metadata.checkpoint!;

    const firstConsumer = postgreSQLEventStoreConsumer<OrderPlaced>({
      connectionString,
      pulling: { pullingFrequencyInMs: 20, batchSize: 10 },
      until: { noMessagesLeft: true },
    });
    firstConsumer.reactor<OrderPlaced>({
      processorId,
      eachMessage: () => Promise.resolve(),
    });
    await firstConsumer.start();
    await firstConsumer.close();

    await checkpointer.reset(
      { processorId, toPosition: checkpoint1 },
      checkpointerContext(),
    );

    const replayed: number[] = [];
    const secondConsumer = postgreSQLEventStoreConsumer<OrderPlaced>({
      connectionString,
      pulling: { pullingFrequencyInMs: 20, batchSize: 10 },
      until: { noMessagesLeft: true },
    });
    secondConsumer.reactor<OrderPlaced>({
      processorId,
      eachMessage: (message) => {
        if (message.metadata.streamName === streamId) {
          replayed.push(message.data.seq);
        }
        return Promise.resolve();
      },
    });
    await secondConsumer.start();
    await secondConsumer.close();

    const stored = await checkpointer.read(
      { processorId },
      checkpointerContext(),
    );

    assertDeepEqual(replayed, [2, 3, 4]);
    assertDeepEqual(stored, {
      lastCheckpoint: appended.lastEventGlobalPosition,
    });
  });
});
