import { SQL } from '@event-driven-io/dumbo';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertTrue,
  bigIntProcessorCheckpoint,
  defaultTag,
  type Event,
  type ProcessorCheckpoint,
  type ReadEventMetadataWithGlobalPosition,
  type RecordedMessage,
  Scheduler,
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

  void it('resets stored checkpoint to an explicit earlier position while preserving lock ownership', async () => {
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
    const acquired = await lock.tryAcquire({ execute: pool.execute });
    assertTrue(acquired);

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

    const resetResult = await checkpointer.reset(
      { processorId, toPosition: cp1 },
      checkpointerContext(),
    );
    const afterReset = await checkpointer.read(
      { processorId },
      checkpointerContext(),
    );
    const row = await pool.execute.query<{
      processor_instance_id: string;
      status: string;
    }>(
      SQL`SELECT processor_instance_id, status FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${defaultTag} AND version = 1`,
    );

    assertDeepEqual({ success: true, newCheckpoint: cp1 }, resetResult);
    assertDeepEqual({ lastCheckpoint: cp1 }, afterReset);
    assertEqual(instanceId, row.rows[0]?.processor_instance_id);
    assertEqual('running', row.rows[0]?.status);
  });

  void it.each([
    { label: 'omitted', toPosition: undefined },
    { label: 'BEGINNING', toPosition: 'BEGINNING' as const },
  ])(
    'resets stored checkpoint to BEGINNING when toPosition is $label',
    async ({ label, toPosition }) => {
      const checkpointer = sqliteCheckpointer<OrderPlaced, Driver>();
      const processorId = `sqlite-reset-beginning-${label}`;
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

      const resetResult = await checkpointer.reset(
        { processorId, toPosition },
        checkpointerContext(),
      );
      const afterReset = await checkpointer.read(
        { processorId },
        checkpointerContext(),
      );

      assertDeepEqual({ success: true, newCheckpoint: null }, resetResult);
      assertDeepEqual({ lastCheckpoint: null }, afterReset);
    },
  );

  void it('handles reset to BEGINNING idempotently when no checkpoint row exists yet', async () => {
    const checkpointer = sqliteCheckpointer<OrderPlaced, Driver>();
    const processorId = 'sqlite-reset-unknown-beginning';

    const resetResult = await checkpointer.reset(
      { processorId },
      checkpointerContext(),
    );
    const afterReset = await checkpointer.read(
      { processorId },
      checkpointerContext(),
    );

    assertDeepEqual({ success: true, newCheckpoint: null }, resetResult);
    assertDeepEqual({ lastCheckpoint: null }, afterReset);
  });

  void it('sets an explicit position when no checkpoint row exists yet', async () => {
    const checkpointer = sqliteCheckpointer<OrderPlaced, Driver>();
    const processorId = 'sqlite-reset-unknown-explicit';
    const cp1 = bigIntProcessorCheckpoint(1n);

    const resetResult = await checkpointer.reset(
      { processorId, toPosition: cp1 },
      checkpointerContext(),
    );
    const afterReset = await checkpointer.read(
      { processorId },
      checkpointerContext(),
    );

    assertDeepEqual({ success: true, newCheckpoint: cp1 }, resetResult);
    assertDeepEqual({ lastCheckpoint: cp1 }, afterReset);
  });

  void it.each([
    {
      label: 'another position',
      expectedCheckpoint: bigIntProcessorCheckpoint(1n),
    },
    { label: 'null', expectedCheckpoint: null },
  ])(
    'returns MISMATCH and leaves stored checkpoint unchanged when expectedCheckpoint is $label',
    async ({ label, expectedCheckpoint }) => {
      const checkpointer = sqliteCheckpointer<OrderPlaced, Driver>();
      const processorId = `sqlite-reset-occ-mismatch-${label}`;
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

      const resetResult = await checkpointer.reset(
        { processorId, toPosition: 'BEGINNING', expectedCheckpoint },
        checkpointerContext(),
      );
      const afterReset = await checkpointer.read(
        { processorId },
        checkpointerContext(),
      );

      assertDeepEqual({ success: false, reason: 'MISMATCH' }, resetResult);
      assertDeepEqual({ lastCheckpoint: cp3 }, afterReset);
    },
  );

  void it('succeeds when expectedCheckpoint matches the stored checkpoint', async () => {
    const checkpointer = sqliteCheckpointer<OrderPlaced, Driver>();
    const processorId = 'sqlite-reset-occ-match';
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

    const resetResult = await checkpointer.reset(
      { processorId, toPosition: cp1, expectedCheckpoint: cp3 },
      checkpointerContext(),
    );
    const afterReset = await checkpointer.read(
      { processorId },
      checkpointerContext(),
    );

    assertDeepEqual({ success: true, newCheckpoint: cp1 }, resetResult);
    assertDeepEqual({ lastCheckpoint: cp1 }, afterReset);
  });

  void it('causes a subsequent store using the pre-reset checkpoint to return MISMATCH', async () => {
    const checkpointer = sqliteCheckpointer<OrderPlaced, Driver>();
    const processorId = 'sqlite-reset-stale-store';
    const cp1 = bigIntProcessorCheckpoint(1n);
    const cp3 = bigIntProcessorCheckpoint(3n);
    const cp4 = bigIntProcessorCheckpoint(4n);

    await checkpointer.store(
      {
        processorId,
        version: 1,
        message: makeMessage(cp3),
        lastCheckpoint: null,
      },
      checkpointerContext(),
    );
    await checkpointer.reset(
      { processorId, toPosition: cp1 },
      checkpointerContext(),
    );

    const staleStore = await checkpointer.store(
      {
        processorId,
        version: 1,
        message: makeMessage(cp4),
        lastCheckpoint: cp3,
      },
      checkpointerContext(),
    );
    const storedAfter = await checkpointer.read(
      { processorId },
      checkpointerContext(),
    );

    assertDeepEqual({ success: false, reason: 'MISMATCH' }, staleStore);
    assertDeepEqual({ lastCheckpoint: cp1 }, storedAfter);
  });

  void it('rolls back the next batch and stops the consumer without retrying when its checkpoint was reset while it ran', async () => {
    const scheduler = Scheduler.fixed();
    const pool = fixture.getPool();
    const driver = fixture.getDriver();
    const eventStore = fixture.getEventStore();
    const checkpointer = sqliteCheckpointer<OrderPlaced, Driver>();
    const processorId = 'sqlite-live-reset-rollback';
    const streamId = `orders-${processorId}`;
    let m4Attempts = 0;

    await pool.execute.command(
      SQL`CREATE TABLE IF NOT EXISTS test_reset_projections (id INTEGER PRIMARY KEY AUTOINCREMENT, processor_id TEXT NOT NULL, seq INTEGER NOT NULL)`,
    );
    await eventStore.appendToStream<OrderPlaced>(streamId, [
      { type: 'OrderPlaced', data: { seq: 1 } },
      { type: 'OrderPlaced', data: { seq: 2 } },
      { type: 'OrderPlaced', data: { seq: 3 } },
    ]);
    const firstEvents = (await eventStore.readStream<OrderPlaced>(streamId))
      .events;
    const checkpoint1 = firstEvents[0]!.metadata.checkpoint!;
    const checkpoint3 = firstEvents[2]!.metadata.checkpoint!;

    const consumer = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      scheduler,
      driver,
      pool,
      ...fixture.getConsumerConnectionOptions(),
      pulling: { batchSize: 10, batchDeadlineInMs: 0 },
      schema: { autoMigration: 'None' },
    } as never);
    const processor = consumer.reactor({
      processorId,
      lock: { timeoutSeconds: 30 },
      retry: { retries: 3, minTimeout: 0 },
      eachMessage: async (message, ctx) => {
        if (message.data.seq === 4) m4Attempts++;
        await ctx.execute.command(
          SQL`INSERT INTO test_reset_projections (processor_id, seq) VALUES (${processorId}, ${message.data.seq})`,
        );
      },
    });
    const run = consumer.start();
    await scheduler.advanceUntil(consumer.whenProcessed(checkpoint3));

    await checkpointer.reset(
      { processorId, toPosition: checkpoint1 },
      checkpointerContext(),
    );
    await eventStore.appendToStream<OrderPlaced>(streamId, [
      { type: 'OrderPlaced', data: { seq: 4 } },
      { type: 'OrderPlaced', data: { seq: 5 } },
    ]);
    await scheduler.advanceUntil(run);

    assertEqual(1, m4Attempts);
    assertFalse(processor.isActive);
    assertDeepEqual(
      { lastCheckpoint: checkpoint1 },
      await checkpointer.read({ processorId }, checkpointerContext()),
    );
    if (fixture.supportsTransactionRollback) {
      const rows = await pool.execute.query<{ seq: number }>(
        SQL`SELECT seq FROM test_reset_projections WHERE processor_id = ${processorId} ORDER BY id ASC`,
      );
      assertDeepEqual(
        [1, 2, 3],
        rows.rows.map((r) => r.seq),
      );
    }
  });

  void it('replays the events after the reset position when the consumer restarts', async () => {
    const scheduler = Scheduler.fixed();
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
      scheduler,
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
    await scheduler.advanceUntil(firstConsumer.start());
    await firstConsumer.close();

    await checkpointer.reset(
      { processorId, toPosition: checkpoint1 },
      checkpointerContext(),
    );

    const replayed: number[] = [];
    const secondConsumer = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      scheduler,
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
    await scheduler.advanceUntil(secondConsumer.start());
    await secondConsumer.close();

    const storedAfter = await checkpointer.read(
      { processorId },
      checkpointerContext(),
    );
    assertDeepEqual([2, 3, 4], replayed);
    assertDeepEqual({ lastCheckpoint: checkpoint4 }, storedAfter);
  });
};
