import {
  ObservabilityScope,
  ObservabilitySpec,
} from '@event-driven-io/almanac';
import { SQL, type SQLExecutor } from '@event-driven-io/dumbo';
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
  void it('10.1: throttles idle lock renewal to at most 4 calls across 45_000 ms of 250 ms polls and blocks Replica B takeover', async () => {
    const pool = fixture.getPool();
    const driver = fixture.getDriver();
    const processorId = 'sqlite-idle-renew-10-1';
    const instanceA = `${processorId}:a`;
    const instanceB = `${processorId}:b`;
    let now = 0;
    const clock = { now: () => now };
    let pollCount = 0;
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
        pullingFrequencyInMs: 1,
        backoff: { initialInMs: 1, maxInMs: 1 },
        readBatch: async () => {
          pollCount++;
          if (pollCount > 1) now += 250;

          if (now === 40_250) {
            replicaBAcquiredAt40s = await lockB.tryAcquire({
              execute: pool.execute,
            });
          }

          if (now >= 45_000) {
            void consumerInstance.stop();
          }

          return {
            messages: [],
            currentCheckpoint: null,
            areMessagesLeft: false,
          };
        },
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
      .when(async ({ consumerInstance }) => {
        await consumerInstance.start();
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

  void it('10.2: returns false, emits taken_over with zero logs, and stops Replica A cleanly after takeover', async () => {
    const pool = fixture.getPool();
    const driver = fixture.getDriver();
    const eventStore = fixture.getEventStore();
    const processorId = 'sqlite-taken-over-renew-10-2';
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
      const consumerInstance = sqliteEventStoreConsumer<OrderPlaced, Driver>({
        driver,
        pool,
        ...fixture.getConsumerConnectionOptions(),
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

      return { processorA };
    })
      .when(async ({ processorA }) => {
        await processorA.start({
          execute: pool.execute,
          session: { pool, messageStore: eventStore },
        });
        assertTrue(processorA.isActive);

        now = 30_001;
        assertTrue(await lockB.tryAcquire({ execute: pool.execute }));

        const renewed = await processorA.renewLock!({
          execute: pool.execute,
          session: { pool, messageStore: eventStore },
        });
        await lockB.release({ execute: pool.execute });
        return { renewed, isActive: processorA.isActive };
      })
      .then(({ result, spans }) => {
        assertFalse(result.renewed);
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

  void it('10.3: returns TAKEN_OVER, rolls back projection writes on transactional stores, skips retries, and stops without overwriting Replica B checkpoint', async () => {
    const pool = fixture.getPool();
    const driver = fixture.getDriver();
    const eventStore = fixture.getEventStore();
    const processorId = 'sqlite-taken-over-fencing-10-3';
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
  });

  void it('10.6: matches storeProcessorCheckpoint by version and compares 19-digit string checkpoints without BigInt mismatches', async () => {
    const pool = fixture.getPool();
    const processorId = 'sqlite-version-check-10-6';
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

  void it('10.7: executes zero lock queries when lock is omitted or false, restarts unlocked without false TAKEN_OVER, and wires internal sqliteProcessorLock when lock is true or options object', async () => {
    const pool = fixture.getPool();
    const driver = fixture.getDriver();
    const eventStore = fixture.getEventStore();
    const streamId = 'order-lock-optin-10-7';

    await eventStore.appendToStream<OrderPlaced>(streamId, [
      { type: 'OrderPlaced', data: { orderId: 'o1' } },
    ]);

    const unlockedId = 'sqlite-unlocked-reactor';
    const consumerUnlocked1 = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      driver,
      pool,
      ...fixture.getConsumerConnectionOptions(),
      until: { caughtUp: true },
      schema: { autoMigration: 'None' },
    } as never);
    consumerUnlocked1.reactor({
      processorId: unlockedId,
      processorInstanceId: 'unlocked-inst-1',
      eachMessage: () => Promise.resolve(),
    });
    consumerUnlocked1.projector({
      processorId: 'sqlite-unlocked-projector',
      lock: false,
      projection: {
        name: 'unlocked-proj',
        canHandle: ['OrderPlaced'],
        handle: () => Promise.resolve(),
      },
    });
    consumerUnlocked1.workflowProcessor({
      processorId: 'sqlite-unlocked-workflow',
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

    const unlockedRow = await pool.execute.query<{
      processor_instance_id: string;
      status: string;
    }>(
      SQL`SELECT processor_instance_id, status FROM emt_processors WHERE processor_id = ${unlockedId}`,
    );
    assertEqual(unlockedRow.rows[0]?.processor_instance_id, unknownTag);
    assertEqual(unlockedRow.rows[0]?.status, 'stopped');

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
    let observedLockedInstanceId: string | undefined;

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
        observedLockedInstanceId = row.rows[0]?.processor_instance_id;
      },
    });
    consumerLocked.projector({
      processorId: lockedProjectorId,
      processorInstanceId: 'locked-proj-1',
      lock: { timeoutSeconds: 30 },
      projection: {
        name: 'locked-proj',
        canHandle: ['OrderPlaced'],
        handle: () => Promise.resolve(),
      },
    });
    consumerLocked.workflowProcessor({
      processorId: lockedWorkflowId,
      processorInstanceId: 'locked-wf-1',
      lock: { timeoutSeconds: 30 },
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
    assertEqual(observedLockedInstanceId, 'locked-inst-1');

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

  void it('extra: refreshes last_updated during steady fast checkpoint writes so active locked processors do not expire under continuous load', async () => {
    const pool = fixture.getPool();
    const driver = fixture.getDriver();
    const eventStore = fixture.getEventStore();
    const processorId = 'sqlite-steady-load-refresh';
    const streamId = `order-${processorId}`;
    let now = 0;
    const clock = { now: () => now };

    const consumerA = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      driver,
      pool,
      ...fixture.getConsumerConnectionOptions(),
      schema: { autoMigration: 'None' },
      clock,
    } as never);

    const processorA = consumerA.reactor({
      processorId,
      processorInstanceId: 'steady-inst-a',
      lock: { timeoutSeconds: 30 },
      eachMessage: () => Promise.resolve(),
    });

    await processorA.start({
      execute: pool.execute,
      session: { pool, messageStore: eventStore },
    });

    for (let i = 1; i <= 8; i++) {
      now = i * 5_000;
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

    const lockB = sqliteProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: 'steady-inst-b',
      lockTimeoutSeconds: 30,
      clock,
    });
    assertFalse(await lockB.tryAcquire({ execute: pool.execute }));

    await processorA.close({
      execute: pool.execute,
      session: { pool, messageStore: eventStore },
    });
  });

  void it('extra: records not_held on unacquired sqliteProcessorLock renew, acquire/release outcomes, and exception log on thrown error', async () => {
    const pool = fixture.getPool();
    const processorId = 'sqlite-lock-observability';
    const S = EmmettSpans.processor.lock;
    const A = EmmettAttributes;

    await givenObservability(() => ({}))
      .when(async (_, config) => {
        const observability = ObservabilityScope({
          ...config,
          attributePrefix: 'emmett',
        });
        const lock = sqliteProcessorLock({
          processorId,
          partition: defaultTag,
          version: 1,
          processorInstanceId: 'obs-inst-1',
          lockTimeoutSeconds: 30,
        });
        assertEqual(lock.renewIntervalInMs, 10_000);

        const notHeld = await observability.startScope(S.renew, (scope) =>
          lock.renew!({ execute: pool.execute, observabilityScope: scope }),
        );
        assertFalse(notHeld);

        const acquired = await observability.startScope(S.acquire, (scope) =>
          lock.tryAcquire({ execute: pool.execute, observabilityScope: scope }),
        );
        assertTrue(acquired);

        await observability.startScope(S.release, (scope) =>
          lock.release({ execute: pool.execute, observabilityScope: scope }),
        );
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
          .hasSingleSpanNamed(S.release.operation, {
            attributes: { [A.processor.lock.release.result]: 'released' },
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
        spans
          .hasSingleSpanNamed(S.renew.operation)
          .logged('error', `${S.renew.operation}.exception`)
          .loggedCount(1);
      });
  });
};
