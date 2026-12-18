import { v7 as uuid } from 'uuid';
import { describe, it } from 'vitest';
import { CommandHandler } from '../commandHandling';
import {
  DefaultConsumerBatchDeadlineInMs,
  type MessageConsumer,
} from '../consumers';
import { EmmettError } from '../errors';
import {
  getInMemoryEventStore,
  isExpectedVersionConflictError,
  STREAM_DOES_NOT_EXIST,
  type EventStore,
  type EventStoreSession,
  type EventStoreSessionFactory,
} from '../eventStore';
import { DefaultMessageHandlerRetryOptions, type Event } from '../typing';
import { Scheduler } from '../utils';
import { NoRetries } from '../resiliency';
import { Clock } from '../utils/clock';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertMatches,
  assertThrowsAsync,
  assertTrue,
} from './assertions';
import { seededRandom } from './seededRandom';
import {
  EventStoreBehaviours,
  WrapEventStore,
  type EventStoreBehaviour,
} from './wrapEventStore';

type SomethingHappened = Event<'Did', { something: string }>;

type Entity = { something: string };

const initialState = (): Entity => ({ something: 'Meh' });

const evolve = (_entity: Entity, _event: SomethingHappened): Entity => ({
  something: 'Nothing',
});

const handle = CommandHandler<Entity, SomethingHappened>({
  evolve,
  initialState,
  retry: { ...DefaultMessageHandlerRetryOptions, minTimeout: 1 },
});

const event: SomethingHappened = {
  type: 'Did',
  data: { something: 'Yes!' },
};

/**
 * Mirrors a store that opens a session per command - PostgreSQL does this. The
 * session yields its own store instance, not the one the caller was holding.
 */
const withSessionSupport = <Store extends EventStore>(
  eventStore: Store,
): Store & EventStoreSessionFactory<Store> => ({
  ...eventStore,
  withSession: (callback) =>
    callback({ eventStore, close: () => Promise.resolve() }),
});

void describe('WrapEventStore', () => {
  void it('records events appended by a command handler', async () => {
    // Given
    await using eventStore = WrapEventStore(getInMemoryEventStore());

    // When
    await handle(eventStore, 'stream-1', () => [event]);

    // Then
    assertMatches(
      [['stream-1', [event]]],
      Array.from(eventStore.appendedEvents.values()),
    );
  });

  void it('records events appended by a command handler through a session', async () => {
    // Given
    const eventStore = WrapEventStore(
      withSessionSupport(getInMemoryEventStore()),
    );

    // When
    await handle(eventStore, 'stream-2', () => [event]);

    // Then
    assertMatches(
      [['stream-2', [event]]],
      Array.from(eventStore.appendedEvents.values()),
    );
  });

  void it('passes the session options to the wrapped store', async () => {
    // Given
    await using inner = getInMemoryEventStore();
    const receivedOptions: unknown[] = [];
    const eventStore = WrapEventStore({
      ...inner,
      withSession: <T>(
        callback: (session: EventStoreSession<typeof inner>) => Promise<T>,
        options?: { transaction: string },
      ): Promise<T> => {
        receivedOptions.push(options);
        return callback({
          eventStore: inner,
          close: () => Promise.resolve(),
        });
      },
    });

    // When
    await eventStore.withSession(() => Promise.resolve(), {
      transaction: 'opened by the caller',
    });

    // Then
    assertDeepEqual([{ transaction: 'opened by the caller' }], receivedOptions);
  });

  void describe('behaviours', () => {
    void it('makes the next appends conflict until the command handler retries enough', async () => {
      // Given
      // #region conflicts-on-the-next-appends
      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      await using eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [conflicts],
      });

      conflicts.times(2);
      await handle(eventStore, 'stream-3', () => [event]);
      // #endregion conflicts-on-the-next-appends

      // Then
      assertMatches(
        [['stream-3', [event]]],
        Array.from(eventStore.appendedEvents.values()),
      );
    });

    void it('makes the next appends conflict also when the command handler appends through a session', async () => {
      // Given
      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      const eventStore = WrapEventStore(
        withSessionSupport(getInMemoryEventStore()),
        { behaviours: [conflicts] },
      );

      conflicts.times(1);

      // When / Then
      await assertThrowsAsync(
        () =>
          handle(eventStore, 'stream-4', () => [event], { retry: NoRetries }),
        isExpectedVersionConflictError,
      );
    });

    void it('stops conflicting once the set number of appends conflicted', async () => {
      // Given
      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      await using eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [conflicts],
      });

      conflicts.times(1);

      // When
      await assertThrowsAsync(
        () => eventStore.appendToStream('stream-5', [event]),
        isExpectedVersionConflictError,
      );
      await eventStore.appendToStream('stream-5', [event]);

      // Then
      assertMatches(
        [['stream-5', [event]]],
        Array.from(eventStore.appendedEvents.values()),
      );
    });

    void it('reports the expected version of the append it makes conflict', async () => {
      // Given
      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      await using eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [conflicts],
      });

      conflicts.times(1);

      // When / Then
      await assertThrowsAsync(
        () =>
          eventStore.appendToStream('stream-6', [event], {
            expectedStreamVersion: STREAM_DOES_NOT_EXIST,
          }),
        (error) =>
          isExpectedVersionConflictError(error) &&
          error.expected === STREAM_DOES_NOT_EXIST &&
          error.message ===
            "The append to 'stream-6' conflicted, as conflictsOnTheNextAppends set up",
      );
    });

    void it('fails the next calls of any method with the given error and then recovers', async () => {
      // Given
      const failures = EventStoreBehaviours.failsOnTheNextCalls();
      await using eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [failures],
      });
      const unavailable = new EmmettError('The store is unavailable');

      failures.times(4, unavailable);

      // When
      for (const call of [
        () => eventStore.readStream('stream-7'),
        () =>
          eventStore.aggregateStream('stream-7', {
            evolve,
            initialState,
          }),
        () => eventStore.streamExists('stream-7'),
        () => eventStore.appendToStream('stream-7', [event]),
      ])
        await assertThrowsAsync(call, (error) => error === unavailable);
      await eventStore.appendToStream('stream-7', [event]);

      // Then
      assertMatches(
        [['stream-7', [event]]],
        Array.from(eventStore.appendedEvents.values()),
      );
    });

    void it('fails the next calls through a session too', async () => {
      // Given
      const failures = EventStoreBehaviours.failsOnTheNextCalls();
      const eventStore = WrapEventStore(
        withSessionSupport(getInMemoryEventStore()),
        { behaviours: [failures] },
      );

      failures.times(1);

      // When / Then
      await assertThrowsAsync(
        () =>
          handle(eventStore, 'stream-8', () => [event], { retry: NoRetries }),
        (error) => error.message === 'The event store is unavailable',
      );
    });

    void it('fails transiently after two to four calls, never twice in a row', async () => {
      // Given
      await using eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [
          EventStoreBehaviours.failsTransiently({ random: () => 0 }),
        ],
      });
      const failed: boolean[] = [];

      // When
      for (let call = 0; call < 6; call++)
        failed.push(
          await eventStore.readStream('stream-11').then(
            () => false,
            () => true,
          ),
        );

      // Then
      assertDeepEqual([false, true, false, true, false, true], failed);
    });

    void it('waits up to four calls before the next transient failure', async () => {
      // Given
      await using eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [
          EventStoreBehaviours.failsTransiently({ random: () => 0.99 }),
        ],
      });
      const failed: boolean[] = [];

      // When
      for (let call = 0; call < 8; call++)
        failed.push(
          await eventStore.streamExists('stream-12').then(
            () => false,
            () => true,
          ),
        );

      // Then
      assertDeepEqual(
        [false, false, false, true, false, false, false, true],
        failed,
      );
    });

    void it('fails transiently with the given error', async () => {
      // Given
      const timeout = new EmmettError('The store timed out');
      await using eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [
          EventStoreBehaviours.failsTransiently({
            random: () => 0,
            error: timeout,
          }),
        ],
      });

      await eventStore.appendToStream('stream-13', [event]);

      // When / Then
      await assertThrowsAsync(
        () => eventStore.appendToStream('stream-13', [event]),
        (error) => error === timeout,
      );
    });

    void it('does not fail the setup of a test', async () => {
      // Given
      const failures = EventStoreBehaviours.failsOnTheNextCalls();
      await using eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [failures],
      });

      failures.times(1);
      await eventStore.setup('stream-9', [event]);

      // When / Then
      await assertThrowsAsync(
        () => eventStore.readStream('stream-9'),
        (error) => error.message === 'The event store is unavailable',
      );
    });

    void it('decorates the store with a custom behaviour', async () => {
      // Given
      // #region custom-behaviour
      const appends: [string, Event[]][] = [];
      const recordsAppends: EventStoreBehaviour = {
        decorate: (eventStore) => ({
          ...eventStore,
          appendToStream: (streamName, events, options) => {
            appends.push([streamName, events]);
            return eventStore.appendToStream(streamName, events, options);
          },
        }),
      };

      await using eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [recordsAppends],
      });
      // #endregion custom-behaviour

      // When
      await eventStore.appendToStream('stream-10', [event]);

      // Then
      assertDeepEqual([['stream-10', [event]]], appends);
    });
  });

  void describe('consumer behaviours', () => {
    const happened = (something: string): SomethingHappened => ({
      type: 'Did',
      data: { something },
    });

    const consuming = async (
      consumer: MessageConsumer,
      steps: () => Promise<void>,
    ) => {
      void consumer.start();

      await consumer.whenStarted();
      await steps();
    };

    void it('records the messages the source delivers', async () => {
      const scheduler = Scheduler.fixed();
      // Given
      const deliveries = EventStoreBehaviours.recordsDeliveries();
      await using eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [deliveries],
      });
      const consumer = eventStore.consumer<SomethingHappened>({ scheduler });
      consumer.reactor({ processorId: uuid(), eachMessage: () => {} });

      // When
      await consuming(consumer, async () => {
        await eventStore.appendToStream('stream-25', [
          happened('first'),
          happened('second'),
        ]);
        await scheduler.advanceUntil(consumer.whenCaughtUp());
      });

      // Then
      assertDeepEqual(
        [{ something: 'first' }, { something: 'second' }],
        deliveries.messages.map(({ data }) => data),
      );
    });

    const deliveriesOf = async (
      behaviour: EventStoreBehaviour,
      streamName: string,
      count: number,
    ) => {
      const deliveries = EventStoreBehaviours.recordsDeliveries();
      await using eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [behaviour, deliveries],
      });
      const scheduler = Scheduler.fixed();
      const consumer = eventStore.consumer<SomethingHappened>({ scheduler });
      consumer.reactor({ processorId: uuid(), eachMessage: () => {} });

      await consuming(consumer, async () => {
        await eventStore.appendToStream(
          streamName,
          Array.from({ length: count }, (_, index) => happened(`${index + 1}`)),
        );
        await scheduler.advanceUntil(consumer.whenCaughtUp());
      });

      return deliveries.messages.map(
        ({ data }) => (data as SomethingHappened['data']).something,
      );
    };

    void it('delivers a message twice every two to four messages when given random', async () => {
      // When
      const delivered = await deliveriesOf(
        EventStoreBehaviours.deliversTwice({ random: () => 0 }),
        'stream-30',
        6,
      );

      // Then
      assertDeepEqual(['1', '2', '2', '3', '4', '4', '5', '6', '6'], delivered);
    });

    void it('delivers the same messages twice for the same seed', async () => {
      // Given
      const run = (streamName: string) =>
        deliveriesOf(
          EventStoreBehaviours.deliversTwice({ random: seededRandom(42) }),
          streamName,
          20,
        );

      // When
      const first = await run('stream-31');
      const second = await run('stream-32');

      // Then
      assertDeepEqual(second, first);
      assertTrue(first.length > 20);
    });

    void it('holds a message back every two to four messages when given random', async () => {
      // Given
      const clock = Clock.fixed(0);
      const scheduler = Scheduler.fixed(clock);
      const handledAt: number[] = [];
      const lateDelivery = EventStoreBehaviours.deliversLate({
        delayInMs: 100,
        random: () => 0,
        scheduler,
      });
      await using eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [lateDelivery],
      });
      const consumer = eventStore.consumer<SomethingHappened>({ scheduler });
      consumer.reactor({
        processorId: uuid(),
        eachMessage: () => {
          handledAt.push(clock.now());
        },
      });

      // When
      await consuming(consumer, async () => {
        await eventStore.appendToStream('stream-33', [
          happened('1'),
          happened('2'),
        ]);
        await scheduler.advanceBy(1_000);
      });

      // Then
      assertDeepEqual(
        [
          DefaultConsumerBatchDeadlineInMs,
          100 + DefaultConsumerBatchDeadlineInMs,
        ],
        handledAt,
      );
    });

    void it('skips a message delivered twice in a processor with checkpoints', async () => {
      const scheduler = Scheduler.fixed();
      // #region delivers-twice
      const redelivery = EventStoreBehaviours.deliversTwice();
      const deliveries = EventStoreBehaviours.recordsDeliveries();
      await using eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [redelivery, deliveries],
      });
      const handled: string[] = [];
      const consumer = eventStore.consumer<SomethingHappened>({ scheduler });
      consumer.reactor({
        processorId: uuid(),
        eachMessage: (message) => {
          handled.push(message.data.something);
        },
      });

      void consumer.start();
      await consumer.whenStarted();

      redelivery.times(1);
      await eventStore.appendToStream('stream-20', [
        happened('first'),
        happened('second'),
      ]);
      await scheduler.advanceUntil(consumer.whenCaughtUp());

      assertEqual(3, deliveries.messages.length);
      assertDeepEqual(['first', 'second'], handled);
      // #endregion delivers-twice
    });

    void it('skips a message delivered twice also with the behaviours given to the consumer', async () => {
      const scheduler = Scheduler.fixed();
      // Given
      const redelivery = EventStoreBehaviours.deliversTwice();
      const deliveries = EventStoreBehaviours.recordsDeliveries();
      await using eventStore = getInMemoryEventStore();
      const handled: string[] = [];
      const consumer = eventStore.consumer<SomethingHappened>({
        scheduler,
        behaviours: [redelivery, deliveries],
      });
      consumer.reactor({
        processorId: uuid(),
        eachMessage: (message) => {
          handled.push(message.data.something);
        },
      });

      redelivery.times(1);

      // When
      await consuming(consumer, async () => {
        await eventStore.appendToStream('stream-21', [happened('first')]);
        await scheduler.advanceUntil(consumer.whenCaughtUp());
      });

      // Then
      assertEqual(2, deliveries.messages.length);
      assertDeepEqual(['first'], handled);
    });

    void it('fails the next reads of the consumer with the given error', async () => {
      // Given
      const readFailures = EventStoreBehaviours.failsOnTheNextReads();
      await using eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [readFailures],
      });
      const unavailable = new EmmettError('The source is unavailable');
      const consumer = eventStore.consumer<SomethingHappened>();
      consumer.reactor({ processorId: uuid(), eachMessage: () => {} });

      readFailures.times(1, unavailable);

      // When / Then
      await assertThrowsAsync(
        () => consumer.start(),
        (error) => error === unavailable,
      );
    });

    void it('handles the message again when storing its checkpoint failed', async () => {
      const scheduler = Scheduler.fixed();
      // Given
      const checkpointFailures =
        EventStoreBehaviours.failsOnTheNextCheckpoints();
      await using eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [checkpointFailures],
      });
      const handled: string[] = [];
      const consumer = eventStore.consumer<SomethingHappened>({ scheduler });
      consumer.reactor({
        processorId: uuid(),
        retry: { retries: 1, minTimeout: 1, factor: 1 },
        eachMessage: (message) => {
          handled.push(message.data.something);
        },
      });

      checkpointFailures.times(1);

      // When
      await consuming(consumer, async () => {
        await eventStore.appendToStream('stream-22', [happened('first')]);
        await scheduler.advanceUntil(consumer.whenCaughtUp());
      });

      // Then
      assertDeepEqual(['first', 'first'], handled);
    });

    void it('makes the appends of a reactor conflict until it retries enough', async () => {
      const scheduler = Scheduler.fixed();
      // Given
      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      await using eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [conflicts],
      });
      let attempts = 0;
      const consumer = eventStore.consumer<SomethingHappened>({ scheduler });
      consumer.reactor({
        processorId: uuid(),
        canHandle: ['Did'],
        eachMessage: async (message, context) => {
          if (message.metadata.streamName !== 'stream-23') return;
          attempts++;
          await handle(
            context.session.messageStore,
            'reactions-23',
            () => [{ type: message.type, data: message.data }],
            { retry: NoRetries },
          );
        },
      });

      conflicts.times(1);

      // When
      await consuming(consumer, async () => {
        await eventStore.setup('stream-23', [happened('first')]);
        await scheduler.advanceUntil(consumer.whenCaughtUp());
      });

      // Then
      const { events } = await eventStore.readStream('reactions-23');
      assertEqual(2, attempts);
      assertEqual(1, events.length);
    });

    void it('pauses a processor after it handled a message and before it stores the checkpoint, until the test resumes it', async () => {
      // Given
      const paused = EventStoreBehaviours.pausesBeforeTheNextCheckpoint();
      await using eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [paused],
      });
      const handled: string[] = [];
      const scheduler = Scheduler.fixed();
      const consumer = eventStore.consumer<SomethingHappened>({ scheduler });
      const processor = consumer.reactor({
        processorId: uuid(),
        eachMessage: (message) => {
          handled.push(message.data.something);
        },
      });
      let processed = false;

      // When / Then
      await consuming(consumer, async () => {
        const { lastEventGlobalPosition } = await eventStore.appendToStream(
          'stream-25',
          [happened('first')],
        );
        const processing = processor
          .whenProcessed(lastEventGlobalPosition)
          .then(() => {
            processed = true;
          });

        await scheduler.advanceUntil(paused.reached);
        assertDeepEqual(['first'], handled);
        assertFalse(processed);

        paused.resume();
        await scheduler.advanceUntil(processing);
        assertTrue(processed);
      });
    });

    void it('delivers the next message late', async () => {
      // Given
      const scheduler = Scheduler.fixed();
      const lateDelivery = EventStoreBehaviours.deliversLate({
        delayInMs: 1000,
        scheduler,
      });
      await using eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [lateDelivery],
      });
      const handled: string[] = [];
      const consumer = eventStore.consumer<SomethingHappened>({ scheduler });
      consumer.reactor({
        processorId: uuid(),
        eachMessage: (message) => {
          handled.push(message.data.something);
        },
      });

      lateDelivery.times(1);

      // When / Then
      await consuming(consumer, async () => {
        await eventStore.appendToStream('stream-24', [happened('first')]);

        await lateDelivery.held;
        await scheduler.advanceBy(999);
        assertDeepEqual([], handled);

        await scheduler.advanceBy(1 + DefaultConsumerBatchDeadlineInMs);
        assertDeepEqual(['first'], handled);
      });
    });
  });
});
