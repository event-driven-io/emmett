import {
  fastPolling,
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
  type EventStoreBehaviour,
  type MessageSource,
  type RecordedMessage,
  type WorkflowOptions,
} from '@event-driven-io/emmett';
import { MongoClient } from 'mongodb';
import { v4 as uuid } from 'uuid';
import { describe, expectTypeOf, it, vi, onTestFinished } from 'vitest';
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

    await using consumer = mongoDBEventStoreConsumer<NumberRecorded>({
      pulling: fastPolling,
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

    await consumer.start();

    assertThatArray(
      handled.map((m) => m.data.number),
    ).containsExactlyElementsOf([1, 2]);
  });

  void it('does NOT close the injected message source', async () => {
    const { source, wasClosed } = borrowedSource([messageAt(1)]);

    await using consumer = mongoDBEventStoreConsumer<NumberRecorded>({
      pulling: fastPolling,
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
    await using consumer = mongoDBEventStoreConsumer<NumberRecorded>({
      pulling: fastPolling,
      connectionString,
      source,
    });

    const registered = consumer.reactor(processor);
    const registeredAsProjector = consumer.projector(processor);
    const registeredAsWorkflow = consumer.workflowProcessor(processor);

    assertEqual(processor, registered);
    assertEqual(processor, registeredAsProjector);
    assertEqual(processor, registeredAsWorkflow);
    assertEqual<unknown>(processor, consumer.processors[0]);
    assertEqual(1, consumer.processors.length);
    await consumer.close();
  });

  void it('is exposed from the package root', () => {
    assertEqual('function', typeof packageRootConsumer);
  });
});

void describe('mongoDB workflow processor client ownership', () => {
  void it('closes the client it creates from a connection string', async () => {
    const close = vi.spyOn(MongoClient.prototype, 'close').mockResolvedValue();

    onTestFinished(() => close.mockRestore());

    const processor = mongoDBWorkflowProcessor({
      ...workflowProcessorOptions,
      connectionOptions: { connectionString },
    });

    await processor.close();

    assertEqual(1, close.mock.calls.length);
  });

  void it('leaves an injected client to its owner', async () => {
    const client = new MongoClient(connectionString);
    const close = vi.spyOn(client, 'close').mockResolvedValue();

    onTestFinished(async () => {
      close.mockRestore();
      await client.close();
    });

    const processor = mongoDBWorkflowProcessor({
      ...workflowProcessorOptions,
      connectionOptions: { client },
    });

    await processor.close();

    assertEqual(0, close.mock.calls.length);
  });
});

void describe('mongoDB reactor and projector client ownership', () => {
  void it('reactor closes the client it creates from a connection string', async () => {
    const close = vi.spyOn(MongoClient.prototype, 'close').mockResolvedValue();

    onTestFinished(() => close.mockRestore());

    const processor = changeStreamReactor<NumberRecorded>({
      processorId: uuid(),
      connectionOptions: { connectionString },
      eachMessage: () => {},
    });

    await processor.close();

    assertEqual(1, close.mock.calls.length);
  });

  void it('projector closes the client it creates from a connection string', async () => {
    const close = vi.spyOn(MongoClient.prototype, 'close').mockResolvedValue();

    onTestFinished(() => close.mockRestore());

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
  });

  void it('reactor leaves an injected client to its owner', async () => {
    const client = new MongoClient(connectionString);
    const close = vi.spyOn(client, 'close').mockResolvedValue();

    onTestFinished(async () => {
      close.mockRestore();
      await client.close();
    });

    const processor = changeStreamReactor<NumberRecorded>({
      processorId: uuid(),
      connectionOptions: { client },
      eachMessage: () => {},
    });

    await processor.close();

    assertEqual(0, close.mock.calls.length);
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
    await using eventStore = getMongoDBEventStore({ connectionString });

    const consumer: MongoDBEventStoreConsumer = eventStore.consumer({
      pulling: fastPolling,
    });

    assertEqual('function', typeof consumer.reactor);
    assertEqual('function', typeof consumer.projector);
    assertEqual('function', typeof consumer.workflowProcessor);
  });

  void it('returns a NEW consumer instance on each call', async () => {
    await using eventStore = getMongoDBEventStore({ connectionString });

    const first = eventStore.consumer({ pulling: fastPolling });
    const second = eventStore.consumer({ pulling: fastPolling });

    assertFalse(first === second);
    assertFalse(first.consumerId === second.consumerId);
  });

  void it('forwards the store clock to consumers even when clock is undefined and lets consumer options override it', async () => {
    const failure = new TransientError('Lost');
    let storeNow = 1_000;
    await using eventStore = getMongoDBEventStore({
      connectionString,
      clock: { now: () => storeNow },
    });

    const failingRead = (onRead: () => void): EventStoreBehaviour => ({
      decorateSource: (source) => ({
        ...source,
        read: async function* () {
          onRead();
          await Promise.resolve();
          yield* [];
          throw failure;
        },
      }),
    });

    let inheritedAttempts = 0;
    const inheritedConsumer = eventStore.consumer({
      pulling: fastPolling,
      clock: undefined,
      behaviours: [
        failingRead(() => {
          inheritedAttempts++;
        }),
      ],
      processors: [
        inMemoryReactor<NumberRecorded>({
          processorId: uuid(),
          eachMessage: () => {},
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
    assertEqual(3, inheritedAttempts);

    let overrideNow = 1_000;
    let overrideAttempts = 0;
    const overrideConsumer = eventStore.consumer({
      pulling: fastPolling,
      clock: { now: () => overrideNow },
      behaviours: [
        failingRead(() => {
          overrideAttempts++;
        }),
      ],
      processors: [
        inMemoryReactor<NumberRecorded>({
          processorId: uuid(),
          eachMessage: () => {},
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
    assertEqual(2, overrideAttempts);
  });
});

void describe('mongoDB processor handler context', () => {
  void it('requires the message store in the session', () => {
    expectTypeOf<
      MongoDBProcessorHandlerContext['session']['messageStore']
    >().toEqualTypeOf<MongoDBEventStore>();
  });
});
