import type { EmmettError } from '@event-driven-io/emmett';
import {
  fastPolling,
  assertDeepEqual,
  assertEqual,
  assertFails,
  assertFalse,
  assertRejects,
  assertThrowsAsync,
  assertTrue,
  DefaultConsumerReadRetryOptions,
  isTransientError,
  type MessageProcessor,
} from '@event-driven-io/emmett';
import { MongoNotConnectedError, type MongoClient } from 'mongodb';
import { v4 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, it, onTestFinished } from 'vitest';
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

  void it('runs the init, stop, and close hooks it was given', async () => {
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
    'closes the client it created when hooks.onClose throws and rejects close with the hook error',
    withDeadline,
    async () => {
      // Given
      const hookError = new Error('mongodb consumer onClose failed');
      let ownedClient: MongoClient | undefined;
      const consumer = mongoDBEventStoreConsumer({
        pulling: fastPolling,
        connectionString,
        clientOptions: { directConnection: true },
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
          onInit: async ({ session }) => {
            ownedClient = session.client;
            await ownedClient.connect();
          },
        },
      });
      await consumer.init();

      // When
      await assertRejects(consumer.close(), (error) => error === hookError);

      // Then
      assertTrue(ownedClient !== undefined);
      await assertThrowsAsync(
        () => ownedClient!.db().command({ ping: 1 }),
        (error) => error instanceof MongoNotConnectedError,
      );
    },
  );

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
