import { dumbo, DumboError, SQL } from '@event-driven-io/dumbo';
import { pgDumboDriver } from '@event-driven-io/dumbo/pg';
import type { EmmettError, Event } from '@event-driven-io/emmett';
import {
  assertDeepEqual,
  assertEqual,
  assertFails,
  assertFalse,
  assertThrowsAsync,
  assertTrue,
  getProjectorId,
  MessageProcessorType,
  Scheduler,
} from '@event-driven-io/emmett';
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
        connectionString,
        processors: [dummyProcessor],
      });

      assertFalse(consumer.isRunning);

      await consumer.close();
    },
  );

  void it('runs the init and close hooks it was given', async () => {
    const calls: string[] = [];
    await using consumer = postgreSQLEventStoreConsumer({
      connectionString,
      processors: [dummyProcessor],
      hooks: {
        onInit: () => {
          calls.push('init');
          return Promise.resolve();
        },
        onClose: () => {
          calls.push('close');
          return Promise.resolve();
        },
      },
    });

    await consumer.init();
    await consumer.close();

    assertDeepEqual(['init', 'close'], calls);
  });

  void it('runs the init and close hooks given to a consumer created by the event store', async () => {
    const calls: string[] = [];
    const consumer = eventStore.consumer({
      processors: [dummyProcessor],
      hooks: {
        onInit: () => {
          calls.push('init');
          return Promise.resolve();
        },
        onClose: () => {
          calls.push('close');
          return Promise.resolve();
        },
      },
    });

    await consumer.init();
    await consumer.close();

    assertDeepEqual(['init', 'close'], calls);
  });

  void it(
    'creates not-started consumer if connection string targets not existing PostgreSQL database',
    withDeadline,
    async () => {
      const connectionStringToNotExistingDB =
        'postgresql://postgres:postgres@not-existing-database:5432/postgres';
      await using consumer = postgreSQLEventStoreConsumer({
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
        scheduler: Scheduler.fixed(),
        connectionString,
        processors: [dummyProcessor],
      });

      consumer.start().catch(() => assertFails());

      assertTrue(consumer.isRunning);
    });

    void it(
      'fails to start if connection string targets not existing PostgreSQL database',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const connectionStringToNotExistingDB =
          'postgresql://postgres:postgres@not-existing-database:5432/postgres';
        await using consumerToNotExistingServer = postgreSQLEventStoreConsumer({
          scheduler,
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
          () => scheduler.advanceUntil(consumerToNotExistingServer.start()),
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
        const scheduler = Scheduler.fixed();
        await using consumerToNotExistingServer = postgreSQLEventStoreConsumer({
          scheduler,
          connectionString,
          processors: [],
        });
        await assertThrowsAsync<EmmettError>(
          () => scheduler.advanceUntil(consumerToNotExistingServer.start()),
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
          scheduler: Scheduler.fixed(),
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
          scheduler: Scheduler.fixed(),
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
      const scheduler = Scheduler.fixed();
      const retried: unknown[] = [];
      await using consumer = postgreSQLEventStoreConsumer({
        scheduler,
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

      await assertThrowsAsync(() => scheduler.advanceUntil(consumer.start()));

      assertEqual(2, retried.length);
    },
  );

  void it(
    'stops at once on a read that cannot succeed',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      await using consumer = postgreSQLEventStoreConsumer({
        scheduler,
        connectionString,
        schema: {
          autoMigration: 'None',
          databaseSchemaName: `missing_${uuid().replaceAll('-', '')}`,
        },
        processors: [{ ...dummyProcessor, id: uuid(), isActive: true }],
      });

      await assertThrowsAsync(() => scheduler.advanceUntil(consumer.start()));
    },
  );

  void it(
    'retries a read while the database is unreachable',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const retried: unknown[] = [];
      await using consumer = postgreSQLEventStoreConsumer({
        scheduler,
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

      await assertThrowsAsync(() => scheduler.advanceUntil(consumer.start()));

      assertEqual(2, retried.length);
    },
  );

  void describe('started consumer', () => {
    void it('stops started consumer', async () => {
      await using consumer = postgreSQLEventStoreConsumer({
        scheduler: Scheduler.fixed(),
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
          scheduler: Scheduler.fixed(),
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
