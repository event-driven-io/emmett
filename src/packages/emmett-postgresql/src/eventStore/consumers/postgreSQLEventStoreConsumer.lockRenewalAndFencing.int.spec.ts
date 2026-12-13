import { ObservabilitySpec } from '@event-driven-io/almanac';
import { dumbo, SQL } from '@event-driven-io/dumbo';
import { pgDumboDriver, type PgPool } from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertTrue,
  asyncAwaiter,
  defaultTag,
  EmmettAttributes,
  EmmettSpans,
  EmmettTelemetryNaming,
  pollingMessageSource,
  unknownTag,
  type Event,
  type ProcessorLock,
  type RecordedMessageMetadataWithGlobalPosition,
} from '@event-driven-io/emmett';
import { afterAll, afterEach, beforeAll, describe, it, vi } from 'vitest';
import { pgEventStoreDriver } from '../../pg';
import {
  sharedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../../testing/postgreSQLTestDatabase';
import {
  getPostgreSQLEventStore,
  type PostgresEventStore,
} from '../postgreSQLEventStore';
import {
  postgreSQLProcessorLock,
  toProcessorLockKey,
} from '../projections/locks';
import { readProcessorCheckpoint } from '../schema/readProcessorCheckpoint';
import { postgreSQLEventStoreConsumer } from './postgreSQLEventStoreConsumer';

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
    if (predicate()) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      return;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error('Timed out waiting for async condition');
};

void describe('PostgreSQL consumer processor lock renewal and TAKEN_OVER fencing', () => {
  let database: PostgreSQLTestDatabase;
  let connectionString: string;
  let pool: PgPool;
  let eventStore: PostgresEventStore;

  beforeAll(async () => {
    database = await sharedPostgreSQLDatabase();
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
      SQL`CREATE TABLE IF NOT EXISTS test_fencing_projections (id TEXT PRIMARY KEY)`,
    );
  });

  afterEach(() => {
    vi.useRealTimers();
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

  void it('renews idle processor lock via the processor timer at most 4 times across 45_000 ms while polling every 250 ms and blocks Replica B takeover', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const processorId = 'pg-idle-renew-10-1';
    const instanceA = `${processorId}:a`;
    const instanceB = `${processorId}:b`;
    let replicaBAcquiredAt40s: boolean | undefined;

    const lockB = postgreSQLProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: instanceB,
      lockTimeoutSeconds: 30,
    });

    await givenObservability((config) => {
      const source = pollingMessageSource<
        OrderPlaced,
        RecordedMessageMetadataWithGlobalPosition
      >({
        pullingFrequencyInMs: 250,
        backoff: { initialInMs: 250, maxInMs: 250 },
        readBatch: () => ({
          messages: [],
          currentCheckpoint: null,
          areMessagesLeft: false,
        }),
        readLastMessageCheckpoint: () => null,
      });

      const consumerInstance = postgreSQLEventStoreConsumer<OrderPlaced>({
        driver: pgEventStoreDriver,
        connectionString,
        pool,
        source,
        pulling: { batchSize: 1, batchDeadlineInMs: 0 },
        observability: config,
      });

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
          if (
            elapsed === 9_750 ||
            elapsed === 19_750 ||
            elapsed === 29_750 ||
            elapsed === 39_750
          ) {
            await pool.execute.command(
              SQL`UPDATE emt_processors SET last_updated = clock_timestamp() - interval '35 seconds' WHERE processor_id = ${processorId}`,
            );
          }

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

        const expectedLockKey = toProcessorLockKey({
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

  void it('stops Replica A and its running consumer cleanly with taken_over and zero logs after Replica B takeover', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const processorId = 'pg-taken-over-renew-10-2';
    const instanceA = `${processorId}:a`;
    const instanceB = `${processorId}:b`;

    const lockB = postgreSQLProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: instanceB,
      lockTimeoutSeconds: 30,
    });

    await givenObservability((config) => {
      const source = pollingMessageSource<
        OrderPlaced,
        RecordedMessageMetadataWithGlobalPosition
      >({
        pullingFrequencyInMs: 250,
        backoff: { initialInMs: 250, maxInMs: 250 },
        readBatch: () => ({
          messages: [],
          currentCheckpoint: null,
          areMessagesLeft: false,
        }),
        readLastMessageCheckpoint: () => null,
      });

      const consumerInstance = postgreSQLEventStoreConsumer<OrderPlaced>({
        driver: pgEventStoreDriver,
        connectionString,
        pool,
        source,
        pulling: { batchSize: 1, batchDeadlineInMs: 0 },
        observability: config,
      });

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

        await pool.execute.command(
          SQL`UPDATE emt_processors SET last_updated = clock_timestamp() - interval '35 seconds' WHERE processor_id = ${processorId}`,
        );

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

  void it('rolls back projection writes, skips retries, and stops without overwriting Replica B checkpoint on TAKEN_OVER', async () => {
    const processorId = 'pg-taken-over-fencing-10-3';
    const instanceA = `${processorId}:a`;
    const instanceB = `${processorId}:b`;
    const streamId = `order-${processorId}`;
    const handlerStarted = asyncAwaiter<void>();
    const allowHandlerFinish = asyncAwaiter<void>();
    let handlerCalls = 0;

    await pool.execute.command(SQL`DELETE FROM test_fencing_projections`);

    const appendResult = await eventStore.appendToStream<OrderPlaced>(
      streamId,
      [{ type: 'OrderPlaced', data: { orderId: 'order-1' } }],
    );

    const consumerA = postgreSQLEventStoreConsumer<OrderPlaced>({
      driver: pgEventStoreDriver,
      connectionString,
      pool,
      pulling: { pullingFrequencyInMs: 10 },
    });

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
        handlerStarted.resolve();
        await allowHandlerFinish.wait;
      },
    });

    const runPromise = consumerA.start();
    await consumerA.whenStarted();
    await handlerStarted.wait;

    await pool.execute.command(
      SQL`UPDATE emt_processors SET last_updated = clock_timestamp() - interval '35 seconds' WHERE processor_id = ${processorId}`,
    );

    const lockB = postgreSQLProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: instanceB,
      lockTimeoutSeconds: 30,
    });
    assertTrue(await lockB.tryAcquire({ execute: pool.execute }));

    const replicaBCheckpoint = '99999999999999999999:9999999999999999999';
    await pool.execute.command(
      SQL`UPDATE emt_processors SET last_processed_checkpoint = ${replicaBCheckpoint} WHERE processor_id = ${processorId}`,
    );

    allowHandlerFinish.resolve();
    await runPromise;

    assertEqual(handlerCalls, 1);
    assertFalse(processorA.isActive);

    const projectionRows = await pool.execute.query<{ id: string }>(
      SQL`SELECT id FROM test_fencing_projections`,
    );
    assertEqual(projectionRows.rows.length, 0);

    const stored = await readProcessorCheckpoint(pool.execute, {
      processorId,
      version: 1,
    });
    assertEqual(stored.lastProcessedCheckpoint, replicaBCheckpoint);
    assertTrue(appendResult.nextExpectedStreamVersion === 1n);

    await lockB.release({ execute: pool.execute });
  });

  void it('passes unknownTag when a custom external lock override is provided', async () => {
    const processorId = 'pg-custom-lock-override';
    const streamId = `order-${processorId}`;
    let acquireCalls = 0;

    const customLock: ProcessorLock = {
      tryAcquire: () => {
        acquireCalls++;
        return Promise.resolve(true);
      },
      release: () => Promise.resolve(),
    };

    const appendResult1 = await eventStore.appendToStream<OrderPlaced>(
      streamId,
      [{ type: 'OrderPlaced', data: { orderId: 'order-custom-1' } }],
    );

    const handled1: string[] = [];
    const consumer1 = postgreSQLEventStoreConsumer<OrderPlaced>({
      driver: pgEventStoreDriver,
      connectionString,
      pool,
      pulling: { pullingFrequencyInMs: 10 },
    });
    consumer1.reactor({
      processorId,
      processorInstanceId: 'custom-inst-1',
      lock: { lock: customLock },
      eachMessage: (msg) => {
        if (msg.metadata.streamName === streamId)
          handled1.push(msg.data.orderId);
        return Promise.resolve();
      },
    });
    const run1 = consumer1.start();
    await consumer1.whenStarted();
    await consumer1.whenProcessed(appendResult1.lastEventGlobalPosition);
    await consumer1.stop();
    await run1;

    assertDeepEqual(handled1, ['order-custom-1']);
    const rowAfter1 = await pool.execute.query<{
      processor_instance_id: string;
    }>(
      SQL`SELECT processor_instance_id FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${defaultTag} AND version = 1`,
    );
    assertEqual(rowAfter1.rows[0]?.processor_instance_id, unknownTag);

    const appendResult2 = await eventStore.appendToStream<OrderPlaced>(
      streamId,
      [{ type: 'OrderPlaced', data: { orderId: 'order-custom-2' } }],
    );

    const consumer2 = postgreSQLEventStoreConsumer<OrderPlaced>({
      driver: pgEventStoreDriver,
      connectionString,
      pool,
      pulling: { pullingFrequencyInMs: 10 },
    });
    const handled: string[] = [];
    consumer2.reactor({
      processorId,
      processorInstanceId: 'custom-inst-2',
      lock: { lock: customLock },
      eachMessage: (msg) => {
        if (msg.metadata.streamName === streamId)
          handled.push(msg.data.orderId);
        return Promise.resolve();
      },
    });
    const run2 = consumer2.start();
    await consumer2.whenStarted();
    await consumer2.whenProcessed(appendResult2.lastEventGlobalPosition);
    await consumer2.stop();
    await run2;

    assertEqual(acquireCalls, 2);
    assertDeepEqual(handled, ['order-custom-2']);
    assertTrue(appendResult1.nextExpectedStreamVersion === 1n);
  });
});
