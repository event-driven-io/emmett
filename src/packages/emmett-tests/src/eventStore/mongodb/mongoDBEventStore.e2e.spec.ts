import { getMongoDBEventStore } from '@event-driven-io/emmett-mongodb';
import { randomUUID } from 'crypto';
import { afterAll, describe, expect, inject } from 'vitest';
import {
  testAggregateStream,
  testReadStream,
  testAppendToStream,
  testMessageIdGeneration,
  testCommandHandling,
  testConsumerBehaviours,
  testConsumerSchemaVersion,
  testSchemaVersion,
  testStreamExists,
  type EventStoreFactory,
} from '../features';

declare module 'vitest' {
  export interface ProvidedContext {
    sharedMongoDBConnectionString: string;
  }
}

describe.each(['COLLECTION_PER_STREAM_TYPE', 'SINGLE_COLLECTION'] as const)(
  'MongoDBEventStore using %s',
  (storage) => {
    const eventStores: ReturnType<typeof getMongoDBEventStore>[] = [];

    const eventStoreFactory: EventStoreFactory = (observability) => {
      const connectionString = new URL(inject('sharedMongoDBConnectionString'));
      connectionString.pathname = `/emmett_test_${randomUUID().replaceAll('-', '')}`;

      const eventStore = getMongoDBEventStore({
        observability,
        connectionString: connectionString.toString(),
        clientOptions: { directConnection: true },
        storage,
      });
      eventStores.push(eventStore);
      return Promise.resolve(eventStore);
    };

    afterAll(async () => {
      for (const eventStore of eventStores) await eventStore.close();
    });

    testAggregateStream(eventStoreFactory, {
      getInitialIndex: () => 1n,
    });

    testReadStream(eventStoreFactory, {
      getInitialIndex: () => 1n,
    });

    testAppendToStream(eventStoreFactory);

    testMessageIdGeneration(eventStoreFactory);

    testCommandHandling(eventStoreFactory);

    testStreamExists(eventStoreFactory);

    const streamMetadata = {
      correlationId: expect.any(String) as unknown,
      causationId: expect.any(String) as unknown,
      traceId: expect.any(String) as unknown,
      spanId: expect.any(String) as unknown,
      timestamp: expect.any(Date) as unknown,
    };

    testSchemaVersion(eventStoreFactory, {
      getInitialIndex: () => 1n,
      storeMetadata: streamMetadata,
    });

    testConsumerSchemaVersion(eventStoreFactory, {
      getInitialIndex: () => 1n,
      storeMetadata: {
        ...streamMetadata,
        checkpoint: expect.any(String) as unknown,
        globalPosition: expect.any(String) as unknown,
      },
    });

    testConsumerBehaviours(eventStoreFactory);
  },
);
