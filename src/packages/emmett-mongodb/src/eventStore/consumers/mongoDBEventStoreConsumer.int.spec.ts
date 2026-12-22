import type { EmmettError } from '@event-driven-io/emmett';
import {
  fastPolling,
  assertDeepEqual,
  assertEqual,
  assertFails,
  assertFalse,
  assertThrowsAsync,
  assertTrue,
  DefaultConsumerReadRetryOptions,
  isTransientError,
  type MessageProcessor,
} from '@event-driven-io/emmett';
import { v4 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, it } from 'vitest';
import {
  sharedMongoDBDatabase,
  type SharedMongoDBDatabase,
} from '../../testing/sharedMongoDBDatabase';
import { mongoDBEventStoreConsumer } from './mongoDBEventStoreConsumer';

const withDeadline = { timeout: 30000 };

void describe('mongoDB event store consumer', () => {
  let database: SharedMongoDBDatabase;
  let connectionString: string;
  const dummyProcessor: MessageProcessor = {
    type: 'reactor',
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

  beforeAll(() => {
    database = sharedMongoDBDatabase();
    connectionString = database.connectionString;
  });

  afterAll(() => database.close());

  void it(
    'creates not-started consumer for the specified connection string',
    withDeadline,
    async () => {
      await using consumer = mongoDBEventStoreConsumer({
        pulling: fastPolling,
        connectionString,
        clientOptions: { directConnection: true },
        processors: [dummyProcessor],
      });

      assertFalse(consumer.isRunning);
    },
  );

  void it('runs the init and close hooks it was given', async () => {
    const calls: string[] = [];
    await using consumer = mongoDBEventStoreConsumer({
      pulling: fastPolling,
      connectionString,
      clientOptions: { directConnection: true },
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
    'creates not-started consumer if connection string targets not existing mongoDB database',
    withDeadline,
    async () => {
      const connectionStringToNotExistingDB = 'mongodb://not-existing:32792';
      await using consumer = mongoDBEventStoreConsumer({
        pulling: fastPolling,
        connectionString: connectionStringToNotExistingDB,
        clientOptions: { directConnection: true },
        processors: [dummyProcessor],
      });

      assertFalse(consumer.isRunning);
    },
  );

  void it('generates a uuid v7 consumer id', withDeadline, async () => {
    await using consumer = mongoDBEventStoreConsumer({
      pulling: fastPolling,
      connectionString,
      clientOptions: { directConnection: true },
      processors: [dummyProcessor],
    });

    assertEqual('7', consumer.consumerId[14]);
  });

  void it(
    'leaves the consumer uninitialized without stopping processors when init fails',
    withDeadline,
    async () => {
      let stops = 0;
      const failure = new Error('Init failed');

      const failingProcessor: MessageProcessor = {
        ...dummyProcessor,
        id: uuid(),
        init: () => Promise.reject(failure),
        stop: () => {
          stops++;
          return Promise.resolve();
        },
      };

      await using consumer = mongoDBEventStoreConsumer({
        pulling: fastPolling,
        connectionString,
        clientOptions: { directConnection: true },
        processors: [failingProcessor],
      });

      await assertThrowsAsync(
        () => consumer.start(),
        (error) => error === failure,
      );

      assertEqual('uninitialized', consumer.status);
      assertEqual(0, stops);
    },
  );

  void describe('created consumer', () => {
    void it('subscribes to existing event store', withDeadline, async () => {
      await using consumer = mongoDBEventStoreConsumer({
        pulling: fastPolling,
        connectionString,
        clientOptions: { directConnection: true },
        processors: [dummyProcessor],
      });

      consumer.start().catch(() => assertFails());

      assertTrue(consumer.isRunning);
      await consumer.whenStarted();
      assertTrue(consumer.isRunning);
    });

    void it(
      'fails to start after the configured retries if connection string targets not existing mongoDB database',
      { timeout: 60000 },
      async () => {
        const retried: unknown[] = [];
        const connectionStringToNotExistingDB = 'mongodb://not-existing:2113';
        await using consumerToNotExistingServer = mongoDBEventStoreConsumer({
          pulling: fastPolling,
          connectionString: connectionStringToNotExistingDB,
          clientOptions: {
            directConnection: true,
            serverSelectionTimeoutMS: 1000,
          },
          processors: [dummyProcessor],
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
        await assertThrowsAsync(
          () => consumerToNotExistingServer.start(),
          isTransientError,
        );
        assertEqual(2, retried.length);
      },
    );

    void it(
      'fails to start if there are no processors',
      withDeadline,
      async () => {
        await using consumerToNotExistingServer = mongoDBEventStoreConsumer({
          pulling: fastPolling,
          connectionString,
          clientOptions: { directConnection: true },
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
      },
    );

    void it(
      'started resolves after successful start',
      withDeadline,
      async () => {
        await using startedConsumer = mongoDBEventStoreConsumer({
          pulling: fastPolling,
          connectionString,
          clientOptions: { directConnection: true },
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
        await using consumerWithoutProcessors = mongoDBEventStoreConsumer({
          pulling: fastPolling,
          connectionString,
          clientOptions: { directConnection: true },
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
        await using consumer = mongoDBEventStoreConsumer({
          pulling: fastPolling,
          connectionString,
          clientOptions: { directConnection: true },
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
        await using consumer = mongoDBEventStoreConsumer({
          pulling: fastPolling,
          connectionString,
          clientOptions: { directConnection: true },
          processors: [dummyProcessor],
        });

        await consumer.stop();
        await consumer.stop();

        assertFalse(consumer.isRunning);
      },
    );
  });

  void describe('started consumer', withDeadline, () => {
    void it('stops started consumer', withDeadline, async () => {
      await using consumer = mongoDBEventStoreConsumer({
        pulling: fastPolling,
        connectionString,
        clientOptions: { directConnection: true },
        processors: [dummyProcessor],
      });

      await consumer.stop();

      assertFalse(consumer.isRunning);
    });
  });
});
