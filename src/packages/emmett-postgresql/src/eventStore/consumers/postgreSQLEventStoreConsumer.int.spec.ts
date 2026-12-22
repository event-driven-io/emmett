import {
  dumbo,
  DumboError,
  single,
  SQL,
  type Dumbo,
} from '@event-driven-io/dumbo';
import { pgDumboDriver } from '@event-driven-io/dumbo/pg';
import type { EmmettError, Event } from '@event-driven-io/emmett';
import {
  fastPolling,
  assertDeepEqual,
  assertEqual,
  assertFails,
  assertFalse,
  assertRejects,
  assertThrowsAsync,
  assertTrue,
  defaultTag,
  getProjectorId,
  MessageProcessorType,
  Scheduler,
} from '@event-driven-io/emmett';
import pg from 'pg';
import { afterAll, beforeAll, describe, it, onTestFinished } from 'vitest';
import { v4 as uuid } from 'uuid';
import {
  postgreSQLConnectionModes,
  sharedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../../testing/postgreSQLTestDatabase';
import {
  getPostgreSQLEventStore,
  type PostgresEventStore,
} from '../postgreSQLEventStore';
import { postgreSQLRawSQLProjection } from '../projections';
import { readProcessorCheckpoint } from '../schema/readProcessorCheckpoint';
import { postgreSQLEventStoreConsumer } from './postgreSQLEventStoreConsumer';
import { DefaultConsumerReadRetryOptions } from '@event-driven-io/emmett';
import type { PostgreSQLProcessor } from './postgreSQLProcessor';
import { pgEventStoreDriver } from '../../pg';

const withDeadline = { timeout: 30000 };

type OrderPlaced = Event<'OrderPlaced', { orderId: string }>;

void describe('PostgreSQL event store consumer', () => {
  let database: PostgreSQLTestDatabase;
  let connectionString: string;
  let eventStore: PostgresEventStore;
  const dummyProcessor: PostgreSQLProcessor = {
    type: MessageProcessorType.REACTOR,
    id: uuid(),
    instanceId: uuid(),
    init: () => Promise.resolve(),
    start: () => Promise.resolve('BEGINNING'),
    stop: () => Promise.resolve(),
    [Symbol.asyncDispose]: () => Promise.resolve(),
    close: () => Promise.resolve(),
    handle: () => Promise.resolve(),
    whenProcessed: () => Promise.resolve(),
    isActive: false,
    lastHandledCheckpoint: null,
  };

  beforeAll(async () => {
    database = await sharedPostgreSQLDatabase();
    connectionString = database.connectionString;
    eventStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: connectionString,
    });
    await eventStore.schema.migrate();
  });

  afterAll(async () => {
    await eventStore?.close();
    await database?.close();
  });

  void it(
    'creates not-started consumer for the specified connection string',
    withDeadline,
    async () => {
      await using consumer = postgreSQLEventStoreConsumer({
        pulling: fastPolling,
        connectionString,
        processors: [dummyProcessor],
      });

      assertFalse(consumer.isRunning);

      await consumer.close();
    },
  );

  void it('runs the init, stop, and close hooks it was given', async () => {
    const calls: string[] = [];
    await using consumer = postgreSQLEventStoreConsumer({
      pulling: fastPolling,
      connectionString,
      processors: [dummyProcessor],
      hooks: {
        onInit: () => {
          calls.push('init');
          return Promise.resolve();
        },
        onStop: () => {
          calls.push('stop');
          return Promise.resolve();
        },
        onClose: () => {
          calls.push('close');
          return Promise.resolve();
        },
      },
    });

    void consumer.start();
    await consumer.whenStarted();
    await consumer.stop();
    await consumer.close();

    assertDeepEqual(['init', 'stop', 'close'], calls);
  });

  void it('runs the init, stop, and close hooks given to a consumer created by the event store', async () => {
    const calls: string[] = [];
    const consumer = eventStore.consumer({
      pulling: fastPolling,
      processors: [dummyProcessor],
      hooks: {
        onInit: () => {
          calls.push('init');
          return Promise.resolve();
        },
        onStop: () => {
          calls.push('stop');
          return Promise.resolve();
        },
        onClose: () => {
          calls.push('close');
          return Promise.resolve();
        },
      },
    });

    void consumer.start();
    await consumer.whenStarted();
    await consumer.stop();
    await consumer.close();

    assertDeepEqual(['init', 'stop', 'close'], calls);
  });

  void it(
    'releases the processor lock before the store ends its pool when consumer.stop() and store.close() run together',
    withDeadline,
    async () => {
      // Given
      const ownConnectionString = `${connectionString}?application_name=${uuid()}`;
      const processorId = `p0-${uuid()}`;
      const streamName = `order-${uuid()}`;
      const firstHandled: string[] = [];
      const secondHandled: string[] = [];

      const store1 = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: ownConnectionString,
      });
      onTestFinished(() => store1.close());
      const consumer1 = store1.consumer<OrderPlaced>({ pulling: fastPolling });
      consumer1.projector<OrderPlaced>({
        processorId,
        projection: {
          name: processorId,
          canHandle: ['OrderPlaced'],
          handle: (events) => {
            for (const event of events) {
              if (event.metadata.streamName === streamName)
                firstHandled.push(event.data.orderId);
            }
          },
        },
      });

      const run1 = consumer1.start();
      await consumer1.whenStarted();

      const firstAppend = await store1.appendToStream<OrderPlaced>(streamName, [
        { type: 'OrderPlaced', data: { orderId: 'order-1' } },
      ]);
      await consumer1.whenProcessed(firstAppend.lastEventGlobalPosition);

      // When
      await Promise.all([consumer1.stop(), store1.close()]);
      await run1;

      // Then
      const inspectPool = dumbo({
        driver: pgDumboDriver,
        connectionString,
      });
      onTestFinished(() => inspectPool.close());
      const { status } = await single(
        inspectPool.execute.query<{ status: string }>(
          SQL`SELECT status FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${defaultTag} AND version = 1`,
        ),
      );
      assertEqual('stopped', status);
      assertDeepEqual(['order-1'], firstHandled);

      await using store2 = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: `${connectionString}?application_name=${uuid()}`,
      });
      const consumer2 = store2.consumer<OrderPlaced>({ pulling: fastPolling });
      consumer2.projector<OrderPlaced>({
        processorId,
        lock: { acquisitionPolicy: { type: 'fail' } },
        projection: {
          name: processorId,
          canHandle: ['OrderPlaced'],
          handle: (events) => {
            for (const event of events) {
              if (event.metadata.streamName === streamName)
                secondHandled.push(event.data.orderId);
            }
          },
        },
      });

      void consumer2.start();
      await consumer2.whenStarted();

      const secondAppend = await store2.appendToStream<OrderPlaced>(
        streamName,
        [{ type: 'OrderPlaced', data: { orderId: 'order-2' } }],
      );
      await consumer2.whenProcessed(secondAppend.lastEventGlobalPosition);

      assertDeepEqual(['order-2'], secondHandled);
    },
  );

  void it.each([
    { label: 'after a run', shouldStart: true },
    { label: 'without a run', shouldStart: false },
  ])(
    'runs a processor onClose query on the shared pool before the consumer closes its own pool ($label)',
    withDeadline,
    async ({ shouldStart }) => {
      // Given
      const results: number[] = [];
      await using consumer = postgreSQLEventStoreConsumer<OrderPlaced>({
        pulling: fastPolling,
        connectionString: `${connectionString}?application_name=${uuid()}`,
      });
      consumer.reactor({
        processorId: `close-hook-query-${uuid()}`,
        eachMessage: () => {},
        hooks: {
          onClose: async ({ execute }) => {
            const { one } = await single(
              execute.query<{ one: number }>(SQL`SELECT 1 AS one`),
            );
            results.push(one);
          },
        },
      });

      if (shouldStart) {
        void consumer.start();
        await consumer.whenStarted();
      }

      // When
      await consumer.close();

      // Then
      assertDeepEqual([1], results);
    },
  );

  void it(
    'keeps a 1-connection pool usable while a consumer start waits for a lock',
    withDeadline,
    async () => {
      // Given
      const processorId = `p0-wait-${uuid()}`;
      await using owner = postgreSQLEventStoreConsumer<OrderPlaced>({
        pulling: fastPolling,
        connectionString: `${connectionString}?application_name=${uuid()}`,
      });
      owner.reactor({ processorId, eachMessage: () => {} });
      void owner.start();
      await owner.whenStarted();

      const nativePool = new pg.Pool({ connectionString, max: 1 });
      const singleConnectionPool = dumbo({
        driver: pgDumboDriver,
        connectionString,
        pool: nativePool,
      });
      onTestFinished(async () => {
        await singleConnectionPool.close();
        await nativePool.end();
      });

      const scheduler = Scheduler.fixed();
      await using waitingConsumer = postgreSQLEventStoreConsumer<OrderPlaced>({
        pulling: fastPolling,
        driver: pgEventStoreDriver,
        pool: singleConnectionPool,
      });
      waitingConsumer.reactor({
        processorId,
        scheduler,
        eachMessage: () => {},
      });

      // When
      const waitingStart = waitingConsumer.start();
      await scheduler.whenPending();

      const { one } = await single(
        singleConnectionPool.execute.query<{ one: number }>(
          SQL`SELECT 1 AS one`,
        ),
      );

      // Then
      assertEqual('starting', waitingConsumer.status);
      assertEqual(1, one);

      await waitingConsumer.stop();
      await waitingStart;
    },
  );

  void it(
    'closes the pool it created when hooks.onClose throws and rejects close with the hook error',
    withDeadline,
    async () => {
      // Given
      const hookError = new Error('consumer onClose failed');
      let ownedPool: Dumbo | undefined;
      const consumer = postgreSQLEventStoreConsumer<OrderPlaced>({
        pulling: fastPolling,
        connectionString: `${connectionString}?application_name=${uuid()}`,
        hooks: {
          onClose: () => Promise.reject(hookError),
        },
      });
      onTestFinished(() =>
        consumer.close().catch((error: unknown) => {
          if (error !== hookError) throw error;
        }),
      );
      consumer.reactor({
        processorId: `close-hook-err-${uuid()}`,
        eachMessage: () => {},
        hooks: {
          onInit: ({ session }) => {
            ownedPool = session.pool;
            return Promise.resolve();
          },
        },
      });
      await consumer.init();

      // When
      await assertRejects(consumer.close(), (error) => error === hookError);

      // Then
      assertTrue(ownedPool !== undefined);
      await assertThrowsAsync(() =>
        ownedPool!.execute.query(SQL`SELECT 1 AS one`),
      );
    },
  );

  void it(
    'creates not-started consumer if connection string targets not existing PostgreSQL database',
    withDeadline,
    async () => {
      const connectionStringToNotExistingDB =
        'postgresql://postgres:postgres@not-existing-database:5432/postgres';
      await using consumer = postgreSQLEventStoreConsumer({
        pulling: fastPolling,
        connectionString: connectionStringToNotExistingDB,
        processors: [dummyProcessor],
      });

      assertFalse(consumer.isRunning);

      await consumer.close();
    },
  );

  void describe('created consumer', withDeadline, () => {
    void it('subscribes to existing event store', async () => {
      await using consumer = postgreSQLEventStoreConsumer({
        pulling: fastPolling,
        connectionString,
        processors: [dummyProcessor],
      });

      consumer.start().catch(() => assertFails());

      assertTrue(consumer.isRunning);
      await consumer.whenStarted();
      assertTrue(consumer.isRunning);
    });

    void it(
      'fails to start if connection string targets not existing PostgreSQL database',
      withDeadline,
      async () => {
        const connectionStringToNotExistingDB =
          'postgresql://postgres:postgres@not-existing-database:5432/postgres';
        await using consumerToNotExistingServer = postgreSQLEventStoreConsumer({
          pulling: fastPolling,
          connectionString: connectionStringToNotExistingDB,
          processors: [dummyProcessor],
          resilience: {
            retryOptions: {
              ...DefaultConsumerReadRetryOptions,
              forever: false,
              retries: 2,
              minTimeout: 0,
            },
          },
        });
        await assertThrowsAsync(
          () => consumerToNotExistingServer.start(),
          (error) => {
            // TODO: Wrap it with Emmett error internally
            return (
              DumboError.isInstanceOf(error) &&
              error.innerError instanceof Error &&
              'code' in error.innerError &&
              (error.innerError.code === 'EAI_AGAIN' ||
                error.innerError.code === 'ENOTFOUND')
            );
          },
        );
      },
    );

    void it(
      'fails to start if there are no processors',
      withDeadline,
      async () => {
        await using consumerToNotExistingServer = postgreSQLEventStoreConsumer({
          pulling: fastPolling,
          connectionString,
          processors: [],
        });
        await assertThrowsAsync<EmmettError>(
          () => consumerToNotExistingServer.start(),
          (error) => {
            return (
              error.message ===
              'Cannot start consumer without at least a single processor'
            );
          },
        );

        await consumerToNotExistingServer.close();
      },
    );

    void it(
      'started resolves after successful start',
      withDeadline,
      async () => {
        await using startedConsumer = postgreSQLEventStoreConsumer({
          pulling: fastPolling,
          connectionString,
          processors: [dummyProcessor],
        });

        void startedConsumer.start();
        await startedConsumer.whenStarted();
        assertTrue(startedConsumer.isRunning);
      },
    );

    void it(
      'started rejects if there are no processors',
      withDeadline,
      async () => {
        await using consumerWithoutProcessors = postgreSQLEventStoreConsumer({
          pulling: fastPolling,
          connectionString,
          processors: [],
        });

        try {
          consumerWithoutProcessors.start().catch(() => {});
        } catch {
          // start() may throw synchronously on validation failure
        }
        await assertThrowsAsync<EmmettError>(
          () => consumerWithoutProcessors.whenStarted(),
          (error) =>
            error.message ===
            'Cannot start consumer without at least a single processor',
        );
      },
    );

    void it(
      `stopping not started consumer doesn't fail`,
      withDeadline,
      async () => {
        await using consumer = postgreSQLEventStoreConsumer({
          pulling: fastPolling,
          connectionString,
          processors: [dummyProcessor],
        });

        await consumer.stop();

        assertFalse(consumer.isRunning);
      },
    );

    void it(
      `stopping not started consumer is idempotent`,
      withDeadline,
      async () => {
        await using consumer = postgreSQLEventStoreConsumer({
          pulling: fastPolling,
          connectionString,
          processors: [dummyProcessor],
        });

        await consumer.stop();
        await consumer.stop();

        assertFalse(consumer.isRunning);
      },
    );
  });

  void it(
    'retries a failed read as its resilience says, then stops with the error',
    withDeadline,
    async () => {
      const retried: unknown[] = [];
      await using consumer = postgreSQLEventStoreConsumer({
        pulling: fastPolling,
        connectionString,
        schema: {
          autoMigration: 'None',
          databaseSchemaName: `missing_${uuid().replaceAll('-', '')}`,
        },
        processors: [{ ...dummyProcessor, id: uuid(), isActive: true }],
        resilience: {
          retryOptions: {
            retries: 2,
            minTimeout: 0,
            onRetry: (error) => retried.push(error),
          },
        },
      });

      await assertThrowsAsync(() => consumer.start());

      assertEqual(2, retried.length);
    },
  );

  void it(
    'stops at once on a read that cannot succeed',
    withDeadline,
    async () => {
      await using consumer = postgreSQLEventStoreConsumer({
        pulling: fastPolling,
        connectionString,
        schema: {
          autoMigration: 'None',
          databaseSchemaName: `missing_${uuid().replaceAll('-', '')}`,
        },
        processors: [{ ...dummyProcessor, id: uuid(), isActive: true }],
      });

      await assertThrowsAsync(() => consumer.start());
    },
  );

  void it(
    'retries a read while the database is unreachable',
    withDeadline,
    async () => {
      const retried: unknown[] = [];
      await using consumer = postgreSQLEventStoreConsumer({
        pulling: fastPolling,
        connectionString: 'postgresql://postgres:postgres@127.0.0.1:1/postgres',
        schema: { autoMigration: 'None' },
        processors: [{ ...dummyProcessor, id: uuid(), isActive: true }],
        resilience: {
          retryOptions: {
            ...DefaultConsumerReadRetryOptions,
            forever: false,
            retries: 2,
            minTimeout: 0,
            onRetry: (error) => retried.push(error),
          },
        },
      });

      await assertThrowsAsync(() => consumer.start());

      assertEqual(2, retried.length);
    },
  );

  void describe('started consumer', () => {
    void it('stops started consumer', async () => {
      await using consumer = postgreSQLEventStoreConsumer({
        pulling: fastPolling,
        connectionString,
        processors: [dummyProcessor],
      });
      void consumer.start();

      await consumer.stop();

      assertFalse(consumer.isRunning);
    });
  });
});

void describe.each(postgreSQLConnectionModes)(
  'PostgreSQL event store consumer with many processors (%s)',
  (mode) => {
    let database: PostgreSQLTestDatabase;
    let eventStore: PostgresEventStore;

    beforeAll(async () => {
      database = await sharedPostgreSQLDatabase(mode);
      eventStore = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: database.connectionString,
      });
      await eventStore.schema.migrate();
    });

    afterAll(async () => {
      await eventStore?.close();
      await database?.close();
    });

    void it(
      'runs a reactor and an async projector together, each storing its own checkpoint',
      withDeadline,
      async () => {
        // Given
        const streamName = `order-${uuid()}`;
        const reactorId = `reactor-${uuid()}`;
        const projectionName = `projector-${uuid()}`;
        const tableName = `orders_${uuid().replaceAll('-', '_')}`;
        const reacted: string[] = [];

        await using consumer = postgreSQLEventStoreConsumer<OrderPlaced>({
          driver: pgEventStoreDriver,
          connectionString: database.connectionString,
          pulling: { pullingFrequencyInMs: 20 },
        });

        consumer.reactor<OrderPlaced>({
          processorId: reactorId,
          eachMessage: (event) => {
            reacted.push(event.data.orderId);
          },
        });
        consumer.projector<OrderPlaced>({
          projection: postgreSQLRawSQLProjection<OrderPlaced>({
            name: projectionName,
            canHandle: ['OrderPlaced'],
            init: () =>
              SQL`CREATE TABLE IF NOT EXISTS ${SQL.identifier(tableName)} (order_id TEXT PRIMARY KEY)`,
            evolve: (event) =>
              SQL`INSERT INTO ${SQL.identifier(tableName)} (order_id) VALUES (${event.data.orderId})`,
          }),
        });

        // When
        const { lastEventGlobalPosition } =
          await eventStore.appendToStream<OrderPlaced>(streamName, [
            { type: 'OrderPlaced', data: { orderId: 'order-1' } },
            { type: 'OrderPlaced', data: { orderId: 'order-2' } },
          ]);

        void consumer.start();
        await consumer.whenProcessed(lastEventGlobalPosition);

        // Then
        const pool = dumbo({
          driver: pgDumboDriver,
          connectionString: database.connectionString,
        });
        onTestFinished(() => pool.close());

        const projected = await pool.execute.query<{ order_id: string }>(
          SQL`SELECT order_id FROM ${SQL.identifier(tableName)} ORDER BY order_id`,
        );
        const reactorCheckpoint = await readProcessorCheckpoint(pool.execute, {
          processorId: reactorId,
        });
        const projectorCheckpoint = await readProcessorCheckpoint(
          pool.execute,
          { processorId: getProjectorId({ projectionName }) },
        );

        assertDeepEqual(['order-1', 'order-2'], reacted);
        assertDeepEqual(
          ['order-1', 'order-2'],
          projected.rows.map((row) => row.order_id),
        );
        assertEqual(
          lastEventGlobalPosition,
          reactorCheckpoint.lastProcessedCheckpoint,
        );
        assertEqual(
          lastEventGlobalPosition,
          projectorCheckpoint.lastProcessedCheckpoint,
        );
      },
    );
  },
);
