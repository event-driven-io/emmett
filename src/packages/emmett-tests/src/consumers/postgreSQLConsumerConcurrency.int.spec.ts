import {
  getPostgreSQLEventStore,
  postgreSQLEventStoreConsumer,
} from '@event-driven-io/emmett-postgresql';
import { pgEventStoreDriver } from '@event-driven-io/emmett-postgresql/pg';
import { afterAll, beforeAll, describe } from 'vitest';
import {
  sharedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../testing/postgreSQLTestDatabase';
import {
  testConsumerHandlesConcurrentWrites,
  testProcessorTakeoverUnderConcurrentWrites,
  type ConcurrencyConsumer,
  type ConsumerConcurrencyFactory,
} from './consumerConcurrency.features';

let database: PostgreSQLTestDatabase;
let connectionString: string;

beforeAll(async () => {
  database = await sharedPostgreSQLDatabase();
  connectionString = database.connectionString;
});

afterAll(async () => {
  await database?.close();
});

const postgreSQLConsumerFactory: ConsumerConcurrencyFactory = () => {
  const eventStore = getPostgreSQLEventStore({
    driver: pgEventStoreDriver,
    connectionString,
  });

  return Promise.resolve({
    eventStore,
    consumer: () =>
      postgreSQLEventStoreConsumer({
        connectionString,
      }) as unknown as ConcurrencyConsumer,
    waitingForLock: {
      lock: {
        acquisitionPolicy: {
          type: 'retry',
          retries: 400,
          minTimeout: 25,
          maxTimeout: 25,
        },
      },
    },
    teardown: () => eventStore.close(),
  });
};

void describe('PostgreSQL consumer', () => {
  testConsumerHandlesConcurrentWrites(postgreSQLConsumerFactory);
  testProcessorTakeoverUnderConcurrentWrites(postgreSQLConsumerFactory);
});
