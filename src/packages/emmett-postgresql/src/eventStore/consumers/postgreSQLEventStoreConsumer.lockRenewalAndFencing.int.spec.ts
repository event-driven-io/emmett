import { ObservabilitySpec } from '@event-driven-io/almanac';
import { dumbo, SQL } from '@event-driven-io/dumbo';
import { pgDumboDriver, type PgPool } from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertRejects,
  assertTrue,
  asyncAwaiter,
  Clock,
  defaultTag,
  delay,
  EmmettAttributes,
  EmmettSpans,
  EmmettTelemetryNaming,
  pollingMessageSource,
  unknownTag,
  type EmmettError,
  type Event,
  type ProcessorCheckpoint,
  type ProcessorLock,
  type RecordedMessageMetadataWithGlobalPosition,
} from '@event-driven-io/emmett';
import { afterAll, beforeAll, describe, it, onTestFinished } from 'vitest';
import { pgEventStoreDriver } from '../../pg';
import {
  countAdvisoryLocks,
  postgreSQLConnectionModes,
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
import { storeProcessorCheckpoint } from '../schema/storeProcessorCheckpoint';
import { postgreSQLEventStoreConsumer } from './postgreSQLEventStoreConsumer';

type OrderPlaced = Event<'OrderPlaced', { orderId: string }>;

const naming = {
  ...EmmettTelemetryNaming,
  externalNames: ['almanac.scope.main'],
};
const givenObservability = ObservabilitySpec.for({ naming });

void describe.each(postgreSQLConnectionModes)(
  'PostgreSQL consumer processor lock renewal and TAKEN_OVER fencing (%s)',
  (mode) => {
    let database: PostgreSQLTestDatabase;
    let connectionString: string;
    let pool: PgPool;
    let eventStore: PostgresEventStore;

    beforeAll(async () => {
      database = await sharedPostgreSQLDatabase(mode);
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

    afterAll(async () => {
      try {
        await eventStore?.close();
        await pool?.close();
        await database?.close();
      } catch (error) {
        console.log(error);
      }
    });

    void it('keeps an idle processor lock alive past timeoutSeconds and blocks takeover by another replica', async () => {
      const processorId = 'pg-idle-renew-live';
      const instanceA = `${processorId}:a`;
      const instanceB = `${processorId}:b`;
      const lockTimeoutSeconds = 1;
      const clock = Clock.fixed('2026-12-14T10:00:00.000Z');

      const lockB = postgreSQLProcessorLock({
        processorId,
        partition: defaultTag,
        version: 1,
        processorInstanceId: instanceB,
        lockTimeoutSeconds,
        clock,
      });

      await givenObservability((config) => {
        const source = pollingMessageSource<
          OrderPlaced,
          RecordedMessageMetadataWithGlobalPosition
        >({
          pullingFrequencyInMs: 50,
          backoff: { initialInMs: 50, maxInMs: 50 },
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
          clock,
          pulling: { batchSize: 1, batchDeadlineInMs: 0 },
          observability: config,
        });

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

          const expectedMinTimestamp = clock.advanceBy(5_000);

          const deadline = Date.now() + 3_000;
          let refreshed = false;
          while (Date.now() < deadline) {
            const res = await pool.execute.query<{ last_updated: Date | null }>(
              SQL`SELECT last_updated FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${defaultTag} AND version = 1`,
            );
            const lastUpdated = res.rows[0]?.last_updated;
            if (lastUpdated && lastUpdated.getTime() >= expectedMinTimestamp) {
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
          const expectedLockKey = toProcessorLockKey({
            processorId,
            partition: defaultTag,
            version: 1,
          });

          const renewSpans = spans.haveSpansNamed(
            EmmettSpans.processor.lock.renew.operation,
          );
          renewSpans.haveAttributes({
            [EmmettAttributes.processor.id]: processorId,
            [EmmettAttributes.processor.instanceId]: instanceA,
            [EmmettAttributes.processor.lock.key]: expectedLockKey,
            [EmmettAttributes.processor.lock.renew.result]: 'renewed',
          });
        });
    });

    void it('stops Replica A and its consumer cleanly with taken_over and zero logs after Replica B takeover', async () => {
      const processorId = 'pg-taken-over-renew-live';
      const instanceA = `${processorId}:a`;
      const instanceB = `${processorId}:b`;
      const lockTimeoutSeconds = 1;
      const clock = Clock.fixed('2026-12-14T10:00:00.000Z');

      const lockB = postgreSQLProcessorLock({
        processorId,
        partition: defaultTag,
        version: 1,
        processorInstanceId: instanceB,
        lockTimeoutSeconds,
        clock,
      });

      await givenObservability((config) => {
        const source = pollingMessageSource<
          OrderPlaced,
          RecordedMessageMetadataWithGlobalPosition
        >({
          pullingFrequencyInMs: 50,
          backoff: { initialInMs: 50, maxInMs: 50 },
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
          clock,
          pulling: { batchSize: 1, batchDeadlineInMs: 0 },
          observability: config,
        });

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

          clock.advanceBy(5_000);
          const lockBAcquired = await lockB.tryAcquire({
            execute: pool.execute,
          });
          assertTrue(lockBAcquired);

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

    void it('rolls back projection writes, skips retries, and stops without overwriting Replica B checkpoint on TAKEN_OVER', async () => {
      const processorId = 'pg-taken-over-fencing';
      const instanceA = `${processorId}:a`;
      const instanceB = `${processorId}:b`;
      const streamId = `order-${processorId}`;
      const handlerStarted = asyncAwaiter<void>();
      const allowHandlerFinish = asyncAwaiter<void>();
      let handlerCalls = 0;
      const clock = Clock.fixed('2026-12-14T10:00:00.000Z');

      await pool.execute.command(SQL`DELETE FROM test_fencing_projections`);

      await eventStore.appendToStream<OrderPlaced>(streamId, [
        { type: 'OrderPlaced', data: { orderId: 'order-1' } },
      ]);

      const consumerA = postgreSQLEventStoreConsumer<OrderPlaced>({
        driver: pgEventStoreDriver,
        connectionString,
        pool,
        clock,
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

      clock.advanceBy(35_000);

      const lockB = postgreSQLProcessorLock({
        processorId,
        partition: defaultTag,
        version: 1,
        processorInstanceId: instanceB,
        lockTimeoutSeconds: 30,
        clock,
      });
      const lockBAcquired = await lockB.tryAcquire({ execute: pool.execute });
      assertTrue(lockBAcquired);

      const replicaBCheckpoint =
        '99999999999999999999:9999999999999999999' as ProcessorCheckpoint;
      const storeB = await storeProcessorCheckpoint(pool.execute, {
        processorId,
        version: 1,
        lastProcessedCheckpoint: null,
        newCheckpoint: replicaBCheckpoint,
        processorInstanceId: instanceB,
        clock,
      });
      assertTrue(storeB.success);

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

      await lockB.release({ execute: pool.execute });
    });

    void it('uses unknownTag when a custom external lock override is provided', async () => {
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

      const handled2: string[] = [];
      const consumer2 = postgreSQLEventStoreConsumer<OrderPlaced>({
        driver: pgEventStoreDriver,
        connectionString,
        pool,
        pulling: { pullingFrequencyInMs: 10 },
      });
      consumer2.reactor({
        processorId,
        processorInstanceId: 'custom-inst-2',
        lock: { lock: customLock },
        eachMessage: (msg) => {
          if (msg.metadata.streamName === streamId)
            handled2.push(msg.data.orderId);
          return Promise.resolve();
        },
      });
      const run2 = consumer2.start();
      await consumer2.whenStarted();
      await consumer2.whenProcessed(appendResult2.lastEventGlobalPosition);
      await consumer2.stop();
      await run2;

      assertEqual(acquireCalls, 2);
      assertDeepEqual(handled2, ['order-custom-2']);
    });

    void it('rejects a competing consumer while another consumer holds the processor lock', async () => {
      // Given
      const processorId = 'pg-competing-consumer-fail';
      const consumerOne = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: database.connectionStringFor({
          applicationName: 'consumer-1',
        }),
        pulling: { pullingFrequencyInMs: 20 },
      });
      const consumerTwo = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: database.connectionStringFor({
          applicationName: 'consumer-2',
        }),
        pulling: { pullingFrequencyInMs: 20 },
      });
      onTestFinished(async () => {
        await consumerOne.close();
        await consumerTwo.close();
      });

      consumerOne.reactor({
        processorId,
        processorInstanceId: `${processorId}:1`,
        eachMessage: () => undefined,
      });
      consumerTwo.reactor({
        processorId,
        processorInstanceId: `${processorId}:2`,
        lock: { acquisitionPolicy: { type: 'fail' } },
        eachMessage: () => undefined,
      });

      const runOne = consumerOne.start();
      await consumerOne.whenStarted();

      // When & Then
      await assertRejects(consumerTwo.start(), (error: EmmettError) =>
        error.message.includes(processorId),
      );

      await consumerOne.stop();
      await runOne;
      assertEqual(await countAdvisoryLocks(database.directConnectionString), 0);
    });

    void it('hands over a processor to a retrying consumer after the active owner stops', async () => {
      // Given
      const processorId = 'pg-retry-handover';
      const streamId = `orders-${processorId}`;
      const handledByFirst: string[] = [];
      const handledBySecond: string[] = [];

      await eventStore.appendToStream<OrderPlaced>(streamId, [
        { type: 'OrderPlaced', data: { orderId: 'order-1' } },
      ]);

      const consumerOne = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: database.connectionStringFor({
          applicationName: 'handover-1',
        }),
        pulling: { pullingFrequencyInMs: 20 },
      });
      const consumerTwo = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: database.connectionStringFor({
          applicationName: 'handover-2',
        }),
        pulling: { pullingFrequencyInMs: 20 },
      });
      onTestFinished(async () => {
        await consumerOne.close();
        await consumerTwo.close();
      });

      consumerOne.reactor({
        processorId,
        processorInstanceId: `${processorId}:1`,
        eachMessage: (event) => {
          if (event.metadata.streamName === streamId)
            handledByFirst.push(event.data.orderId);
        },
      });
      consumerTwo.reactor({
        processorId,
        processorInstanceId: `${processorId}:2`,
        lock: {
          acquisitionPolicy: {
            type: 'retry',
            retries: 40,
            minTimeout: 25,
            maxTimeout: 25,
          },
        },
        eachMessage: (event) => {
          if (event.metadata.streamName === streamId)
            handledBySecond.push(event.data.orderId);
        },
      });

      const runOne = consumerOne.start();
      await consumerOne.whenStarted();
      await consumerOne.whenCaughtUp();

      await eventStore.appendToStream<OrderPlaced>(streamId, [
        { type: 'OrderPlaced', data: { orderId: 'order-2' } },
      ]);

      // When
      const runTwo = consumerTwo.start();
      await consumerOne.stop();
      await runOne;

      await consumerTwo.whenStarted();
      await consumerTwo.whenCaughtUp();
      await consumerTwo.stop();
      await runTwo;

      // Then
      assertDeepEqual(handledByFirst, ['order-1']);
      assertDeepEqual(handledBySecond, ['order-2']);
      assertEqual(await countAdvisoryLocks(database.directConnectionString), 0);
    });
  },
);
