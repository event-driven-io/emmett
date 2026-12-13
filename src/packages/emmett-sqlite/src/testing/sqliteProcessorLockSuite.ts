import {
  ObservabilityScope,
  ObservabilitySpec,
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

        await delay(1_250);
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
      eachMessage: () => Promise.resolve(),
    });
    await consumer1.start();

    const row = await pool.execute.query<{ processor_instance_id: string }>(
      SQL`SELECT processor_instance_id FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${defaultTag} AND version = 1`,
    );
    assertEqual(row.rows[0]?.processor_instance_id, unknownTag);

    await eventStore.appendToStream<OrderPlaced>(streamId, [
      { type: 'OrderPlaced', data: { orderId: 'o2' } },
    ]);

    const handled: string[] = [];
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
      eachMessage: (msg) => {
        if (msg.metadata.streamName === streamId)
          handled.push(msg.data.orderId);
        return Promise.resolve();
      },
    });
    await consumer2.start();

    assertDeepEqual(handled, ['o2']);
  });

  void it('wires internal lock for reactor, projector, and workflow processor when lock is enabled', async () => {
    const pool = fixture.getPool();
    const driver = fixture.getDriver();
    const eventStore = fixture.getEventStore();
    const streamId = 'order-lock-optin-types';

    await eventStore.appendToStream<OrderPlaced>(streamId, [
      { type: 'OrderPlaced', data: { orderId: 'o1' } },
    ]);

    const consumerInstance = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      driver,
      pool,
      ...fixture.getConsumerConnectionOptions(),
      until: { noMessagesLeft: true },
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

    await consumerInstance.start();

    const rows = await pool.execute.query<{
      processor_id: string;
      status: string;
    }>(
      SQL`SELECT processor_id, status FROM emt_processors WHERE processor_id IN (${reactorId}, ${projectorId}, ${workflowId})`,
    );

    assertEqual(rows.rows.length, 3);
    assertTrue(lockedReactor.instanceId.startsWith(reactorId));
    assertTrue(lockedProjector.instanceId.startsWith(projectorId));
    assertTrue(lockedWorkflow.instanceId.startsWith(workflowId));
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

  void it('records acquire, renew, and release outcomes with zero DB updates when unacquired', async () => {
    const pool = fixture.getPool();
    const processorId = 'sqlite-lock-observability';
    const instanceA = `${processorId}:a`;
    const instanceB = `${processorId}:b`;
    let now = 1_000;
    const clock = { now: () => now };
    const S = EmmettSpans.processor.lock;
    const A = EmmettAttributes.processor.lock;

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

    await givenObservability((config) =>
      ObservabilityScope({ ...config, attributePrefix: 'emmett' }),
    )
      .when(async (observability) => {
        assertFalse(
          await observability.startScope(S.renew, (scope) =>
            lockA.renew!({ execute: pool.execute, observabilityScope: scope }),
          ),
        );
        await observability.startScope(S.release, (scope) =>
          lockA.release({ execute: pool.execute, observabilityScope: scope }),
        );
        assertTrue(
          await observability.startScope(S.acquire, (scope) =>
            lockA.tryAcquire({
              execute: pool.execute,
              observabilityScope: scope,
            }),
          ),
        );
        assertTrue(
          await observability.startScope(S.acquire, (scope) =>
            lockA.tryAcquire({
              execute: pool.execute,
              observabilityScope: scope,
            }),
          ),
        );
        now = 10_000;
        assertTrue(
          await observability.startScope(S.renew, (scope) =>
            lockA.renew!({ execute: pool.execute, observabilityScope: scope }),
          ),
        );
        now = 50_000;
        assertTrue(await lockB.tryAcquire({ execute: pool.execute }));
        assertFalse(
          await observability.startScope(S.renew, (scope) =>
            lockA.renew!({ execute: pool.execute, observabilityScope: scope }),
          ),
        );
        await observability.startScope(S.release, (scope) =>
          lockB.release({ execute: pool.execute, observabilityScope: scope }),
        );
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
          .hasSingleSpanNamed(S.renew.operation, {
            attributes: { [A.renew.result]: 'taken_over' },
          })
          .noLogs();
        spans
          .hasSingleSpanNamed(S.release.operation, {
            attributes: { [A.release.result]: 'released' },
          })
          .noLogs();
      });
  });
};
