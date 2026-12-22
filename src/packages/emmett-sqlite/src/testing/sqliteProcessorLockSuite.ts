import {
  ObservabilityScope,
  ObservabilitySpec,
  type ObservabilityTestConfig,
} from '@event-driven-io/almanac';
import { SQL, type SQLExecutor } from '@event-driven-io/dumbo';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertThrowsAsync,
  asyncAwaiter,
  assertTrue,
  bigIntProcessorCheckpoint,
  Clock,
  defaultTag,
  EmmettAttributes,
  EmmettSpans,
  EmmettTelemetryNaming,
  pollingMessageSource,
  Scheduler,
  unknownTag,
  type Event,
  type ProcessorLock,
} from '@event-driven-io/emmett';
import { it, onTestFinished } from 'vitest';
import type {
  AnySQLiteEventStoreDriver,
  InferPoolFromEventStoreDriver,
} from '../eventStore/eventStoreDriver';
import type { SQLiteEventStore } from '../eventStore/SQLiteEventStore';
import { sqliteEventStoreConsumer } from '../eventStore/consumers/sqliteEventStoreConsumer';
import {
  sqliteProcessorLock,
  type SQLiteProcessorLock,
} from '../eventStore/consumers/sqliteProcessor';
import {
  readProcessorCheckpoint,
  storeProcessorCheckpoint,
} from '../eventStore/schema';

type OrderPlaced = Event<'OrderPlaced', { orderId: string }>;

const naming = {
  ...EmmettTelemetryNaming,
  externalNames: ['almanac.scope.main'],
};
const givenObservability = ObservabilitySpec.for({ naming });

export type SQLiteProcessorLockFixture<
  Driver extends AnySQLiteEventStoreDriver,
> = {
  getDriver: () => Driver;
  getPool: () => InferPoolFromEventStoreDriver<Driver>;
  getEventStore: () => SQLiteEventStore<Driver>;
  getConsumerConnectionOptions: () => Record<string, unknown>;
  supportsTransactionRollback: boolean;
};

export const registerSQLiteProcessorLockTests = <
  Driver extends AnySQLiteEventStoreDriver,
>(
  fixture: SQLiteProcessorLockFixture<Driver>,
) => {
  const sourceWithoutMessages = () =>
    pollingMessageSource<OrderPlaced>({
      readBatch: () => ({
        messages: [],
        currentCheckpoint: null,
        areMessagesLeft: false,
      }),
      readLastMessageCheckpoint: () => null,
    });

  const startReplicaA = async (options: {
    processorId: string;
    source?: ReturnType<typeof sourceWithoutMessages>;
    scheduler?: Scheduler;
    onLockRenewed?: () => Promise<void>;
  }) => {
    const replicaA = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      driver: fixture.getDriver(),
      pool: fixture.getPool(),
      ...fixture.getConsumerConnectionOptions(),
      source: options.source,
      schema: { autoMigration: 'None' },
    } as never);
    const processorA = replicaA.reactor({
      processorId: options.processorId,
      processorInstanceId: `${options.processorId}:a`,
      scheduler: options.scheduler,
      lock: { timeoutSeconds: 30 },
      hooks: { onLockRenewed: options.onLockRenewed },
      eachMessage: () => {},
    });
    void replicaA.start();
    await replicaA.whenStarted();
    return { replicaA, processorA };
  };

  const startReplicaBWaitingForTheLock = async (processorId: string) => {
    const scheduler = Scheduler.fixed();
    const replicaB = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      driver: fixture.getDriver(),
      pool: fixture.getPool(),
      ...fixture.getConsumerConnectionOptions(),
      source: sourceWithoutMessages(),
      schema: { autoMigration: 'None' },
    } as never);
    replicaB.reactor({
      processorId,
      processorInstanceId: `${processorId}:b`,
      scheduler,
      lock: {
        timeoutSeconds: 30,
        acquisitionPolicy: { type: 'retry', retries: 2, minTimeout: 1000 },
      },
      eachMessage: () => {},
    });
    const started = replicaB.start();
    onTestFinished(async () => {
      const settled = started.catch(() => {});
      await scheduler.advanceBy(2000);
      await replicaB.close();
      await settled;
    });
    await scheduler.whenPending();
    return { replicaB, scheduler };
  };

  void it('stops the processor of Replica A when Replica B took over its expired lock, recording taken_over on the renew span without logs', async () => {
    const pool = fixture.getPool();
    const driver = fixture.getDriver();
    const processorId = 'sqlite-taken-over-renew-live';
    const instanceA = `${processorId}:a`;
    const instanceB = `${processorId}:b`;
    const lockTimeoutSeconds = 30;
    const clockA = Clock.fixed(1_000);
    const clockB = Clock.fixed(1_000);
    const schedulerA = Scheduler.fixed(clockA);

    const lockB = sqliteProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: instanceB,
      lockTimeoutSeconds,
      clock: clockB,
    });

    await givenObservability((config) => {
      const source = pollingMessageSource<OrderPlaced>({
        pullingFrequencyInMs: 50,
        backoff: { initialInMs: 50, maxInMs: 50 },
        readBatch: () => ({
          messages: [],
          currentCheckpoint: null,
          areMessagesLeft: false,
        }),
        readLastMessageCheckpoint: () => null,
      });

      const consumerInstance = sqliteEventStoreConsumer<OrderPlaced, Driver>({
        driver,
        pool,
        ...fixture.getConsumerConnectionOptions(),
        source,
        clock: clockA,
        pulling: { batchSize: 1, batchDeadlineInMs: 0 },
        schema: { autoMigration: 'None' },
        observability: config,
      } as never);

      const processorA = consumerInstance.reactor({
        processorId,
        processorInstanceId: instanceA,
        scheduler: schedulerA,
        lock: { timeoutSeconds: lockTimeoutSeconds },
        eachMessage: () => Promise.resolve(),
      });

      return { consumerInstance, processorA };
    })
      .when(async ({ consumerInstance, processorA }) => {
        const runPromise = consumerInstance.start();
        await consumerInstance.whenStarted();

        clockB.advanceBy(lockTimeoutSeconds * 1000 + 1);
        const lockBAcquired = await lockB.tryAcquire({ execute: pool.execute });
        assertTrue(lockBAcquired);
        await schedulerA.advanceBy((lockTimeoutSeconds * 1000) / 3);

        await runPromise;
        await lockB.release({ execute: pool.execute });
        return { isActive: processorA.isActive };
      })
      .then(({ result, spans }) => {
        assertFalse(result.isActive);
        spans
          .hasSingleSpanNamed(EmmettSpans.processor.lock.renew.operation, {
            attributes: {
              [EmmettAttributes.processor.lock.renew.result]: 'taken_over',
            },
          })
          .hasKind('internal')
          .noLogs();
      });
  });

  void it('blocks Replica B from taking over for a full lock timeout after Replica A renews, and fails the renewal of Replica A after Replica B took over', async () => {
    const pool = fixture.getPool();
    const processorId = 'sqlite-clock-renew';
    const clock = Clock.fixed(1_000);

    const lockA = sqliteProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: `${processorId}:a`,
      lockTimeoutSeconds: 30,
      clock,
    });
    const lockB = sqliteProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: `${processorId}:b`,
      lockTimeoutSeconds: 30,
      clock,
    });

    const acquiredA = await lockA.tryAcquire({ execute: pool.execute });

    clock.set(20_000);
    const renewedA = await lockA.renew!({ execute: pool.execute });

    clock.set(45_000);
    const blockedB = await lockB.tryAcquire({ execute: pool.execute });

    clock.set(51_000);
    const acquiredB = await lockB.tryAcquire({ execute: pool.execute });
    const renewedAAfterTakeover = await lockA.renew!({ execute: pool.execute });

    await lockB.release({ execute: pool.execute });

    assertTrue(acquiredA);
    assertTrue(renewedA);
    assertFalse(blockedB);
    assertTrue(acquiredB);
    assertFalse(renewedAAfterTakeover);
  });

  void it('blocks Replica B from taking over while Replica A keeps storing checkpoints within the lock timeout', async () => {
    const pool = fixture.getPool();
    const processorId = 'sqlite-steady-checkpoint-refresh';
    const instanceA = `${processorId}:a`;
    const instanceB = `${processorId}:b`;
    const clock = Clock.fixed(1_000);

    const lockA = sqliteProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: instanceA,
      lockTimeoutSeconds: 30,
      clock,
    });
    const lockB = sqliteProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: instanceB,
      lockTimeoutSeconds: 30,
      clock,
    });

    const acquiredA = await lockA.tryAcquire({ execute: pool.execute });

    clock.set(20_000);
    const cp1 = bigIntProcessorCheckpoint(1n);
    const cp2 = bigIntProcessorCheckpoint(2n);
    const store1 = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      version: 1,
      lastProcessedCheckpoint: null,
      newCheckpoint: cp1,
      processorInstanceId: instanceA,
      clock,
    });

    clock.set(45_000);
    const blockedAfterCp1 = await lockB.tryAcquire({ execute: pool.execute });

    const store2 = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      version: 1,
      lastProcessedCheckpoint: cp1,
      newCheckpoint: cp2,
      processorInstanceId: instanceA,
      clock,
    });

    clock.set(70_000);
    const blockedAfterCp2 = await lockB.tryAcquire({ execute: pool.execute });

    clock.set(76_000);
    const acquiredAfterExpiry = await lockB.tryAcquire({
      execute: pool.execute,
    });

    await lockB.release({ execute: pool.execute });

    assertTrue(acquiredA);
    assertDeepEqual({ success: true, newCheckpoint: cp1 }, store1);
    assertFalse(blockedAfterCp1);
    assertDeepEqual({ success: true, newCheckpoint: cp2 }, store2);
    assertFalse(blockedAfterCp2);
    assertTrue(acquiredAfterExpiry);
  });

  void it('returns false without creating a row when renewing an unacquired SQLite lock', async () => {
    const pool = fixture.getPool();
    const processorId = 'sqlite-renew-not-held';

    const lock = sqliteProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: `${processorId}:a`,
      lockTimeoutSeconds: 30,
    });

    const renewed = await lock.renew!({ execute: pool.execute });

    const rows = await pool.execute.query<{ processor_id: string }>(
      SQL`SELECT processor_id FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${defaultTag} AND version = 1`,
    );

    assertFalse(renewed);
    assertEqual(0, rows.rows.length);
  });

  void it('rejects the first checkpoint of Replica A with TAKEN_OVER after Replica B took over its lock', async () => {
    const pool = fixture.getPool();
    const processorId = 'sqlite-owner-fencing-initial';
    const instanceA = `${processorId}:a`;
    const instanceB = `${processorId}:b`;
    const clock = Clock.fixed(1_000);
    const cp1 = bigIntProcessorCheckpoint(1n);

    const lockA = sqliteProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: instanceA,
      lockTimeoutSeconds: 30,
      clock,
    });
    const lockB = sqliteProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: instanceB,
      lockTimeoutSeconds: 30,
      clock,
    });

    await lockA.tryAcquire({ execute: pool.execute });
    clock.set(35_000);
    await lockB.tryAcquire({ execute: pool.execute });

    const staleStore = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      version: 1,
      lastProcessedCheckpoint: null,
      newCheckpoint: cp1,
      processorInstanceId: instanceA,
      clock,
    });
    const storedAfter = await readProcessorCheckpoint(pool.execute, {
      processorId,
      version: 1,
    });

    await lockB.release({ execute: pool.execute });

    assertDeepEqual({ success: false, reason: 'TAKEN_OVER' }, staleStore);
    assertDeepEqual(
      {
        lastProcessedCheckpoint: bigIntProcessorCheckpoint(0n),
      },
      storedAfter,
    );
  });

  void it('rejects a checkpoint of Replica A with TAKEN_OVER after Replica B took over and stored its own checkpoint', async () => {
    const pool = fixture.getPool();
    const processorId = 'sqlite-owner-fencing-steady';
    const instanceA = `${processorId}:a`;
    const instanceB = `${processorId}:b`;
    const clock = Clock.fixed(1_000);
    const cp1 = bigIntProcessorCheckpoint(1n);
    const cp2 = bigIntProcessorCheckpoint(2n);

    const lockA = sqliteProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: instanceA,
      lockTimeoutSeconds: 30,
      clock,
    });
    const lockB = sqliteProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: instanceB,
      lockTimeoutSeconds: 30,
      clock,
    });

    await lockA.tryAcquire({ execute: pool.execute });
    clock.set(35_000);
    await lockB.tryAcquire({ execute: pool.execute });
    await storeProcessorCheckpoint(pool.execute, {
      processorId,
      version: 1,
      lastProcessedCheckpoint: null,
      newCheckpoint: cp1,
      processorInstanceId: instanceB,
      clock,
    });

    const staleStore = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      version: 1,
      lastProcessedCheckpoint: cp1,
      newCheckpoint: cp2,
      processorInstanceId: instanceA,
      clock,
    });
    const storedAfter = await readProcessorCheckpoint(pool.execute, {
      processorId,
      version: 1,
    });

    await lockB.release({ execute: pool.execute });

    assertDeepEqual({ success: false, reason: 'TAKEN_OVER' }, staleStore);
    assertDeepEqual({ lastProcessedCheckpoint: cp1 }, storedAfter);
  });

  void it('rolls back the batch of Replica A and stops it without retrying when Replica B took over its lock', async () => {
    const pool = fixture.getPool();
    const driver = fixture.getDriver();
    const eventStore = fixture.getEventStore();
    const processorId = 'sqlite-taken-over-fencing';
    const clock = Clock.fixed(1_000);
    const replicaBCheckpoint = bigIntProcessorCheckpoint(999n);
    let handlerCalls = 0;

    await pool.execute.command(
      SQL`CREATE TABLE IF NOT EXISTS test_fencing_projections (id TEXT PRIMARY KEY)`,
    );

    const replicaA = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      driver,
      pool,
      ...fixture.getConsumerConnectionOptions(),
      clock,
      pulling: { batchSize: 10, batchDeadlineInMs: 0 },
      schema: { autoMigration: 'None' },
    } as never);
    const processorA = replicaA.reactor({
      processorId,
      processorInstanceId: `${processorId}:a`,
      lock: { timeoutSeconds: 30 },
      retry: { retries: 3, minTimeout: 0 },
      eachMessage: async (message, context) => {
        handlerCalls++;
        await context.execute.command(
          SQL`INSERT INTO test_fencing_projections (id) VALUES (${message.data.orderId})`,
        );
      },
    });
    const runA = replicaA.start();
    await replicaA.whenStarted();

    clock.advanceBy(35_000);
    const replicaB = sqliteProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: `${processorId}:b`,
      lockTimeoutSeconds: 30,
      clock,
    });
    assertTrue(await replicaB.tryAcquire({ execute: pool.execute }));
    await storeProcessorCheckpoint(pool.execute, {
      processorId,
      version: 1,
      lastProcessedCheckpoint: null,
      newCheckpoint: replicaBCheckpoint,
      processorInstanceId: `${processorId}:b`,
      clock,
    });

    await eventStore.appendToStream<OrderPlaced>(`order-${processorId}`, [
      { type: 'OrderPlaced', data: { orderId: 'order-1' } },
    ]);
    await runA;

    assertEqual(1, handlerCalls);
    assertFalse(processorA.isActive);
    assertDeepEqual(
      { lastProcessedCheckpoint: replicaBCheckpoint },
      await readProcessorCheckpoint(pool.execute, { processorId, version: 1 }),
    );
    if (fixture.supportsTransactionRollback) {
      const projectionRows = await pool.execute.query<{ id: string }>(
        SQL`SELECT id FROM test_fencing_projections`,
      );
      assertDeepEqual([], projectionRows.rows);
    }

    await replicaB.release({ execute: pool.execute });
  });

  void it('matches stored checkpoints by version and compares padded checkpoints consistently', async () => {
    const pool = fixture.getPool();
    const processorId = 'sqlite-version-matching';
    const cp1 = bigIntProcessorCheckpoint(1n);
    const cp2 = bigIntProcessorCheckpoint(2n);
    const cp3 = bigIntProcessorCheckpoint(3n);

    const v1Store = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      version: 1,
      lastProcessedCheckpoint: null,
      newCheckpoint: cp1,
    });
    const v2InitialStore = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      version: 2,
      lastProcessedCheckpoint: null,
      newCheckpoint: cp1,
    });
    const v2AdvanceStore = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      version: 2,
      lastProcessedCheckpoint: cp1,
      newCheckpoint: cp3,
    });
    const v2DuplicateFromNull = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      version: 2,
      lastProcessedCheckpoint: null,
      newCheckpoint: cp3,
    });
    const v2DuplicateFromCp2 = await storeProcessorCheckpoint(pool.execute, {
      processorId,
      version: 2,
      lastProcessedCheckpoint: cp2,
      newCheckpoint: cp3,
    });
    const v1Read = await readProcessorCheckpoint(pool.execute, {
      processorId,
      version: 1,
    });
    const v2Read = await readProcessorCheckpoint(pool.execute, {
      processorId,
      version: 2,
    });

    assertDeepEqual({ success: true, newCheckpoint: cp1 }, v1Store);
    assertDeepEqual({ success: true, newCheckpoint: cp1 }, v2InitialStore);
    assertDeepEqual({ success: true, newCheckpoint: cp3 }, v2AdvanceStore);
    assertDeepEqual({ success: false, reason: 'IGNORED' }, v2DuplicateFromNull);
    assertDeepEqual({ success: false, reason: 'IGNORED' }, v2DuplicateFromCp2);
    assertDeepEqual({ lastProcessedCheckpoint: cp1 }, v1Read);
    assertDeepEqual({ lastProcessedCheckpoint: cp3 }, v2Read);
  });

  void it('leaves unlocked processors without lock ownership and restarts cleanly', async () => {
    const pool = fixture.getPool();
    const driver = fixture.getDriver();
    const eventStore = fixture.getEventStore();
    const processorId = 'sqlite-unlocked-restart';
    const streamId = `order-${processorId}`;

    await eventStore.appendToStream<OrderPlaced>(streamId, [
      { type: 'OrderPlaced', data: { orderId: 'o1' } },
    ]);

    const observedDuringRun1: Array<string | null> = [];
    const consumer1 = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      driver,
      pool,
      ...fixture.getConsumerConnectionOptions(),
      until: { noMessagesLeft: true },
      schema: { autoMigration: 'None' },
    } as never);
    consumer1.reactor({
      processorId,
      processorInstanceId: 'unlocked-inst-1',
      eachMessage: async (msg, ctx) => {
        if (msg.metadata.streamName !== streamId) return;
        const current = await ctx.execute.query<{
          processor_instance_id: string;
        }>(
          SQL`SELECT processor_instance_id FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${defaultTag} AND version = 1`,
        );
        observedDuringRun1.push(current.rows[0]?.processor_instance_id ?? null);
      },
    });
    await consumer1.start();

    assertDeepEqual([null], observedDuringRun1);
    const row = await pool.execute.query<{ processor_instance_id: string }>(
      SQL`SELECT processor_instance_id FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${defaultTag} AND version = 1`,
    );
    assertEqual(unknownTag, row.rows[0]?.processor_instance_id);

    await eventStore.appendToStream<OrderPlaced>(streamId, [
      { type: 'OrderPlaced', data: { orderId: 'o2' } },
    ]);

    const handled: string[] = [];
    const observedDuringRun2: Array<string | null> = [];
    const consumer2 = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      driver,
      pool,
      ...fixture.getConsumerConnectionOptions(),
      until: { noMessagesLeft: true },
      schema: { autoMigration: 'None' },
    } as never);
    consumer2.reactor({
      processorId,
      processorInstanceId: 'unlocked-inst-2',
      lock: false,
      eachMessage: async (msg, ctx) => {
        if (msg.metadata.streamName === streamId) {
          handled.push(msg.data.orderId);
          const current = await ctx.execute.query<{
            processor_instance_id: string;
          }>(
            SQL`SELECT processor_instance_id FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${defaultTag} AND version = 1`,
          );
          observedDuringRun2.push(
            current.rows[0]?.processor_instance_id ?? null,
          );
        }
      },
    });
    await consumer2.start();

    assertDeepEqual(['o2'], handled);
    assertDeepEqual([unknownTag], observedDuringRun2);
  });

  void it('acquires and holds internal locks while active across reactor, projector, and workflow processor when lock is enabled', async () => {
    const pool = fixture.getPool();
    const driver = fixture.getDriver();

    const source = pollingMessageSource<OrderPlaced>({
      pullingFrequencyInMs: 50,
      backoff: { initialInMs: 50, maxInMs: 50 },
      readBatch: () => ({
        messages: [],
        currentCheckpoint: null,
        areMessagesLeft: false,
      }),
      readLastMessageCheckpoint: () => null,
    });

    const consumerInstance = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      driver,
      pool,
      ...fixture.getConsumerConnectionOptions(),
      source,
      pulling: { batchSize: 1, batchDeadlineInMs: 0 },
      schema: { autoMigration: 'None' },
    } as never);

    const reactorId = 'sqlite-locked-reactor';
    const projectorId = 'sqlite-locked-projector';
    const workflowId = 'sqlite-locked-workflow';

    const lockedReactor = consumerInstance.reactor({
      processorId: reactorId,
      lock: { timeoutSeconds: 30 },
      eachMessage: () => Promise.resolve(),
    });
    const lockedProjector = consumerInstance.projector({
      processorId: projectorId,
      lock: true,
      projection: {
        name: 'locked-proj',
        canHandle: ['OrderPlaced'],
        handle: () => Promise.resolve(),
      },
    });
    const lockedWorkflow = consumerInstance.workflowProcessor({
      processorId: workflowId,
      lock: { timeoutSeconds: 30 },
      getWorkflowId: (e) => e.data.orderId,
      inputs: { commands: [], events: ['OrderPlaced'] },
      outputs: { commands: [], events: [] },
      workflow: {
        name: 'locked-wf',
        initialState: () => ({ count: 0 }),
        evolve: (state) => ({ count: state.count + 1 }),
        decide: () => [],
      },
    });

    void consumerInstance.start();
    await consumerInstance.whenStarted();

    const activeRows = await pool.execute.query<{
      processor_id: string;
      processor_instance_id: string;
      status: string;
    }>(
      SQL`SELECT processor_id, processor_instance_id, status FROM emt_processors WHERE processor_id IN (${reactorId}, ${projectorId}, ${workflowId})`,
    );

    const activeById = new Map(activeRows.rows.map((r) => [r.processor_id, r]));
    assertDeepEqual(
      {
        processor_id: reactorId,
        processor_instance_id: lockedReactor.instanceId,
        status: 'running',
      },
      activeById.get(reactorId),
    );
    assertDeepEqual(
      {
        processor_id: projectorId,
        processor_instance_id: lockedProjector.instanceId,
        status: 'running',
      },
      activeById.get(projectorId),
    );
    assertDeepEqual(
      {
        processor_id: workflowId,
        processor_instance_id: lockedWorkflow.instanceId,
        status: 'running',
      },
      activeById.get(workflowId),
    );

    for (const id of [reactorId, projectorId, workflowId]) {
      const competitor = sqliteProcessorLock({
        processorId: id,
        partition: defaultTag,
        version: 1,
        processorInstanceId: `${id}:competitor`,
        lockTimeoutSeconds: 30,
      });
      const competitorAcquired = await competitor.tryAcquire({
        execute: pool.execute,
      });
      assertFalse(competitorAcquired);
    }

    await consumerInstance.stop();

    const stoppedRows = await pool.execute.query<{
      processor_id: string;
      processor_instance_id: string;
      status: string;
    }>(
      SQL`SELECT processor_id, processor_instance_id, status FROM emt_processors WHERE processor_id IN (${reactorId}, ${projectorId}, ${workflowId})`,
    );
    assertEqual(3, stoppedRows.rows.length);
    for (const row of stoppedRows.rows) {
      assertEqual('stopped', row.status);
      assertEqual(unknownTag, row.processor_instance_id);
    }
  });

  void it('stores unknownTag as the processor instance when the processor uses a custom lock', async () => {
    const pool = fixture.getPool();
    const driver = fixture.getDriver();
    const eventStore = fixture.getEventStore();
    const processorId = 'sqlite-custom-lock';
    const streamId = `order-${processorId}`;
    const customLock: ProcessorLock = {
      tryAcquire: () => Promise.resolve(true),
      release: () => Promise.resolve(),
    };

    await eventStore.appendToStream<OrderPlaced>(streamId, [
      { type: 'OrderPlaced', data: { orderId: 'o1' } },
    ]);

    const consumer1 = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      driver,
      pool,
      ...fixture.getConsumerConnectionOptions(),
      until: { noMessagesLeft: true },
      schema: { autoMigration: 'None' },
    } as never);
    consumer1.reactor({
      processorId,
      processorInstanceId: 'custom-inst-1',
      lock: { lock: customLock },
      eachMessage: () => Promise.resolve(),
    });
    await consumer1.start();

    const row = await pool.execute.query<{ processor_instance_id: string }>(
      SQL`SELECT processor_instance_id FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${defaultTag} AND version = 1`,
    );
    assertEqual(unknownTag, row.rows[0]?.processor_instance_id);
  });

  const S = EmmettSpans.processor.lock;
  const A = EmmettAttributes.processor.lock;

  const observedLock = (
    lock: SQLiteProcessorLock,
    config: ObservabilityTestConfig,
  ) => {
    const pool = fixture.getPool();
    const observability = ObservabilityScope({
      ...config,
      attributePrefix: 'emmett',
    });
    return {
      tryAcquire: () =>
        observability.startScope(S.acquire, (observabilityScope) =>
          lock.tryAcquire({ execute: pool.execute, observabilityScope }),
        ),
      renew: () =>
        observability.startScope(S.renew, (observabilityScope) =>
          lock.renew!({ execute: pool.execute, observabilityScope }),
        ),
      release: () =>
        observability.startScope(S.release, (observabilityScope) =>
          lock.release({ execute: pool.execute, observabilityScope }),
        ),
    };
  };

  void it('records not_held on unacquired renew and release spans', async () => {
    const processorId = 'sqlite-lock-obs-not-held';

    await givenObservability((config) =>
      observedLock(
        sqliteProcessorLock({
          processorId,
          partition: defaultTag,
          version: 1,
          processorInstanceId: `${processorId}:a`,
          lockTimeoutSeconds: 30,
        }),
        config,
      ),
    )
      .when(async (lock) => {
        await lock.renew();
        await lock.release();
      })
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed(S.renew.operation, {
            attributes: { [A.renew.result]: 'not_held' },
          })
          .noLogs();
        spans
          .hasSingleSpanNamed(S.release.operation, {
            attributes: { [A.release.result]: 'not_held' },
          })
          .noLogs();
      });
  });

  void it('records acquired, reused, renewed, and released outcomes on lock spans', async () => {
    const processorId = 'sqlite-lock-obs-lifecycle';
    const clock = Clock.fixed(1_000);

    await givenObservability((config) =>
      observedLock(
        sqliteProcessorLock({
          processorId,
          partition: defaultTag,
          version: 1,
          processorInstanceId: `${processorId}:a`,
          lockTimeoutSeconds: 30,
          clock,
        }),
        config,
      ),
    )
      .when(async (lock) => {
        await lock.tryAcquire();
        await lock.tryAcquire();
        clock.set(10_000);
        await lock.renew();
        await lock.release();
      })
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed(S.acquire.operation, {
            attributes: { [A.acquire.result]: 'acquired' },
          })
          .noLogs();
        spans
          .hasSingleSpanNamed(S.acquire.operation, {
            attributes: { [A.acquire.result]: 'reused' },
          })
          .noLogs();
        spans
          .hasSingleSpanNamed(S.renew.operation, {
            attributes: { [A.renew.result]: 'renewed' },
          })
          .noLogs();
        spans
          .hasSingleSpanNamed(S.release.operation, {
            attributes: { [A.release.result]: 'released' },
          })
          .noLogs();
      });
  });

  void it('records taken_over on renew after another instance takes over the lock', async () => {
    const pool = fixture.getPool();
    const processorId = 'sqlite-lock-obs-renew-taken-over';
    const clock = Clock.fixed(1_000);

    await givenObservability(async (config) => {
      const lockA = sqliteProcessorLock({
        processorId,
        partition: defaultTag,
        version: 1,
        processorInstanceId: `${processorId}:a`,
        lockTimeoutSeconds: 30,
        clock,
      });
      const lockB = sqliteProcessorLock({
        processorId,
        partition: defaultTag,
        version: 1,
        processorInstanceId: `${processorId}:b`,
        lockTimeoutSeconds: 30,
        clock,
      });
      await lockA.tryAcquire({ execute: pool.execute });
      clock.set(50_000);
      await lockB.tryAcquire({ execute: pool.execute });
      return {
        lock: observedLock(lockA, config),
        close: () => lockB.release({ execute: pool.execute }),
      };
    })
      .when(({ lock }) => lock.renew())
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed(S.renew.operation, {
            attributes: { [A.renew.result]: 'taken_over' },
          })
          .noLogs();
      });
  });

  void it('records taken_over on release when another instance already took over the lock', async () => {
    const pool = fixture.getPool();
    const processorId = 'sqlite-lock-obs-release-taken-over';
    const clock = Clock.fixed(1_000);

    await givenObservability(async (config) => {
      const lockA = sqliteProcessorLock({
        processorId,
        partition: defaultTag,
        version: 1,
        processorInstanceId: `${processorId}:a`,
        lockTimeoutSeconds: 30,
        clock,
      });
      const lockB = sqliteProcessorLock({
        processorId,
        partition: defaultTag,
        version: 1,
        processorInstanceId: `${processorId}:b`,
        lockTimeoutSeconds: 30,
        clock,
      });
      await lockA.tryAcquire({ execute: pool.execute });
      clock.set(50_000);
      await lockB.tryAcquire({ execute: pool.execute });
      return {
        lock: observedLock(lockA, config),
        close: () => lockB.release({ execute: pool.execute }),
      };
    })
      .when(({ lock }) => lock.release())
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed(S.release.operation, {
            attributes: { [A.release.result]: 'taken_over' },
          })
          .noLogs();
      });
  });
  void it('lets Replica A process a message appended while Replica B waits to retry the processor lock', async () => {
    const processorId = 'sqlite-waiting-process';
    const { replicaA } = await startReplicaA({ processorId });
    onTestFinished(() => replicaA.close());
    await startReplicaBWaitingForTheLock(processorId);

    const { lastEventGlobalPosition } = await fixture
      .getEventStore()
      .appendToStream<OrderPlaced>(`order-${processorId}`, [
        { type: 'OrderPlaced', data: { orderId: 'o1' } },
      ]);
    await replicaA.whenProcessed(lastEventGlobalPosition);

    assertDeepEqual(
      { lastProcessedCheckpoint: lastEventGlobalPosition },
      await readProcessorCheckpoint(fixture.getPool().execute, {
        processorId,
        version: 1,
      }),
    );
  });

  void it('lets Replica A renew the processor lock while Replica B waits to retry it', async () => {
    const processorId = 'sqlite-waiting-renew';
    const schedulerA = Scheduler.fixed();
    let renewals = 0;
    const renewed = asyncAwaiter();
    const { replicaA, processorA } = await startReplicaA({
      processorId,
      source: sourceWithoutMessages(),
      scheduler: schedulerA,
      onLockRenewed: () => {
        renewals++;
        renewed.resolve();
        return Promise.resolve();
      },
    });
    onTestFinished(() => replicaA.close());
    await startReplicaBWaitingForTheLock(processorId);

    await schedulerA.advanceBy(10_000);
    await renewed.wait;

    assertEqual(1, renewals);
    assertTrue(processorA.isActive);
  });

  void it('lets Replica B acquire the processor lock on its next attempt after Replica A released it while Replica B waited', async () => {
    const processorId = 'sqlite-waiting-takeover';
    const { replicaA } = await startReplicaA({
      processorId,
      source: sourceWithoutMessages(),
    });
    const waiting = await startReplicaBWaitingForTheLock(processorId);

    await replicaA.close();
    await waiting.scheduler.advanceBy(2000);

    await waiting.replicaB.whenStarted();
    assertTrue(waiting.replicaB.isRunning);
  });

  void it('marks the lock as no longer held when release fails so a later tryAcquire queries the database', async () => {
    const pool = fixture.getPool();
    const clock = Clock.fixed(1_000);
    const processorId = 'sqlite-release-failure-clears-acquired';
    const releaseFailure = new Error('sqlite release failed');

    const lockA = sqliteProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: `${processorId}:a`,
      clock,
    });
    const lockB = sqliteProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: `${processorId}:b`,
      clock,
    });

    assertTrue(await lockA.tryAcquire({ execute: pool.execute }));

    const failingExecute: SQLExecutor = {
      query: () => Promise.reject(releaseFailure),
      batchQuery: () => Promise.reject(releaseFailure),
      command: () => Promise.reject(releaseFailure),
      batchCommand: () => Promise.reject(releaseFailure),
      explain: () => Promise.reject(releaseFailure),
    };
    await assertThrowsAsync(
      () => lockA.release({ execute: failingExecute }),
      (error) => error === releaseFailure,
    );

    clock.advanceBy(31_000);
    assertTrue(await lockB.tryAcquire({ execute: pool.execute }));

    const reacquired = await lockA.tryAcquire({ execute: pool.execute });
    await lockB.release({ execute: pool.execute });

    assertFalse(reacquired);
  });

  void it('waits for a held lock by default when lock is enabled without acquisitionPolicy and acquires it once released', async () => {
    const processorId = 'sqlite-default-lock-wait';
    const { replicaA } = await startReplicaA({
      processorId,
      source: sourceWithoutMessages(),
    });
    onTestFinished(() => replicaA.close());

    const scheduler = Scheduler.fixed();
    await using replicaB = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      driver: fixture.getDriver(),
      pool: fixture.getPool(),
      ...fixture.getConsumerConnectionOptions(),
      source: sourceWithoutMessages(),
      schema: { autoMigration: 'None' },
    } as never);
    replicaB.reactor({
      processorId,
      processorInstanceId: `${processorId}:b`,
      scheduler,
      lock: true,
      eachMessage: () => {},
    });

    const started = replicaB.start();
    await scheduler.whenPending();
    assertEqual('starting', replicaB.status);

    await replicaA.close();
    await scheduler.advanceBy(1_000);

    await replicaB.whenStarted();
    assertTrue(replicaB.isRunning);

    await replicaB.stop();
    await started;
  });

  void it('applies explicit acquisitionPolicy when a custom lock is provided', async () => {
    const processorId = 'sqlite-custom-lock-policy';
    let acquireCalls = 0;
    const customLock: ProcessorLock = {
      tryAcquire: () => {
        acquireCalls++;
        return Promise.resolve(false);
      },
      release: () => Promise.resolve(),
    };

    await using consumer = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      driver: fixture.getDriver(),
      pool: fixture.getPool(),
      ...fixture.getConsumerConnectionOptions(),
      source: sourceWithoutMessages(),
      schema: { autoMigration: 'None' },
    } as never);
    const proc = consumer.reactor({
      processorId,
      lock: {
        lock: customLock,
        acquisitionPolicy: { type: 'skip' },
      },
      eachMessage: () => {},
    });

    void consumer.start();
    await consumer.whenStarted();

    assertEqual(1, acquireCalls);
    assertTrue(proc.isActive);
  });
};
