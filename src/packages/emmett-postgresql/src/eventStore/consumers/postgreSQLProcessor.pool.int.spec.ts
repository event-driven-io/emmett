import {
  dumbo,
  single,
  SQL,
  type Dumbo,
  type SQLExecutor,
} from '@event-driven-io/dumbo';
import { pgDumboDriver, type PgPool } from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertTrue,
  asyncAwaiter,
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
    try {
      await eventStore?.close();
      await otherEventStore?.close();
      await consumerDatabase?.close();
      await otherDatabase?.close();
    } catch (error) {
      console.log(error);
    }
  });

  const poolSeenBy = async (
    processorConnectionString?: string,
  ): Promise<{ consumerPool: Dumbo; seenPool: Dumbo | undefined }> => {
    const consumerPool = dumbo({
      driver: pgDumboDriver,
      connectionString: consumerDatabase.connectionString,
      transactionOptions: { allowNestedTransactions: true },
    });

    let seenPool: Dumbo | undefined;

    const consumer = postgreSQLEventStoreConsumer<GuestCheckedIn>({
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

    try {
      await consumer.start();
    } finally {
      await consumer.close();
      await consumerPool.close();
    }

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
    const store = getPostgreSQLEventStore({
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

    const consumer = options.consumer(store);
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

    try {
      await consumer.start();
    } finally {
      await consumer.close();
      await store.close();
    }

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
              stopWhen: { noMessagesLeft: true },
            }),
          processorConnection: {
            connectionString: otherDatabase.connectionString,
          },
        });

      const { events } =
        await otherEventStore.readStream<GuestCheckedOut>(orderStreamName);
      assertDeepEqual(
        events.map(({ type, data }) => ({ type, data })),
        [{ type: 'GuestCheckedOut', data: { guestId } }],
      );
      assertDeepEqual(committedInConsumerStore, []);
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

      try {
        const { orderStreamName, committedInConsumerStore, seenPool } =
          await appendedThroughMessageStore({
            consumer: (messageStore) =>
              postgreSQLEventStoreConsumer<GuestCheckedIn>({
                driver: pgEventStoreDriver,
                pool: consumerPool,
                messageStore,
                stopWhen: { noMessagesLeft: true },
              }),
            processorConnection: { dumbo: consumerPool },
          });

        assertTrue(seenPool === consumerPool);
        assertDeepEqual(committedInConsumerStore, [orderStreamName]);
      } finally {
        await consumerPool.close();
      }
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
              driver: pgEventStoreDriver,
              connectionString: consumerDatabase.connectionString,
              messageStore,
              stopWhen: { noMessagesLeft: true },
            }),
          processorConnection: {
            connectionString: consumerDatabase.connectionString,
          },
        });

      assertDeepEqual(committedInConsumerStore, [orderStreamName]);
    },
  );

  void describe('behind PgBouncer transaction pooling', () => {
    let pooledDatabase: PostgreSQLTestDatabase;

    beforeAll(async () => {
      pooledDatabase = await isolatedPostgreSQLDatabase(
        'pgbouncer:transaction',
      );
      const store = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: pooledDatabase.connectionString,
        schema: { autoMigration: 'CreateOrUpdate' },
      });
      try {
        await store.schema.migrate();
      } finally {
        await store.close();
      }
    });

    afterAll(async () => {
      await pooledDatabase?.close();
    });

    void it(
      'processes event batches across short-lived pools that reconnect between invocations',
      withDeadline,
      async () => {
        // Given
        const processorId = `serverless-${uuid()}`;
        const streamName = `guestStay-${uuid()}`;

        // When
        await appendGuests(pooledDatabase, 'invocation-append-1', streamName, [
          'guest-1',
          'guest-2',
        ]);
        const batchOne = await drainGuests(
          pooledDatabase,
          'invocation-drain-1',
          processorId,
          'lambda-1',
          streamName,
        );

        await appendGuests(pooledDatabase, 'invocation-append-2', streamName, [
          'guest-3',
        ]);
        const batchTwo = await drainGuests(
          pooledDatabase,
          'invocation-drain-2',
          processorId,
          'lambda-2',
          streamName,
        );

        // Then
        assertDeepEqual(batchOne, ['guest-1', 'guest-2']);
        assertDeepEqual(batchTwo, ['guest-3']);
        assertEqual(
          await countAdvisoryLocks(pooledDatabase.directConnectionString),
          0,
        );
      },
    );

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
        const consumer = postgreSQLEventStoreConsumer<GuestCheckedIn>({
          driver: pgEventStoreDriver,
          connectionString: pooledUrl,
          pool,
          pulling: { pullingFrequencyInMs: 20 },
        });
        onTestFinished(async () => {
          await consumer.close();
          await pool.close();
          await directPool.close();
        });

        const store = getPostgreSQLEventStore({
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
        await store.appendToStream<GuestCheckedIn>(streamName, [
          { type: 'GuestCheckedIn', data: { guestId: 'guest-hygiene-1' } },
        ]);
        await store.readStream<GuestCheckedIn>(streamName);

        const run = consumer.start();
        await consumer.whenStarted();
        await consumer.whenCaughtUp();
        await consumer.stop();
        await run;

        const allEntered = asyncAwaiter<void>();
        let enteredCount = 0;
        const inspectedBackends = await Promise.all(
          Array.from({ length: poolSize }, () =>
            pool.withTransaction(async ({ execute }) => {
              const state = await inspectBackendSessionState(execute);
              enteredCount++;
              if (enteredCount === poolSize) allEntered.resolve();
              await allEntered.wait;
              return state;
            }),
          ),
        );
        const { tempTableCount } = await single(
          directPool.execute.query<{ tempTableCount: string }>(
            SQL`SELECT COUNT(*)::text AS "tempTableCount" FROM pg_class WHERE relpersistence = 't'`,
          ),
        );

        // Then
        assertEqual(
          new Set(inspectedBackends.map((backend) => backend.pid)).size,
          poolSize,
        );
        for (const backend of inspectedBackends) {
          assertEqual(backend.preparedCount, 0);
          assertEqual(backend.listeningCount, 0);
          assertEqual(backend.sessionGucCount, 0);
        }
        assertEqual(Number(tempTableCount), 0);
        assertEqual(
          await countAdvisoryLocks(pooledDatabase.directConnectionString),
          0,
        );
      },
    );
  });
});

const withShortLivedPool = async <Result>(
  database: PostgreSQLTestDatabase,
  applicationName: string,
  handle: (pool: PgPool, connectionString: string) => Promise<Result>,
): Promise<Result> => {
  const connectionString = database.connectionStringFor({ applicationName });
  const pool = dumbo({
    driver: pgDumboDriver,
    connectionString,
    transactionOptions: { allowNestedTransactions: true },
  });

  try {
    return await handle(pool, connectionString);
  } finally {
    await pool.close();
  }
};

const appendGuests = (
  database: PostgreSQLTestDatabase,
  applicationName: string,
  streamName: string,
  guestIds: string[],
) =>
  withShortLivedPool(database, applicationName, async (pool, url) => {
    const store = getPostgreSQLEventStore({
      driver: pgEventStoreDriver,
      connectionString: url,
      pool,
      schema: { autoMigration: 'None' },
    });
    await store.appendToStream<GuestCheckedIn>(
      streamName,
      guestIds.map((guestId) => ({
        type: 'GuestCheckedIn',
        data: { guestId },
      })),
    );
  });

const drainGuests = (
  database: PostgreSQLTestDatabase,
  applicationName: string,
  processorId: string,
  processorInstanceId: string,
  streamName: string,
) =>
  withShortLivedPool(database, applicationName, async (pool, url) => {
    const handled: string[] = [];
    const consumer = postgreSQLEventStoreConsumer<GuestCheckedIn>({
      driver: pgEventStoreDriver,
      connectionString: url,
      pool,
      pulling: { pullingFrequencyInMs: 10 },
      stopWhen: { noMessagesLeft: true },
    });
    consumer.reactor({
      processorId,
      processorInstanceId,
      eachMessage: (event) => {
        if (event.metadata.streamName === streamName)
          handled.push(event.data.guestId);
      },
    });
    await consumer.start();
    return handled;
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
