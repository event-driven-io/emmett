import { SQL } from '@event-driven-io/dumbo';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertTrue,
  asyncAwaiter,
  bigIntProcessorCheckpoint,
  defaultTag,
  pollingMessageSource,
  type Event,
  type ProcessorCheckpoint,
  type ReadEventMetadataWithGlobalPosition,
  type RecordedMessage,
} from '@event-driven-io/emmett';
import { it } from 'vitest';
import type {
  AnySQLiteEventStoreDriver,
  InferPoolFromEventStoreDriver,
} from '../eventStore/eventStoreDriver';
import type { SQLiteEventStore } from '../eventStore/SQLiteEventStore';
import { sqliteCheckpointer } from '../eventStore/consumers/sqliteCheckpointer';
import { sqliteEventStoreConsumer } from '../eventStore/consumers/sqliteEventStoreConsumer';
import {
  sqliteProcessorLock,
  type SQLiteProcessorHandlerContext,
} from '../eventStore/consumers/sqliteProcessor';

type OrderPlaced = Event<'OrderPlaced', { seq: number }>;

export type SQLiteCheckpointResetFixture<
  Driver extends AnySQLiteEventStoreDriver,
> = {
  getDriver: () => Driver;
  getPool: () => InferPoolFromEventStoreDriver<Driver>;
  getEventStore: () => SQLiteEventStore<Driver>;
  getConsumerConnectionOptions: () => Record<string, unknown>;
  supportsTransactionRollback: boolean;
};

const makeMessage = (
  checkpoint: ProcessorCheckpoint,
): RecordedMessage<OrderPlaced, ReadEventMetadataWithGlobalPosition> => ({
  type: 'OrderPlaced',
  kind: 'Event',
  schemaVersion: 1,
  data: { seq: Number(checkpoint) },
  metadata: {
    messageId: `msg-${checkpoint}`,
    streamName: 'test-stream',
    streamPosition: 1n,
    globalPosition: checkpoint,
    checkpoint,
  },
});

export const registerSQLiteCheckpointResetTests = <
  Driver extends AnySQLiteEventStoreDriver,
>(
  fixture: SQLiteCheckpointResetFixture<Driver>,
) => {
  const checkpointerContext = () =>
    ({
      execute: fixture.getPool().execute,
    }) as unknown as SQLiteProcessorHandlerContext<Driver>;

  void it('resets stored checkpoint to an explicit position while preserving lock ownership', async () => {
    const pool = fixture.getPool();
    const checkpointer = sqliteCheckpointer<OrderPlaced, Driver>();
    const processorId = 'sqlite-reset-explicit';
    const instanceId = `${processorId}:inst-1`;
    const cp1 = bigIntProcessorCheckpoint(1n);
    const cp3 = bigIntProcessorCheckpoint(3n);

    const lock = sqliteProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: instanceId,
      lockTimeoutSeconds: 30,
    });
    assertTrue(await lock.tryAcquire({ execute: pool.execute }));

    await checkpointer.store(
      {
        processorId,
        version: 1,
        message: makeMessage(cp3),
        lastCheckpoint: null,
        processorInstanceId: instanceId,
      },
      checkpointerContext(),
    );

    const reset = await checkpointer.reset(
      { processorId, toPosition: cp1 },
      checkpointerContext(),
    );
    assertDeepEqual(reset, { success: true, newCheckpoint: cp1 });
    assertDeepEqual(
      await checkpointer.read({ processorId }, checkpointerContext()),
      { lastCheckpoint: cp1 },
    );

    const row = await pool.execute.query<{
      processor_instance_id: string;
      status: string;
    }>(
      SQL`SELECT processor_instance_id, status FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${defaultTag} AND version = 1`,
    );
    assertEqual(row.rows[0]?.processor_instance_id, instanceId);
    assertEqual(row.rows[0]?.status, 'running');
  });

  void it('resets stored checkpoint to BEGINNING when toPosition is omitted or BEGINNING', async () => {
    const checkpointer = sqliteCheckpointer<OrderPlaced, Driver>();
    const processorId = 'sqlite-reset-beginning';
    const cp1 = bigIntProcessorCheckpoint(1n);
    const cp3 = bigIntProcessorCheckpoint(3n);

    await checkpointer.store(
      {
        processorId,
        version: 1,
        message: makeMessage(cp3),
        lastCheckpoint: null,
      },
      checkpointerContext(),
    );

    assertDeepEqual(
      await checkpointer.reset({ processorId }, checkpointerContext()),
      { success: true, newCheckpoint: null },
    );
    assertDeepEqual(
      await checkpointer.read({ processorId }, checkpointerContext()),
      { lastCheckpoint: null },
    );

    await checkpointer.reset(
      { processorId, toPosition: cp1 },
      checkpointerContext(),
    );

    assertDeepEqual(
      await checkpointer.reset(
        { processorId, toPosition: 'BEGINNING' },
        checkpointerContext(),
      ),
      { success: true, newCheckpoint: null },
    );
    assertDeepEqual(
      await checkpointer.read({ processorId }, checkpointerContext()),
      { lastCheckpoint: null },
    );
  });

  void it('enforces optimistic concurrency when expectedCheckpoint does not match', async () => {
    const checkpointer = sqliteCheckpointer<OrderPlaced, Driver>();
    const processorId = 'sqlite-reset-occ';
    const cp1 = bigIntProcessorCheckpoint(1n);
    const cp3 = bigIntProcessorCheckpoint(3n);

    await checkpointer.store(
      {
        processorId,
        version: 1,
        message: makeMessage(cp3),
        lastCheckpoint: null,
      },
      checkpointerContext(),
    );

    const mismatched = await checkpointer.reset(
      { processorId, toPosition: 'BEGINNING', expectedCheckpoint: cp1 },
      checkpointerContext(),
    );
    assertDeepEqual(mismatched, { success: false, reason: 'MISMATCH' });

    const mismatchedNull = await checkpointer.reset(
      { processorId, toPosition: 'BEGINNING', expectedCheckpoint: null },
      checkpointerContext(),
    );
    assertDeepEqual(mismatchedNull, { success: false, reason: 'MISMATCH' });

    assertDeepEqual(
      await checkpointer.read({ processorId }, checkpointerContext()),
      { lastCheckpoint: cp3 },
    );

    const matched = await checkpointer.reset(
      { processorId, toPosition: cp1, expectedCheckpoint: cp3 },
      checkpointerContext(),
    );
    assertDeepEqual(matched, { success: true, newCheckpoint: cp1 });
    assertDeepEqual(
      await checkpointer.read({ processorId }, checkpointerContext()),
      { lastCheckpoint: cp1 },
    );
  });

  void it('handles reset idempotently when no checkpoint row exists yet', async () => {
    const checkpointer = sqliteCheckpointer<OrderPlaced, Driver>();
    const unknownBeginning = 'sqlite-reset-unknown-beginning';
    const unknownExplicit = 'sqlite-reset-unknown-explicit';
    const cp1 = bigIntProcessorCheckpoint(1n);

    assertDeepEqual(
      await checkpointer.reset(
        { processorId: unknownBeginning },
        checkpointerContext(),
      ),
      { success: true, newCheckpoint: null },
    );
    assertDeepEqual(
      await checkpointer.read(
        { processorId: unknownBeginning },
        checkpointerContext(),
      ),
      { lastCheckpoint: null },
    );

    assertDeepEqual(
      await checkpointer.reset(
        { processorId: unknownExplicit, toPosition: cp1 },
        checkpointerContext(),
      ),
      { success: true, newCheckpoint: cp1 },
    );
    assertDeepEqual(
      await checkpointer.read(
        { processorId: unknownExplicit },
        checkpointerContext(),
      ),
      { lastCheckpoint: cp1 },
    );
  });

  void it('rolls back the in-flight batch and stops without retrying on live checkpoint reset', async () => {
    const pool = fixture.getPool();
    const driver = fixture.getDriver();
    const eventStore = fixture.getEventStore();
    const checkpointer = sqliteCheckpointer<OrderPlaced, Driver>();
    const processorId = 'sqlite-live-reset-rollback';
    const streamId = `orders-${processorId}`;

    await pool.execute.command(
      SQL`CREATE TABLE IF NOT EXISTS test_reset_projections (id INTEGER PRIMARY KEY AUTOINCREMENT, processor_id TEXT NOT NULL, seq INTEGER NOT NULL)`,
    );

    await eventStore.appendToStream<OrderPlaced>(streamId, [
      { type: 'OrderPlaced', data: { seq: 1 } },
      { type: 'OrderPlaced', data: { seq: 2 } },
      { type: 'OrderPlaced', data: { seq: 3 } },
    ]);

    const firstThree = (await eventStore.readStream<OrderPlaced>(streamId))
      .events;
    const checkpoint1 = firstThree[0]!.metadata.checkpoint!;
    const checkpoint3 = firstThree[2]!.metadata.checkpoint!;

    const secondBatchReady = asyncAwaiter<void>();
    const releaseSecondBatch = asyncAwaiter<void>();
    let secondBatchEvents: typeof firstThree = [];
    let pollStep = 0;

    const source = pollingMessageSource<OrderPlaced>({
      pullingFrequencyInMs: 1,
      backoff: { initialInMs: 1, maxInMs: 1 },
      readBatch: async () => {
        if (pollStep === 0) {
          pollStep = 1;
          return {
            messages: firstThree,
            currentCheckpoint: checkpoint3,
            areMessagesLeft: false,
          };
        }
        if (pollStep === 1) {
          pollStep = 2;
          await secondBatchReady.wait;
          await releaseSecondBatch.wait;
          return {
            messages: secondBatchEvents,
            currentCheckpoint:
              secondBatchEvents[secondBatchEvents.length - 1]!.metadata
                .checkpoint ?? null,
            areMessagesLeft: false,
          };
        }
        return {
          messages: [],
          currentCheckpoint: null,
          areMessagesLeft: false,
        };
      },
      readLastMessageCheckpoint: () =>
        secondBatchEvents[secondBatchEvents.length - 1]?.metadata.checkpoint ??
        checkpoint3,
    });

    let secondBatchAttempts = 0;
    const consumer = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      driver,
      pool,
      ...fixture.getConsumerConnectionOptions(),
      source,
      pulling: { batchSize: 10, batchDeadlineInMs: 0 },
      schema: { autoMigration: 'None' },
    } as never);

    const processor = consumer.reactor({
      processorId,
      lock: { timeoutSeconds: 30 },
      retry: { retries: 3, minTimeout: 1, maxTimeout: 5 },
      eachMessage: async (message, ctx) => {
        if (message.data.seq === 4) secondBatchAttempts++;
        await ctx.execute.command(
          SQL`INSERT INTO test_reset_projections (processor_id, seq) VALUES (${processorId}, ${message.data.seq})`,
        );
      },
    });

    const run = consumer.start();
    await consumer.whenStarted();
    await processor.whenProcessed(checkpoint3, { timeout: 5_000 });

    await eventStore.appendToStream<OrderPlaced>(streamId, [
      { type: 'OrderPlaced', data: { seq: 4 } },
      { type: 'OrderPlaced', data: { seq: 5 } },
    ]);
    secondBatchEvents = (
      await eventStore.readStream<OrderPlaced>(streamId, { from: 4n })
    ).events;

    secondBatchReady.resolve();
    await checkpointer.reset(
      { processorId, toPosition: checkpoint1 },
      checkpointerContext(),
    );
    releaseSecondBatch.resolve();

    await run;
    await consumer.close();

    assertEqual(secondBatchAttempts, 1);
    assertFalse(processor.isActive);
    assertDeepEqual(
      await checkpointer.read({ processorId }, checkpointerContext()),
      { lastCheckpoint: checkpoint1 },
    );

    if (fixture.supportsTransactionRollback) {
      const rows = await pool.execute.query<{ seq: number }>(
        SQL`SELECT seq FROM test_reset_projections WHERE processor_id = ${processorId} ORDER BY id ASC`,
      );
      assertDeepEqual(
        rows.rows.map((r) => r.seq),
        [1, 2, 3],
      );
    }
  });

  void it('replays events after the reset position when restarted', async () => {
    const pool = fixture.getPool();
    const driver = fixture.getDriver();
    const eventStore = fixture.getEventStore();
    const checkpointer = sqliteCheckpointer<OrderPlaced, Driver>();
    const processorId = 'sqlite-reset-replay';
    const streamId = `orders-${processorId}`;

    await eventStore.appendToStream<OrderPlaced>(streamId, [
      { type: 'OrderPlaced', data: { seq: 1 } },
      { type: 'OrderPlaced', data: { seq: 2 } },
      { type: 'OrderPlaced', data: { seq: 3 } },
      { type: 'OrderPlaced', data: { seq: 4 } },
    ]);

    const events = (await eventStore.readStream<OrderPlaced>(streamId)).events;
    const checkpoint1 = events[0]!.metadata.checkpoint!;
    const checkpoint4 = events[3]!.metadata.checkpoint!;

    const firstConsumer = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      driver,
      pool,
      ...fixture.getConsumerConnectionOptions(),
      pulling: { batchSize: 10, batchDeadlineInMs: 0 },
      until: { noMessagesLeft: true },
      schema: { autoMigration: 'None' },
    } as never);
    firstConsumer.reactor({
      processorId,
      lock: { timeoutSeconds: 30 },
      eachMessage: () => Promise.resolve(),
    });
    await firstConsumer.start();
    await firstConsumer.close();

    await checkpointer.reset(
      { processorId, toPosition: checkpoint1 },
      checkpointerContext(),
    );

    const replayed: number[] = [];
    const secondConsumer = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      driver,
      pool,
      ...fixture.getConsumerConnectionOptions(),
      pulling: { batchSize: 10, batchDeadlineInMs: 0 },
      until: { noMessagesLeft: true },
      schema: { autoMigration: 'None' },
    } as never);
    secondConsumer.reactor({
      processorId,
      lock: { timeoutSeconds: 30 },
      eachMessage: (message) => {
        if (message.metadata.streamName === streamId) {
          replayed.push(message.data.seq);
        }
        return Promise.resolve();
      },
    });
    await secondConsumer.start();
    await secondConsumer.close();

    assertDeepEqual(replayed, [2, 3, 4]);
    assertDeepEqual(
      await checkpointer.read({ processorId }, checkpointerContext()),
      { lastCheckpoint: checkpoint4 },
    );
  });
};
