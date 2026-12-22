import { fastPolling } from '@event-driven-io/emmett';
import {
  eventStoreDBCheckpointer,
  eventStoreDBEventStoreConsumer,
  getEventStoreDBEventStore,
  type EventStoreDBEventStoreConsumer,
  type EventStoreDBReactorFactoryOptions,
} from '@event-driven-io/emmett-esdb';
import {
  getSharedEventStoreDBTestContainer,
  releaseSharedEventStoreDBTestContainer,
} from '@event-driven-io/emmett-testcontainers/esdb';
import { v4 as uuid } from 'uuid';
import { afterAll, beforeAll, describe } from 'vitest';
import {
  testConsumerLifecycle,
  type LifecycleEvent,
  type LifecycleTestFactory,
} from './consumerLifecycle.features';

beforeAll(async () => {
  await getSharedEventStoreDBTestContainer();
});

afterAll(() => releaseSharedEventStoreDBTestContainer());

const eventStoreDBLifecycleFactory: LifecycleTestFactory = async () => {
  const container = await getSharedEventStoreDBTestContainer();
  const client = container.getClient();
  const streamName = `lifecycle-${uuid()}`;
  const eventStore = getEventStoreDBEventStore(client);
  const checkpointer = eventStoreDBCheckpointer();

  return {
    streamName,
    appendEvents: async (events) => {
      await eventStore.appendToStream(streamName, events);
    },
    createConsumer: (options) =>
      eventStoreDBEventStoreConsumer<LifecycleEvent>({
        client,
        from: { stream: streamName },
        pulling: {
          ...fastPolling,
          ...(options?.batchSize !== undefined
            ? { batchSize: options.batchSize }
            : {}),
          ...(options?.batchDeadlineInMs !== undefined
            ? { batchDeadlineInMs: options.batchDeadlineInMs }
            : {}),
        },
        clock: options?.clock,
        observability: options?.observability,
        resilience: options?.resilience,
        hooks: options?.hooks,
      }),
    registerReactor: (consumer, options) => {
      const typedConsumer =
        consumer as unknown as EventStoreDBEventStoreConsumer<LifecycleEvent>;
      const reactorOptions: EventStoreDBReactorFactoryOptions<LifecycleEvent> =
        {
          processorId: options.processorId,
          processorInstanceId: options.processorInstanceId,
          retry: options.retry,
          startFrom: options.startFrom,
          scheduler: options.scheduler,
          clock: options.clock,
          hooks: options.hooks,
          ...(options.eachBatch
            ? { eachBatch: options.eachBatch }
            : { eachMessage: options.eachMessage ?? (() => {}) }),
        };

      return typedConsumer.reactor(reactorOptions);
    },
    withProcessorContext: (handler) =>
      handler({
        session: { client, messageStore: eventStore },
      }),
    readStoredCheckpoint: async (processorId) => {
      const { lastCheckpoint } = await checkpointer.read(
        { processorId },
        { session: { client } },
      );
      return lastCheckpoint;
    },
    resetCheckpoint: async (processorId) => {
      await checkpointer.reset({ processorId }, { session: { client } });
    },
    teardown: async () => {
      await eventStore.close();
      await client.dispose();
      await releaseSharedEventStoreDBTestContainer();
    },
  };
};

describe('EventStoreDB consumer lifecycle', () => {
  testConsumerLifecycle(eventStoreDBLifecycleFactory, {
    supportsStopWhen: false,
    supportsUnlockedReset: true,
    supportsLocks: false,
  });
});
