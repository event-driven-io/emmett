import { fastPolling, noopScope } from '@event-driven-io/emmett';
import {
  getMongoDBEventStore,
  mongoDBCheckpointer,
  mongoDBEventStoreConsumer,
  type MongoDBEventStoreConsumer,
  type MongoDBProcessorHandlerContext,
  type MongoDBProcessorOptions,
} from '@event-driven-io/emmett-mongodb';
import { MongoClient } from 'mongodb';
import { v4 as uuid } from 'uuid';
import { describe, inject } from 'vitest';
import {
  testConsumerLifecycle,
  type LifecycleEvent,
  type LifecycleTestFactory,
} from './consumerLifecycle.features';

declare module 'vitest' {
  export interface ProvidedContext {
    sharedMongoDBConnectionString: string;
  }
}

const mongoDBLifecycleFactory: LifecycleTestFactory = async () => {
  const databaseName = `emmett_test_${uuid().replaceAll('-', '')}`;
  const connectionUrl = new URL(inject('sharedMongoDBConnectionString'));
  connectionUrl.pathname = `/${databaseName}`;

  const client = new MongoClient(connectionUrl.toString(), {
    directConnection: true,
  });
  await client.connect();

  const streamName = `lifecycle-${uuid()}`;
  const eventStore = getMongoDBEventStore({ client });
  const checkpointer = mongoDBCheckpointer();
  const checkpointerContext = {
    session: { client, messageStore: eventStore },
    observabilityScope: noopScope,
  } as MongoDBProcessorHandlerContext;

  return {
    streamName,
    appendEvents: async (events) => {
      await eventStore.appendToStream(streamName, events);
    },
    createConsumer: (options) =>
      mongoDBEventStoreConsumer<LifecycleEvent>({
        client,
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
        consumer as unknown as MongoDBEventStoreConsumer<LifecycleEvent>;
      const reactorOptions: MongoDBProcessorOptions<LifecycleEvent> = {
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
        checkpointerContext,
      );
      return lastCheckpoint;
    },
    resetCheckpoint: async (processorId) => {
      await checkpointer.reset({ processorId }, checkpointerContext);
    },
    teardown: async () => {
      await eventStore.close();
      await client.db(databaseName).dropDatabase();
      await client.close();
    },
  };
};

describe('MongoDB consumer lifecycle', () => {
  testConsumerLifecycle(mongoDBLifecycleFactory, {
    supportsStopWhen: false,
    supportsUnlockedReset: true,
    supportsLocks: false,
  });
});
