import {
  fastPolling,
  getInMemoryEventStore,
  inMemoryCheckpointer,
  type InMemoryEventStoreConsumer,
  type InMemoryReactorOptions,
} from '@event-driven-io/emmett';
import { v4 as uuid } from 'uuid';
import { describe } from 'vitest';
import {
  testConsumerLifecycle,
  type LifecycleEvent,
  type LifecycleTestFactory,
} from './consumerLifecycle.features';

const inMemoryLifecycleFactory: LifecycleTestFactory = () => {
  const eventStore = getInMemoryEventStore();
  const streamName = `lifecycle-${uuid()}`;
  const checkpointer = inMemoryCheckpointer({ database: eventStore.database });

  return Promise.resolve({
    streamName,
    appendEvents: async (events) => {
      await eventStore.appendToStream(streamName, events);
    },
    createConsumer: (options) =>
      eventStore.consumer<LifecycleEvent>({
        pulling: {
          ...fastPolling,
          ...(options?.batchSize !== undefined
            ? { batchSize: options.batchSize }
            : {}),
          ...(options?.batchDeadlineInMs !== undefined
            ? { batchDeadlineInMs: options.batchDeadlineInMs }
            : {}),
        },
        stopWhen: options?.stopWhen,
        clock: options?.clock,
        observability: options?.observability,
        resilience: options?.resilience,
        hooks: options?.hooks,
      }),
    registerReactor: (consumer, options) => {
      const typedConsumer =
        consumer as unknown as InMemoryEventStoreConsumer<LifecycleEvent>;
      const reactorOptions: InMemoryReactorOptions<LifecycleEvent> = {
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
        database: eventStore.database,
        session: { messageStore: eventStore },
      }),
    readStoredCheckpoint: async (processorId) => {
      const { lastCheckpoint } = await checkpointer.read({ processorId }, {});
      return lastCheckpoint;
    },
    resetCheckpoint: async (processorId) => {
      await checkpointer.reset({ processorId }, {});
    },
    teardown: () => eventStore.close(),
  });
};

describe('In-memory consumer lifecycle', () => {
  testConsumerLifecycle(inMemoryLifecycleFactory, {
    supportsStopWhen: true,
    supportsUnlockedReset: true,
    supportsLocks: false,
  });
});
