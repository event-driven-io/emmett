import type { EmmettError } from '@event-driven-io/emmett';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertThrowsAsync,
  assertTrue,
  asyncAwaiter,
  DefaultConsumerReadRetryOptions,
  getInMemoryEventStore,
  type ConsumerStatus,
  type Event,
} from '@event-driven-io/emmett';
import { postgreSQLEventStoreConsumer } from '@event-driven-io/emmett-postgresql';
import { pgEventStoreDriver } from '@event-driven-io/emmett-postgresql/pg';
import { describe, it } from 'vitest';

type OrderPlaced = Event<'OrderPlaced', { orderId: string }>;

void describe('Resilience guide snippets', () => {
  void it('stops, restarts, and closes a consumer', async () => {
    const eventStore = getInMemoryEventStore();
    const handled: string[] = [];
    const sendNotification = (orderId: string) => {
      handled.push(orderId);
      return Promise.resolve();
    };

    await eventStore.appendToStream<OrderPlaced>('order-1', [
      { type: 'OrderPlaced', data: { orderId: 'order-1' } },
    ]);

    // #region stop-restart-close
    const consumer = eventStore.consumer<OrderPlaced>();

    consumer.reactor({
      processorId: 'order-notifications',
      eachMessage: async (event) => {
        await sendNotification(event.data.orderId);
      },
    });

    void consumer.start();
    await consumer.whenCaughtUp();

    await consumer.stop();

    await eventStore.appendToStream<OrderPlaced>('order-2', [
      { type: 'OrderPlaced', data: { orderId: 'order-2' } },
    ]);

    void consumer.start();
    await consumer.whenCaughtUp();

    await consumer.close();
    // #endregion stop-restart-close

    assertDeepEqual(['order-1', 'order-2'], handled);
    assertEqual('closed', consumer.status);
    await assertThrowsAsync<EmmettError>(() => consumer.start());
  });

  void it('cancels long handler work through context.signal', async () => {
    const eventStore = getInMemoryEventStore();
    const inHandler = asyncAwaiter<void>();
    const release = asyncAwaiter<void>();
    let observedAborted = false;

    const sendNotification = async (
      _orderId: string,
      options?: { signal?: AbortSignal },
    ) => {
      inHandler.resolve();
      await release.wait;
      observedAborted = options?.signal?.aborted ?? false;
    };

    await eventStore.appendToStream<OrderPlaced>('order-2', [
      { type: 'OrderPlaced', data: { orderId: 'order-2' } },
    ]);

    await using consumer = eventStore.consumer<OrderPlaced>();

    // #region handler-signal
    consumer.reactor({
      processorId: 'order-notifications',
      eachMessage: async (event, { signal }) => {
        if (signal?.aborted) return;

        await sendNotification(event.data.orderId, { signal });
      },
    });
    // #endregion handler-signal

    void consumer.start();
    await inHandler.wait;

    const stopping = consumer.stop();
    release.resolve();
    await stopping;

    assertTrue(observedAborted);
  });

  void it('disposes stores and consumers automatically with await using', async () => {
    const sendNotification = () => Promise.resolve();
    let consumerRef: { readonly status: ConsumerStatus };

    {
      // #region await-using
      await using eventStore = getInMemoryEventStore();
      const consumer = eventStore.consumer<OrderPlaced>();

      consumer.reactor({
        processorId: 'order-notifications',
        eachMessage: async () => {
          await sendNotification();
        },
      });

      await eventStore.appendToStream<OrderPlaced>('order-3', [
        { type: 'OrderPlaced', data: { orderId: 'order-3' } },
      ]);

      void consumer.start();
      await consumer.whenCaughtUp();
      // #endregion await-using

      consumerRef = consumer;
    }

    assertEqual('closed', consumerRef.status);
  });

  void it('reports readiness from consumer.status', async () => {
    await using eventStore = getInMemoryEventStore();
    const consumer = eventStore.consumer<OrderPlaced>();

    consumer.reactor({
      processorId: 'order-notifications',
      eachMessage: () => {},
    });

    // #region consumer-status
    const isReady = (status: ConsumerStatus): boolean =>
      status === 'starting' || status === 'running';
    // #endregion consumer-status

    assertFalse(isReady(consumer.status));

    void consumer.start();
    await consumer.whenStarted();

    assertEqual('running', consumer.status);
    assertTrue(isReady(consumer.status));

    await consumer.stop();
    assertEqual('stopped', consumer.status);
    assertFalse(isReady(consumer.status));
  });

  void it('configures startup retry options, processorInstanceId, and rolling-upgrade timeout', async () => {
    const connectionString = 'postgresql://localhost:5432/emmett';
    const sendNotification = (_orderId: string) => Promise.resolve();

    // #region retry-failed-start
    await using consumer = postgreSQLEventStoreConsumer<OrderPlaced>({
      driver: pgEventStoreDriver,
      connectionString,
      resilience: {
        retryOptions: {
          ...DefaultConsumerReadRetryOptions,
          forever: false,
          retries: 20,
        },
      },
    });
    // #endregion retry-failed-start

    // #region processor-instance-id
    consumer.reactor({
      processorId: 'order-notifications',
      processorInstanceId: process.env.POD_NAME,
      eachMessage: async (event) => {
        await sendNotification(event.data.orderId);
      },
    });
    // #endregion processor-instance-id

    // #region rolling-upgrade
    consumer.reactor({
      processorId: 'order-audit',
      lock: { timeoutSeconds: 300 },
      eachMessage: async (event) => {
        await sendNotification(event.data.orderId);
      },
    });
    // #endregion rolling-upgrade

    assertEqual(2, consumer.processors.length);
  });
});
