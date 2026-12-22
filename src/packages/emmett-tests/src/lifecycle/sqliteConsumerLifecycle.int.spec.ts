import { singleOrNull, SQL } from '@event-driven-io/dumbo';
import {
  InMemorySQLiteDatabase,
  sqlite3Pool,
} from '@event-driven-io/dumbo/sqlite3';
import { defaultTag, fastPolling, noopScope } from '@event-driven-io/emmett';
import {
  getSQLiteEventStore,
  sqliteCheckpointer,
  sqliteEventStoreConsumer,
  sqliteProcessorLock,
  type SQLiteEventStoreConsumer,
  type SQLiteProcessorHandlerContext,
  type SQLiteProcessorLockOption,
  type SQLiteReactorOptions,
} from '@event-driven-io/emmett-sqlite';
import { sqlite3EventStoreDriver } from '@event-driven-io/emmett-sqlite/sqlite3';
import { v4 as uuid } from 'uuid';
import { describe } from 'vitest';
import {
  testConsumerLifecycle,
  type LifecycleEvent,
  type LifecycleLockOption,
  type LifecycleTestFactory,
} from './consumerLifecycle.features';

const toSQLiteLockOption = (
  lock: LifecycleLockOption | undefined,
): SQLiteProcessorLockOption<typeof sqlite3EventStoreDriver> | undefined => {
  if (lock === undefined || lock === 'none') return false;
  if (lock === 'default') return true;
  return {
    lock: lock.lock,
    acquisitionPolicy: lock.acquisitionPolicy,
  };
};

const sqliteLifecycleFactory: LifecycleTestFactory = async () => {
  const streamName = `lifecycle-${uuid()}`;
  const pool = sqlite3Pool({
    fileName: InMemorySQLiteDatabase,
    transactionOptions: { allowNestedTransactions: true },
  });
  const eventStore = getSQLiteEventStore({
    driver: sqlite3EventStoreDriver,
    pool,
  });
  await eventStore.schema.migrate();
  const checkpointer = sqliteCheckpointer();
  const checkpointerContext = {
    execute: pool.execute,
    partition: defaultTag,
    driver: sqlite3EventStoreDriver,
    observabilityScope: noopScope,
    session: {
      pool,
      messageStore: eventStore,
    },
  } as unknown as SQLiteProcessorHandlerContext;

  return {
    streamName,
    appendEvents: async (events) => {
      await eventStore.appendToStream(streamName, events);
    },
    createConsumer: (options) =>
      sqliteEventStoreConsumer<LifecycleEvent, typeof sqlite3EventStoreDriver>({
        driver: sqlite3EventStoreDriver,
        pool,
        schema: { autoMigration: 'None' },
        pulling: {
          ...fastPolling,
          ...(options?.batchSize !== undefined
            ? { batchSize: options.batchSize }
            : {}),
          ...(options?.batchDeadlineInMs !== undefined
            ? { batchDeadlineInMs: options.batchDeadlineInMs }
            : {}),
        },
        stopWhen: options?.stopWhen,
        clock: options?.clock,
        observability: options?.observability,
        resilience: options?.resilience,
        hooks: options?.hooks,
      }),
    registerReactor: (consumer, options) => {
      const typedConsumer = consumer as unknown as SQLiteEventStoreConsumer<
        LifecycleEvent,
        typeof sqlite3EventStoreDriver
      >;

      const reactorOptions: SQLiteReactorOptions<
        LifecycleEvent,
        LifecycleEvent,
        typeof sqlite3EventStoreDriver
      > = {
        processorId: options.processorId,
        processorInstanceId: options.processorInstanceId,
        retry: options.retry,
        startFrom: options.startFrom,
        scheduler: options.scheduler,
        clock: options.clock,
        hooks: options.hooks,
        lock: toSQLiteLockOption(options.lock),
        ...(options.eachBatch
          ? { eachBatch: options.eachBatch }
          : { eachMessage: options.eachMessage ?? (() => {}) }),
      };

      return typedConsumer.reactor(reactorOptions);
    },
    withProcessorContext: (handler) =>
      handler({
        execute: pool.execute,
        partition: defaultTag,
        driver: sqlite3EventStoreDriver,
        session: {
          pool,
          messageStore: eventStore,
        },
      }),
    readStoredCheckpoint: async (processorId) => {
      const { lastCheckpoint } = await checkpointer.read(
        { processorId },
        checkpointerContext,
      );
      return lastCheckpoint;
    },
    resetCheckpoint: async (processorId) => {
      await checkpointer.reset({ processorId }, checkpointerContext);
    },
    locks: {
      createDefaultLock: ({ processorId, processorInstanceId }) =>
        sqliteProcessorLock({
          processorId,
          processorInstanceId,
          partition: defaultTag,
          version: 1,
        }),
      readProcessorLockRow: async (processorId) => {
        const row = await singleOrNull(
          pool.execute.query<{
            status: string;
            processor_instance_id: string;
          }>(
            SQL`SELECT status, processor_instance_id FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${defaultTag} AND version = 1`,
          ),
        );
        return row
          ? {
              status: row.status,
              processorInstanceId: row.processor_instance_id,
            }
          : null;
      },
      seedCrashedLockRow: async ({ processorId, processorInstanceId, at }) => {
        const lock = sqliteProcessorLock({
          processorId,
          processorInstanceId,
          partition: defaultTag,
          version: 1,
          clock: at,
        });
        await pool.withTransaction(({ execute }) =>
          lock.tryAcquire({ execute }),
        );
      },
    },
    teardown: async () => {
      await eventStore.close();
      await pool.close();
    },
  };
};

describe('SQLite consumer lifecycle', () => {
  testConsumerLifecycle(sqliteLifecycleFactory, {
    supportsStopWhen: true,
    supportsUnlockedReset: true,
    supportsLocks: true,
  });
});
