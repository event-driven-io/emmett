import {
  dumbo,
  single,
  SQL,
  type Dumbo,
  type SQLExecutor,
} from '@event-driven-io/dumbo';
import { pgDumboDriver } from '@event-driven-io/dumbo/pg';
import {
  fastPolling,
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertRejects,
  assertThrowsAsync,
  assertTrue,
  projections,
  type Event,
} from '@event-driven-io/emmett';
import { v4 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, it, onTestFinished } from 'vitest';
import { pgEventStoreDriver } from '../../pg';
import {
  countAdvisoryLocks,
  isolatedPostgreSQLDatabase,
  sharedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../../testing/postgreSQLTestDatabase';
import { inspectEveryPooledBackend } from '../../testing/inspectEveryPooledBackend';
import {
  getPostgreSQLEventStore,
  type PostgresEventStore,
} from '../postgreSQLEventStore';
import { postgreSQLRawSQLProjection } from '../projections';
import {
  postgreSQLEventStoreConsumer,
  type PostgreSQLEventStoreConsumer,
} from './postgreSQLEventStoreConsumer';
import type { PostgreSQLProcessorConnectionOptions } from './postgreSQLProcessor';

const withDeadline = { timeout: 60000 };

type GuestCheckedIn = Event<'GuestCheckedIn', { guestId: string }>;
type GuestCheckedOut = Event<'GuestCheckedOut', { guestId: string }>;

void describe('PostgreSQL processor pool', () => {
  let consumerDatabase: PostgreSQLTestDatabase;
  let otherDatabase: PostgreSQLTestDatabase;
  let eventStore: PostgresEventStore;
  let otherEventStore: PostgresEventStore;

  beforeAll(async () => {
    consumerDatabase = await isolatedPostgreSQLDatabase();
    otherDatabase = await sharedPostgreSQLDatabase();

    eventStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: consumerDatabase.connectionString,
    });
    await eventStore.schema.migrate();

    otherEventStore = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: otherDatabase.connectionString,
    });
    await otherEventStore.schema.migrate();
  });

  afterAll(async () => {
    await eventStore?.close();
    await otherEventStore?.close();
    await consumerDatabase?.close();
    await otherDatabase?.close();
  });

  const poolSeenBy = async (
    processorConnectionString?: string,
  ): Promise<{ consumerPool: Dumbo; seenPool: Dumbo | undefined }> => {
    const consumerPool = dumbo({
      driver: pgDumboDriver,
      connectionString: consumerDatabase.connectionString,
      transactionOptions: { allowNestedTransactions: true },
    });
    onTestFinished(() => consumerPool.close());

    let seenPool: Dumbo | undefined;

    await using consumer = postgreSQLEventStoreConsumer<GuestCheckedIn>({
      pulling: fastPolling,
      driver: pgEventStoreDriver,
      pool: consumerPool,
      stopWhen: { noMessagesLeft: true },
    });

    consumer.reactor<GuestCheckedIn>({
      processorId: uuid(),
      startFrom: 'BEGINNING',
      canHandle: ['GuestCheckedIn'],
      connectionOptions: processorConnectionString
        ? { connectionString: processorConnectionString }
        : undefined,
      eachMessage: (_message, context) => {
        seenPool = context.session.pool;
      },
    });

    await eventStore.appendToStream(`guestStay-${uuid()}`, [
      { type: 'GuestCheckedIn', data: { guestId: uuid() } },
    ]);

    await consumer.start();

    return { consumerPool, seenPool };
  };

  void it(
    'uses the consumer pool when the processor has no connection options',
    withDeadline,
    async () => {
      const { consumerPool, seenPool } = await poolSeenBy();

      assertTrue(seenPool === consumerPool);
    },
  );

  void it(
    'opens its own pool when the processor has connection options',
    withDeadline,
    async () => {
      const { consumerPool, seenPool } = await poolSeenBy(
        otherDatabase.connectionString,
      );

      assertTrue(seenPool !== undefined);
      assertFalse(seenPool === consumerPool);
    },
  );

  void it(
    'keeps a processor own pool open across stop and closes it on close',
    withDeadline,
    async () => {
      // Given
      const processorConnectionString = `${otherDatabase.connectionString}?application_name=${uuid()}`;
      const streamName = `guestStay-${uuid()}`;
      const handled: string[] = [];
      let processorPool: Dumbo | undefined;
      let onCloseQueryResult: number | undefined;

      await using consumer = postgreSQLEventStoreConsumer<GuestCheckedIn>({
        pulling: fastPolling,
        driver: pgEventStoreDriver,
        connectionString: consumerDatabase.connectionString,
      });
      consumer.reactor<GuestCheckedIn>({
        processorId: `own-pool-${uuid()}`,
        startFrom: 'BEGINNING',
        canHandle: ['GuestCheckedIn'],
        connectionOptions: { connectionString: processorConnectionString },
        eachMessage: (message, context) => {
          if (message.metadata.streamName !== streamName) return;
          processorPool = context.session.pool;
          handled.push(message.data.guestId);
        },
        hooks: {
          onClose: async ({ execute }) => {
            const { one } = await single(
              execute.query<{ one: number }>(SQL`SELECT 1 AS one`),
            );
            onCloseQueryResult = one;
          },
        },
      });

      // When
      const firstAppend = await eventStore.appendToStream<GuestCheckedIn>(
        streamName,
        [{ type: 'GuestCheckedIn', data: { guestId: 'guest-1' } }],
      );
      void consumer.start();
      await consumer.whenProcessed(firstAppend.lastEventGlobalPosition);
      await consumer.stop();

      const secondAppend = await eventStore.appendToStream<GuestCheckedIn>(
        streamName,
        [{ type: 'GuestCheckedIn', data: { guestId: 'guest-2' } }],
      );
      void consumer.start();
      await consumer.whenProcessed(secondAppend.lastEventGlobalPosition);
      await consumer.close();

      // Then
      assertDeepEqual(['guest-1', 'guest-2'], handled);
      assertEqual(1, onCloseQueryResult);
      assertTrue(processorPool !== undefined);
      await assertThrowsAsync(() =>
        processorPool!.execute.query(SQL`SELECT 1 AS one`),
      );
    },
  );

  void it(
    'closes the processor own pool even when processor hooks.onClose throws and rejects with the hook error',
    withDeadline,
    async () => {
      // Given
      const processorConnectionString = `${otherDatabase.connectionString}?application_name=${uuid()}`;
      const hookError = new Error('processor onClose failed');
      let processorPool: Dumbo | undefined;

      const consumer = postgreSQLEventStoreConsumer<GuestCheckedIn>({
        pulling: fastPolling,
        driver: pgEventStoreDriver,
        connectionString: consumerDatabase.connectionString,
      });
      onTestFinished(() =>
        consumer.close().catch((error: unknown) => {
          if (error !== hookError) throw error;
        }),
      );
      consumer.reactor<GuestCheckedIn>({
        processorId: `own-pool-err-${uuid()}`,
        startFrom: 'BEGINNING',
        canHandle: ['GuestCheckedIn'],
        connectionOptions: { connectionString: processorConnectionString },
        eachMessage: () => {},
        hooks: {
          onInit: ({ session }) => {
            processorPool = session.pool;
            return Promise.resolve();
          },
          onClose: () => Promise.reject(hookError),
        },
      });
      await consumer.init();

      // When
      await assertRejects(consumer.close(), (error) => error === hookError);

      // Then
      assertTrue(processorPool !== undefined);
      await assertThrowsAsync(() =>
        processorPool!.execute.query(SQL`SELECT 1 AS one`),
      );
    },
  );
  const appendedThroughMessageStore = async (options: {
    consumer: (
      messageStore: PostgresEventStore,
    ) => PostgreSQLEventStoreConsumer<GuestCheckedIn>;
    processorConnection: PostgreSQLProcessorConnectionOptions;
  }) => {
    const guestId = uuid();
    const streamName = `guestStay-${guestId}`;
    const orderStreamName = `order-${uuid()}`;
    const committedInConsumerStore: string[] = [];
    let seenPool: Dumbo | undefined;
    await using store = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: consumerDatabase.connectionString,
      hooks: {
        onBeforeCommit: (messages) => {
          committedInConsumerStore.push(
            ...messages.map((message) => message.metadata.streamName),
          );
        },
      },
    });

    await eventStore.appendToStream<GuestCheckedIn>(streamName, [
      { type: 'GuestCheckedIn', data: { guestId } },
    ]);

    await using consumer = options.consumer(store);
    consumer.reactor<GuestCheckedIn>({
      processorId: uuid(),
      startFrom: 'BEGINNING',
      canHandle: ['GuestCheckedIn'],
      connectionOptions: options.processorConnection,
      eachMessage: async (message, context) => {
        if (message.metadata.streamName !== streamName) return;

        seenPool = context.session.pool;
        await context.session.messageStore.appendToStream<GuestCheckedOut>(
          orderStreamName,
          [{ type: 'GuestCheckedOut', data: message.data }],
        );
      },
    });

    await consumer.start();

    return { guestId, orderStreamName, committedInConsumerStore, seenPool };
  };

  void it(
    'appends through its own message store when the processor has connection options of another server',
    withDeadline,
    async () => {
      const { guestId, orderStreamName, committedInConsumerStore } =
        await appendedThroughMessageStore({
          consumer: (store) =>
            store.consumer<GuestCheckedIn>({
              pulling: fastPolling,
              stopWhen: { noMessagesLeft: true },
            }),
          processorConnection: {
            connectionString: otherDatabase.connectionString,
          },
        });

      const { events } =
        await otherEventStore.readStream<GuestCheckedOut>(orderStreamName);
      assertDeepEqual(
        [{ type: 'GuestCheckedOut', data: { guestId } }],
        events.map(({ type, data }) => ({ type, data })),
      );
      assertDeepEqual([], committedInConsumerStore);
    },
  );

  void it(
    'uses the consumer pool and appends through the consumer message store when the processor has the consumer pool',
    withDeadline,
    async () => {
      const consumerPool = dumbo({
        driver: pgDumboDriver,
        connectionString: consumerDatabase.connectionString,
        transactionOptions: { allowNestedTransactions: true },
      });

      onTestFinished(() => consumerPool.close());

      const { orderStreamName, committedInConsumerStore, seenPool } =
        await appendedThroughMessageStore({
          consumer: (messageStore) =>
            postgreSQLEventStoreConsumer<GuestCheckedIn>({
              pulling: fastPolling,
              driver: pgEventStoreDriver,
              pool: consumerPool,
              messageStore,
              stopWhen: { noMessagesLeft: true },
            }),
          processorConnection: { dumbo: consumerPool },
        });

      assertTrue(seenPool === consumerPool);
      assertDeepEqual([orderStreamName], committedInConsumerStore);
    },
  );

  void it(
    'appends through the consumer message store when the processor has the connection string of the consumer',
    withDeadline,
    async () => {
      const { orderStreamName, committedInConsumerStore } =
        await appendedThroughMessageStore({
          consumer: (messageStore) =>
            postgreSQLEventStoreConsumer<GuestCheckedIn>({
              pulling: fastPolling,
              driver: pgEventStoreDriver,
              connectionString: consumerDatabase.connectionString,
              messageStore,
              stopWhen: { noMessagesLeft: true },
            }),
          processorConnection: {
            connectionString: consumerDatabase.connectionString,
          },
        });

      assertDeepEqual([orderStreamName], committedInConsumerStore);
    },
  );

  void describe('behind PgBouncer transaction pooling', () => {
    let pooledDatabase: PostgreSQLTestDatabase;

    beforeAll(async () => {
      pooledDatabase = await sharedPostgreSQLDatabase('pgbouncer:transaction');
      await using store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: pooledDatabase.connectionString,
        schema: { autoMigration: 'CreateOrUpdate' },
      });
      await store.schema.migrate();
    });

    afterAll(async () => {
      await pooledDatabase?.close();
    });

    void it(
      'leaves no session-pinning state on any pooled backend after runtime operations',
      withDeadline,
      async () => {
        // Given
        const processorId = `hygiene-${uuid()}`;
        const streamName = `guestStay-${uuid()}`;
        const tableName = `hygiene_guests_${uuid().replaceAll('-', '_')}`;
        const poolSize = 2;

        const pooledUrl = pooledDatabase.connectionStringFor({
          applicationName: 'runtime-hygiene-client',
        });
        const pool = dumbo({
          driver: pgDumboDriver,
          connectionString: pooledUrl,
          transactionOptions: { allowNestedTransactions: true },
        });
        const directPool = dumbo({
          driver: pgDumboDriver,
          connectionString: pooledDatabase.directConnectionString,
        });
        await using consumer = postgreSQLEventStoreConsumer<GuestCheckedIn>({
          driver: pgEventStoreDriver,
          connectionString: pooledUrl,
          pool,
          pulling: { pullingFrequencyInMs: 20 },
        });
        onTestFinished(async () => {
          await pool.close();
          await directPool.close();
        });

        await using store = getPostgreSQLEventStore({
          driver: pgEventStoreDriver,
          connectionString: pooledUrl,
          pool,
          schema: { autoMigration: 'CreateOrUpdate' },
          projections: projections.inline([
            postgreSQLRawSQLProjection<GuestCheckedIn>({
              name: tableName,
              canHandle: ['GuestCheckedIn'],
              init: () =>
                SQL`CREATE TABLE IF NOT EXISTS ${SQL.identifier(tableName)} (guest_id TEXT PRIMARY KEY)`,
              evolve: (event) =>
                SQL`INSERT INTO ${SQL.identifier(tableName)} (guest_id) VALUES (${event.data.guestId}) ON CONFLICT (guest_id) DO NOTHING`,
            }),
          ]),
        });
        await store.schema.migrate();

        consumer.reactor({
          processorId,
          processorInstanceId: 'hygiene-worker',
          eachMessage: async (event, { execute }) => {
            if (event.metadata.streamName !== streamName) return;
            await execute.command(
              SQL`INSERT INTO ${SQL.identifier(tableName)} (guest_id) VALUES (${`${event.data.guestId}-async`}) ON CONFLICT (guest_id) DO NOTHING`,
            );
          },
        });

        // When
        const { lastEventGlobalPosition } =
          await store.appendToStream<GuestCheckedIn>(streamName, [
            { type: 'GuestCheckedIn', data: { guestId: 'guest-hygiene-1' } },
          ]);
        await store.readStream<GuestCheckedIn>(streamName);

        void consumer.start();
        await consumer.whenProcessed(lastEventGlobalPosition);
        await consumer.stop();

        const inspectedBackends = await inspectEveryPooledBackend(
          Array.from({ length: poolSize }, () => pool),
          inspectBackendSessionState,
        );
        const { tempTableCount } = await single(
          directPool.execute.query<{ tempTableCount: string }>(
            SQL`SELECT COUNT(*)::text AS "tempTableCount" FROM pg_class WHERE relpersistence = 't'`,
          ),
        );

        // Then
        assertEqual(
          poolSize,
          new Set(inspectedBackends.map((backend) => backend.pid)).size,
        );
        for (const backend of inspectedBackends) {
          assertEqual(0, backend.preparedCount);
          assertEqual(0, backend.listeningCount);
          assertEqual(0, backend.sessionGucCount);
        }
        assertEqual(0, Number(tempTableCount));
        assertEqual(
          0,
          await countAdvisoryLocks(pooledDatabase.directConnectionString),
        );
      },
    );
  });
});

const inspectBackendSessionState = async (execute: SQLExecutor) => {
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
};
