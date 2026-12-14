import {
  ObservabilityScope,
  ObservabilitySpec,
  type ObservabilityTestConfig,
} from '@event-driven-io/almanac';
import { SQL } from '@event-driven-io/dumbo';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertTrue,
  asyncAwaiter,
  bigIntProcessorCheckpoint,
  defaultTag,
  delay,
  EmmettAttributes,
  EmmettSpans,
  EmmettTelemetryNaming,
  pollingMessageSource,
  unknownTag,
  type Event,
  type ProcessorLock,
} from '@event-driven-io/emmett';
import { it } from 'vitest';
import type {
  AnySQLiteEventStoreDriver,
  InferPoolFromEventStoreDriver,
} from '../eventStore/eventStoreDriver';
import type { SQLiteEventStore } from '../eventStore/SQLiteEventStore';
import { sqliteEventStoreConsumer } from '../eventStore/consumers/sqliteEventStoreConsumer';
import {
  sqliteProcessorLock,
  toSQLiteProcessorLockKey,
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
  void it('keeps an idle locked processor alive past timeoutSeconds and blocks takeover', async () => {
    const pool = fixture.getPool();
    const driver = fixture.getDriver();
    const processorId = 'sqlite-idle-renew-live';
    const instanceA = `${processorId}:a`;
    const instanceB = `${processorId}:b`;
    const lockTimeoutSeconds = 1;

    const lockB = sqliteProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: instanceB,
      lockTimeoutSeconds,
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
        pulling: { batchSize: 1, batchDeadlineInMs: 0 },
        schema: { autoMigration: 'None' },
        observability: config,
      } as never);

      consumerInstance.reactor({
        processorId,
        processorInstanceId: instanceA,
        lock: { timeoutSeconds: lockTimeoutSeconds },
        eachMessage: () => Promise.resolve(),
      });

      return consumerInstance;
    })
      .when(async (consumerInstance) => {
        const runPromise = consumerInstance.start();
        await consumerInstance.whenStarted();

        await pool.execute.command(
          SQL`UPDATE emt_processors SET last_updated = ${Date.now() - 5_000} WHERE processor_id = ${processorId}`,
        );

        const deadline = Date.now() + 3_000;
        let refreshed = false;
        while (Date.now() < deadline) {
          const res = await pool.execute.query<{ last_updated: number | null }>(
            SQL`SELECT last_updated FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${defaultTag} AND version = 1`,
          );
          const lastUpdated = res.rows[0]?.last_updated;
          if (
            lastUpdated !== null &&
            lastUpdated !== undefined &&
            lastUpdated > Date.now() - 1_000
          ) {
            refreshed = true;
            break;
          }
          await delay(25);
        }
        assertTrue(refreshed);

        const replicaBAcquired = await lockB.tryAcquire({
          execute: pool.execute,
        });

        await consumerInstance.stop();
        await runPromise;
        return { replicaBAcquired };
      })
      .then(({ result, spans }) => {
        assertFalse(result.replicaBAcquired);
        const expectedLockKey = toSQLiteProcessorLockKey({
          processorId,
          partition: defaultTag,
          version: 1,
        });

        spans
          .haveSpansNamed(EmmettSpans.processor.lock.renew.operation)
          .haveAttributes({
            [EmmettAttributes.processor.id]: processorId,
            [EmmettAttributes.processor.instanceId]: instanceA,
            [EmmettAttributes.processor.lock.key]: expectedLockKey,
            [EmmettAttributes.processor.lock.renew.result]: 'renewed',
          });
      });
  });

  void it('stops Replica A cleanly with taken_over and zero logs after Replica B takeover', async () => {
    const pool = fixture.getPool();
    const driver = fixture.getDriver();
    const processorId = 'sqlite-taken-over-renew-live';
    const instanceA = `${processorId}:a`;
    const instanceB = `${processorId}:b`;
    const lockTimeoutSeconds = 1;

    const lockB = sqliteProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: instanceB,
      lockTimeoutSeconds,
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
        pulling: { batchSize: 1, batchDeadlineInMs: 0 },
        schema: { autoMigration: 'None' },
        observability: config,
      } as never);

      const processorA = consumerInstance.reactor({
        processorId,
        processorInstanceId: instanceA,
        lock: { timeoutSeconds: lockTimeoutSeconds },
        eachMessage: () => Promise.resolve(),
      });

      return { consumerInstance, processorA };
    })
      .when(async ({ consumerInstance, processorA }) => {
        const runPromise = consumerInstance.start();
        await consumerInstance.whenStarted();

        await pool.execute.command(
          SQL`UPDATE emt_processors SET last_updated = ${Date.now() - 5_000} WHERE processor_id = ${processorId}`,
        );
        assertTrue(await lockB.tryAcquire({ execute: pool.execute }));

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

  void it('renews lock timestamps and blocks takeover using an injected clock', async () => {
    const pool = fixture.getPool();
    const processorId = 'sqlite-clock-renew';
    let now = 1_000;
    const clock = { now: () => now };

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

    assertTrue(await lockA.tryAcquire({ execute: pool.execute }));

    now = 20_000;
    assertTrue(await lockA.renew!({ execute: pool.execute }));

    now = 45_000;
    assertFalse(await lockB.tryAcquire({ execute: pool.execute }));

    now = 51_000;
    assertTrue(await lockB.tryAcquire({ execute: pool.execute }));
    assertFalse(await lockA.renew!({ execute: pool.execute }));

    await lockB.release({ execute: pool.execute });
  });

  void it('advances last_updated during steady checkpoint writes so another replica cannot take over', async () => {
    const pool = fixture.getPool();
    const processorId = 'sqlite-steady-checkpoint-refresh';
    const instanceA = `${processorId}:a`;
    const instanceB = `${processorId}:b`;
    let now = 1_000;
    const clock = { now: () => now };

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

    assertTrue(await lockA.tryAcquire({ execute: pool.execute }));

    now = 20_000;
    const cp1 = bigIntProcessorCheckpoint(1n);
    const cp2 = bigIntProcessorCheckpoint(2n);
    assertDeepEqual(
      await storeProcessorCheckpoint(pool.execute, {
        processorId,
        version: 1,
        lastProcessedCheckpoint: null,
        newCheckpoint: cp1,
        processorInstanceId: instanceA,
        clock,
      }),
      { success: true, newCheckpoint: cp1 },
    );

    now = 45_000;
    assertFalse(await lockB.tryAcquire({ execute: pool.execute }));

    assertDeepEqual(
      await storeProcessorCheckpoint(pool.execute, {
        processorId,
        version: 1,
        lastProcessedCheckpoint: cp1,
        newCheckpoint: cp2,
        processorInstanceId: instanceA,
        clock,
      }),
      { success: true, newCheckpoint: cp2 },
    );

    now = 70_000;
    assertFalse(await lockB.tryAcquire({ execute: pool.execute }));

    now = 76_000;
    assertTrue(await lockB.tryAcquire({ execute: pool.execute }));

    await lockB.release({ execute: pool.execute });
  });

  void it('disables renewal scheduling when lockTimeoutSeconds is 0', () => {
    const lock = sqliteProcessorLock({
      processorId: 'sqlite-zero-timeout-renew-interval',
      partition: defaultTag,
      version: 1,
      processorInstanceId: 'sqlite-zero-timeout:a',
      lockTimeoutSeconds: 0,
    });
    assertEqual(lock.renewIntervalInMs, 0);
  });

  void it('appends explicit databaseSchemaName at the end of SQLite lock keys', () => {
    assertEqual(
      toSQLiteProcessorLockKey({
        processorId: 'orders',
        partition: defaultTag,
        version: 1,
      }),
      `${defaultTag}:orders:1`,
    );
    assertEqual(
      toSQLiteProcessorLockKey({
        databaseSchemaName: 'tenant_a',
        processorId: 'orders',
        partition: defaultTag,
        version: 1,
      }),
      `${defaultTag}:orders:1:tenant_a`,
    );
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

    assertFalse(await lock.renew!({ execute: pool.execute }));

    const rows = await pool.execute.query<{ processor_id: string }>(
      SQL`SELECT processor_id FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${defaultTag} AND version = 1`,
    );
    assertEqual(rows.rows.length, 0);
  });

  void it('returns TAKEN_OVER on owner mismatch for both initial and steady-state checkpoint writes', async () => {
    const pool = fixture.getPool();
    const processorId = 'sqlite-owner-fencing-direct';
    const instanceA = `${processorId}:a`;
    const instanceB = `${processorId}:b`;
    let now = 1_000;
    const clock = { now: () => now };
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

    assertTrue(await lockA.tryAcquire({ execute: pool.execute }));
    now = 35_000;
    assertTrue(await lockB.tryAcquire({ execute: pool.execute }));

    assertDeepEqual(
      await storeProcessorCheckpoint(pool.execute, {
        processorId,
        version: 1,
        lastProcessedCheckpoint: null,
        newCheckpoint: cp1,
        processorInstanceId: instanceA,
        clock,
      }),
      { success: false, reason: 'TAKEN_OVER' },
    );
    assertDeepEqual(
      await readProcessorCheckpoint(pool.execute, { processorId, version: 1 }),
      { lastProcessedCheckpoint: bigIntProcessorCheckpoint(0n) },
    );

    assertDeepEqual(
      await storeProcessorCheckpoint(pool.execute, {
        processorId,
        version: 1,
        lastProcessedCheckpoint: null,
        newCheckpoint: cp1,
        processorInstanceId: instanceB,
        clock,
      }),
      { success: true, newCheckpoint: cp1 },
    );

    assertDeepEqual(
      await storeProcessorCheckpoint(pool.execute, {
        processorId,
        version: 1,
        lastProcessedCheckpoint: cp1,
        newCheckpoint: cp2,
        processorInstanceId: instanceA,
        clock,
      }),
      { success: false, reason: 'TAKEN_OVER' },
    );
    assertDeepEqual(
      await readProcessorCheckpoint(pool.execute, { processorId, version: 1 }),
      { lastProcessedCheckpoint: cp1 },
    );

    await lockB.release({ execute: pool.execute });
  });

  void it('rejects checkpoint writes with TAKEN_OVER, rolls back projection writes on transactional stores, skips retries, and stops', async () => {
    const pool = fixture.getPool();
    const driver = fixture.getDriver();
    const eventStore = fixture.getEventStore();
    const processorId = 'sqlite-taken-over-fencing';
    const instanceA = `${processorId}:a`;
    const instanceB = `${processorId}:b`;
    const streamId = `order-${processorId}`;
    const readyForTakeover = asyncAwaiter<void>();
    const takeoverCompleted = asyncAwaiter<void>();
    let handlerCalls = 0;

    await pool.execute.command(
      SQL`CREATE TABLE IF NOT EXISTS test_fencing_projections (id TEXT PRIMARY KEY)`,
    );
    await pool.execute.command(SQL`DELETE FROM test_fencing_projections`);

    await eventStore.appendToStream<OrderPlaced>(streamId, [
      { type: 'OrderPlaced', data: { orderId: 'order-1' } },
    ]);
    const read = await eventStore.readStream<OrderPlaced>(streamId);
    const events = read.events;
    let delivered = false;

    const source = pollingMessageSource<OrderPlaced>({
      pullingFrequencyInMs: 1,
      backoff: { initialInMs: 1, maxInMs: 1 },
      readBatch: async () => {
        if (!delivered) {
          delivered = true;
          readyForTakeover.resolve();
          await takeoverCompleted.wait;
          return {
            messages: events,
            currentCheckpoint: events[0]!.metadata.checkpoint ?? null,
            areMessagesLeft: false,
          };
        }
        return {
          messages: [],
          currentCheckpoint: null,
          areMessagesLeft: false,
        };
      },
      readLastMessageCheckpoint: () => events[0]!.metadata.checkpoint ?? null,
    });

    const consumerA = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      driver,
      pool,
      ...fixture.getConsumerConnectionOptions(),
      source,
      pulling: { batchSize: 10, batchDeadlineInMs: 0 },
      schema: { autoMigration: 'None' },
    } as never);

    const processorA = consumerA.reactor({
      processorId,
      processorInstanceId: instanceA,
      lock: { timeoutSeconds: 30 },
      retry: { retries: 3, minTimeout: 1, maxTimeout: 5 },
      eachMessage: async (message, context) => {
        handlerCalls++;
        await context.execute.command(
          SQL`INSERT INTO test_fencing_projections (id) VALUES (${message.data.orderId})`,
        );
      },
    });

    const runPromise = consumerA.start();
    await consumerA.whenStarted();
    await readyForTakeover.wait;

    await pool.execute.command(
      SQL`UPDATE emt_processors SET last_updated = ${Date.now() - 35_000} WHERE processor_id = ${processorId}`,
    );

    const lockB = sqliteProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: instanceB,
      lockTimeoutSeconds: 30,
    });
    assertTrue(await lockB.tryAcquire({ execute: pool.execute }));

    const replicaBCheckpoint = bigIntProcessorCheckpoint(999n);
    await pool.execute.command(
      SQL`UPDATE emt_processors SET last_processed_checkpoint = ${replicaBCheckpoint} WHERE processor_id = ${processorId}`,
    );

    takeoverCompleted.resolve();
    await runPromise;

    assertEqual(handlerCalls, 1);
    assertFalse(processorA.isActive);

    if (fixture.supportsTransactionRollback) {
      const projectionRows = await pool.execute.query<{ id: string }>(
        SQL`SELECT id FROM test_fencing_projections`,
      );
      assertEqual(projectionRows.rows.length, 0);
    }

    const stored = await readProcessorCheckpoint(pool.execute, {
      processorId,
      version: 1,
    });
    assertEqual(stored.lastProcessedCheckpoint, replicaBCheckpoint);

    await lockB.release({ execute: pool.execute });
  });

  void it('matches stored checkpoints by version and compares padded checkpoints consistently', async () => {
    const pool = fixture.getPool();
    const processorId = 'sqlite-version-matching';
    const cp1 = bigIntProcessorCheckpoint(1n);
    const cp2 = bigIntProcessorCheckpoint(2n);
    const cp3 = bigIntProcessorCheckpoint(3n);

    assertDeepEqual(
      await storeProcessorCheckpoint(pool.execute, {
        processorId,
        version: 1,
        lastProcessedCheckpoint: null,
        newCheckpoint: cp1,
      }),
      { success: true, newCheckpoint: cp1 },
    );

    assertDeepEqual(
      await storeProcessorCheckpoint(pool.execute, {
        processorId,
        version: 2,
        lastProcessedCheckpoint: null,
        newCheckpoint: cp1,
      }),
      { success: true, newCheckpoint: cp1 },
    );

    assertDeepEqual(
      await storeProcessorCheckpoint(pool.execute, {
        processorId,
        version: 2,
        lastProcessedCheckpoint: cp1,
        newCheckpoint: cp3,
      }),
      { success: true, newCheckpoint: cp3 },
    );

    assertDeepEqual(
      await storeProcessorCheckpoint(pool.execute, {
        processorId,
        version: 2,
        lastProcessedCheckpoint: null,
        newCheckpoint: cp3,
      }),
      { success: false, reason: 'IGNORED' },
    );

    assertDeepEqual(
      await storeProcessorCheckpoint(pool.execute, {
        processorId,
        version: 2,
        lastProcessedCheckpoint: cp2,
        newCheckpoint: cp3,
      }),
      { success: false, reason: 'IGNORED' },
    );

    assertDeepEqual(
      await readProcessorCheckpoint(pool.execute, { processorId, version: 1 }),
      { lastProcessedCheckpoint: cp1 },
    );
    assertDeepEqual(
      await readProcessorCheckpoint(pool.execute, { processorId, version: 2 }),
      { lastProcessedCheckpoint: cp3 },
    );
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

    assertEqual(observedDuringRun1.length, 1);
    assertTrue(
      observedDuringRun1[0] === null || observedDuringRun1[0] === unknownTag,
    );
    const row = await pool.execute.query<{ processor_instance_id: string }>(
      SQL`SELECT processor_instance_id FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${defaultTag} AND version = 1`,
    );
    assertEqual(row.rows[0]?.processor_instance_id, unknownTag);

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

    assertDeepEqual(handled, ['o2']);
    assertDeepEqual(observedDuringRun2, [unknownTag]);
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

    const runPromise = consumerInstance.start();
    await consumerInstance.whenStarted();

    const activeRows = await pool.execute.query<{
      processor_id: string;
      processor_instance_id: string;
      status: string;
    }>(
      SQL`SELECT processor_id, processor_instance_id, status FROM emt_processors WHERE processor_id IN (${reactorId}, ${projectorId}, ${workflowId})`,
    );

    const activeById = new Map(activeRows.rows.map((r) => [r.processor_id, r]));
    assertDeepEqual(activeById.get(reactorId), {
      processor_id: reactorId,
      processor_instance_id: lockedReactor.instanceId,
      status: 'running',
    });
    assertDeepEqual(activeById.get(projectorId), {
      processor_id: projectorId,
      processor_instance_id: lockedProjector.instanceId,
      status: 'running',
    });
    assertDeepEqual(activeById.get(workflowId), {
      processor_id: workflowId,
      processor_instance_id: lockedWorkflow.instanceId,
      status: 'running',
    });

    for (const id of [reactorId, projectorId, workflowId]) {
      const competitor = sqliteProcessorLock({
        processorId: id,
        partition: defaultTag,
        version: 1,
        processorInstanceId: `${id}:competitor`,
        lockTimeoutSeconds: 30,
      });
      assertFalse(await competitor.tryAcquire({ execute: pool.execute }));
    }

    await consumerInstance.stop();
    await runPromise;

    const stoppedRows = await pool.execute.query<{
      processor_id: string;
      processor_instance_id: string;
      status: string;
    }>(
      SQL`SELECT processor_id, processor_instance_id, status FROM emt_processors WHERE processor_id IN (${reactorId}, ${projectorId}, ${workflowId})`,
    );
    assertEqual(stoppedRows.rows.length, 3);
    for (const row of stoppedRows.rows) {
      assertEqual(row.status, 'stopped');
      assertEqual(row.processor_instance_id, unknownTag);
    }
  });

  void it('uses unknownTag when a custom external lock override is provided', async () => {
    const pool = fixture.getPool();
    const driver = fixture.getDriver();
    const eventStore = fixture.getEventStore();
    const processorId = 'sqlite-custom-lock';
    const streamId = `order-${processorId}`;
    let acquireCalls = 0;

    const customLock: ProcessorLock = {
      tryAcquire: () => {
        acquireCalls++;
        return Promise.resolve(true);
      },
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
    assertEqual(row.rows[0]?.processor_instance_id, unknownTag);
    assertEqual(acquireCalls, 1);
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
    let now = 1_000;
    const clock = { now: () => now };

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
        now = 10_000;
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
    let now = 1_000;
    const clock = { now: () => now };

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
      now = 50_000;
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
    let now = 1_000;
    const clock = { now: () => now };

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
      now = 50_000;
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
};
