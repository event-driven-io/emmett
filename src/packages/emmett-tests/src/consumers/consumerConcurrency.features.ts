import {
  assertDeepEqual,
  assertTrue,
  asyncAwaiter,
  type AnyMessage,
  type AnyMessageProcessor,
  type Event,
  type EventStore,
  type MessageConsumer,
  type ReactorOptions,
} from '@event-driven-io/emmett';
import { v4 as uuid } from 'uuid';
import { afterEach, beforeEach, describe, it } from 'vitest';

export type ItemAdded = Event<'ItemAdded', { index: number }>;

type ReactorFactory = <MessageType extends AnyMessage>(
  options: ReactorOptions<MessageType>,
) => AnyMessageProcessor<MessageType>;

export type ConcurrencyConsumer = MessageConsumer<AnyMessage, ReactorFactory>;

export type ConsumerConcurrencyContext = {
  eventStore: EventStore;
  consumer: () => ConcurrencyConsumer;
  /**
   * Reactor options that make a reactor take the processor lock and keep
   * retrying to acquire it while another instance holds it.
   */
  waitingForLock?: Record<string, unknown>;
  teardown?: () => Promise<void>;
};

export type ConsumerConcurrencyFactory =
  () => Promise<ConsumerConcurrencyContext>;

const writers = 10;
const itemsPerWriter = 100;
const withDeadline = { timeout: 120_000 };

type Handled = { streamName: string; index: number };

const allIndexes = Array.from({ length: itemsPerWriter }, (_, i) => i);

const indexesByStream = (handled: Handled[], streamNames: string[]) =>
  Object.fromEntries(
    streamNames.map((streamName) => [
      streamName,
      handled
        .filter((item) => item.streamName === streamName)
        .map(({ index }) => index),
    ]),
  );

const recordingReactor = (
  consumer: ConcurrencyConsumer,
  options: {
    processorId: string;
    streamNames: string[];
    handled: Handled[];
    lock?: Record<string, unknown>;
  },
) =>
  consumer.reactor<ItemAdded>({
    ...options.lock,
    processorId: options.processorId,
    startFrom: 'END',
    canHandle: ['ItemAdded'],
    eachMessage: (message) => {
      const { streamName } = message.metadata;
      if (!options.streamNames.includes(streamName)) return;

      options.handled.push({ streamName, index: message.data.index });
    },
  });

const writeConcurrently = (
  eventStore: EventStore,
  streamNames: string[],
  onAppended: (appended: number) => void = () => {},
) => {
  let appended = 0;

  return Promise.all(
    streamNames.map(async (streamName) => {
      for (const index of allIndexes) {
        await eventStore.appendToStream<ItemAdded>(streamName, [
          { type: 'ItemAdded', data: { index } },
        ]);
        onAppended(++appended);
      }
    }),
  );
};

const setupContext = (factory: ConsumerConcurrencyFactory) => {
  const current: { context?: ConsumerConcurrencyContext } = {};

  beforeEach(async () => {
    current.context = await factory();
  });

  afterEach(async () => {
    await current.context?.teardown?.();
  });

  return () => current.context!;
};

export function testConsumerHandlesConcurrentWrites(
  factory: ConsumerConcurrencyFactory,
) {
  describe('consumer under concurrent writes', () => {
    const context = setupContext(factory);

    it(
      'handles every event once and in order per stream while writers append concurrently',
      withDeadline,
      async () => {
        const { eventStore, consumer: createConsumer } = context();
        const runId = uuid();
        const streamNames = Array.from(
          { length: writers },
          (_, writer) => `concurrency-${runId}-${writer}`,
        );
        const handledByReactor: Handled[][] = [[], [], []];

        const consumer = createConsumer();
        for (const handled of handledByReactor)
          recordingReactor(consumer, {
            processorId: `concurrency-${uuid()}`,
            streamNames,
            handled,
          });

        const running = consumer.start();
        try {
          await consumer.whenStarted();

          await writeConcurrently(eventStore, streamNames);
          await consumer.whenCaughtUp();
        } finally {
          await consumer.close();
        }
        await running;

        const expected = Object.fromEntries(
          streamNames.map((streamName) => [streamName, allIndexes]),
        );
        for (const handled of handledByReactor)
          assertDeepEqual(expected, indexesByStream(handled, streamNames));
      },
    );
  });
}

export function testProcessorTakeoverUnderConcurrentWrites(
  factory: ConsumerConcurrencyFactory,
) {
  describe('processor taken over under concurrent writes', () => {
    const context = setupContext(factory);

    it(
      'lets another instance take over without losing, repeating or reordering events',
      withDeadline,
      async () => {
        const {
          eventStore,
          consumer: createConsumer,
          waitingForLock,
        } = context();
        const runId = uuid();
        const processorId = `takeover-${runId}`;
        const streamNames = Array.from(
          { length: writers },
          (_, writer) => `takeover-${runId}-${writer}`,
        );
        const handledByA: Handled[] = [];
        const handledByB: Handled[] = [];
        const halfWritten = asyncAwaiter<void>();

        const replicaA = createConsumer();
        recordingReactor(replicaA, {
          processorId,
          streamNames,
          handled: handledByA,
          lock: waitingForLock,
        });
        const replicaB = createConsumer();
        recordingReactor(replicaB, {
          processorId,
          streamNames,
          handled: handledByB,
          lock: waitingForLock,
        });

        const runningA = replicaA.start();
        let runningB: Promise<void> | undefined;
        try {
          await replicaA.whenStarted();
          runningB = replicaB.start();

          const writing = writeConcurrently(
            eventStore,
            streamNames,
            (appended) => {
              if (appended === (writers * itemsPerWriter) / 2)
                halfWritten.resolve();
            },
          );

          await halfWritten.wait;
          await replicaA.close();

          await writing;
          await replicaB.whenStarted();
          await replicaB.whenCaughtUp();
        } finally {
          await replicaA.close();
          await replicaB.close();
        }
        await runningA;
        await runningB;

        assertTrue(handledByA.length > 0);
        assertTrue(handledByB.length > 0);

        const byA = indexesByStream(handledByA, streamNames);
        const byB = indexesByStream(handledByB, streamNames);
        const expected = Object.fromEntries(
          streamNames.map((streamName) => [streamName, allIndexes]),
        );
        assertDeepEqual(
          expected,
          Object.fromEntries(
            streamNames.map((streamName) => [
              streamName,
              [...byA[streamName]!, ...byB[streamName]!],
            ]),
          ),
        );
      },
    );
  });
}
