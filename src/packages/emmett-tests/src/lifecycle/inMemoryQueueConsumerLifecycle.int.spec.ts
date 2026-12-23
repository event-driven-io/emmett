import {
  Clock,
  getInMemoryMessageQueue,
  inMemoryQueueConsumer,
  type InMemoryMessageQueue,
  type MessageConsumer,
  type QueueConsumer,
  type QueueReactorOptions,
} from '@event-driven-io/emmett';
import { v4 as uuid } from 'uuid';
import { describe } from 'vitest';
import {
  testConsumerLifecycle,
  type LifecycleEvent,
  type LifecycleTestFactory,
} from './consumerLifecycle.features';

const inMemoryQueueLifecycleFactory: LifecycleTestFactory = () => {
  const clock = Clock.fixed(1_700_000_000_000);
  const queueName = `lifecycle-queue-${uuid()}`;
  const streamName = `lifecycle-${uuid()}`;
  const queue = getInMemoryMessageQueue({ clock });

  return Promise.resolve({
    streamName,
    appendEvents: async (events) => {
      await queue.enqueue(queueName, events, { streamId: streamName });
    },
    createConsumer: (options) =>
      inMemoryQueueConsumer<InMemoryMessageQueue, 'queue', LifecycleEvent>({
        queue,
        queueName,
        batchSize: options?.batchSize,
        pullingFrequencyInMs: 1,
        leaseTimeoutInMs: 30_000,
        stopWhen: options?.stopWhen,
        clock: options?.clock ?? clock,
        observability: options?.observability,
        resilience: options?.resilience,
        hooks: options?.hooks,
      }) as unknown as MessageConsumer<LifecycleEvent>,
    registerReactor: (consumer, options) => {
      const typedConsumer = consumer as unknown as QueueConsumer<
        'queue',
        InMemoryMessageQueue,
        LifecycleEvent
      >;
      const reactorOptions: QueueReactorOptions<
        LifecycleEvent,
        InMemoryMessageQueue,
        'queue'
      > = {
        processorId: options.processorId,
        processorInstanceId: options.processorInstanceId,
        retry: options.retry,
        startFrom: options.startFrom,
        scheduler: options.scheduler,
        clock: options.clock ?? clock,
        hooks: options.hooks,
        ...(options.eachBatch
          ? { eachBatch: options.eachBatch }
          : { eachMessage: options.eachMessage ?? (() => {}) }),
      };

      return typedConsumer.reactor(reactorOptions);
    },
    withProcessorContext: (handler) =>
      handler({
        session: { queue },
      }),
    readStoredCheckpoint: () => Promise.resolve(null),
    isBatchSettled: async () => (await queue.peek(queueName)).length === 0,
    advanceLeaseExpiry: () => {
      clock.advanceBy(30_001);
    },
    teardown: () => queue.close(),
  });
};

describe('In-memory queue consumer lifecycle', () => {
  testConsumerLifecycle(inMemoryQueueLifecycleFactory, {
    supportsStopWhen: true,
    supportsUnlockedReset: false,
    supportsLocks: false,
    supportsCheckpoints: false,
  });
});
