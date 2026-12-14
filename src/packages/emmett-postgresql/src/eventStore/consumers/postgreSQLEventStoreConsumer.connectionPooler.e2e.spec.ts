import { dumbo, single, SQL, type SQLExecutor } from '@event-driven-io/dumbo';
import { pgDumboDriver, type PgPool } from '@event-driven-io/dumbo/pg';
import type { EmmettError } from '@event-driven-io/emmett';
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
  ExpectedVersionConflictError,
  getProjectorId,
  pollingMessageSource,
  projections,
  type Event,
  type ProcessorCheckpoint,
  type RecordedMessageMetadataWithGlobalPosition,
} from '@event-driven-io/emmett';
import {
  getPgBouncerStartedContainer,
  type PgBouncerPoolMode,
  type StartedPgBouncerContainer,
} from '@event-driven-io/emmett-testcontainers/postgresql';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { pgEventStoreDriver } from '../../pg';
import {
  getPostgreSQLEventStore,
  type PostgresEventStore,
} from '../postgreSQLEventStore';
import {
  isInlineProjectionNotActiveError,
  postgreSQLRawSQLProjection,
} from '../projections';
import { readProcessorCheckpoint } from '../schema/readProcessorCheckpoint';
import { postgreSQLEventStoreConsumer } from './postgreSQLEventStoreConsumer';
import {
  postgreSQLCheckpointer,
  type PostgreSQLProcessorHandlerContext,
} from './postgreSQLProcessor';
import { rebuildPostgreSQLProjections } from './rebuildPostgreSQLProjections';

type OrderPlaced = Event<'OrderPlaced', { orderId: string; seq?: number }>;

const orderPlaced = (orderId: string, seq?: number): OrderPlaced => ({
  type: 'OrderPlaced',
  data: seq !== undefined ? { orderId, seq } : { orderId },
});

const poolModeCases: Array<{
  name: string;
  alias: string;
  database: string;
  poolMode: PgBouncerPoolMode;
  poolSize: number;
}> = [
  {
    name: 'PgBouncer session mode',
    alias: 'pgbouncer_session',
    database: 'pgbouncer_session',
    poolMode: 'session',
    poolSize: 20,
  },
  {
    name: 'PgBouncer transaction mode',
    alias: 'pgbouncer_transaction',
    database: 'pgbouncer_transaction',
    poolMode: 'transaction',
    poolSize: 2,
  },
];

const serverlessPooledDatabase = {
  alias: 'serverless_pooled',
  database: 'serverless_pooled',
  poolMode: 'transaction' as const,
  poolSize: 2,
};

const createPool = (connectionString: string): PgPool =>
  dumbo({
    driver: pgDumboDriver,
    connectionString,
    transactionOptions: { allowNestedTransactions: true },
  });

const idlePollingSource = () =>
  pollingMessageSource<OrderPlaced, RecordedMessageMetadataWithGlobalPosition>({
    pullingFrequencyInMs: 25,
    backoff: { initialInMs: 25, maxInMs: 25 },
    readBatch: () => ({
      messages: [],
      currentCheckpoint: null,
      areMessagesLeft: false,
    }),
    readLastMessageCheckpoint: () => null,
  });

const countAdvisoryLocks = async (directPool: PgPool): Promise<number> => {
  const { count } = await single(
    directPool.execute.query<{ count: string }>(
      SQL`SELECT COUNT(*)::text AS count FROM pg_locks WHERE locktype = 'advisory'`,
    ),
  );
  return Number(count);
};

const getPgBouncerPoolMode = async (
  adminConnectionString: string,
  alias: string,
): Promise<string | undefined> => {
  const adminPool = dumbo({
    driver: pgDumboDriver,
    connectionString: adminConnectionString,
  });

  try {
    const result = await adminPool.execute.query<{
      database: string;
      pool_mode: string;
    }>(SQL`SHOW POOLS`);
    return result.rows.find((row) => row.database === alias)?.pool_mode;
  } finally {
    await adminPool.close();
  }
};

const createOrderProjection = (
  name: string,
  tableName: string,
  options: {
    onEvolve?: (event: OrderPlaced) => void | Promise<void>;
  } = {},
) =>
  postgreSQLRawSQLProjection<OrderPlaced>({
    name,
    canHandle: ['OrderPlaced'],
    init: () =>
      SQL`CREATE TABLE IF NOT EXISTS ${SQL.identifier(tableName)} (order_id TEXT PRIMARY KEY)`,
    evolve: async (event) => {
      if (options.onEvolve) await options.onEvolve(event);
      return SQL`INSERT INTO ${SQL.identifier(tableName)} (order_id) VALUES (${event.data.orderId}) ON CONFLICT (order_id) DO NOTHING`;
    },
  });

const recordProjectedOrder = (
  execute: SQLExecutor,
  processorId: string,
  orderId: string,
  owner: string,
) =>
  execute.command(
    SQL`INSERT INTO test_pooler_projections (processor_id, order_id, owner) VALUES (${processorId}, ${orderId}, ${owner})`,
  );

const readProjectedOrders = async (pool: PgPool, processorId: string) => {
  const result = await pool.execute.query<{ order_id: string; owner: string }>(
    SQL`SELECT order_id, owner FROM test_pooler_projections WHERE processor_id = ${processorId} ORDER BY id`,
  );
  return result.rows;
};

const resetProcessorCheckpoint = (
  pool: PgPool,
  options: {
    processorId: string;
    toPosition: 'BEGINNING' | ProcessorCheckpoint;
    expectedCheckpoint?: ProcessorCheckpoint | null;
  },
) =>
  postgreSQLCheckpointer<OrderPlaced>().reset(options, {
    execute: pool.execute,
  } as unknown as PostgreSQLProcessorHandlerContext);

const waitForLockRefresh = async (
  pool: PgPool,
  processorId: string,
  minTimestamp: number,
): Promise<boolean> => {
  const deadline = Date.now() + 3_000;

  while (Date.now() < deadline) {
    const result = await pool.execute.query<{ last_updated: Date | null }>(
      SQL`SELECT last_updated FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${defaultTag} AND version = 1`,
    );
    const lastUpdated = result.rows[0]?.last_updated;
    if (lastUpdated && lastUpdated.getTime() >= minTimestamp) return true;
    await delay(25);
  }

  return false;
};

const runAcrossAllPooledBackends = async <Result>(
  pools: PgPool[],
  handle: (execute: SQLExecutor) => Promise<Result>,
): Promise<Result[]> => {
  const allEntered = asyncAwaiter<void>();
  let enteredCount = 0;

  return Promise.all(
    pools.map((pool) =>
      pool.withTransaction(async ({ execute }) => {
        const result = await handle(execute);
        enteredCount++;
        if (enteredCount === pools.length) allEntered.resolve();
        await allEntered.wait;
        return result;
      }),
    ),
  );
};

const readBackendPid = async (execute: SQLExecutor): Promise<number> => {
  const { pid } = await single(
    execute.query<{ pid: number }>(SQL`SELECT pg_backend_pid() AS pid`),
  );
  return pid;
};

void describe('PostgreSQL event store and consumers behind connection poolers', () => {
  let cluster: StartedPgBouncerContainer;

  beforeAll(async () => {
    cluster = await getPgBouncerStartedContainer({
      databases: [...poolModeCases, serverlessPooledDatabase],
      maxPreparedStatements: 0,
      serverRoundRobin: true,
    });
  });

  afterAll(async () => {
    await cluster?.stop();
  });

  void describe.each(poolModeCases)('$name', ({ alias, database }) => {
    let directPool: PgPool;
    let storePool: PgPool;
    let eventStore: PostgresEventStore;
    let consumerOneUrl: string;
    let consumerTwoUrl: string;
    const inlineTable = `${alias}_inline_orders`;

    beforeAll(async () => {
      consumerOneUrl = cluster.getPooledConnectionString(alias, {
        applicationName: `${alias}-consumer-1`,
      });
      consumerTwoUrl = cluster.getPooledConnectionString(alias, {
        applicationName: `${alias}-consumer-2`,
      });

      directPool = dumbo({
        driver: pgDumboDriver,
        connectionString: cluster.getDirectConnectionString(database),
      });
      storePool = createPool(consumerOneUrl);

      const inlineProjection = createOrderProjection(
        `${alias}_inline_orders`,
        inlineTable,
      );

      eventStore = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: consumerOneUrl,
        schema: { autoMigration: 'CreateOrUpdate' },
        projections: projections.inline([inlineProjection]),
      });

      await eventStore.schema.migrate();
      await storePool.execute.command(
        SQL`CREATE TABLE IF NOT EXISTS test_pooler_projections (id SERIAL PRIMARY KEY, processor_id TEXT NOT NULL, order_id TEXT NOT NULL, owner TEXT NOT NULL)`,
      );
    });

    afterAll(async () => {
      await eventStore?.close();
      await storePool?.close();
      await directPool?.close();
    });

    void it('runs concurrent schema migrations and EnsureMigrated checks through the pooler', async () => {
      const schemaName = `${alias}_concurrent_migrate`;
      await storePool.execute.command(
        SQL`CREATE SCHEMA IF NOT EXISTS ${SQL.identifier(schemaName)}`,
      );

      const migrators = Array.from({ length: 3 }, (_, index) =>
        getPostgreSQLEventStore({
          driver: pgEventStoreDriver,
          connectionString: cluster.getPooledConnectionString(alias, {
            applicationName: `${alias}-migrator-${index + 1}`,
          }),
          schema: {
            databaseSchemaName: schemaName,
            autoMigration: 'CreateOrUpdate',
          },
        }),
      );
      const runtimeStore = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: consumerTwoUrl,
        schema: {
          databaseSchemaName: schemaName,
          autoMigration: 'EnsureMigrated',
        },
      });

      try {
        await Promise.all(migrators.map((store) => store.schema.migrate()));
        await runtimeStore.appendToStream<OrderPlaced>('migrated-order', [
          orderPlaced('after-migrate'),
        ]);

        const stream =
          await runtimeStore.readStream<OrderPlaced>('migrated-order');
        assertEqual(stream.events.length, 1);
        assertEqual(await countAdvisoryLocks(directPool), 0);
      } finally {
        await Promise.all([
          ...migrators.map((store) => store.close()),
          runtimeStore.close(),
        ]);
      }
    });

    void it('handles concurrent appends with optimistic concurrency and updates an inline SQL projection', async () => {
      const streamId = `order-race-${alias}`;

      const results = await Promise.allSettled(
        Array.from({ length: 8 }, (_, index) =>
          eventStore.appendToStream<OrderPlaced>(
            streamId,
            [orderPlaced(`race-${alias}-${index}`)],
            { expectedStreamVersion: 'STREAM_DOES_NOT_EXIST' },
          ),
        ),
      );

      const winners = results.filter((r) => r.status === 'fulfilled');
      const conflicts = results.filter(
        (r) =>
          r.status === 'rejected' &&
          r.reason instanceof ExpectedVersionConflictError,
      );
      const projectedRows = await storePool.execute.query<{ order_id: string }>(
        SQL`SELECT order_id FROM ${SQL.identifier(inlineTable)} WHERE order_id LIKE ${`race-${alias}-%`}`,
      );

      assertEqual(winners.length, 1);
      assertEqual(conflicts.length, 7);
      assertEqual(projectedRows.rows.length, 1);
    });

    void it('rolls back a failed nested savepoint without aborting the outer withSession transaction', async () => {
      const streamId = `session-savepoint-${alias}`;
      const savepointStore = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: consumerOneUrl,
        connectionOptions: {
          transactionOptions: {
            allowNestedTransactions: true,
            useSavepoints: true,
          },
        },
        schema: { autoMigration: 'None' },
      });

      try {
        await savepointStore.withSession(
          async ({ eventStore: sessionStore }) => {
            await sessionStore.appendToStream<OrderPlaced>(streamId, [
              orderPlaced(`${alias}-sp-1`),
            ]);

            await assertRejects(
              sessionStore.appendToStream<OrderPlaced>(
                streamId,
                [orderPlaced(`${alias}-sp-conflict`)],
                { expectedStreamVersion: 'STREAM_DOES_NOT_EXIST' },
              ),
              (error: Error) => error instanceof ExpectedVersionConflictError,
            );

            await sessionStore.appendToStream<OrderPlaced>(streamId, [
              orderPlaced(`${alias}-sp-2`),
            ]);
          },
          { transaction: true },
        );

        const stream = await savepointStore.readStream<OrderPlaced>(streamId);
        assertDeepEqual(
          stream.events.map((event) => event.data.orderId),
          [`${alias}-sp-1`, `${alias}-sp-2`],
        );
      } finally {
        await savepointStore.close();
      }
    });

    void it('rolls back the outer withSession transaction when its callback throws', async () => {
      const streamId = `session-abort-${alias}`;

      await assertRejects(
        eventStore.withSession(
          async ({ eventStore: sessionStore }) => {
            await sessionStore.appendToStream<OrderPlaced>(streamId, [
              orderPlaced(`${alias}-aborted`),
            ]);
            throw new Error('abort outer transaction');
          },
          { transaction: true },
        ),
        (error: Error) => error.message === 'abort outer transaction',
      );

      const stream = await eventStore.readStream<OrderPlaced>(streamId);
      assertFalse(stream.streamExists);
    });

    void it('rejects a competing consumer while another consumer holds the processor lock', async () => {
      const processorId = `pooler-exclusive-${alias}`;
      const consumerOne = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: consumerOneUrl,
        pulling: { pullingFrequencyInMs: 20 },
      });
      const consumerTwo = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: consumerTwoUrl,
        pulling: { pullingFrequencyInMs: 20 },
      });

      try {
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

        await assertRejects(consumerTwo.start(), (error: EmmettError) =>
          error.message.includes(processorId),
        );

        await consumerOne.stop();
        await runOne;
        assertEqual(await countAdvisoryLocks(directPool), 0);
      } finally {
        await consumerOne.close();
        await consumerTwo.close();
      }
    });

    void it('hands over a processor to a retrying consumer after the active owner stops', async () => {
      const processorId = `pooler-retry-handover-${alias}`;
      const streamId = `orders-${processorId}`;
      const handledByFirst: string[] = [];
      const handledBySecond: string[] = [];

      const firstAppend = await eventStore.appendToStream<OrderPlaced>(
        streamId,
        [orderPlaced(`${processorId}-1`)],
      );

      const consumerOne = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: consumerOneUrl,
        pulling: { pullingFrequencyInMs: 20 },
      });
      const consumerTwo = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: consumerTwoUrl,
        pulling: { pullingFrequencyInMs: 20 },
      });

      try {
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
        await consumerOne.whenProcessed(firstAppend.lastEventGlobalPosition);

        const secondAppend = await eventStore.appendToStream<OrderPlaced>(
          streamId,
          [orderPlaced(`${processorId}-2`)],
        );

        const runTwo = consumerTwo.start();
        await consumerOne.stop();
        await runOne;

        await consumerTwo.whenStarted();
        await consumerTwo.whenProcessed(secondAppend.lastEventGlobalPosition);
        await consumerTwo.stop();
        await runTwo;

        assertDeepEqual(handledByFirst, [`${processorId}-1`]);
        assertDeepEqual(handledBySecond, [`${processorId}-2`]);
        assertEqual(await countAdvisoryLocks(directPool), 0);
      } finally {
        await consumerOne.close();
        await consumerTwo.close();
      }
    });

    void it('keeps an idle consumer lock alive past its timeout and blocks another consumer', async () => {
      const processorId = `pooler-idle-keepalive-${alias}`;
      const clockOne = Clock.fixed('2026-12-14T10:00:00.000Z');
      const clockTwo = Clock.fixed('2026-12-14T10:00:00.000Z');

      const consumerOne = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: consumerOneUrl,
        source: idlePollingSource(),
        clock: clockOne,
        pulling: { batchSize: 1, batchDeadlineInMs: 0 },
      });
      const consumerTwo = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: consumerTwoUrl,
        clock: clockTwo,
        pulling: { pullingFrequencyInMs: 25 },
      });

      try {
        const processorOne = consumerOne.reactor({
          processorId,
          processorInstanceId: `${processorId}:1`,
          lock: { timeoutSeconds: 1 },
          eachMessage: () => Promise.resolve(),
        });
        consumerTwo.reactor({
          processorId,
          processorInstanceId: `${processorId}:2`,
          lock: { timeoutSeconds: 1, acquisitionPolicy: { type: 'fail' } },
          eachMessage: () => Promise.resolve(),
        });

        const runOne = consumerOne.start();
        await consumerOne.whenStarted();

        const refreshedAt = clockOne.advanceBy(5_000);
        clockTwo.set(refreshedAt);
        const refreshed = await waitForLockRefresh(
          storePool,
          processorId,
          refreshedAt,
        );

        assertTrue(refreshed);
        await assertRejects(consumerTwo.start(), (error: EmmettError) =>
          error.message.includes(processorId),
        );
        assertTrue(processorOne.isActive);

        await consumerOne.stop();
        await runOne;
      } finally {
        await consumerOne.close();
        await consumerTwo.close();
      }
    });

    void it('stops an idle consumer when another consumer takes over its expired lock', async () => {
      const processorId = `pooler-idle-takeover-${alias}`;
      const clockOne = Clock.fixed('2026-12-14T10:00:00.000Z');
      const clockTwo = Clock.fixed('2026-12-14T10:00:00.000Z');

      const consumerOne = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: consumerOneUrl,
        source: idlePollingSource(),
        clock: clockOne,
        pulling: { batchSize: 1, batchDeadlineInMs: 0 },
      });
      const consumerTwo = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: consumerTwoUrl,
        clock: clockTwo,
        pulling: { pullingFrequencyInMs: 25 },
      });

      try {
        const processorOne = consumerOne.reactor({
          processorId,
          processorInstanceId: `${processorId}:1`,
          lock: { timeoutSeconds: 1 },
          eachMessage: () => Promise.resolve(),
        });
        const processorTwo = consumerTwo.reactor({
          processorId,
          processorInstanceId: `${processorId}:2`,
          lock: { timeoutSeconds: 1, acquisitionPolicy: { type: 'fail' } },
          eachMessage: () => Promise.resolve(),
        });

        const runOne = consumerOne.start();
        await consumerOne.whenStarted();

        clockTwo.advanceBy(5_000);
        const runTwo = consumerTwo.start();
        await consumerTwo.whenStarted();
        await runOne;

        assertTrue(processorTwo.isActive);
        assertFalse(processorOne.isActive);

        await consumerTwo.stop();
        await runTwo;
        assertEqual(await countAdvisoryLocks(directPool), 0);
      } finally {
        await consumerOne.close();
        await consumerTwo.close();
      }
    });

    void it('rolls back a stalled consumer batch without overwriting the new owner checkpoint', async () => {
      const processorId = `pooler-fencing-${alias}`;
      const streamId = `orders-${processorId}`;
      const clock = Clock.fixed('2026-12-14T12:00:00.000Z');
      const handlerEntered = asyncAwaiter<void>();
      const allowHandlerFinish = asyncAwaiter<void>();
      let consumerOneCalls = 0;

      const appendResult = await eventStore.appendToStream<OrderPlaced>(
        streamId,
        [orderPlaced(`${processorId}-1`), orderPlaced(`${processorId}-2`)],
      );

      const consumerOne = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: consumerOneUrl,
        clock,
        pulling: { pullingFrequencyInMs: 20, batchSize: 1 },
      });
      const consumerTwo = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: consumerTwoUrl,
        clock,
        pulling: { pullingFrequencyInMs: 20, batchSize: 10 },
      });

      try {
        const processorOne = consumerOne.reactor({
          processorId,
          processorInstanceId: `${processorId}:1`,
          lock: { timeoutSeconds: 30 },
          retry: { retries: 3, minTimeout: 1, maxTimeout: 5 },
          eachMessage: async (event, { execute }) => {
            if (event.metadata.streamName !== streamId) return;
            consumerOneCalls++;
            await recordProjectedOrder(
              execute,
              processorId,
              event.data.orderId,
              'consumer-1',
            );
            handlerEntered.resolve();
            await allowHandlerFinish.wait;
          },
        });
        consumerTwo.reactor({
          processorId,
          processorInstanceId: `${processorId}:2`,
          lock: { timeoutSeconds: 30, acquisitionPolicy: { type: 'fail' } },
          eachMessage: async (event, { execute }) => {
            if (event.metadata.streamName !== streamId) return;
            await recordProjectedOrder(
              execute,
              processorId,
              event.data.orderId,
              'consumer-2',
            );
          },
        });

        const runOne = consumerOne.start();
        await consumerOne.whenStarted();
        await handlerEntered.wait;

        clock.advanceBy(35_000);

        const runTwo = consumerTwo.start();
        await consumerTwo.whenStarted();
        await consumerTwo.whenProcessed(appendResult.lastEventGlobalPosition);
        const ownerTwoCheckpoint = await readProcessorCheckpoint(
          storePool.execute,
          { processorId, version: 1 },
        );

        allowHandlerFinish.resolve();
        await runOne;
        await consumerTwo.stop();
        await runTwo;

        const finalCheckpoint = await readProcessorCheckpoint(
          storePool.execute,
          { processorId, version: 1 },
        );

        assertEqual(consumerOneCalls, 1);
        assertFalse(processorOne.isActive);
        assertDeepEqual(await readProjectedOrders(storePool, processorId), [
          { order_id: `${processorId}-1`, owner: 'consumer-2' },
          { order_id: `${processorId}-2`, owner: 'consumer-2' },
        ]);
        assertEqual(
          finalCheckpoint.lastProcessedCheckpoint,
          ownerTwoCheckpoint.lastProcessedCheckpoint,
        );
        assertEqual(await countAdvisoryLocks(directPool), 0);
      } finally {
        allowHandlerFinish.resolve();
        await consumerOne.close();
        await consumerTwo.close();
      }
    });

    void it('rolls back failed handler SQL writes and commits cleanly on retry in a new transaction', async () => {
      const processorId = `pooler-retry-rollback-${alias}`;
      const streamId = `orders-${processorId}`;
      let attempts = 0;

      const appendResult = await eventStore.appendToStream<OrderPlaced>(
        streamId,
        [orderPlaced(`${processorId}-1`)],
      );

      const consumer = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: consumerOneUrl,
        pulling: { pullingFrequencyInMs: 20 },
      });

      try {
        consumer.reactor({
          processorId,
          retry: { retries: 3, minTimeout: 10, maxTimeout: 20 },
          eachMessage: async (event, { execute }) => {
            if (event.metadata.streamName !== streamId) return;
            attempts++;
            await recordProjectedOrder(
              execute,
              processorId,
              event.data.orderId,
              `attempt-${attempts}`,
            );
            if (attempts === 1) throw new Error('transient handler failure');
          },
        });

        const run = consumer.start();
        await consumer.whenStarted();
        await consumer.whenProcessed(appendResult.lastEventGlobalPosition);
        await consumer.stop();
        await run;

        assertEqual(attempts, 2);
        assertDeepEqual(await readProjectedOrders(storePool, processorId), [
          { order_id: `${processorId}-1`, owner: 'attempt-2' },
        ]);
      } finally {
        await consumer.close();
      }
    });

    void it('enforces skip and fail inline projection policies during an async rebuild and reactivates after rebuild', async () => {
      const projectionName = `${alias}_rebuild_contention`;
      const tableName = `${alias}_rebuild_contention_tbl`;
      const streamId = `orders-rebuild-${alias}`;
      const rebuildEntered = asyncAwaiter<void>();
      const releaseRebuild = asyncAwaiter<void>();

      const rebuildProjection = createOrderProjection(
        projectionName,
        tableName,
        {
          onEvolve: async (event) => {
            if (event.data.orderId === `rebuild-${alias}-1`) {
              rebuildEntered.resolve();
              await releaseRebuild.wait;
            }
          },
        },
      );
      const inlineProjection = createOrderProjection(projectionName, tableName);

      const skipStore = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: consumerOneUrl,
        schema: { autoMigration: 'None' },
        projections: {
          register: projections.inline([inlineProjection]),
          onInlineProjectionRefused: 'skip',
        },
      });
      const failStore = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: consumerTwoUrl,
        schema: { autoMigration: 'None' },
        projections: {
          register: projections.inline([inlineProjection]),
          onInlineProjectionRefused: 'fail',
        },
      });
      const rebuildConsumer = rebuildPostgreSQLProjections<OrderPlaced>({
        connectionString: consumerTwoUrl,
        projection: rebuildProjection,
      });

      try {
        await eventStore.appendToStream<OrderPlaced>(streamId, [
          orderPlaced(`rebuild-${alias}-1`),
        ]);

        const rebuildRun = rebuildConsumer.start();
        await rebuildEntered.wait;

        await skipStore.appendToStream<OrderPlaced>(streamId, [
          orderPlaced(`rebuild-${alias}-skip`),
        ]);
        await assertRejects(
          failStore.appendToStream<OrderPlaced>(streamId, [
            orderPlaced(`rebuild-${alias}-fail`),
          ]),
          (error: Error) => isInlineProjectionNotActiveError(error),
        );

        releaseRebuild.resolve();
        await rebuildRun;

        await failStore.appendToStream<OrderPlaced>(streamId, [
          orderPlaced(`rebuild-${alias}-after`),
        ]);

        const { status } = await single<{ status: string }>(
          storePool.execute.query(
            SQL`SELECT status FROM emt_projections WHERE name = ${projectionName}`,
          ),
        );
        const rows = await storePool.execute.query<{ order_id: string }>(
          SQL`SELECT order_id FROM ${SQL.identifier(tableName)} WHERE order_id LIKE ${`rebuild-${alias}-%`} ORDER BY order_id`,
        );

        assertEqual(status, 'active');
        assertDeepEqual(
          rows.rows.map((row) => row.order_id),
          [`rebuild-${alias}-1`, `rebuild-${alias}-after`],
        );
        assertEqual(await countAdvisoryLocks(directPool), 0);
      } finally {
        releaseRebuild.resolve();
        await rebuildConsumer.close();
        await skipStore.close();
        await failStore.close();
      }
    });

    void it('rejects checkpoint reset when expectedCheckpoint does not match', async () => {
      const processorId = `pooler-reset-occ-${alias}`;
      const streamId = `orders-${processorId}`;
      const appendResult = await eventStore.appendToStream<OrderPlaced>(
        streamId,
        [orderPlaced(`${processorId}-1`)],
      );

      const consumer = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: consumerOneUrl,
        pulling: { pullingFrequencyInMs: 20 },
      });

      try {
        consumer.reactor({ processorId, eachMessage: () => undefined });
        const run = consumer.start();
        await consumer.whenStarted();
        await consumer.whenProcessed(appendResult.lastEventGlobalPosition);
        await consumer.stop();
        await run;
      } finally {
        await consumer.close();
      }

      const staleReset = await resetProcessorCheckpoint(storePool, {
        processorId,
        toPosition: 'BEGINNING',
        expectedCheckpoint:
          '00000000000000000000:0000000000000000000' as ProcessorCheckpoint,
      });

      assertFalse(staleReset.success);
      assertEqual(staleReset.reason, 'MISMATCH');
    });

    void it('rolls back an in-flight batch on live checkpoint reset and replays from the reset position', async () => {
      const processorId = `pooler-reset-live-${alias}`;
      const streamId = `orders-${processorId}`;

      const firstAppend = await eventStore.appendToStream<OrderPlaced>(
        streamId,
        [
          orderPlaced(`${processorId}-1`, 1),
          orderPlaced(`${processorId}-2`, 2),
        ],
      );
      const firstStream = await eventStore.readStream<OrderPlaced>(streamId);
      const checkpointAfterFirst = firstStream.events[0]!.metadata.checkpoint!;

      const pausedOnThird = asyncAwaiter<void>();
      const resumeThird = asyncAwaiter<void>();
      let thirdEventAttempts = 0;

      const consumer = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: consumerOneUrl,
        pulling: { pullingFrequencyInMs: 20, batchSize: 10 },
      });
      const replayConsumer = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: consumerTwoUrl,
        pulling: { pullingFrequencyInMs: 20 },
      });

      try {
        const processor = consumer.reactor({
          processorId,
          retry: { retries: 3, minTimeout: 5 },
          eachMessage: async (event, { execute }) => {
            if (event.metadata.streamName !== streamId) return;
            if (event.data.seq === 3) thirdEventAttempts++;
            await recordProjectedOrder(
              execute,
              processorId,
              event.data.orderId,
              'run-1',
            );
            if (event.data.seq === 3) {
              pausedOnThird.resolve();
              await resumeThird.wait;
            }
          },
        });

        const run = consumer.start();
        await consumer.whenStarted();
        await consumer.whenProcessed(firstAppend.lastEventGlobalPosition);

        const secondAppend = await eventStore.appendToStream<OrderPlaced>(
          streamId,
          [orderPlaced(`${processorId}-3`, 3)],
        );
        await pausedOnThird.wait;

        const resetResult = await resetProcessorCheckpoint(storePool, {
          processorId,
          toPosition: checkpointAfterFirst,
        });
        assertTrue(resetResult.success);

        resumeThird.resolve();
        await run;

        const rowsAfterRollback = await readProjectedOrders(
          storePool,
          processorId,
        );
        const checkpointAfterRollback = await readProcessorCheckpoint(
          storePool.execute,
          { processorId, version: 1 },
        );

        assertEqual(thirdEventAttempts, 1);
        assertFalse(processor.isActive);
        assertDeepEqual(
          rowsAfterRollback.map((row) => row.order_id),
          [`${processorId}-1`, `${processorId}-2`],
        );
        assertEqual(
          checkpointAfterRollback.lastProcessedCheckpoint,
          checkpointAfterFirst,
        );

        const replayedOrderIds: string[] = [];
        replayConsumer.reactor({
          processorId,
          eachMessage: (event) => {
            if (event.metadata.streamName === streamId)
              replayedOrderIds.push(event.data.orderId);
          },
        });

        const replayRun = replayConsumer.start();
        await replayConsumer.whenStarted();
        await replayConsumer.whenProcessed(
          secondAppend.lastEventGlobalPosition,
        );
        await replayConsumer.stop();
        await replayRun;

        assertDeepEqual(replayedOrderIds, [
          `${processorId}-2`,
          `${processorId}-3`,
        ]);
      } finally {
        resumeThird.resolve();
        await consumer.close();
        await replayConsumer.close();
      }
    });

    void it('isolates event stores and processor locks across custom database schemas on pooled connections', async () => {
      const schemaA = `${alias}_schema_a`;
      const schemaB = `${alias}_schema_b`;
      const sharedProcessorId = `shared-proc-${alias}`;

      await storePool.execute.command(
        SQL`CREATE SCHEMA IF NOT EXISTS ${SQL.identifier(schemaA)}`,
      );
      await storePool.execute.command(
        SQL`CREATE SCHEMA IF NOT EXISTS ${SQL.identifier(schemaB)}`,
      );

      const storeA = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: consumerOneUrl,
        schema: {
          databaseSchemaName: schemaA,
          autoMigration: 'CreateOrUpdate',
        },
      });
      const storeB = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: consumerTwoUrl,
        schema: {
          databaseSchemaName: schemaB,
          autoMigration: 'CreateOrUpdate',
        },
      });
      const consumerA = storeA.consumer<OrderPlaced>({
        pulling: { pullingFrequencyInMs: 20 },
      });
      const consumerB = storeB.consumer<OrderPlaced>({
        pulling: { pullingFrequencyInMs: 20 },
      });

      try {
        await Promise.all([storeA.schema.migrate(), storeB.schema.migrate()]);

        const seenA: string[] = [];
        const seenB: string[] = [];

        const procA = consumerA.reactor({
          processorId: sharedProcessorId,
          lock: { acquisitionPolicy: { type: 'fail' } },
          eachMessage: (event) => {
            seenA.push(event.data.orderId);
          },
        });
        const procB = consumerB.reactor({
          processorId: sharedProcessorId,
          lock: { acquisitionPolicy: { type: 'fail' } },
          eachMessage: (event) => {
            seenB.push(event.data.orderId);
          },
        });

        const [appendA, appendB] = await Promise.all([
          storeA.appendToStream<OrderPlaced>('order-a', [
            orderPlaced('from-schema-a'),
          ]),
          storeB.appendToStream<OrderPlaced>('order-b', [
            orderPlaced('from-schema-b'),
          ]),
        ]);

        const runA = consumerA.start();
        const runB = consumerB.start();
        await Promise.all([consumerA.whenStarted(), consumerB.whenStarted()]);

        assertTrue(procA.isActive);
        assertTrue(procB.isActive);

        await Promise.all([
          consumerA.whenProcessed(appendA.lastEventGlobalPosition),
          consumerB.whenProcessed(appendB.lastEventGlobalPosition),
        ]);
        await Promise.all([consumerA.stop(), consumerB.stop()]);
        await Promise.all([runA, runB]);

        assertDeepEqual(seenA, ['from-schema-a']);
        assertDeepEqual(seenB, ['from-schema-b']);
      } finally {
        await Promise.all([
          consumerA.close(),
          consumerB.close(),
          storeA.close(),
          storeB.close(),
        ]);
      }
    });

    void it('runs a reactor and an async projector together on one consumer with independent checkpoints', async () => {
      const streamId = `orders-multi-proc-${alias}`;
      const reactorId = `multi-reactor-${alias}`;
      const projectionName = `${alias}_multi_projector`;
      const projectorTable = `${alias}_multi_projector_tbl`;
      const reactorSeen: string[] = [];

      const appendResult = await eventStore.appendToStream<OrderPlaced>(
        streamId,
        [orderPlaced(`multi-${alias}-1`), orderPlaced(`multi-${alias}-2`)],
      );

      const consumer = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: consumerOneUrl,
        pulling: { pullingFrequencyInMs: 20 },
      });

      try {
        consumer.reactor({
          processorId: reactorId,
          eachMessage: (event) => {
            if (event.metadata.streamName === streamId)
              reactorSeen.push(event.data.orderId);
          },
        });
        consumer.projector({
          projection: createOrderProjection(projectionName, projectorTable),
        });

        const run = consumer.start();
        await consumer.whenStarted();
        await consumer.whenProcessed(appendResult.lastEventGlobalPosition);
        await consumer.stop();
        await run;

        const projectedRows = await storePool.execute.query<{
          order_id: string;
        }>(
          SQL`SELECT order_id FROM ${SQL.identifier(projectorTable)} WHERE order_id LIKE ${`multi-${alias}-%`} ORDER BY order_id`,
        );
        const reactorCheckpoint = await readProcessorCheckpoint(
          storePool.execute,
          { processorId: reactorId, version: 1 },
        );
        const projectorCheckpoint = await readProcessorCheckpoint(
          storePool.execute,
          { processorId: getProjectorId({ projectionName }), version: 1 },
        );

        assertDeepEqual(reactorSeen, [`multi-${alias}-1`, `multi-${alias}-2`]);
        assertDeepEqual(
          projectedRows.rows.map((row) => row.order_id),
          [`multi-${alias}-1`, `multi-${alias}-2`],
        );
        assertTrue(reactorCheckpoint.lastProcessedCheckpoint !== null);
        assertEqual(
          projectorCheckpoint.lastProcessedCheckpoint,
          reactorCheckpoint.lastProcessedCheckpoint,
        );
      } finally {
        await consumer.close();
      }
    });
  });

  void describe('Transaction multiplexing, reconnecting clients, and backend session state', () => {
    let directPool: PgPool;
    const { alias, database, poolSize } = serverlessPooledDatabase;

    const withShortLivedPool = async <Result>(
      applicationName: string,
      handle: (pool: PgPool, connectionString: string) => Promise<Result>,
    ): Promise<Result> => {
      const connectionString = cluster.getPooledConnectionString(alias, {
        applicationName,
      });
      const pool = createPool(connectionString);

      try {
        return await handle(pool, connectionString);
      } finally {
        await pool.close();
      }
    };

    beforeAll(async () => {
      directPool = dumbo({
        driver: pgDumboDriver,
        connectionString: cluster.getDirectConnectionString(database),
      });

      await withShortLivedPool('migrator', async (pool, url) => {
        const eventStore = getPostgreSQLEventStore({
          driver: pgEventStoreDriver,
          connectionString: url,
          pool,
          schema: { autoMigration: 'CreateOrUpdate' },
        });
        await eventStore.schema.migrate();
      });
    });

    afterAll(async () => {
      await directPool?.close();
    });

    void it('multiplexes concurrent clients onto shared backends and rotates backends across transactions', async () => {
      const activePoolMode = await getPgBouncerPoolMode(
        cluster.getAdminConnectionString(),
        alias,
      );
      assertEqual(activePoolMode, 'transaction');

      const clientPools = Array.from({ length: poolSize + 2 }, (_, index) =>
        createPool(
          cluster.getPooledConnectionString(alias, {
            applicationName: `concurrent-client-${index + 1}`,
          }),
        ),
      );

      try {
        const warmupPids = await runAcrossAllPooledBackends(
          clientPools.slice(0, poolSize),
          readBackendPid,
        );
        const concurrentPids = await Promise.all(
          clientPools.map((pool) =>
            pool.withTransaction(({ execute }) => readBackendPid(execute)),
          ),
        );

        const rotatedPids = new Set<number>();
        await clientPools[0]!.withConnection(async (connection) => {
          for (let i = 0; i < 6; i++) {
            rotatedPids.add(await readBackendPid(connection.execute));
          }
        });

        assertEqual(new Set(warmupPids).size, poolSize);
        assertEqual(new Set([...warmupPids, ...concurrentPids]).size, poolSize);
        assertEqual(rotatedPids.size, poolSize);
      } finally {
        await Promise.all(clientPools.map((pool) => pool.close()));
      }
    });

    void it('processes event batches across short-lived pools that reconnect between invocations', async () => {
      const processorId = 'serverless-reconnecting-proc';
      const streamId = `orders-${processorId}`;

      const appendFromInvocation = (name: string, orderIds: string[]) =>
        withShortLivedPool(name, async (pool, url) => {
          const store = getPostgreSQLEventStore({
            driver: pgEventStoreDriver,
            connectionString: url,
            pool,
            schema: { autoMigration: 'None' },
          });
          await store.appendToStream<OrderPlaced>(
            streamId,
            orderIds.map((id) => orderPlaced(id)),
          );
        });

      const drainFromInvocation = (name: string, instanceId: string) =>
        withShortLivedPool(name, async (pool, url) => {
          const handled: string[] = [];
          const consumer = postgreSQLEventStoreConsumer<OrderPlaced>({
            driver: pgEventStoreDriver,
            connectionString: url,
            pool,
            pulling: { pullingFrequencyInMs: 10 },
            stopWhen: { noMessagesLeft: true },
          });
          consumer.reactor({
            processorId,
            processorInstanceId: instanceId,
            eachMessage: (event) => {
              if (event.metadata.streamName === streamId)
                handled.push(event.data.orderId);
            },
          });
          await consumer.start();
          return handled;
        });

      await appendFromInvocation('invocation-append-1', ['inv-1', 'inv-2']);
      const batchOneHandled = await drainFromInvocation(
        'invocation-drain-1',
        'lambda-1',
      );
      await appendFromInvocation('invocation-append-2', ['inv-3']);
      const batchTwoHandled = await drainFromInvocation(
        'invocation-drain-2',
        'lambda-2',
      );

      assertDeepEqual(batchOneHandled, ['inv-1', 'inv-2']);
      assertDeepEqual(batchTwoHandled, ['inv-3']);
      assertEqual(await countAdvisoryLocks(directPool), 0);
    });

    void it('leaves no session-pinning state on any pooled backend after runtime operations', async () => {
      const processorId = 'session-state-hygiene-proc';
      const streamId = `orders-${processorId}`;
      const tableName = 'serverless_hygiene_orders';
      const pooledUrl = cluster.getPooledConnectionString(alias, {
        applicationName: 'runtime-hygiene-client',
      });
      const pool = createPool(pooledUrl);

      try {
        const eventStore = getPostgreSQLEventStore({
          driver: pgEventStoreDriver,
          connectionString: pooledUrl,
          pool,
          schema: { autoMigration: 'CreateOrUpdate' },
          projections: projections.inline([
            createOrderProjection('serverless_hygiene_inline', tableName),
          ]),
        });
        await eventStore.schema.migrate();

        const appendResult = await eventStore.appendToStream<OrderPlaced>(
          streamId,
          [orderPlaced('hygiene-1')],
        );
        const readResult = await eventStore.readStream<OrderPlaced>(streamId);
        assertEqual(readResult.events.length, 1);

        const consumer = postgreSQLEventStoreConsumer<OrderPlaced>({
          driver: pgEventStoreDriver,
          connectionString: pooledUrl,
          pool,
          pulling: { pullingFrequencyInMs: 20 },
        });
        consumer.reactor({
          processorId,
          processorInstanceId: 'hygiene-worker',
          eachMessage: async (event, { execute }) => {
            if (event.metadata.streamName !== streamId) return;
            await execute.command(
              SQL`INSERT INTO ${SQL.identifier(tableName)} (order_id) VALUES (${`${event.data.orderId}-async`}) ON CONFLICT (order_id) DO NOTHING`,
            );
          },
        });

        try {
          const run = consumer.start();
          await consumer.whenStarted();
          await consumer.whenProcessed(appendResult.lastEventGlobalPosition);
          await consumer.stop();
          await run;
        } finally {
          await consumer.close();
        }

        const inspectedBackends = await runAcrossAllPooledBackends(
          Array.from({ length: poolSize }, () => pool),
          async (execute) => {
            const state = await single(
              execute.query<{
                pid: number;
                preparedCount: string;
                listeningCount: string;
                sessionGucCount: string;
              }>(
                SQL`
                  SELECT
                    pg_backend_pid() AS pid,
                    (SELECT COUNT(*)::text FROM pg_prepared_statements) AS "preparedCount",
                    (SELECT COUNT(*)::text FROM pg_listening_channels()) AS "listeningCount",
                    (SELECT COUNT(*)::text FROM pg_settings WHERE source = 'session' AND name <> 'application_name') AS "sessionGucCount"
                `,
              ),
            );
            return {
              pid: state.pid,
              preparedCount: Number(state.preparedCount),
              listeningCount: Number(state.listeningCount),
              sessionGucCount: Number(state.sessionGucCount),
            };
          },
        );

        const { tempTableCount } = await single(
          directPool.execute.query<{ tempTableCount: string }>(
            SQL`SELECT COUNT(*)::text AS "tempTableCount" FROM pg_class WHERE relpersistence = 't'`,
          ),
        );

        assertEqual(
          new Set(inspectedBackends.map((b) => b.pid)).size,
          poolSize,
        );
        for (const backend of inspectedBackends) {
          assertEqual(backend.preparedCount, 0);
          assertEqual(backend.listeningCount, 0);
          assertEqual(backend.sessionGucCount, 0);
        }
        assertEqual(Number(tempTableCount), 0);
        assertEqual(await countAdvisoryLocks(directPool), 0);
      } finally {
        await pool.close();
      }
    });
  });
});
