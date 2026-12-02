import { dumbo, type Dumbo } from '@event-driven-io/dumbo';
import { pgDumboDriver } from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertFalse,
  assertTrue,
  type Event,
} from '@event-driven-io/emmett';
import { v4 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { pgEventStoreDriver } from '../../pg';
import {
  isolatedPostgreSQLDatabase,
  sharedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../../testing/postgreSQLTestDatabase';
import {
  getPostgreSQLEventStore,
  type PostgresEventStore,
} from '../postgreSQLEventStore';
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
    'appends through its own message store when the processor has connection options of another database',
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
});
