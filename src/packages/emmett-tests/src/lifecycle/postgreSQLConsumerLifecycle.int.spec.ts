import { dumbo, singleOrNull, SQL } from '@event-driven-io/dumbo';
import { pgDumboDriver } from '@event-driven-io/dumbo/pg';
import { defaultTag, fastPolling, noopScope } from '@event-driven-io/emmett';
import {
  createEventStoreSchema,
  getPostgreSQLEventStore,
  postgreSQLCheckpointer,
  PostgreSQLEventStoreCheckpoint,
  postgreSQLEventStoreConsumer,
  postgreSQLProcessorLock,
  readLastCommittedMessageCheckpoint,
  type PostgreSQLEventStoreConsumer,
  type PostgreSQLProcessorHandlerContext,
  type PostgreSQLReactorOptions,
} from '@event-driven-io/emmett-postgresql';
import { pgEventStoreDriver } from '@event-driven-io/emmett-postgresql/pg';
import { v4 as uuid } from 'uuid';
import { afterAll, beforeAll, describe } from 'vitest';
import {
  sharedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../testing/postgreSQLTestDatabase';
import {
  testConsumerLifecycle,
  type LifecycleEvent,
  type LifecycleTestFactory,
} from './consumerLifecycle.features';

let database: PostgreSQLTestDatabase;

beforeAll(async () => {
  database = await sharedPostgreSQLDatabase();
  const setupPool = dumbo({
    driver: pgDumboDriver,
    connectionString: database.connectionString,
  });
  try {
    await createEventStoreSchema({ pool: setupPool });
  } finally {
    await setupPool.close();
  }
});

afterAll(async () => {
  await database?.close();
});

const postgreSQLLifecycleFactory: LifecycleTestFactory = () => {
  const streamName = `lifecycle-${uuid()}`;
  const pool = dumbo({
    driver: pgDumboDriver,
    connectionString: database.connectionString,
    transactionOptions: { allowNestedTransactions: true },
  });
  const eventStore = getPostgreSQLEventStore({
    driver: pgEventStoreDriver,
    pool,
    schema: { autoMigration: 'None' },
  });
  const checkpointer = postgreSQLCheckpointer();

  return Promise.resolve({
    streamName,
    appendEvents: async (events) => {
      await eventStore.appendToStream(streamName, events);
    },
    createConsumer: (options) =>
      postgreSQLEventStoreConsumer<LifecycleEvent>({
        driver: pgEventStoreDriver,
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
      const typedConsumer =
        consumer as unknown as PostgreSQLEventStoreConsumer<LifecycleEvent>;
      const lockOption =
        options.lock && typeof options.lock === 'object'
          ? {
              lock: options.lock.lock,
              acquisitionPolicy: options.lock.acquisitionPolicy,
            }
          : undefined;

      const reactorOptions: PostgreSQLReactorOptions<LifecycleEvent> = {
        processorId: options.processorId,
        processorInstanceId: options.processorInstanceId,
        retry: options.retry,
        startFrom: options.startFrom,
        scheduler: options.scheduler,
        clock: options.clock,
        hooks: options.hooks,
        ...(lockOption !== undefined ? { lock: lockOption } : {}),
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
        driverType: pool.driverType,
        driver: pgEventStoreDriver,
        session: {
          pool,
          messageStore: eventStore,
        },
      }),
    readStoredCheckpoint: async (processorId) => {
      const { lastCheckpoint } = await checkpointer.read({ processorId }, {
        execute: pool.execute,
        partition: defaultTag,
        driverType: pool.driverType,
        driver: pgEventStoreDriver,
        observabilityScope: noopScope,
        session: {
          pool,
          messageStore: eventStore,
        },
      } as unknown as PostgreSQLProcessorHandlerContext);
      return lastCheckpoint;
    },
    readLastStoreCheckpoint: async () => {
      const { currentCheckpoint } = await readLastCommittedMessageCheckpoint(
        pool.execute,
      );
      return currentCheckpoint !== null
        ? PostgreSQLEventStoreCheckpoint.toProcessorCheckpoint(
            currentCheckpoint,
          )
        : null;
    },
    locks: {
      createDefaultLock: ({ processorId, processorInstanceId }) =>
        postgreSQLProcessorLock({
          processorId,
          processorInstanceId,
          partition: defaultTag,
          version: 1,
        }) as never,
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
        const lock = postgreSQLProcessorLock({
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
  });
};

describe('PostgreSQL consumer lifecycle', () => {
  testConsumerLifecycle(postgreSQLLifecycleFactory, {
    supportsStopWhen: true,
    supportsUnlockedReset: false,
    supportsLocks: true,
  });
});
