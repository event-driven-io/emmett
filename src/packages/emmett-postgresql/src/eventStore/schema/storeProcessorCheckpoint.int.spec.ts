import { dumbo, SQL, type SQLExecutor } from '@event-driven-io/dumbo';
import { pgDumboDriver, type PgPool } from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertEqual,
  assertIsNotNull,
  assertThrowsAsync,
  assertTrue,
  Clock,
  defaultTag,
  unknownTag,
  type Event,
  type ReadEventMetadataWithGlobalPosition,
  type RecordedMessage,
} from '@event-driven-io/emmett';
import { afterAll, beforeAll, describe, it } from 'vitest';
import {
  createEventStoreSchema,
  PostgreSQLEventStoreCheckpoint,
  postgreSQLCheckpointer,
  type PostgreSQLProcessorHandlerContext,
} from '..';
import {
  sharedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../../testing/postgreSQLTestDatabase';
import {
  releaseProcessorLock,
  tryAcquireProcessorLock,
} from '../projections/locks/tryAcquireProcessorLock';
import { readProcessorCheckpoint } from './readProcessorCheckpoint';
import { storeProcessorCheckpoint } from './storeProcessorCheckpoint';

void describe('storeProcessorCheckpoint and readProcessorCheckpoint tests', () => {
  let database: PostgreSQLTestDatabase;
  let connectionString: string;
  let pool: PgPool;

  const checkpoint1 = PostgreSQLEventStoreCheckpoint.toProcessorCheckpoint({
    transactionId: 1n,
    globalPosition: 100n,
  });
  const checkpoint2 = PostgreSQLEventStoreCheckpoint.toProcessorCheckpoint({
    transactionId: 1n,
    globalPosition: 200n,
  });
  const checkpoint3 = PostgreSQLEventStoreCheckpoint.toProcessorCheckpoint({
    transactionId: 1n,
    globalPosition: 300n,
  });

  beforeAll(async () => {
    database = await sharedPostgreSQLDatabase();
    connectionString = database.connectionString;
    pool = dumbo({
      driver: pgDumboDriver,
      connectionString,
      transactionOptions: {
        allowNestedTransactions: true,
      },
    });
    await createEventStoreSchema({ pool });

    await pool.execute.command(SQL`SELECT emt_add_partition('partition-2')`);
  });

  afterAll(async () => {
    await pool?.close();
    await database?.close();
  });

  void it('should store successfully last proceeded checkpoint for the first time', async () => {
    const processorId = 'processor-first-time';
    const result = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: null,
      newCheckpoint: checkpoint1,
      version: 1,
    });

    assertDeepEqual(
      {
        success: true,
        newCheckpoint: checkpoint1,
      },
      result,
    );
  });

  void it('stores the first checkpoint when the processor lock created the processor row', async () => {
    const processorId = 'processor-first-time-after-lock';

    const lock = await tryAcquireProcessorLock(pool.execute, {
      lockKey: processorId,
      processorId,
      version: 1,
      partition: defaultTag,
      processorInstanceId: 'instance-1',
    });
    assertTrue(lock.acquired);

    const result = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: null,
      newCheckpoint: checkpoint1,
      version: 1,
    });

    assertDeepEqual(
      {
        success: true,
        newCheckpoint: checkpoint1,
      },
      result,
    );

    const stored = await readProcessorCheckpoint(pool.execute, {
      processorId,
    });

    assertDeepEqual({ lastProcessedCheckpoint: checkpoint1 }, stored);
  });

  void it('returns MISMATCH when storing without previous checkpoint over stored progress', async () => {
    const processorId = 'processor-first-time-over-progress';

    await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: null,
      newCheckpoint: checkpoint1,
      version: 1,
    });

    const result = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: null,
      newCheckpoint: checkpoint2,
      version: 1,
    });

    assertDeepEqual(
      {
        success: false,
        reason: 'MISMATCH',
      },
      result,
    );
  });

  void it('should store successfully a new checkpoint expecting the previous token', async () => {
    const processorId = 'processor-sequential';

    await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: null,
      newCheckpoint: checkpoint1,
      version: 1,
    });

    const result = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: checkpoint1,
      newCheckpoint: checkpoint2,
      version: 1,
    });

    assertDeepEqual(
      {
        success: true,
        newCheckpoint: checkpoint2,
      },
      result,
    );
  });

  void it('allows to set older position when lastProcessedCheckpoint matches (e.g. for replays)', async () => {
    const processorId = 'processor-ignored';

    await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: null,
      newCheckpoint: checkpoint2,
      version: 1,
    });

    const result = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: checkpoint2,
      newCheckpoint: checkpoint1,
      version: 1,
    });

    assertDeepEqual(
      {
        success: true,
        newCheckpoint: checkpoint1,
      },
      result,
    );
  });

  void it('returns MISMATCH when the lastProcessedPosition is not the one that is currently stored', async () => {
    const processorId = 'processor-mismatch';

    await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: null,
      newCheckpoint: checkpoint2,
      version: 1,
    });

    const result = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: checkpoint1,
      newCheckpoint: checkpoint3,
      version: 1,
    });

    assertDeepEqual(
      {
        success: false,
        reason: 'MISMATCH',
      },
      result,
    );
  });

  void it('returns CURRENT_AHEAD when current is ahead of target but check position mismatches', async () => {
    const processorId = 'processor-ahead-mismatch-check';

    await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: null,
      newCheckpoint: checkpoint3,
      version: 1,
    });

    const result = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: checkpoint1,
      newCheckpoint: checkpoint2,
      version: 1,
    });

    assertDeepEqual(
      {
        success: false,
        reason: 'CURRENT_AHEAD',
      },
      result,
    );
  });

  void it('can save a checkpoint with a specific partition', async () => {
    const processorId = 'processor-custom-partition';
    const result = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: null,
      newCheckpoint: checkpoint1,
      partition: 'partition-2',
      version: 1,
    });

    assertDeepEqual(
      {
        success: true,
        newCheckpoint: checkpoint1,
      },
      result,
    );
  });

  void it('can read a position of a processor with the default partition', async () => {
    const processorId = 'processor-read-default';

    await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: null,
      newCheckpoint: checkpoint2,
      version: 1,
    });

    const result = await readProcessorCheckpoint(pool.execute, {
      processorId,
    });

    assertDeepEqual({ lastProcessedCheckpoint: checkpoint2 }, result);
  });

  void it('can read a position of a processor with a defined partition', async () => {
    const processorId = 'processor-read-custom-partition';

    await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: null,
      newCheckpoint: checkpoint1,
      partition: 'partition-2',
      version: 1,
    });

    const result = await readProcessorCheckpoint(pool.execute, {
      processorId,
      partition: 'partition-2',
    });

    assertDeepEqual({ lastProcessedCheckpoint: checkpoint1 }, result);
  });

  void it('verifies created_at and last_updated are set on insert', async () => {
    const processorId = 'processor-timestamps-insert';

    await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: null,
      newCheckpoint: checkpoint1,
      version: 1,
    });

    const timestamps = await getProcessorTimestamps(pool.execute, {
      processorId,
      partition: defaultTag,
    });

    assertIsNotNull(timestamps);
    assertIsNotNull(timestamps.created_at);
    assertIsNotNull(timestamps.last_updated);
  });

  void it('verifies last_updated is updated on checkpoint update', async () => {
    const processorId = 'processor-timestamps-update';
    const clock = Clock.fixed();

    await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: null,
      newCheckpoint: checkpoint1,
      version: 1,
      clock,
    });

    const timestampsBefore = await getProcessorTimestamps(pool.execute, {
      processorId,
      partition: defaultTag,
    });

    clock.advanceBy(1_000);

    await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: checkpoint1,
      newCheckpoint: checkpoint2,
      version: 1,
      clock,
    });

    const timestampsAfter = await getProcessorTimestamps(pool.execute, {
      processorId,
      partition: defaultTag,
    });

    assertDeepEqual(
      true,
      timestampsBefore !== null &&
        timestampsAfter !== null &&
        timestampsBefore.created_at.getTime() ===
          timestampsAfter.created_at.getTime(),
      'Expected created_at to remain unchanged',
    );

    assertDeepEqual(
      true,
      timestampsBefore !== null &&
        timestampsAfter !== null &&
        timestampsBefore.last_updated.getTime() <
          timestampsAfter.last_updated.getTime(),
      'Expected last_updated to be updated',
    );
  });

  void it('can store checkpoints for different processor versions independently', async () => {
    const processorId = 'processor-multi-version';

    await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: null,
      newCheckpoint: checkpoint1,
      version: 1,
    });

    await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: null,
      newCheckpoint: checkpoint2,
      version: 2,
    });

    const resultV1 = await readProcessorCheckpoint(pool.execute, {
      processorId,
      version: 1,
    });

    const resultV2 = await readProcessorCheckpoint(pool.execute, {
      processorId,
      version: 2,
    });

    assertDeepEqual({ lastProcessedCheckpoint: checkpoint1 }, resultV1);
    assertDeepEqual({ lastProcessedCheckpoint: checkpoint2 }, resultV2);
  });

  void it('different processor versions can progress independently', async () => {
    const processorId = 'processor-independent-progress';

    await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: null,
      newCheckpoint: checkpoint1,
      version: 1,
    });

    await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: null,
      newCheckpoint: checkpoint1,
      version: 2,
    });

    await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: checkpoint1,
      newCheckpoint: checkpoint2,
      version: 1,
    });

    await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: checkpoint1,
      newCheckpoint: checkpoint3,
      version: 2,
    });

    const resultV1 = await readProcessorCheckpoint(pool.execute, {
      processorId,
      version: 1,
    });

    const resultV2 = await readProcessorCheckpoint(pool.execute, {
      processorId,
      version: 2,
    });

    assertDeepEqual({ lastProcessedCheckpoint: checkpoint2 }, resultV1);
    assertDeepEqual({ lastProcessedCheckpoint: checkpoint3 }, resultV2);
  });

  void it('optimistic concurrency works independently per version', async () => {
    const processorId = 'processor-version-occ';

    await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: null,
      newCheckpoint: checkpoint2,
      version: 1,
    });

    await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: null,
      newCheckpoint: checkpoint2,
      version: 2,
    });

    const resultV1Fail = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: checkpoint1,
      newCheckpoint: checkpoint3,
      version: 1,
    });

    assertDeepEqual(
      {
        success: false,
        reason: 'MISMATCH',
      },
      resultV1Fail,
    );

    const resultV2Success = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: checkpoint2,
      newCheckpoint: checkpoint3,
      version: 2,
    });

    assertDeepEqual(
      {
        success: true,
        newCheckpoint: checkpoint3,
      },
      resultV2Success,
    );

    const resultV1Read = await readProcessorCheckpoint(pool.execute, {
      processorId,
      version: 1,
    });

    const resultV2Read = await readProcessorCheckpoint(pool.execute, {
      processorId,
      version: 2,
    });

    assertDeepEqual({ lastProcessedCheckpoint: checkpoint2 }, resultV1Read);
    assertDeepEqual({ lastProcessedCheckpoint: checkpoint3 }, resultV2Read);
  });

  void it('rethrows the database error when storing a checkpoint into a missing database schema', async () => {
    await assertThrowsAsync(() =>
      storeProcessorCheckpoint(pool.execute, {
        processorId: 'processor-failing-store',
        lastProcessedCheckpoint: null,
        newCheckpoint: checkpoint1,
        version: 1,
        databaseSchemaName: 'missing_schema',
      }),
    );
  });

  void it('rejects a checkpoint from Replica B with TAKEN_OVER after Replica A stored the first one', async () => {
    const processorId = 'processor-fenced-owner';

    const insertResult = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: null,
      newCheckpoint: checkpoint1,
      version: 1,
      processorInstanceId: 'inst-a',
    });
    assertDeepEqual(
      {
        success: true,
        newCheckpoint: checkpoint1,
      },
      insertResult,
    );

    const row = await pool.execute.query<{ processor_instance_id: string }>(
      SQL`SELECT processor_instance_id FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${defaultTag} AND version = 1`,
    );
    assertEqual('inst-a', row.rows[0]?.processor_instance_id);

    const takenOverResult = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: checkpoint1,
      newCheckpoint: checkpoint2,
      version: 1,
      processorInstanceId: 'inst-b',
    });
    assertDeepEqual(
      {
        success: false,
        reason: 'TAKEN_OVER',
      },
      takenOverResult,
    );

    const stored = await readProcessorCheckpoint(pool.execute, { processorId });
    assertDeepEqual({ lastProcessedCheckpoint: checkpoint1 }, stored);
  });

  void it('rejects stalled Replica A with TAKEN_OVER even after Replica B cleanly released its lock back to unknownTag', async () => {
    const processorId = 'processor-taken-over-after-release';
    const clock = Clock.fixed('2026-12-14T10:00:00.000Z');

    const acquiredA = await tryAcquireProcessorLock(pool.execute, {
      lockKey: processorId,
      processorId,
      version: 1,
      partition: defaultTag,
      processorInstanceId: 'inst-a',
      lockTimeoutSeconds: 30,
      clock,
    });
    assertTrue(acquiredA.acquired);

    clock.advanceBy(35_000);

    const acquiredB = await tryAcquireProcessorLock(pool.execute, {
      lockKey: processorId,
      processorId,
      version: 1,
      partition: defaultTag,
      processorInstanceId: 'inst-b',
      lockTimeoutSeconds: 30,
      clock,
    });
    assertTrue(acquiredB.acquired);

    const releasedB = await releaseProcessorLock(pool.execute, {
      lockKey: processorId,
      processorId,
      version: 1,
      partition: defaultTag,
      processorInstanceId: 'inst-b',
      clock,
    });
    assertTrue(releasedB);

    const row = await pool.execute.query<{ processor_instance_id: string }>(
      SQL`SELECT processor_instance_id FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${defaultTag} AND version = 1`,
    );
    assertEqual(unknownTag, row.rows[0]?.processor_instance_id);

    const stalledAResult = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      lastProcessedCheckpoint: null,
      newCheckpoint: checkpoint1,
      version: 1,
      processorInstanceId: 'inst-a',
      clock,
    });
    assertDeepEqual(
      {
        success: false,
        reason: 'TAKEN_OVER',
      },
      stalledAResult,
    );
  });

  void describe('postgreSQLCheckpointer.reset', () => {
    type TestEvent = Event<'TestEvent', Record<string, never>>;

    const makeMessage = (
      checkpoint: typeof checkpoint1,
    ): RecordedMessage<TestEvent, ReadEventMetadataWithGlobalPosition> => ({
      type: 'TestEvent',
      kind: 'Event',
      schemaVersion: 1,
      data: {},
      metadata: {
        messageId: `msg-${checkpoint}`,
        streamName: 'test-stream',
        streamPosition: 1n,
        globalPosition: checkpoint,
        checkpoint,
      },
    });

    const context = () =>
      ({
        execute: pool.execute,
      }) as unknown as PostgreSQLProcessorHandlerContext;

    void it('resets stored checkpoint to an explicit position while preserving lock ownership', async () => {
      const checkpointer = postgreSQLCheckpointer<TestEvent>();
      const processorId = 'processor-reset-pg-explicit';
      const instanceId = `${processorId}:inst-1`;

      const lock = await tryAcquireProcessorLock(pool.execute, {
        lockKey: processorId,
        processorId,
        version: 1,
        partition: defaultTag,
        processorInstanceId: instanceId,
      });
      assertTrue(lock.acquired);

      await checkpointer.store(
        {
          processorId,
          version: 1,
          message: makeMessage(checkpoint3),
          lastCheckpoint: null,
          processorInstanceId: instanceId,
        },
        context(),
      );

      const reset = await checkpointer.reset(
        { processorId, toPosition: checkpoint1 },
        context(),
      );
      const stored = await checkpointer.read({ processorId }, context());
      const row = await pool.execute.query<{
        processor_instance_id: string;
        status: string;
      }>(
        SQL`SELECT processor_instance_id, status FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${defaultTag} AND version = 1`,
      );

      assertDeepEqual({ success: true, newCheckpoint: checkpoint1 }, reset);
      assertDeepEqual({ lastCheckpoint: checkpoint1 }, stored);
      assertEqual(instanceId, row.rows[0]?.processor_instance_id);
      assertEqual('running', row.rows[0]?.status);
    });

    void it.each([
      { label: 'omitted', toPosition: undefined },
      { label: 'BEGINNING', toPosition: 'BEGINNING' as const },
    ])(
      'resets stored checkpoint to BEGINNING when toPosition is $label',
      async ({ label, toPosition }) => {
        const checkpointer = postgreSQLCheckpointer<TestEvent>();
        const processorId = `processor-reset-pg-beginning-${label}`;

        await checkpointer.store(
          {
            processorId,
            version: 1,
            message: makeMessage(checkpoint3),
            lastCheckpoint: null,
          },
          context(),
        );

        const reset = await checkpointer.reset(
          { processorId, toPosition },
          context(),
        );
        const stored = await checkpointer.read({ processorId }, context());

        assertDeepEqual({ success: true, newCheckpoint: null }, reset);
        assertDeepEqual({ lastCheckpoint: null }, stored);
      },
    );

    void it('returns MISMATCH when storing with a stale checkpoint after reset', async () => {
      const checkpointer = postgreSQLCheckpointer<TestEvent>();
      const processorId = 'processor-reset-pg-stale-store';

      await checkpointer.store(
        {
          processorId,
          version: 1,
          message: makeMessage(checkpoint3),
          lastCheckpoint: null,
        },
        context(),
      );
      await checkpointer.reset(
        { processorId, toPosition: checkpoint1 },
        context(),
      );

      const staleStore = await checkpointer.store(
        {
          processorId,
          version: 1,
          message: makeMessage(checkpoint2),
          lastCheckpoint: checkpoint3,
        },
        context(),
      );

      assertDeepEqual({ success: false, reason: 'MISMATCH' }, staleStore);
    });

    void it.each([
      { label: 'an earlier checkpoint', expectedCheckpoint: checkpoint1 },
      { label: 'null', expectedCheckpoint: null },
    ])(
      'returns MISMATCH when expectedCheckpoint is $label instead of the stored checkpoint',
      async ({ label, expectedCheckpoint }) => {
        const checkpointer = postgreSQLCheckpointer<TestEvent>();
        const processorId = `processor-reset-pg-occ-mismatch-${label.replace(/\s+/g, '-')}`;

        await checkpointer.store(
          {
            processorId,
            version: 1,
            message: makeMessage(checkpoint3),
            lastCheckpoint: null,
          },
          context(),
        );

        const reset = await checkpointer.reset(
          { processorId, toPosition: 'BEGINNING', expectedCheckpoint },
          context(),
        );
        const stored = await checkpointer.read({ processorId }, context());

        assertDeepEqual({ success: false, reason: 'MISMATCH' }, reset);
        assertDeepEqual({ lastCheckpoint: checkpoint3 }, stored);
      },
    );

    void it('resets when expectedCheckpoint matches the stored checkpoint', async () => {
      const checkpointer = postgreSQLCheckpointer<TestEvent>();
      const processorId = 'processor-reset-pg-occ-match';

      await checkpointer.store(
        {
          processorId,
          version: 1,
          message: makeMessage(checkpoint3),
          lastCheckpoint: null,
        },
        context(),
      );

      const reset = await checkpointer.reset(
        {
          processorId,
          toPosition: checkpoint1,
          expectedCheckpoint: checkpoint3,
        },
        context(),
      );
      const stored = await checkpointer.read({ processorId }, context());

      assertDeepEqual({ success: true, newCheckpoint: checkpoint1 }, reset);
      assertDeepEqual({ lastCheckpoint: checkpoint1 }, stored);
    });

    void it('resets to BEGINNING idempotently when no checkpoint row exists yet', async () => {
      const checkpointer = postgreSQLCheckpointer<TestEvent>();
      const processorId = 'processor-reset-unknown-beginning';

      const reset = await checkpointer.reset({ processorId }, context());
      const stored = await checkpointer.read({ processorId }, context());

      assertDeepEqual({ success: true, newCheckpoint: null }, reset);
      assertDeepEqual({ lastCheckpoint: null }, stored);
    });

    void it('stores the target position when resetting a missing processor to an explicit position', async () => {
      const checkpointer = postgreSQLCheckpointer<TestEvent>();
      const processorId = 'processor-reset-unknown-explicit';

      const reset = await checkpointer.reset(
        { processorId, toPosition: checkpoint1 },
        context(),
      );
      const stored = await checkpointer.read({ processorId }, context());

      assertDeepEqual({ success: true, newCheckpoint: checkpoint1 }, reset);
      assertDeepEqual({ lastCheckpoint: checkpoint1 }, stored);
    });
  });
});

const getProcessorTimestamps = async (
  execute: SQLExecutor,
  { processorId, partition }: { processorId: string; partition: string },
): Promise<{
  created_at: Date;
  last_updated: Date;
} | null> => {
  const result = await execute.query<{
    created_at: Date;
    last_updated: Date;
  }>(
    SQL`SELECT created_at, last_updated FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${partition}`,
  );
  return result.rows[0] ?? null;
};
