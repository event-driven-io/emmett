import type { EmmettError } from '@event-driven-io/emmett';
import {
  fastPolling,
  assertDeepEqual,
  assertEqual,
  assertFails,
  assertFalse,
  assertMatches,
  assertNotEqual,
  assertRejects,
  assertThatArray,
  assertThrowsAsync,
  assertTrue,
  asyncAwaiter,
  Clock,
  DefaultConsumerReadRetryOptions,
  getInMemoryDatabase,
  inMemorySingleStreamProjection,
  isTransientError,
  type MessageProcessor,
  type ReadEvent,
} from '@event-driven-io/emmett';
import { END, type EventStoreDBClient } from '@eventstore/db-client';
import { afterAll, beforeAll, describe, it, onTestFinished } from 'vitest';
import { v4 as uuid } from 'uuid';
import {
  getSharedEventStoreDB,
  type SharedEventStoreDB,
} from '../../testing/sharedEventStoreDB';
import type {
  ProductItemAdded,
  ShoppingCartConfirmed,
} from '../../testing/shoppingCart.domain';
import {
  getEventStoreDBEventStore,
  type EventStoreDBEventStore,
} from '../eventstoreDBEventStore';
import { eventStoreDBEventStoreConsumer } from './eventStoreDBEventStoreConsumer';

void describe('EventStoreDB event store consumer', () => {
  let eventStoreDB: SharedEventStoreDB;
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
    eventStoreDB = getSharedEventStoreDB();
    connectionString = eventStoreDB.connectionString;
  });

  void it('creates not-started consumer for the specified connection string', async () => {
    await using consumer = eventStoreDBEventStoreConsumer({
      pulling: fastPolling,
      connectionString,
      processors: [dummyProcessor],
    });

    assertFalse(consumer.isRunning);
  });

  void it('runs the init, stop, and close hooks it was given', async () => {
    const calls: string[] = [];
    await using consumer = eventStoreDBEventStoreConsumer({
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

  void it('closes the client it created when hooks.onClose throws and rejects close with the hook error', async () => {
    // Given
    const hookError = new Error('esdb consumer onClose failed');
    let ownedClient: EventStoreDBClient | undefined;
    const consumer = eventStoreDBEventStoreConsumer({
      pulling: fastPolling,
      connectionString,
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
          ownedClient = session.client;
          return Promise.resolve();
        },
      },
    });
    await consumer.init();
    assertTrue(ownedClient !== undefined);

    const subscription = ownedClient!.subscribeToAll({ fromPosition: END });
    onTestFinished(async () => {
      if (!subscription.destroyed) await subscription.unsubscribe();
    });
    const confirmed = asyncAwaiter<void>();
    const ended = asyncAwaiter<void>();
    subscription.on('data', () => {});
    subscription.once('confirmation', () => confirmed.resolve());
    subscription.once('close', () => ended.resolve());
    subscription.once('end', () => ended.resolve());
    subscription.once('error', () => ended.resolve());
    await confirmed.wait;
    assertFalse(subscription.destroyed);

    // When
    await assertRejects(consumer.close(), (error) => error === hookError);

    // Then
    await ended.wait;
    assertTrue(subscription.destroyed);
  });

  void it('is closed by the event store that created it when the store leaves an await using block', async () => {
    const calls: string[] = [];
    {
      await using store = getEventStoreDBEventStore(eventStoreDB.getClient());
      const consumer = store.consumer({
        pulling: fastPolling,
        processors: [dummyProcessor],
        hooks: {
          onClose: () => {
            calls.push('consumer');
            return Promise.resolve();
          },
        },
      });
      await consumer.init();
    }

    assertDeepEqual(['consumer'], calls);
  });

  void it('creates not-started consumer if connection string targets not existing EventStoreDB database', async () => {
    const connectionStringToNotExistingDB =
      'esdb://not-existing:2113?tls=false';
    await using consumer = eventStoreDBEventStoreConsumer({
      pulling: fastPolling,
      connectionString: connectionStringToNotExistingDB,
      processors: [dummyProcessor],
    });

    assertFalse(consumer.isRunning);
  });

  void describe('created consumer', () => {
    void it('subscribes to existing event store', async () => {
      await using consumer = eventStoreDBEventStoreConsumer({
        pulling: fastPolling,
        connectionString,
        processors: [dummyProcessor],
      });

      consumer.start().catch(() => assertFails());

      assertTrue(consumer.isRunning);
      await consumer.whenStarted();
      assertTrue(consumer.isRunning);
    });

    void it('fails to start after the configured retries if connection string targets not existing EventStoreDB database', async () => {
      const retried: unknown[] = [];
      const connectionStringToNotExistingDB =
        'esdb://not-existing:2113?tls=false';
      await using consumerToNotExistingServer = eventStoreDBEventStoreConsumer({
        pulling: fastPolling,
        connectionString: connectionStringToNotExistingDB,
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
    });

    void it('fails to start if there are no processors', async () => {
      await using consumerToNotExistingServer = eventStoreDBEventStoreConsumer({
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
    });

    void it('started resolves after successful start', async () => {
      await using startedConsumer = eventStoreDBEventStoreConsumer({
        pulling: fastPolling,
        connectionString,
        processors: [dummyProcessor],
      });

      void startedConsumer.start();
      await startedConsumer.whenStarted();
      assertTrue(startedConsumer.isRunning);
    });

    void it('started rejects if there are no processors', async () => {
      await using consumerWithoutProcessors = eventStoreDBEventStoreConsumer({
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
    });

    void it(`stopping not started consumer doesn't fail`, async () => {
      await using consumer = eventStoreDBEventStoreConsumer({
        pulling: fastPolling,
        connectionString,
        processors: [dummyProcessor],
      });

      await consumer.stop();

      assertFalse(consumer.isRunning);
    });

    void it(`stopping not started consumer is idempotent`, async () => {
      await using consumer = eventStoreDBEventStoreConsumer({
        pulling: fastPolling,
        connectionString,
        processors: [dummyProcessor],
      });

      await consumer.stop();
      await consumer.stop();

      assertFalse(consumer.isRunning);
    });
  });

  void describe('started consumer', () => {
    void it('stops started consumer', async () => {
      await using consumer = eventStoreDBEventStoreConsumer({
        pulling: fastPolling,
        connectionString,
        processors: [dummyProcessor],
      });

      await consumer.stop();

      assertFalse(consumer.isRunning);
    });
  });

  void describe('consumer created by the event store', () => {
    let client: EventStoreDBClient;
    let eventStore: EventStoreDBEventStore;
    const database = getInMemoryDatabase();
    const summaries = database.collection<ShoppingCartSummary>(
      shoppingCartsSummaryCollectionName,
    );
    const productItem = { price: 10, productId: uuid(), quantity: 10 };
    const confirmedAt = Clock.nowDate();
    const summaryEvents: ShoppingCartSummaryEvent[] = [
      { type: 'ProductItemAdded', data: { productItem } },
      { type: 'ShoppingCartConfirmed', data: { confirmedAt } },
    ];

    beforeAll(() => {
      client = eventStoreDB.getClient();
      eventStore = getEventStoreDBEventStore(client);
    });

    afterAll(() => eventStore.close());

    void it('catches up with events appended before it was started', async () => {
      const streamName = `shopping_cart-${uuid()}`;
      const { lastEventGlobalPosition } = await eventStore.appendToStream(
        streamName,
        summaryEvents,
      );

      await using consumer = eventStore.consumer({ pulling: fastPolling });
      consumer.projector<ShoppingCartSummaryEvent>({
        processorId: uuid(),
        projection: shoppingCartsSummaryProjection,
        connectionOptions: { database },
        stopAfter: (event) =>
          event.metadata.globalPosition === lastEventGlobalPosition,
      });

      await consumer.start();

      assertMatches(
        {
          _id: streamName,
          status: 'confirmed',
          productItemsCount: productItem.quantity,
        },
        await summaries.findOne((d) => d._id === streamName),
      );
    });

    void it('leaves the event store usable after the consumer is closed', async () => {
      const consumer = eventStore.consumer({
        pulling: fastPolling,
        processors: [dummyProcessor],
      });
      await consumer.close();

      const streamName = `shopping_cart-${uuid()}`;
      await eventStore.appendToStream(streamName, summaryEvents);

      const result = await eventStore.readStream(streamName);

      assertThatArray(result.events).hasSize(summaryEvents.length);
    });

    void it('returns distinct consumers with separate checkpoints', async () => {
      const first = eventStore.consumer({ pulling: fastPolling });
      const second = eventStore.consumer({ pulling: fastPolling });

      assertNotEqual(first.consumerId, second.consumerId);

      const firstHandled: string[] = [];
      const secondHandled: string[] = [];
      const streamName = `shopping_cart-${uuid()}`;

      first.reactor<ShoppingCartSummaryEvent>({
        processorId: uuid(),
        eachMessage: (message) => {
          if (message.metadata.streamName === streamName)
            firstHandled.push(message.type);
        },
      });
      second.reactor<ShoppingCartSummaryEvent>({
        processorId: uuid(),
        eachMessage: (message) => {
          if (message.metadata.streamName === streamName)
            secondHandled.push(message.type);
        },
      });

      let firstPromise: Promise<void> | undefined;

      onTestFinished(async () => {
        if (firstPromise) {
          await first.close();
          await firstPromise;
        }
        await second.close();
      });

      firstPromise = first.start();
      void second.start();
      await Promise.all([first.whenStarted(), second.whenStarted()]);

      await eventStore.appendToStream(streamName, summaryEvents);

      await Promise.all([first.whenCaughtUp(), second.whenCaughtUp()]);

      assertThatArray(firstHandled).hasSize(summaryEvents.length);
      assertThatArray(secondHandled).hasSize(summaryEvents.length);

      await first.close();
      await firstPromise;
      firstPromise = undefined;

      await eventStore.appendToStream(streamName, [
        { type: 'ProductItemAdded', data: { productItem } },
      ]);

      await second.whenCaughtUp();

      assertThatArray(firstHandled).hasSize(summaryEvents.length);
      assertThatArray(secondHandled).hasSize(summaryEvents.length + 1);
    });
  });
});

type ShoppingCartSummary = {
  _id?: string;
  productItemsCount: number;
  status: string;
};

type ShoppingCartSummaryEvent = ProductItemAdded | ShoppingCartConfirmed;

const shoppingCartsSummaryCollectionName = 'shoppingCartsSummary';

const shoppingCartsSummaryProjection = inMemorySingleStreamProjection({
  collectionName: shoppingCartsSummaryCollectionName,
  canHandle: ['ProductItemAdded', 'ShoppingCartConfirmed'],
  initialState: () => ({
    status: 'pending',
    productItemsCount: 0,
  }),
  evolve: (
    document: ShoppingCartSummary,
    { type, data }: ReadEvent<ShoppingCartSummaryEvent>,
  ): ShoppingCartSummary => {
    switch (type) {
      case 'ProductItemAdded':
        return {
          ...document,
          productItemsCount:
            document.productItemsCount + data.productItem.quantity,
        };
      case 'ShoppingCartConfirmed':
        return {
          ...document,
          status: 'confirmed',
        };
      default:
        return document;
    }
  },
});
