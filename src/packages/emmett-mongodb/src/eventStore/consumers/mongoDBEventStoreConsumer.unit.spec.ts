import {
  assertEqual,
  assertFalse,
  assertRejects,
  assertThrowsAsync,
  EmmettError,
  assertThatArray,
  inMemoryMessageSource,
  inMemoryReactor,
  ProcessorCheckpoint,
  TransientError,
  type Event,
  type MessageSource,
  type RecordedMessage,
  type WorkflowOptions,
} from '@event-driven-io/emmett';
import { MongoClient } from 'mongodb';
import { v4 as uuid } from 'uuid';
import { describe, expectTypeOf, it, vi } from 'vitest';
import { mongoDBEventStoreConsumer as packageRootConsumer } from '../../index';
import {
  GroupCheckoutWorkflow,
  type GroupCheckout,
  type GroupCheckoutInput,
  type GroupCheckoutOutput,
} from '../../testing/groupCheckout.domain';
import {
  getMongoDBEventStore,
  type MongoDBEventStore,
} from '../mongoDBEventStore';
import {
  mongoDBEventStoreConsumer,
  type MongoDBChangeStreamMessageMetadata,
  type MongoDBEventStoreConsumer,
} from './mongoDBEventStoreConsumer';
import {
  changeStreamReactor,
  mongoDBProjector,
  mongoDBWorkflowProcessor,
  type MongoDBProcessorHandlerContext,
} from './mongoDBProcessor';

type NumberRecorded = Event<'NumberRecorded', { number: number }>;

const connectionString = 'mongodb://localhost:27017/emmett_unit_tests';

const workflowProcessorOptions: WorkflowOptions<
  GroupCheckoutInput,
  GroupCheckout,
  GroupCheckoutOutput
> = {
  workflow: GroupCheckoutWorkflow,
  getWorkflowId: (input) =>
    (input.data as { groupCheckoutId?: string }).groupCheckoutId ?? null,
  inputs: {
    commands: ['InitiateGroupCheckout', 'TimeoutGroupCheckout'],
    events: ['GuestCheckedOut', 'GuestCheckoutFailed'],
  },
  outputs: {
    commands: ['CheckOut'],
    events: [
      'GroupCheckoutCompleted',
      'GroupCheckoutFailed',
      'GroupCheckoutTimedOut',
    ],
  },
};

const messageAt = (
  number: number,
): RecordedMessage<NumberRecorded, MongoDBChangeStreamMessageMetadata> =>
  ({
    type: 'NumberRecorded',
    data: { number },
    metadata: { checkpoint: ProcessorCheckpoint(`${number}`) },
  }) as unknown as RecordedMessage<
    NumberRecorded,
    MongoDBChangeStreamMessageMetadata
  >;

const borrowedSource = (
  messages: RecordedMessage<
    NumberRecorded,
    MongoDBChangeStreamMessageMetadata
  >[],
): {
  source: MessageSource<NumberRecorded, MongoDBChangeStreamMessageMetadata>;
  wasClosed: () => boolean;
} => {
  let closed = false;
  const source = inMemoryMessageSource<
    NumberRecorded,
    MongoDBChangeStreamMessageMetadata
  >({ messages });

  return {
    source: {
      ...source,
      close: () => {
        closed = true;
        return Promise.resolve();
      },
    },
    wasClosed: () => closed,
  };
};

void describe('mongoDB event store consumer', () => {
  void it('processes messages from the injected message source', async () => {
    const { source } = borrowedSource([messageAt(1), messageAt(2)]);
    const handled: NumberRecorded[] = [];

    const consumer = mongoDBEventStoreConsumer<NumberRecorded>({
      connectionString,
      source,
      until: { noMessagesLeft: true },
      processors: [
        inMemoryReactor<NumberRecorded>({
          processorId: uuid(),
          eachMessage: (message) => {
            handled.push(message);
          },
        }),
      ],
    });

    try {
      await consumer.start();

      assertThatArray(
        handled.map((m) => m.data.number),
      ).containsExactlyElementsOf([1, 2]);
    } finally {
      await consumer.close();
    }
  });

  void it('does NOT close the injected message source', async () => {
    const { source, wasClosed } = borrowedSource([messageAt(1)]);

    const consumer = mongoDBEventStoreConsumer<NumberRecorded>({
      connectionString,
      source,
      until: { noMessagesLeft: true },
      processors: [
        inMemoryReactor<NumberRecorded>({
          processorId: uuid(),
          eachMessage: () => {},
        }),
      ],
    });

    await consumer.start();
    await consumer.close();

    assertFalse(wasClosed());
  });

  void it('registers an existing processor through all processor methods', async () => {
    const { source } = borrowedSource([]);
    const processor = inMemoryReactor<NumberRecorded>({
      processorId: uuid(),
      eachMessage: () => {},
    });
    const consumer = mongoDBEventStoreConsumer<NumberRecorded>({
      connectionString,
      source,
    });

    const registered = consumer.reactor(processor);
    const registeredAsProjector = consumer.projector(processor);
    const registeredAsWorkflow = consumer.workflowProcessor(processor);

    assertEqual(registered, processor);
    assertEqual(registeredAsProjector, processor);
    assertEqual(registeredAsWorkflow, processor);
    assertEqual(consumer.processors[0], processor);
    assertEqual(consumer.processors.length, 1);
    await consumer.close();
  });

  void it('is exposed from the package root', () => {
    assertEqual(typeof packageRootConsumer, 'function');
  });
});

void describe('mongoDB workflow processor client ownership', () => {
  void it('closes the client it creates from a connection string', async () => {
    const close = vi.spyOn(MongoClient.prototype, 'close').mockResolvedValue();

    try {
      const processor = mongoDBWorkflowProcessor({
        ...workflowProcessorOptions,
        connectionOptions: { connectionString },
      });

      await processor.close();

      assertEqual(1, close.mock.calls.length);
    } finally {
      close.mockRestore();
    }
  });

  void it('leaves an injected client to its owner', async () => {
    const client = new MongoClient(connectionString);
    const close = vi.spyOn(client, 'close').mockResolvedValue();

    try {
      const processor = mongoDBWorkflowProcessor({
        ...workflowProcessorOptions,
        connectionOptions: { client },
      });

      await processor.close();

      assertEqual(0, close.mock.calls.length);
    } finally {
      close.mockRestore();
      await client.close();
    }
  });
});

void describe('mongoDB reactor and projector client ownership', () => {
  void it('reactor closes the client it creates from a connection string', async () => {
    const close = vi.spyOn(MongoClient.prototype, 'close').mockResolvedValue();

    try {
      const processor = changeStreamReactor<NumberRecorded>({
        processorId: uuid(),
        connectionOptions: { connectionString },
        eachMessage: () => {},
      });

      await processor.close();

      assertEqual(1, close.mock.calls.length);
    } finally {
      close.mockRestore();
    }
  });

  void it('projector closes the client it creates from a connection string', async () => {
    const close = vi.spyOn(MongoClient.prototype, 'close').mockResolvedValue();

    try {
      const processor = mongoDBProjector<NumberRecorded>({
        processorId: uuid(),
        connectionOptions: { connectionString },
        projection: {
          name: uuid(),
          canHandle: ['NumberRecorded'],
          handle: () => {},
        },
      });

      await processor.close();

      assertEqual(1, close.mock.calls.length);
    } finally {
      close.mockRestore();
    }
  });

  void it('reactor leaves an injected client to its owner', async () => {
    const client = new MongoClient(connectionString);
    const close = vi.spyOn(client, 'close').mockResolvedValue();

    try {
      const processor = changeStreamReactor<NumberRecorded>({
        processorId: uuid(),
        connectionOptions: { client },
        eachMessage: () => {},
      });

      await processor.close();

      assertEqual(0, close.mock.calls.length);
    } finally {
      close.mockRestore();
      await client.close();
    }
  });
});

void describe('mongoDB processor without a client', () => {
  void it('fails to start when it has no connection and no consumer passes a client', async () => {
    const processorId = uuid();
    const processor = changeStreamReactor<NumberRecorded>({
      processorId,
      eachMessage: () => {},
    });

    await assertThrowsAsync(
      () => processor.start({}),
      (error) =>
        error instanceof EmmettError &&
        error.message ===
          `MongoDB processor '${processorId}' is missing a client. Pass connectionOptions or register it in a consumer`,
    );
  });
});

void describe('mongoDB event store consumer created by the event store', () => {
  void it('returns a strongly typed MongoDB consumer', async () => {
    const eventStore = getMongoDBEventStore({ connectionString });

    try {
      const consumer: MongoDBEventStoreConsumer = eventStore.consumer();

      assertEqual(typeof consumer.reactor, 'function');
      assertEqual(typeof consumer.projector, 'function');
      assertEqual(typeof consumer.workflowProcessor, 'function');
    } finally {
      await eventStore.close();
    }
  });

  void it('returns a NEW consumer instance on each call', async () => {
    const eventStore = getMongoDBEventStore({ connectionString });

    try {
      const first = eventStore.consumer();
      const second = eventStore.consumer();

      assertFalse(first === second);
      assertFalse(first.consumerId === second.consumerId);
    } finally {
      await eventStore.close();
    }
  });

  void it('forwards the store clock to consumers even when clock is undefined and lets consumer options override it', async () => {
    const failure = new TransientError('Lost');
    let storeNow = 1_000;
    const eventStore = getMongoDBEventStore({
      connectionString,
      clock: { now: () => storeNow },
    });

    const failingInitProcessor = (onInit: () => void) =>
      inMemoryReactor<NumberRecorded>({
        processorId: uuid(),
        eachMessage: () => {},
        hooks: {
          onInit: () => {
            onInit();
            return Promise.reject(failure);
          },
        },
      });

    try {
      let inheritedAttempts = 0;
      const inheritedConsumer = eventStore.consumer({
        clock: undefined,
        processors: [
          failingInitProcessor(() => {
            inheritedAttempts++;
          }),
        ],
        resilience: {
          retryOptions: {
            forever: true,
            minTimeout: 0,
            maxRetryTime: 500,
            shouldRetryError: () => true,
            onRetry: () => {
              storeNow += 300;
            },
          },
        },
      });

      await assertRejects(inheritedConsumer.start(), failure);
      assertEqual(inheritedAttempts, 3);

      let overrideNow = 1_000;
      let overrideAttempts = 0;
      const overrideConsumer = eventStore.consumer({
        clock: { now: () => overrideNow },
        processors: [
          failingInitProcessor(() => {
            overrideAttempts++;
          }),
        ],
        resilience: {
          retryOptions: {
            forever: true,
            minTimeout: 0,
            maxRetryTime: 500,
            shouldRetryError: () => true,
            onRetry: () => {
              overrideNow += 600;
            },
          },
        },
      });

      await assertRejects(overrideConsumer.start(), failure);
      assertEqual(overrideAttempts, 2);
    } finally {
      await eventStore.close();
    }
  });
});

void describe('mongoDB processor handler context', () => {
  void it('requires the message store in the session', () => {
    expectTypeOf<
      MongoDBProcessorHandlerContext['session']['messageStore']
    >().toEqualTypeOf<MongoDBEventStore>();
  });
});
