import {
  noopTracer,
  testObservabilityContextGenerator,
} from '@event-driven-io/almanac';
import { v4 as uuid } from 'uuid';
import { beforeEach, describe, expectTypeOf, it, onTestFinished } from 'vitest';
import type { EmmettError } from '../../errors';
import { getInMemoryDatabase } from '../../database';
import {
  bigIntProcessorCheckpoint,
  inMemoryCheckpointer,
  MessageProcessorType,
  type MessageProcessor,
} from '../../processors';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertNotEqual,
  assertThatArray,
  assertThrowsAsync,
  assertTrue,
} from '../../testing';
import type { AnyMessage, Event, ReadEvent } from '../../typing';
import { WorkflowHandler, workflowStreamName } from '../../workflows';
import {
  GroupCheckoutWorkflow,
  type GroupCheckout,
  type GroupCheckoutInput,
  type GroupCheckoutOutput,
  type InitiateGroupCheckout,
  workflowOptions,
} from '../../workflows/workflow.testHelpers';
import {
  getInMemoryEventStore,
  type InMemoryEventStore,
} from '../inMemoryEventStore';
import { inMemorySingleStreamProjection } from '../projections';
import { flushPendingCallbacks } from '../../taskProcessing/gatedWork.testHelpers';
import { asyncAwaiter, Clock, Scheduler } from '../../utils';
import type { InMemoryEventStoreConsumer } from './inMemoryEventStoreConsumer';

type GuestCheckedIn = Event<'GuestCheckedIn', { guestId: string }>;
type GuestCheckedOut = Event<'GuestCheckedOut', { guestId: string }>;
type GuestStayEvent = GuestCheckedIn | GuestCheckedOut;

type CheckpointDocument = {
  _id: string;
  lastCheckpoint: string | null;
  _version?: bigint;
};

const withDeadline = { timeout: 30000 };

void describe('In-memory event store consumer', () => {
  const dummyProcessor: MessageProcessor = {
    type: MessageProcessorType.REACTOR,
    id: uuid(),
    instanceId: uuid(),
    init: () => Promise.resolve(),
    start: () => Promise.resolve('BEGINNING'),
    stop: () => Promise.resolve(),
    [Symbol.asyncDispose]: () => Promise.resolve(),
    close: () => Promise.resolve(),
    handle: () => Promise.resolve(),
    isActive: false,
    lastHandledCheckpoint: null,
    whenProcessed: () => Promise.resolve(),
  };

  let eventStore: InMemoryEventStore;

  beforeEach(() => {
    eventStore = getInMemoryEventStore();
    onTestFinished(() => eventStore.close());
  });

  const guestStay = () => {
    const guestId = uuid();
    const streamName = `guestStay-${guestId}`;
    const events: GuestStayEvent[] = [
      { type: 'GuestCheckedIn', data: { guestId } },
      { type: 'GuestCheckedOut', data: { guestId } },
    ];
    return { guestId, streamName, events };
  };

  const collectingReactor = (
    consumer: InMemoryEventStoreConsumer,
    processorId: string = uuid(),
  ) => {
    const received: ReadEvent<GuestStayEvent>[] = [];
    consumer.reactor<GuestStayEvent>({
      processorId,
      eachMessage: (event) => {
        received.push(event);
      },
    });
    return received;
  };

  void it('creates not-started consumer for the event store', () => {
    const consumer = eventStore.consumer({ processors: [dummyProcessor] });

    assertFalse(consumer.isRunning);
  });

  void it('event store returns a not-started consumer with reactor, projector and workflowProcessor', () => {
    const consumer = eventStore.consumer();

    assertFalse(consumer.isRunning);
    assertEqual('function', typeof consumer.reactor);
    assertEqual('function', typeof consumer.projector);
    assertEqual('function', typeof consumer.workflowProcessor);
    assertThatArray([...consumer.processors]).isEmpty();
  });

  void it('is closed by the event store that created it when the store leaves an await using block', async () => {
    const calls: string[] = [];
    {
      await using store = getInMemoryEventStore();
      const consumer = store.consumer({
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

  void it('event store returns the strongly typed in-memory consumer', () => {
    expectTypeOf(eventStore.consumer()).toEqualTypeOf<
      InMemoryEventStoreConsumer<AnyMessage>
    >();
  });

  void describe('created consumer', () => {
    void it('fails to start if there are no processors', async () => {
      const consumerWithoutProcessors = eventStore.consumer({
        processors: [],
      });

      await assertThrowsAsync<EmmettError>(
        () => consumerWithoutProcessors.start(),
        (error) =>
          error.message ===
          'Cannot start consumer without at least a single processor',
      );
      await assertThrowsAsync<EmmettError>(
        () => consumerWithoutProcessors.whenStarted(),
        (error) =>
          error.message ===
          'Cannot start consumer without at least a single processor',
      );
    });

    void it('whenStarted resolves after successful start', async () => {
      await using startedConsumer = eventStore.consumer({
        processors: [dummyProcessor],
      });

      void startedConsumer.start();
      await startedConsumer.whenStarted();
      assertTrue(startedConsumer.isRunning);
    });

    void it('whenStarted rejects if there are no processors', async () => {
      await using consumerWithoutProcessors = eventStore.consumer({
        processors: [],
      });

      consumerWithoutProcessors.start().catch(() => {});

      await assertThrowsAsync<EmmettError>(
        () => consumerWithoutProcessors.whenStarted(),
        (error) =>
          error.message ===
          'Cannot start consumer without at least a single processor',
      );
    });

    void it(`stopping not started consumer doesn't fail`, async () => {
      await using consumer = eventStore.consumer({
        processors: [dummyProcessor],
      });

      await consumer.stop();

      assertFalse(consumer.isRunning);
    });

    void it(`stopping not started consumer is idempotent`, async () => {
      await using consumer = eventStore.consumer({
        processors: [dummyProcessor],
      });

      await consumer.stop();
      await consumer.stop();

      assertFalse(consumer.isRunning);
    });
  });

  void describe('started consumer', () => {
    void it('stops started consumer', async () => {
      await using consumer = eventStore.consumer({
        processors: [dummyProcessor],
      });
      void consumer.start();
      await consumer.whenStarted();

      await consumer.stop();

      assertFalse(consumer.isRunning);
    });
  });

  void it(
    'stopping a started consumer resolves start and stops delivery',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      await using stopped = eventStore.consumer({ scheduler });
      const stoppedReceived = collectingReactor(stopped);
      await using running = eventStore.consumer({ scheduler });
      const runningReceived = collectingReactor(running);

      void running.start();

      void stopped.start();
      await Promise.all([stopped.whenStarted(), running.whenStarted()]);

      await stopped.stop();

      const { streamName, events } = guestStay();
      const result = await eventStore.appendToStream(streamName, events);
      await scheduler.advanceUntil(
        running.whenProcessed(result.lastEventGlobalPosition),
      );

      const { events: stored } =
        await eventStore.readStream<GuestStayEvent>(streamName);
      assertDeepEqual(stored, runningReceived);
      assertThatArray(stoppedReceived).isEmpty();
    },
  );

  void it(
    'stopWhen noMessagesLeft stops after the log is processed',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      const { streamName, events } = guestStay();
      await eventStore.appendToStream(streamName, events);

      await using consumer = eventStore.consumer({
        scheduler,
        stopWhen: { noMessagesLeft: true },
      });
      const received = collectingReactor(consumer);

      await scheduler.advanceUntil(consumer.start());

      const { events: stored } =
        await eventStore.readStream<GuestStayEvent>(streamName);
      assertDeepEqual(stored, received);
      assertFalse(consumer.isRunning);
    },
  );

  void it('closing the store consumer twice does not fail', async () => {
    const consumer = eventStore.consumer();
    collectingReactor(consumer);

    void consumer.start();
    await consumer.whenStarted();

    await consumer.close();
    await consumer.close();

    assertFalse(consumer.isRunning);
  });

  void describe('appends while consuming', () => {
    void it(
      'events appended between creating and starting the consumer arrive once',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        await using consumer = eventStore.consumer({ scheduler });
        const received = collectingReactor(consumer);
        const first = guestStay();
        const second = guestStay();

        await eventStore.appendToStream(first.streamName, first.events);

        void consumer.start();

        await consumer.whenStarted();

        const result = await eventStore.appendToStream(
          second.streamName,
          second.events,
        );
        await scheduler.advanceUntil(
          consumer.whenProcessed(result.lastEventGlobalPosition),
        );

        const { events: firstStored } =
          await eventStore.readStream<GuestStayEvent>(first.streamName);
        const { events: secondStored } =
          await eventStore.readStream<GuestStayEvent>(second.streamName);
        assertDeepEqual([...firstStored, ...secondStored], received);
      },
    );

    void it(
      'a restarted consumer continues after the events it already processed',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        await using consumer = eventStore.consumer({ scheduler });
        const received = collectingReactor(consumer);
        const first = guestStay();
        const second = guestStay();

        let consumerPromise = consumer.start();
        onTestFinished(async () => {
          await consumerPromise;
        });

        await consumer.whenStarted();
        const firstResult = await eventStore.appendToStream(
          first.streamName,
          first.events,
        );
        await scheduler.advanceUntil(
          consumer.whenProcessed(firstResult.lastEventGlobalPosition),
        );

        await consumer.stop();
        await consumerPromise;

        const secondResult = await eventStore.appendToStream(
          second.streamName,
          second.events,
        );
        consumerPromise = consumer.start();
        await consumer.whenStarted();
        await scheduler.advanceUntil(
          consumer.whenProcessed(secondResult.lastEventGlobalPosition),
        );

        const { events: firstStored } =
          await eventStore.readStream<GuestStayEvent>(first.streamName);
        const { events: secondStored } =
          await eventStore.readStream<GuestStayEvent>(second.streamName);
        assertDeepEqual([...firstStored, ...secondStored], received);
      },
    );

    void it(
      'a reactor appending many times to the same store does not block the consumer',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const appends = 150;
        await using consumer = eventStore.consumer({ scheduler });
        const received: ReadEvent<GuestStayEvent>[] = [];
        const { guestId, streamName } = guestStay();
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          eachMessage: async (event) => {
            received.push(event);
            if (event.type !== 'GuestCheckedIn') return;

            for (let append = 0; append < appends; append++)
              await eventStore.appendToStream(streamName, [
                { type: 'GuestCheckedOut', data: { guestId } },
              ]);
          },
        });

        void consumer.start();

        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, [
          { type: 'GuestCheckedIn', data: { guestId } },
        ]);
        await scheduler.advanceUntil(
          consumer.whenProcessed(
            bigIntProcessorCheckpoint(BigInt(appends + 1)),
          ),
        );

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored, received);
      },
    );

    void it(
      'closing one consumer keeps delivering to the others',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const closed = eventStore.consumer({ scheduler });
        collectingReactor(closed);
        await using running = eventStore.consumer({ scheduler });
        const runningReceived = collectingReactor(running);

        void closed.start();
        void running.start();

        await Promise.all([closed.whenStarted(), running.whenStarted()]);

        await closed.close();

        const { streamName, events } = guestStay();
        const result = await eventStore.appendToStream(streamName, events);
        await scheduler.advanceUntil(
          running.whenProcessed(result.lastEventGlobalPosition),
        );

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored, runningReceived);
      },
    );
  });

  void describe('append result', () => {
    void it(
      'append returns lastEventGlobalPosition',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        await using consumer = eventStore.consumer({ scheduler });
        const received = collectingReactor(consumer);
        const { streamName, events } = guestStay();

        void consumer.start();

        await consumer.whenStarted();

        const result = await eventStore.appendToStream(streamName, events);

        assertDeepEqual(
          {
            nextExpectedStreamVersion: 2n,
            lastEventGlobalPosition: bigIntProcessorCheckpoint(2n),
            createdNewStream: true,
          },
          result,
        );

        await scheduler.advanceUntil(
          consumer.whenProcessed(result.lastEventGlobalPosition),
        );

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored, received);
      },
    );

    void it(
      'each concurrent append returns the global position of its own last event',
      withDeadline,
      async () => {
        const firstProjecting = asyncAwaiter();
        const projectionFinished = asyncAwaiter();
        await using slowStore = getInMemoryEventStore({
          projections: [
            {
              type: 'inline',
              projection: {
                name: 'slow',
                canHandle: ['GuestCheckedIn'],
                handle: async () => {
                  firstProjecting.resolve();
                  await projectionFinished.wait;
                },
              },
            },
          ],
        });
        const first = guestStay();
        const second = guestStay();

        const appends = Promise.all([
          slowStore.appendToStream(first.streamName, [first.events[0]!]),
          slowStore.appendToStream(second.streamName, [second.events[0]!]),
        ]);
        await firstProjecting.wait;
        await flushPendingCallbacks();
        projectionFinished.resolve();
        const [firstResult, secondResult] = await appends;

        const { events: firstStored } = await slowStore.readStream(
          first.streamName,
        );
        const { events: secondStored } = await slowStore.readStream(
          second.streamName,
        );
        assertEqual(
          firstResult.lastEventGlobalPosition,
          firstStored[0]!.metadata.checkpoint,
        );
        assertEqual(
          secondResult.lastEventGlobalPosition,
          secondStored[0]!.metadata.checkpoint,
        );
        assertNotEqual(
          firstResult.lastEventGlobalPosition,
          secondResult.lastEventGlobalPosition,
        );
      },
    );

    void it('global positions keep increasing across streams after many appends', async () => {
      const positions: string[] = [];

      for (let i = 0; i < 10; i++) {
        const { streamName, events } = guestStay();
        const result = await eventStore.appendToStream(
          streamName,
          events.slice(0, 1),
        );
        positions.push(result.lastEventGlobalPosition);
      }

      assertDeepEqual(
        Array.from({ length: 10 }, (_, i) =>
          bigIntProcessorCheckpoint(BigInt(i + 1)),
        ),
        positions,
      );
    });

    void it('global positions follow the append order across streams', async () => {
      const first = guestStay();
      const second = guestStay();

      const firstResult = await eventStore.appendToStream(
        first.streamName,
        first.events,
      );
      const secondResult = await eventStore.appendToStream(
        second.streamName,
        second.events,
      );
      const thirdResult = await eventStore.appendToStream(first.streamName, [
        first.events[0]!,
      ]);

      const { events: firstStored } = await eventStore.readStream(
        first.streamName,
      );
      const { events: secondStored } = await eventStore.readStream(
        second.streamName,
      );
      assertDeepEqual(
        [
          bigIntProcessorCheckpoint(2n),
          bigIntProcessorCheckpoint(4n),
          bigIntProcessorCheckpoint(5n),
        ],
        [
          firstResult.lastEventGlobalPosition,
          secondResult.lastEventGlobalPosition,
          thirdResult.lastEventGlobalPosition,
        ],
      );
      assertDeepEqual(
        [1n, 2n, 5n].map(bigIntProcessorCheckpoint),
        firstStored.map((event) => event.metadata.globalPosition),
      );
      assertDeepEqual(
        [3n, 4n].map(bigIntProcessorCheckpoint),
        secondStored.map((event) => event.metadata.globalPosition),
      );
    });
  });

  void describe('reactor', () => {
    void it(
      'messages carry stream and global metadata across streams',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        await using consumer = eventStore.consumer({ scheduler });
        const received = collectingReactor(consumer);
        const first = guestStay();
        const second = guestStay();

        void consumer.start();

        await consumer.whenStarted();

        await eventStore.appendToStream(first.streamName, [first.events[0]!]);
        await eventStore.appendToStream(second.streamName, second.events);
        await eventStore.appendToStream(first.streamName, [first.events[1]!]);

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const { events: firstStored } =
          await eventStore.readStream<GuestStayEvent>(first.streamName);
        const { events: secondStored } =
          await eventStore.readStream<GuestStayEvent>(second.streamName);

        const expected = (
          stored: ReadEvent<GuestStayEvent>,
          event: GuestStayEvent,
          streamName: string,
          streamPosition: bigint,
          globalPosition: bigint,
        ) => ({
          ...event,
          kind: 'Event' as const,
          schemaVersion: 1 as const,
          metadata: {
            streamName,
            messageId: stored.metadata.messageId,
            streamPosition,
            globalPosition: bigIntProcessorCheckpoint(globalPosition),
            checkpoint: bigIntProcessorCheckpoint(globalPosition),
            correlationId: stored.metadata.correlationId,
            causationId: stored.metadata.causationId,
            traceId: stored.metadata.traceId,
            spanId: stored.metadata.spanId,
            timestamp: stored.metadata.timestamp,
          },
        });

        assertDeepEqual(
          [
            expected(
              firstStored[0]!,
              first.events[0]!,
              first.streamName,
              1n,
              1n,
            ),
            expected(
              secondStored[0]!,
              second.events[0]!,
              second.streamName,
              1n,
              2n,
            ),
            expected(
              secondStored[1]!,
              second.events[1]!,
              second.streamName,
              2n,
              3n,
            ),
            expected(
              firstStored[1]!,
              first.events[1]!,
              first.streamName,
              2n,
              4n,
            ),
          ],
          received,
        );
        assertEqual(
          4,
          new Set(received.map((event) => event.metadata.messageId)).size,
        );
      },
    );

    void it(
      'reactor receives the downcast stored form',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        type GuestCheckedInV2 = Event<
          'GuestCheckedIn',
          { guestId: string; roomId: string }
        >;
        await using consumer = eventStore.consumer({ scheduler });
        const received = collectingReactor(consumer);
        const guestId = uuid();
        const streamName = `guestStay-${guestId}`;

        void consumer.start();

        await consumer.whenStarted();

        const result = await eventStore.appendToStream<
          GuestCheckedInV2,
          GuestCheckedIn
        >(
          streamName,
          [{ type: 'GuestCheckedIn', data: { guestId, roomId: '101' } }],
          {
            schema: {
              versioning: {
                downcast: (event) => ({
                  type: 'GuestCheckedIn',
                  data: { guestId: event.data.guestId },
                }),
              },
            },
          },
        );
        await scheduler.advanceUntil(
          consumer.whenProcessed(result.lastEventGlobalPosition),
        );

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored, received);
        assertDeepEqual({ guestId }, received[0]!.data);
      },
    );

    void it(
      'reactor receives the schema version the same way as readStream',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        await using consumer = eventStore.consumer({ scheduler });
        const received = collectingReactor(consumer);
        const { guestId, streamName } = guestStay();

        void consumer.start();

        await consumer.whenStarted();

        const result = await eventStore.appendToStream<GuestCheckedIn>(
          streamName,
          [{ type: 'GuestCheckedIn', data: { guestId } }],
          {
            schema: {
              versioning: {
                downcast: (event) => ({
                  ...event,
                  metadata: { schemaVersion: 2 },
                }),
              },
            },
          },
        );
        await scheduler.advanceUntil(
          consumer.whenProcessed(result.lastEventGlobalPosition),
        );

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored, received);
      },
    );

    void it(
      'reactor changing top-level fields or metadata of a received message does not change the stored stream',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        await using consumer = eventStore.consumer({ scheduler });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          eachMessage: (event) => {
            Object.assign(event, { type: 'Tampered' });
            Object.assign(event.metadata, { streamName: 'tampered' });
          },
        });
        const { streamName, events } = guestStay();

        void consumer.start();

        await consumer.whenStarted();

        const result = await eventStore.appendToStream(streamName, events);
        const { events: beforeHandling } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        await scheduler.advanceUntil(
          consumer.whenProcessed(result.lastEventGlobalPosition),
        );

        const { events: afterHandling } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(beforeHandling, afterHandling);
      },
    );

    void it(
      'events of an append whose inline projection threw still reach the consumer',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        await using failingStore = getInMemoryEventStore({
          projections: [
            {
              type: 'inline',
              projection: {
                name: 'failing',
                canHandle: ['GuestCheckedIn', 'GuestCheckedOut'],
                handle: () => {
                  throw new Error('Projection failed');
                },
              },
            },
          ],
        });
        const consumer = failingStore.consumer({ scheduler });
        const received = collectingReactor(consumer);
        const { streamName, events } = guestStay();

        void consumer.start();

        await consumer.whenStarted();

        await assertThrowsAsync(() =>
          failingStore.appendToStream(streamName, events),
        );

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const { events: stored } =
          await failingStore.readStream<GuestStayEvent>(streamName);
        assertThatArray(stored).hasSize(2);
        assertDeepEqual(stored, received);
      },
    );

    void it(
      'an append that fails the expected-version check reaches no consumer',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        await using consumer = eventStore.consumer({ scheduler });
        const received = collectingReactor(consumer);
        const { streamName, events } = guestStay();

        void consumer.start();

        await consumer.whenStarted();

        await assertThrowsAsync(() =>
          eventStore.appendToStream(streamName, events, {
            expectedStreamVersion: 5n,
          }),
        );
        const result = await eventStore.appendToStream(streamName, [
          events[0]!,
        ]);
        await scheduler.advanceUntil(
          consumer.whenProcessed(result.lastEventGlobalPosition),
        );

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertThatArray(stored).hasSize(1);
        assertDeepEqual(stored, received);
      },
    );

    void it(
      'reactor checkpoint lives in the store database',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        await using consumer = eventStore.consumer({ scheduler });
        const processorId = uuid();
        collectingReactor(consumer, processorId);
        const { streamName, events } = guestStay();

        void consumer.start();

        await consumer.whenStarted();
        const result = await eventStore.appendToStream(streamName, events);
        await scheduler.advanceUntil(
          consumer.whenProcessed(result.lastEventGlobalPosition),
        );

        const checkpoint = await eventStore.database
          .collection<CheckpointDocument>('emt_processor_checkpoints')
          .findOne((d) => d._id === processorId);

        assertDeepEqual(
          {
            _id: processorId,
            lastCheckpoint: result.lastEventGlobalPosition,
            _version: 1n,
          },
          checkpoint,
        );
      },
    );
  });

  void describe('batching', () => {
    void it('batch size limits eachBatch', withDeadline, async () => {
      const scheduler = Scheduler.fixed();
      await using consumer = eventStore.consumer({
        scheduler,
        pulling: { batchSize: 2 },
      });
      const batches: ReadEvent<GuestStayEvent>[][] = [];
      consumer.reactor<GuestStayEvent>({
        processorId: uuid(),
        eachBatch: (messages) => {
          batches.push([...messages]);
        },
      });
      const guestId = uuid();
      const streamName = `guestStay-${guestId}`;
      const events: GuestStayEvent[] = Array.from({ length: 5 }, () => ({
        type: 'GuestCheckedIn',
        data: { guestId },
      }));
      await eventStore.appendToStream(streamName, events);

      void consumer.start();

      await scheduler.advanceUntil(consumer.whenCaughtUp());

      const { events: stored } =
        await eventStore.readStream<GuestStayEvent>(streamName);
      assertTrue(batches.every((batch) => batch.length <= 2));
      assertDeepEqual(stored, batches.flat());
    });

    void it(
      'batch deadline flushes a partial batch',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        await using consumer = eventStore.consumer({
          pulling: { batchSize: 10, batchDeadlineInMs: 20 },
          scheduler,
        });
        const batches: ReadEvent<GuestStayEvent>[][] = [];
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          eachBatch: (messages) => {
            batches.push([...messages]);
          },
        });
        const guestId = uuid();
        const streamName = `guestStay-${guestId}`;
        const events: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
          { type: 'GuestCheckedIn', data: { guestId } },
        ];

        void consumer.start();

        await consumer.whenStarted();
        await eventStore.appendToStream(streamName, events);

        await scheduler.advanceBy(20);

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual([stored], batches);
      },
    );
  });

  void describe('whenCaughtUp', () => {
    void it(
      'whenCaughtUp resolves after processing, and again after more appends',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        await using consumer = eventStore.consumer({ scheduler });
        const received = collectingReactor(consumer);
        const first = guestStay();
        const second = guestStay();

        void consumer.start();

        await eventStore.appendToStream(first.streamName, first.events);
        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const { events: firstStored } =
          await eventStore.readStream<GuestStayEvent>(first.streamName);
        assertDeepEqual(firstStored, received);

        await eventStore.appendToStream(second.streamName, second.events);
        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const { events: secondStored } =
          await eventStore.readStream<GuestStayEvent>(second.streamName);
        assertDeepEqual([...firstStored, ...secondStored], received);
      },
    );
  });

  void describe('projector', () => {
    type GuestSummary = {
      _id?: string;
      _version?: bigint;
      checkIns: number;
      checkOuts: number;
    };

    const guestSummaryProjection = inMemorySingleStreamProjection({
      collectionName: 'guestSummaries',
      canHandle: ['GuestCheckedIn', 'GuestCheckedOut'],
      initialState: (): GuestSummary => ({ checkIns: 0, checkOuts: 0 }),
      evolve: (
        document: GuestSummary,
        { type }: ReadEvent<GuestStayEvent>,
      ): GuestSummary =>
        type === 'GuestCheckedIn'
          ? { ...document, checkIns: document.checkIns + 1 }
          : { ...document, checkOuts: document.checkOuts + 1 },
    });

    void it(
      'projector on the store consumer updates the read model in the store database',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        await using consumer = eventStore.consumer({ scheduler });
        consumer.projector<GuestStayEvent>({
          processorId: uuid(),
          projection: guestSummaryProjection,
        });
        const { streamName, events } = guestStay();

        void consumer.start();

        await eventStore.appendToStream(streamName, events);
        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const summary = await eventStore.database
          .collection<GuestSummary>('guestSummaries')
          .findOne((d) => d._id === streamName);

        assertDeepEqual(
          {
            _id: streamName,
            _version: 2n,
            checkIns: 1,
            checkOuts: 1,
          },
          summary,
        );
      },
    );

    void it(
      'a projector with its own database writes there, not to the store database',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const ownDatabase = getInMemoryDatabase();
        await using consumer = eventStore.consumer({ scheduler });
        consumer.projector<GuestStayEvent>({
          processorId: uuid(),
          projection: guestSummaryProjection,
          connectionOptions: { database: ownDatabase },
        });
        const { streamName, events } = guestStay();

        void consumer.start();

        await eventStore.appendToStream(streamName, events);
        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const own = await ownDatabase
          .collection<GuestSummary>('guestSummaries')
          .findOne((d) => d._id === streamName);
        const inStore = await eventStore.database
          .collection<GuestSummary>('guestSummaries')
          .findOne((d) => d._id === streamName);

        assertDeepEqual(
          {
            _id: streamName,
            _version: 2n,
            checkIns: 1,
            checkOuts: 1,
          },
          own,
        );
        assertEqual(null, inStore);
      },
    );
  });

  void describe('workflow processor', () => {
    const now = Clock.nowDate();
    const initiateGroupCheckout = (
      groupCheckoutId: string,
      guestId: string,
    ): InitiateGroupCheckout => ({
      type: 'InitiateGroupCheckout',
      kind: 'Command',
      data: {
        groupCheckoutId,
        clerkId: 'clerk-1',
        guestStayAccountIds: [guestId],
        now,
      },
    });
    const handleWorkflow = WorkflowHandler({
      ...workflowOptions,
      separateInputInboxFromProcessing: true,
    });

    void it(
      'workflow output is appended to the same in-memory store',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const groupCheckoutId = uuid();
        const guestId = uuid();
        const inputMessageId = uuid();
        const storedMessageIds = [uuid(), uuid(), uuid()];
        const [storedInputMessageId] = storedMessageIds;
        const correlationId = uuid();
        const handlerTrace = { traceId: uuid(), spanId: uuid() };
        const processorTrace = { traceId: uuid(), spanId: uuid() };
        const appendedAt = new Date('2026-12-09T10:00:00Z');
        await using store = getInMemoryEventStore({
          observability: {
            tracer: noopTracer(),
            contextGenerator: testObservabilityContextGenerator({
              traceIds: uuid(),
              spanIds: uuid(),
              messageIds: storedMessageIds,
            }),
          },
          clock: { now: () => appendedAt.getTime() },
        });
        const consumer = store.consumer({ scheduler });
        consumer.workflowProcessor<
          GroupCheckoutInput,
          GroupCheckout,
          GroupCheckoutOutput
        >({
          ...workflowOptions,
          separateInputInboxFromProcessing: true,
          processorId: uuid(),
          observability: {
            tracer: noopTracer(),
            contextGenerator: testObservabilityContextGenerator({
              traceIds: processorTrace.traceId,
              spanIds: processorTrace.spanId,
            }),
          },
        });

        void consumer.start();

        await WorkflowHandler({
          ...workflowOptions,
          separateInputInboxFromProcessing: true,
          observability: {
            tracer: noopTracer(),
            contextGenerator: testObservabilityContextGenerator({
              traceIds: handlerTrace.traceId,
              spanIds: handlerTrace.spanId,
              messageIds: inputMessageId,
              correlationIds: correlationId,
            }),
          },
        })(store, initiateGroupCheckout(groupCheckoutId, guestId));
        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const workflowStream = workflowStreamName({
          workflowName: GroupCheckoutWorkflow.name,
          workflowId: groupCheckoutId,
        });
        const { events: output } = await store.readStream(workflowStream);

        const stored = (
          index: number,
          type: string,
          kind: 'Command' | 'Event',
          data: unknown,
          metadata: Record<string, unknown>,
        ) => {
          const globalPosition = bigIntProcessorCheckpoint(BigInt(index + 1));
          return {
            type,
            data,
            kind,
            schemaVersion: 1,
            metadata: {
              ...metadata,
              streamName: workflowStream,
              messageId: storedMessageIds[index],
              streamPosition: BigInt(index + 1),
              globalPosition,
              checkpoint: globalPosition,
              correlationId,
              timestamp: appendedAt,
            },
          };
        };

        assertDeepEqual<unknown>(
          [
            stored(
              0,
              'GroupCheckoutWorkflow:InitiateGroupCheckout',
              'Command',
              {
                groupCheckoutId,
                clerkId: 'clerk-1',
                guestStayAccountIds: [guestId],
                now,
              },
              {
                originalMessageId: inputMessageId,
                input: true,
                action: 'InitiatedBy',
                causationId: inputMessageId,
                ...handlerTrace,
              },
            ),
            stored(
              1,
              'GroupCheckoutInitiated',
              'Event',
              {
                groupCheckoutId,
                guestStayAccountIds: [guestId],
                initiatedAt: now,
                clerkId: 'clerk-1',
              },
              {
                action: 'Published',
                causationId: storedInputMessageId,
                ...processorTrace,
              },
            ),
            stored(
              2,
              'CheckOut',
              'Command',
              { guestStayAccountId: guestId, groupCheckoutId },
              {
                now,
                action: 'Sent',
                causationId: storedInputMessageId,
                ...processorTrace,
              },
            ),
          ],
          output,
        );
      },
    );

    void it(
      'workflow checkpoint is stored in the store database',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const groupCheckoutId = uuid();
        const processorId = uuid();
        await using consumer = eventStore.consumer({ scheduler });
        consumer.workflowProcessor<
          GroupCheckoutInput,
          GroupCheckout,
          GroupCheckoutOutput
        >({
          ...workflowOptions,
          separateInputInboxFromProcessing: true,
          processorId,
        });

        void consumer.start();

        await handleWorkflow(
          eventStore,
          initiateGroupCheckout(groupCheckoutId, uuid()),
        );
        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const checkpoint = await eventStore.database
          .collection<CheckpointDocument>('emt_processor_checkpoints')
          .findOne((d) => d._id === processorId);

        assertDeepEqual(
          {
            _id: processorId,
            lastCheckpoint: bigIntProcessorCheckpoint(1n),
            _version: 1n,
          },
          checkpoint,
        );
      },
    );

    void it(
      'workflow checkpoint is not stored when checkpoints are DISABLED',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const groupCheckoutId = uuid();
        const processorId = uuid();
        await using consumer = eventStore.consumer({ scheduler });
        consumer.workflowProcessor<
          GroupCheckoutInput,
          GroupCheckout,
          GroupCheckoutOutput
        >({
          ...workflowOptions,
          separateInputInboxFromProcessing: true,
          processorId,
          checkpoints: 'DISABLED',
        });

        void consumer.start();

        await handleWorkflow(
          eventStore,
          initiateGroupCheckout(groupCheckoutId, uuid()),
        );
        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const checkpoint = await eventStore.database
          .collection<CheckpointDocument>('emt_processor_checkpoints')
          .findOne((d) => d._id === processorId);

        assertEqual(null, checkpoint);
      },
    );
  });

  void describe('lifecycle hooks and checkpoint reset', () => {
    void it('forwards hooks.onStop and runs it with stopped status', async () => {
      const scheduler = Scheduler.fixed();
      const { streamName, events } = guestStay();
      await eventStore.appendToStream(streamName, events);

      const observed: string[] = [];
      await using consumer = eventStore.consumer({
        scheduler,
        stopWhen: { noMessagesLeft: true },
        hooks: {
          onStop: () => {
            observed.push(consumer.status);
            return Promise.resolve();
          },
        },
      });
      collectingReactor(consumer);

      await scheduler.advanceUntil(consumer.start());

      assertDeepEqual(['stopped'], observed);
    });

    void it('replays all messages after stop, checkpointer reset, and restart on an unlocked processor', async () => {
      const scheduler = Scheduler.fixed();
      const guestId = uuid();
      const streamName = `guestStay-${guestId}`;
      await eventStore.appendToStream<GuestStayEvent>(streamName, [
        { type: 'GuestCheckedIn', data: { guestId } },
        { type: 'GuestCheckedOut', data: { guestId } },
        { type: 'GuestCheckedIn', data: { guestId } },
      ]);

      const checkpointer = inMemoryCheckpointer({
        database: eventStore.database,
      });
      const handled: GuestStayEvent[] = [];

      await using consumer = eventStore.consumer({ scheduler });
      consumer.reactor<GuestStayEvent>({
        processorId: 'p1',
        checkpoints: checkpointer,
        eachMessage: (event) => {
          handled.push(event);
        },
      });

      const firstRun = consumer.start();
      await consumer.whenStarted();
      await scheduler.advanceUntil(
        consumer.whenProcessed(bigIntProcessorCheckpoint(3n)),
      );
      await consumer.stop();
      await firstRun;

      assertEqual(3, handled.length);

      await checkpointer.reset({ processorId: 'p1' }, { session: {} });

      const secondRun = consumer.start();
      await consumer.whenStarted();
      await scheduler.advanceUntil(
        consumer.whenProcessed(bigIntProcessorCheckpoint(3n)),
      );
      await consumer.stop();
      await secondRun;

      assertEqual(6, handled.length);
    });
  });
});
