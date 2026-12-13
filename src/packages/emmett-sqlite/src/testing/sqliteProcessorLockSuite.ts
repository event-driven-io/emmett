import {
  ObservabilityScope,
  ObservabilitySpec,
} from '@event-driven-io/almanac';
import {
  SQL,
  type AnyDatabaseTransaction,
  type SQLExecutor,
} from '@event-driven-io/dumbo';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertTrue,
  asyncAwaiter,
  bigIntProcessorCheckpoint,
  defaultTag,
  EmmettAttributes,
  EmmettSpans,
  EmmettTelemetryNaming,
  pollingMessageSource,
  unknownTag,
  type Event,
  type ProcessorLock,
} from '@event-driven-io/emmett';
import { afterEach, it, vi } from 'vitest';
import type {
  AnySQLiteEventStoreDriver,
  InferPoolFromEventStoreDriver,
} from '../eventStore/eventStoreDriver';
import type { SQLiteEventStore } from '../eventStore/SQLiteEventStore';
import { sqliteEventStoreConsumer } from '../eventStore/consumers/sqliteEventStoreConsumer';
import {
  sqliteProcessorLock,
  toSQLiteProcessorLockKey,
  type SQLiteProcessorHandlerContext,
} from '../eventStore/consumers/sqliteProcessor';
import { readProcessorCheckpoint } from '../eventStore/schema/readProcessorCheckpoint';
import { storeProcessorCheckpoint } from '../eventStore/schema/storeProcessorCheckpoint';

type OrderPlaced = Event<'OrderPlaced', { orderId: string }>;

const naming = {
  ...EmmettTelemetryNaming,
  externalNames: ['almanac.scope.main'],
};
const givenObservability = ObservabilitySpec.for({ naming });

const waitForCondition = async (
  predicate: () => boolean,
  timeoutMs = 5_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    if (typeof setImmediate === 'function') {
      await new Promise<void>((resolve) => setImmediate(resolve));
    } else {
      await Promise.resolve();
    }
  }
  throw new Error('Timed out waiting for async condition');
};

const sqlTextOf = (query: SQL | SQL[]): string =>
  Array.isArray(query) ? query.map((q) => String(q)).join('\n') : String(query);

export type SQLiteProcessorLockTestFixture<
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
  fixture: SQLiteProcessorLockTestFixture<Driver>,
) => {
  afterEach(() => {
    vi.useRealTimers();
  });

  void it('renews idle processor lock via the processor timer at most 4 times across 45_000 ms while polling every 250 ms and blocks takeover', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pool = fixture.getPool();
    const driver = fixture.getDriver();
    const processorId = 'sqlite-idle-renew';
    const instanceA = `${processorId}:a`;
    const instanceB = `${processorId}:b`;
    let now = 0;
    const clock = { now: () => now };
    let replicaBAcquiredAt40s: boolean | undefined;

    const lockB = sqliteProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: instanceB,
      lockTimeoutSeconds: 30,
      clock,
    });

    await givenObservability((config) => {
      const source = pollingMessageSource<OrderPlaced>({
        pullingFrequencyInMs: 250,
        backoff: { initialInMs: 250, maxInMs: 250 },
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
        clock,
        observability: config,
      } as never);

      consumerInstance.reactor({
        processorId,
        processorInstanceId: instanceA,
        lock: { timeoutSeconds: 30 },
        eachMessage: () => Promise.resolve(),
      });

      return { consumerInstance, tracer: config.tracer };
    })
      .when(async ({ consumerInstance, tracer }) => {
        const runPromise = consumerInstance.start();
        await consumerInstance.whenStarted();

        let expectedRenewals = 0;
        for (let elapsed = 250; elapsed <= 45_000; elapsed += 250) {
          now = elapsed;
          await vi.advanceTimersByTimeAsync(250);

          if (elapsed % 10_000 === 0) {
            expectedRenewals++;
            await waitForCondition(
              () =>
                tracer.spans.filter(
                  (s) =>
                    s.name === EmmettSpans.processor.lock.renew.operation &&
                    s.attributes[
                      EmmettAttributes.processor.lock.renew.result
                    ] !== undefined,
                ).length >= expectedRenewals && vi.getTimerCount() >= 2,
            );
          }

          if (elapsed === 40_250) {
            replicaBAcquiredAt40s = await lockB.tryAcquire({
              execute: pool.execute,
            });
          }
        }

        await consumerInstance.stop();
        await runPromise;
        return { replicaBAcquiredAt40s };
      })
      .then(({ sut, result, spans }) => {
        assertEqual(result.replicaBAcquiredAt40s, false);

        const expectedLockKey = toSQLiteProcessorLockKey({
          processorId,
          partition: defaultTag,
          version: 1,
        });

        spans
          .haveSpansNamed(EmmettSpans.processor.lock.renew.operation)
          .hasCount(4)
          .haveAttributes({
            [EmmettAttributes.processor.id]: processorId,
            [EmmettAttributes.processor.instanceId]: instanceA,
            [EmmettAttributes.processor.lock.key]: expectedLockKey,
            [EmmettAttributes.processor.lock.renew.result]: 'renewed',
          });

        const renewSpans = sut.tracer.spans.filter(
          (s) => s.name === EmmettSpans.processor.lock.renew.operation,
        );
        assertEqual(renewSpans.length, 4);
        for (const span of renewSpans) {
          assertEqual(span.startOptions.kind ?? 'internal', 'internal');
          assertDeepEqual(
            Object.keys(span.attributes ?? {}).filter((k) =>
              k.startsWith('messaging.'),
            ),
            [],
          );
          assertEqual(span.logs?.length ?? 0, 0);
        }
      });
  });

  void it('stops Replica A and its running consumer cleanly with taken_over and zero logs after takeover', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pool = fixture.getPool();
    const driver = fixture.getDriver();
    const processorId = 'sqlite-taken-over-renew';
    const instanceA = `${processorId}:a`;
    const instanceB = `${processorId}:b`;
    let now = 0;
    const clock = { now: () => now };

    const lockB = sqliteProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: instanceB,
      lockTimeoutSeconds: 30,
      clock,
    });

    await givenObservability((config) => {
      const source = pollingMessageSource<OrderPlaced>({
        pullingFrequencyInMs: 250,
        backoff: { initialInMs: 250, maxInMs: 250 },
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
        clock,
        observability: config,
      } as never);

      const processorA = consumerInstance.reactor({
        processorId,
        processorInstanceId: instanceA,
        lock: { timeoutSeconds: 30 },
        eachMessage: () => Promise.resolve(),
      });

      return { consumerInstance, processorA };
    })
      .when(async ({ consumerInstance, processorA }) => {
        const runPromise = consumerInstance.start();
        await consumerInstance.whenStarted();
        assertTrue(processorA.isActive);

        now = 30_001;
        assertTrue(await lockB.tryAcquire({ execute: pool.execute }));

        await vi.advanceTimersByTimeAsync(10_000);
        await waitForCondition(() => !processorA.isActive);
        await vi.advanceTimersByTimeAsync(250);
        await runPromise;

        await lockB.release({ execute: pool.execute });
        return { isActive: processorA.isActive };
      })
      .then(({ result, spans }) => {
        assertFalse(result.isActive);
        spans
          .hasSingleSpanNamed(EmmettSpans.processor.lock.renew.operation)
          .hasKind('internal')
          .hasAttributes({
            [EmmettAttributes.processor.lock.renew.result]: 'taken_over',
          })
          .noLogs();
      });
  });

  void it('rejects checkpoint writes with TAKEN_OVER, rolls back projection writes on transactional stores, skips retries, and stops without overwriting Replica B checkpoint', async () => {
    const pool = fixture.getPool();
    const driver = fixture.getDriver();
    const eventStore = fixture.getEventStore();
    const processorId = 'sqlite-taken-over-fencing';
    const instanceA = `${processorId}:a`;
    const instanceB = `${processorId}:b`;
    const streamId = `order-${processorId}`;
    let now = 0;
    const clock = { now: () => now };
    const firstPollWaiting = asyncAwaiter<void>();
    const allowFirstPoll = asyncAwaiter<void>();
    let handlerCalls = 0;

    await pool.execute.command(
      SQL`CREATE TABLE IF NOT EXISTS test_fencing_projections (id TEXT PRIMARY KEY)`,
    );
    await pool.execute.command(SQL`DELETE FROM test_fencing_projections`);

    await eventStore.appendToStream<OrderPlaced>(streamId, [
      { type: 'OrderPlaced', data: { orderId: 'order-1' } },
    ]);
    const read = await eventStore.readStream<OrderPlaced>(streamId);

    let delivered = false;
    const source = pollingMessageSource<OrderPlaced>({
      pullingFrequencyInMs: 1,
      backoff: { initialInMs: 1, maxInMs: 1 },
      readBatch: async () => {
        if (!delivered) {
          delivered = true;
          firstPollWaiting.resolve();
          await allowFirstPoll.wait;
          return {
            messages: read.events,
            currentCheckpoint: read.events[0]!.metadata.checkpoint ?? null,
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
        read.events[0]!.metadata.checkpoint ?? null,
    });

    const consumerA = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      driver,
      pool,
      ...fixture.getConsumerConnectionOptions(),
      source,
      pulling: { batchSize: 1, batchDeadlineInMs: 0 },
      schema: { autoMigration: 'None' },
      clock,
    } as never);

    const processorA = consumerA.reactor({
      processorId,
      processorInstanceId: instanceA,
      lock: { timeoutSeconds: 30 },
      retry: { retries: 3, minTimeout: 1, maxTimeout: 5 },
      eachMessage: async (message, context) => {
        if (message.metadata.streamName !== streamId) return;
        handlerCalls++;
        await context.execute.command(
          SQL`INSERT INTO test_fencing_projections (id) VALUES (${message.data.orderId})`,
        );
      },
    });

    const runPromise = consumerA.start();
    await consumerA.whenStarted();
    await firstPollWaiting.wait;

    now = 30_001;
    const lockB = sqliteProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: instanceB,
      lockTimeoutSeconds: 30,
      clock,
    });
    assertTrue(await lockB.tryAcquire({ execute: pool.execute }));

    const replicaBCheckpoint = bigIntProcessorCheckpoint(99n);
    assertDeepEqual(
      await storeProcessorCheckpoint(pool.execute, {
        processorId,
        version: 1,
        newCheckpoint: replicaBCheckpoint,
        lastProcessedCheckpoint: null,
        processorInstanceId: instanceB,
        clock,
      }),
      { success: true, newCheckpoint: replicaBCheckpoint },
    );

    assertDeepEqual(
      await storeProcessorCheckpoint(pool.execute, {
        processorId,
        version: 1,
        newCheckpoint: bigIntProcessorCheckpoint(1n),
        lastProcessedCheckpoint: null,
        processorInstanceId: instanceA,
        clock,
      }),
      { success: false, reason: 'TAKEN_OVER' },
    );

    allowFirstPoll.resolve();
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

    const steadyProcessorId = 'sqlite-taken-over-steady-state';
    const steadyInstanceA = `${steadyProcessorId}:a`;
    const steadyInstanceB = `${steadyProcessorId}:b`;
    const cp1 = bigIntProcessorCheckpoint(1n);
    const cp2 = bigIntProcessorCheckpoint(2n);

    const steadyLockA = sqliteProcessorLock({
      processorId: steadyProcessorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: steadyInstanceA,
      lockTimeoutSeconds: 30,
      clock,
    });
    assertTrue(await steadyLockA.tryAcquire({ execute: pool.execute }));
    assertDeepEqual(
      await storeProcessorCheckpoint(pool.execute, {
        processorId: steadyProcessorId,
        version: 1,
        newCheckpoint: cp1,
        lastProcessedCheckpoint: null,
        processorInstanceId: steadyInstanceA,
        clock,
      }),
      { success: true, newCheckpoint: cp1 },
    );

    now += 35_000;
    const steadyLockB = sqliteProcessorLock({
      processorId: steadyProcessorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: steadyInstanceB,
      lockTimeoutSeconds: 30,
      clock,
    });
    assertTrue(await steadyLockB.tryAcquire({ execute: pool.execute }));

    assertDeepEqual(
      await storeProcessorCheckpoint(pool.execute, {
        processorId: steadyProcessorId,
        version: 1,
        newCheckpoint: cp2,
        lastProcessedCheckpoint: cp1,
        processorInstanceId: steadyInstanceA,
        clock,
      }),
      { success: false, reason: 'TAKEN_OVER' },
    );
    assertDeepEqual(
      await readProcessorCheckpoint(pool.execute, {
        processorId: steadyProcessorId,
        version: 1,
      }),
      { lastProcessedCheckpoint: cp1 },
    );
    await steadyLockB.release({ execute: pool.execute });
  });

  void it('matches stored checkpoints by version and compares padded checkpoints consistently', async () => {
    const pool = fixture.getPool();
    const processorId = 'sqlite-version-check';
    const cp5 = bigIntProcessorCheckpoint(5n);
    const cp2 = bigIntProcessorCheckpoint(2n);
    const cp3 = bigIntProcessorCheckpoint(3n);

    assertDeepEqual(
      await storeProcessorCheckpoint(pool.execute, {
        processorId,
        version: 1,
        newCheckpoint: cp5,
        lastProcessedCheckpoint: null,
      }),
      { success: true, newCheckpoint: cp5 },
    );

    assertDeepEqual(
      await storeProcessorCheckpoint(pool.execute, {
        processorId,
        version: 2,
        newCheckpoint: cp2,
        lastProcessedCheckpoint: null,
      }),
      { success: true, newCheckpoint: cp2 },
    );

    assertDeepEqual(
      await storeProcessorCheckpoint(pool.execute, {
        processorId,
        version: 2,
        newCheckpoint: cp3,
        lastProcessedCheckpoint: cp2,
      }),
      { success: true, newCheckpoint: cp3 },
    );

    assertDeepEqual(
      await storeProcessorCheckpoint(pool.execute, {
        processorId,
        version: 2,
        newCheckpoint: cp3,
        lastProcessedCheckpoint: null,
      }),
      { success: false, reason: 'IGNORED' },
    );

    assertDeepEqual(
      await readProcessorCheckpoint(pool.execute, {
        processorId,
        version: 1,
      }),
      { lastProcessedCheckpoint: cp5 },
    );
    assertDeepEqual(
      await readProcessorCheckpoint(pool.execute, {
        processorId,
        version: 2,
      }),
      { lastProcessedCheckpoint: cp3 },
    );
  });

  void it('executes zero lock queries when lock is omitted or false, restarts unlocked without takeover errors, and wires internal lock for reactor, projector, and workflow processor', async () => {
    const pool = fixture.getPool();
    const driver = fixture.getDriver();
    const eventStore = fixture.getEventStore();
    const streamId = 'order-lock-optin';

    await eventStore.appendToStream<OrderPlaced>(streamId, [
      { type: 'OrderPlaced', data: { orderId: 'o1' } },
    ]);
    const read1 = await eventStore.readStream<OrderPlaced>(streamId);

    const executedSql: string[] = [];
    const wrapExecutor = (exec: SQLExecutor): SQLExecutor => ({
      ...exec,
      query: (q, opts) => {
        executedSql.push(sqlTextOf(q));
        return exec.query(q, opts);
      },
      command: (q, opts) => {
        executedSql.push(sqlTextOf(q));
        return exec.command(q, opts);
      },
      batchCommand: (qs, opts) => {
        executedSql.push(sqlTextOf(qs));
        return exec.batchCommand(qs, opts);
      },
    });
    const spyingPool = {
      ...pool,
      execute: wrapExecutor(pool.execute),
      withTransaction: <Result>(
        handle: (
          tx: AnyDatabaseTransaction,
        ) => Promise<{ success: boolean; result: Result }>,
      ) =>
        pool.withTransaction((tx: AnyDatabaseTransaction) =>
          handle({
            ...tx,
            execute: wrapExecutor(tx.execute),
          }),
        ),
    } as unknown as InferPoolFromEventStoreDriver<Driver>;

    let unlockedPolls = 0;
    const unlockedSource = pollingMessageSource<OrderPlaced>({
      pullingFrequencyInMs: 1,
      backoff: { initialInMs: 1, maxInMs: 1 },
      readBatch: () => {
        unlockedPolls++;
        if (unlockedPolls === 1) {
          return {
            messages: read1.events,
            currentCheckpoint: read1.events[0]!.metadata.checkpoint ?? null,
            areMessagesLeft: false,
          };
        }
        if (unlockedPolls >= 3) {
          void consumerUnlocked1.stop();
        }
        return {
          messages: [],
          currentCheckpoint: null,
          areMessagesLeft: false,
        };
      },
      readLastMessageCheckpoint: () =>
        read1.events[0]!.metadata.checkpoint ?? null,
    });

    const unlockedId = 'sqlite-unlocked-reactor';
    const unlockedProjectorId = 'sqlite-unlocked-projector';
    const unlockedWorkflowId = 'sqlite-unlocked-workflow';
    const consumerUnlocked1 = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      driver,
      pool: spyingPool,
      ...fixture.getConsumerConnectionOptions(),
      source: unlockedSource,
      pulling: { batchSize: 1, batchDeadlineInMs: 0 },
      schema: { autoMigration: 'None' },
    } as never);
    consumerUnlocked1.reactor({
      processorId: unlockedId,
      processorInstanceId: 'unlocked-inst-1',
      eachMessage: () => Promise.resolve(),
    });
    consumerUnlocked1.projector({
      processorId: unlockedProjectorId,
      lock: false,
      projection: {
        name: 'unlocked-proj',
        canHandle: ['OrderPlaced'],
        handle: () => Promise.resolve(),
      },
    });
    consumerUnlocked1.workflowProcessor({
      processorId: unlockedWorkflowId,
      lock: false,
      getWorkflowId: (e) => e.data.orderId,
      inputs: { commands: [], events: ['OrderPlaced'] },
      outputs: { commands: [], events: [] },
      workflow: {
        name: 'unlocked-wf',
        initialState: () => ({ count: 0 }),
        evolve: (s) => ({ count: s.count + 1 }),
        decide: () => [],
      },
    });
    await consumerUnlocked1.start();

    const lockQueries = executedSql.filter(
      (stmt) =>
        stmt.includes('ON CONFLICT (processor_id, partition, version)') ||
        stmt.includes("status = 'running'") ||
        stmt.includes("SET status = 'stopped'"),
    );
    assertDeepEqual(lockQueries, []);

    for (const id of [unlockedId, unlockedProjectorId, unlockedWorkflowId]) {
      const row = await pool.execute.query<{
        processor_instance_id: string;
        status: string;
      }>(
        SQL`SELECT processor_instance_id, status FROM emt_processors WHERE processor_id = ${id}`,
      );
      assertEqual(row.rows[0]?.processor_instance_id, unknownTag);
      assertEqual(row.rows[0]?.status, 'stopped');
    }

    await eventStore.appendToStream<OrderPlaced>(streamId, [
      { type: 'OrderPlaced', data: { orderId: 'o2' } },
    ]);

    const unlockedRestartHandled: string[] = [];
    const consumerUnlocked2 = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      driver,
      pool,
      ...fixture.getConsumerConnectionOptions(),
      until: { caughtUp: true },
      schema: { autoMigration: 'None' },
    } as never);
    consumerUnlocked2.reactor({
      processorId: unlockedId,
      processorInstanceId: 'unlocked-inst-2',
      eachMessage: (msg) => {
        if (msg.metadata.streamName === streamId)
          unlockedRestartHandled.push(msg.data.orderId);
        return Promise.resolve();
      },
    });
    await consumerUnlocked2.start();
    assertDeepEqual(unlockedRestartHandled, ['o2']);

    const lockedReactorId = 'sqlite-locked-true-reactor';
    const lockedProjectorId = 'sqlite-locked-opts-projector';
    const lockedWorkflowId = 'sqlite-locked-opts-workflow';
    let observedReactorInstanceId: string | undefined;
    let observedProjectorInstanceId: string | undefined;
    let observedWorkflowInstanceId: string | undefined;

    const consumerLocked = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      driver,
      pool,
      ...fixture.getConsumerConnectionOptions(),
      until: { caughtUp: true },
      schema: { autoMigration: 'None' },
    } as never);
    consumerLocked.reactor({
      processorId: lockedReactorId,
      processorInstanceId: 'locked-inst-1',
      lock: true,
      eachMessage: async (_msg, ctx) => {
        const row = await ctx.execute.query<{ processor_instance_id: string }>(
          SQL`SELECT processor_instance_id FROM emt_processors WHERE processor_id = ${lockedReactorId}`,
        );
        observedReactorInstanceId = row.rows[0]?.processor_instance_id;
      },
    });
    consumerLocked.projector({
      processorId: lockedProjectorId,
      processorInstanceId: 'locked-proj-1',
      lock: { timeoutSeconds: 30 },
      projection: {
        name: 'locked-proj',
        canHandle: ['OrderPlaced'],
        handle: async (_events, ctx) => {
          const row = await ctx.execute.query<{
            processor_instance_id: string;
          }>(
            SQL`SELECT processor_instance_id FROM emt_processors WHERE processor_id = ${lockedProjectorId}`,
          );
          observedProjectorInstanceId = row.rows[0]?.processor_instance_id;
        },
      },
    });
    consumerLocked.workflowProcessor({
      processorId: lockedWorkflowId,
      processorInstanceId: 'locked-wf-1',
      lock: { timeoutSeconds: 30 },
      hooks: {
        onStart: async (ctx) => {
          const row = await ctx.execute.query<{
            processor_instance_id: string;
          }>(
            SQL`SELECT processor_instance_id FROM emt_processors WHERE processor_id = ${lockedWorkflowId}`,
          );
          observedWorkflowInstanceId = row.rows[0]?.processor_instance_id;
        },
      },
      getWorkflowId: (e) => e.data.orderId,
      inputs: { commands: [], events: ['OrderPlaced'] },
      outputs: { commands: [], events: [] },
      workflow: {
        name: 'locked-wf',
        initialState: () => ({ count: 0 }),
        evolve: (s) => ({ count: s.count + 1 }),
        decide: () => [],
      },
    });
    await consumerLocked.start();
    assertEqual(observedReactorInstanceId, 'locked-inst-1');
    assertEqual(observedProjectorInstanceId, 'locked-proj-1');
    assertEqual(observedWorkflowInstanceId, 'locked-wf-1');

    let customAcquireCalls = 0;
    let customReleaseCalls = 0;
    const customLock: ProcessorLock<SQLiteProcessorHandlerContext<Driver>> = {
      tryAcquire: () => {
        customAcquireCalls++;
        return Promise.resolve(true);
      },
      release: () => {
        customReleaseCalls++;
        return Promise.resolve();
      },
    };
    const customLockProcessorId = 'sqlite-custom-lock-override';
    const consumerCustom1 = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      driver,
      pool,
      ...fixture.getConsumerConnectionOptions(),
      until: { caughtUp: true },
      schema: { autoMigration: 'None' },
    } as never);
    consumerCustom1.reactor({
      processorId: customLockProcessorId,
      processorInstanceId: 'custom-1',
      lock: { lock: customLock },
      eachMessage: () => Promise.resolve(),
    });
    await consumerCustom1.start();
    assertEqual(customAcquireCalls, 1);
    assertEqual(customReleaseCalls, 1);

    await eventStore.appendToStream<OrderPlaced>(streamId, [
      { type: 'OrderPlaced', data: { orderId: 'o3' } },
    ]);

    const consumerCustom2 = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      driver,
      pool,
      ...fixture.getConsumerConnectionOptions(),
      until: { caughtUp: true },
      schema: { autoMigration: 'None' },
    } as never);
    const customHandled: string[] = [];
    consumerCustom2.reactor({
      processorId: customLockProcessorId,
      processorInstanceId: 'custom-2',
      lock: { lock: customLock },
      eachMessage: (msg) => {
        if (msg.metadata.streamName === streamId)
          customHandled.push(msg.data.orderId);
        return Promise.resolve();
      },
    });
    await consumerCustom2.start();
    assertDeepEqual(customHandled, ['o3']);
  });

  void it('keeps active locked processors fresh during steady fast checkpoint writes without invoking lock renewal', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pool = fixture.getPool();
    const driver = fixture.getDriver();
    const eventStore = fixture.getEventStore();
    const processorId = 'sqlite-steady-load-refresh';
    const streamId = `order-${processorId}`;
    let now = 0;
    const clock = { now: () => now };

    await givenObservability((config) => {
      const consumerA = sqliteEventStoreConsumer<OrderPlaced, Driver>({
        driver,
        pool,
        ...fixture.getConsumerConnectionOptions(),
        schema: { autoMigration: 'None' },
        clock,
        observability: config,
      } as never);

      const processorA = consumerA.reactor({
        processorId,
        processorInstanceId: 'steady-inst-a',
        lock: { timeoutSeconds: 30 },
        eachMessage: () => Promise.resolve(),
      });

      return { processorA, tracer: config.tracer };
    })
      .when(async ({ processorA }) => {
        await processorA.start({
          execute: pool.execute,
          session: { pool, messageStore: eventStore },
        });

        for (let i = 1; i <= 8; i++) {
          now = i * 5_000;
          await vi.advanceTimersByTimeAsync(5_000);
          await eventStore.appendToStream<OrderPlaced>(streamId, [
            { type: 'OrderPlaced', data: { orderId: `o-${i}` } },
          ]);
          const read = await eventStore.readStream<OrderPlaced>(streamId, {
            from: BigInt(i - 1),
            maxCount: 1n,
          });
          await processorA.handle(read.events, {
            execute: pool.execute,
            session: { pool, messageStore: eventStore },
          });
        }

        const row = await pool.execute.query<{ last_updated: number }>(
          SQL`SELECT last_updated FROM emt_processors WHERE processor_id = ${processorId}`,
        );

        const lockB = sqliteProcessorLock({
          processorId,
          partition: defaultTag,
          version: 1,
          processorInstanceId: 'steady-inst-b',
          lockTimeoutSeconds: 30,
          clock,
        });
        const replicaBAcquired = await lockB.tryAcquire({
          execute: pool.execute,
        });

        await processorA.close({
          execute: pool.execute,
          session: { pool, messageStore: eventStore },
        });

        return {
          lastUpdated: row.rows[0]?.last_updated,
          replicaBAcquired,
        };
      })
      .then(({ sut, result }) => {
        const renewSpans = sut.tracer.spans.filter(
          (s) => s.name === EmmettSpans.processor.lock.renew.operation,
        );
        assertEqual(renewSpans.length, 0);
        assertEqual(result.lastUpdated, 40_000);
        assertFalse(result.replicaBAcquired);
      });
  });

  void it('records processor lock acquire, renew, and release outcomes with zero DB updates when unacquired', async () => {
    const pool = fixture.getPool();
    const processorId = 'sqlite-lock-observability';
    const S = EmmettSpans.processor.lock;
    const A = EmmettAttributes;
    let now = 0;
    const clock = { now: () => now };

    await givenObservability(() => ({}))
      .when(async (_, config) => {
        const observability = ObservabilityScope({
          ...config,
          attributePrefix: 'emmett',
        });
        const lockA = sqliteProcessorLock({
          processorId,
          partition: defaultTag,
          version: 1,
          processorInstanceId: 'obs-inst-1',
          lockTimeoutSeconds: 30,
          clock,
        });
        assertEqual(lockA.renewIntervalInMs, 10_000);

        let unacquiredDbCalls = 0;
        const spyingExecute: SQLExecutor = {
          ...pool.execute,
          query: (...args) => {
            unacquiredDbCalls++;
            return pool.execute.query(...args);
          },
          command: (...args) => {
            unacquiredDbCalls++;
            return pool.execute.command(...args);
          },
          batchCommand: (...args) => {
            unacquiredDbCalls++;
            return pool.execute.batchCommand(...args);
          },
        };

        const notHeldRenew = await observability.startScope(S.renew, (scope) =>
          lockA.renew!({ execute: spyingExecute, observabilityScope: scope }),
        );
        assertFalse(notHeldRenew);
        assertEqual(unacquiredDbCalls, 0);

        await observability.startScope(S.release, (scope) =>
          lockA.release({ execute: spyingExecute, observabilityScope: scope }),
        );
        assertEqual(unacquiredDbCalls, 0);

        const acquired = await observability.startScope(S.acquire, (scope) =>
          lockA.tryAcquire({
            execute: pool.execute,
            observabilityScope: scope,
          }),
        );
        assertTrue(acquired);

        let reusedDbCalls = 0;
        const reusedSpyExecute: SQLExecutor = {
          ...pool.execute,
          command: (...args) => {
            reusedDbCalls++;
            return pool.execute.command(...args);
          },
        };
        const reused = await observability.startScope(S.acquire, (scope) =>
          lockA.tryAcquire({
            execute: reusedSpyExecute,
            observabilityScope: scope,
          }),
        );
        assertTrue(reused);
        assertEqual(reusedDbCalls, 0);

        await observability.startScope(S.release, (scope) =>
          lockA.release({ execute: pool.execute, observabilityScope: scope }),
        );

        assertTrue(await lockA.tryAcquire({ execute: pool.execute }));
        now = 35_000;
        const lockB = sqliteProcessorLock({
          processorId,
          partition: defaultTag,
          version: 1,
          processorInstanceId: 'obs-inst-2',
          lockTimeoutSeconds: 30,
          clock,
        });
        assertTrue(await lockB.tryAcquire({ execute: pool.execute }));

        await observability.startScope(S.release, (scope) =>
          lockA.release({ execute: pool.execute, observabilityScope: scope }),
        );
        await lockB.release({ execute: pool.execute });
      })
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed(S.renew.operation, {
            attributes: { [A.processor.lock.renew.result]: 'not_held' },
          })
          .hasKind('internal')
          .hasNoAttributeStartingWith('messaging.')
          .noLogs();
        spans
          .hasSingleSpanNamed(S.acquire.operation, {
            attributes: { [A.processor.lock.acquire.result]: 'acquired' },
          })
          .noLogs();
        spans
          .hasSingleSpanNamed(S.acquire.operation, {
            attributes: { [A.processor.lock.acquire.result]: 'reused' },
          })
          .noLogs();
        spans
          .hasSingleSpanNamed(S.release.operation, {
            attributes: { [A.processor.lock.release.result]: 'not_held' },
          })
          .noLogs();
        spans
          .hasSingleSpanNamed(S.release.operation, {
            attributes: { [A.processor.lock.release.result]: 'released' },
          })
          .noLogs();
        spans
          .hasSingleSpanNamed(S.release.operation, {
            attributes: { [A.processor.lock.release.result]: 'taken_over' },
          })
          .noLogs();
      });

    await givenObservability(() => ({}))
      .when(async (_, config) => {
        const observability = ObservabilityScope({
          ...config,
          attributePrefix: 'emmett',
        });
        const lock = sqliteProcessorLock({
          processorId: `${processorId}-err`,
          partition: defaultTag,
          version: 1,
          processorInstanceId: 'obs-inst-err',
          lockTimeoutSeconds: 30,
        });
        assertTrue(await lock.tryAcquire({ execute: pool.execute }));

        const failingExecute: SQLExecutor = {
          ...pool.execute,
          command: () => Promise.reject(new Error('sqlite renew boom')),
        };
        let caught: unknown;
        try {
          await observability.startScope(S.renew, (scope) =>
            lock.renew!({
              execute: failingExecute,
              observabilityScope: scope,
            }),
          );
        } catch (err) {
          caught = err;
        }
        assertTrue(caught instanceof Error);
        await lock.release({ execute: pool.execute });
      })
      .then(({ spans }) => {
        spans.hasSingleSpanNamed(S.renew.operation).noLogs();
      });
  });
};
