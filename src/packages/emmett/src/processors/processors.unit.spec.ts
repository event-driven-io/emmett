import { v7 as uuid } from 'uuid';
import { beforeEach, describe, it, onTestFinished } from 'vitest';
import { EmmettError, isTransientError, TransientError } from '../errors';
import { CommandHandler } from '../commandHandling';
import {
  ExpectedVersionConflictError,
  getInMemoryEventStore,
} from '../eventStore';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertMatches,
  assertOk,
  EventStoreBehaviours,
  WrapEventStore,
  assertRejects,
  assertTrue,
} from '../testing';
import { heapUsedAfterCollecting } from '../testing/garbageCollection.testHelpers';
import {
  DefaultMessageHandlerRetryOptions,
  type Event,
  type ReadEventMetadata,
  type RecordedMessage,
} from '../typing';
import { asyncAwaiter, Clock, Scheduler } from '../utils';
import { NoRetries, type AsyncRetryOptions } from '../resiliency';
import { isString } from '../validation';
import {
  bigIntProcessorCheckpoint,
  ProcessorCheckpoint,
  type Checkpointer,
} from './checkpoints';
import {
  defaultProcessingMessageProcessingScope,
  MessageProcessor,
  projector,
  reactor,
  type MessageProcessingScope,
} from './processors';

type TestEvent = Event<'test', { counter: number }>;

type Metadata = ReadEventMetadata & {
  globalPosition: bigint;
  streamPosition: bigint;
};

const message = (counter: number): RecordedMessage<TestEvent, Metadata> => ({
  type: 'test',
  kind: 'Event',
  schemaVersion: 1,
  data: { counter },
  metadata: {
    streamName: 'test',
    messageId: uuid(),
    checkpoint: bigIntProcessorCheckpoint(BigInt(counter)),
    globalPosition: BigInt(counter),
    streamPosition: BigInt(counter),
  },
});

const database = ({ rollsBackErrors }: { rollsBackErrors: boolean }) => {
  let committed: ProcessorCheckpoint | null = null;
  let written: ProcessorCheckpoint | null = null;

  const checkpointer: Checkpointer<TestEvent, Metadata> = {
    read: () => Promise.resolve({ lastCheckpoint: committed }),
    store: (options) => {
      written = bigIntProcessorCheckpoint(
        options.message.metadata.globalPosition,
      );
      return Promise.resolve({ success: true, newCheckpoint: written });
    },
    reset: (options) => {
      committed =
        options.toPosition === undefined || options.toPosition === 'BEGINNING'
          ? null
          : options.toPosition;
      written = committed;
      return Promise.resolve({ success: true, newCheckpoint: committed });
    },
  };

  const processingScope: MessageProcessingScope = async (
    handler,
    partialContext,
  ) => {
    written = committed;
    const result = await defaultProcessingMessageProcessingScope(
      handler,
      partialContext,
    );
    if (!rollsBackErrors || !MessageProcessor.result.isError(result))
      committed = written;
    return result;
  };

  return { checkpointer, processingScope };
};

const failingOnTheSecondMessage = (handled: number[], times: number) => {
  let failures = 0;

  return (received: RecordedMessage<TestEvent, Metadata>) => {
    handled.push(received.data.counter);
    if (received.data.counter !== 2 || failures === times)
      return Promise.resolve();

    failures++;
    return Promise.reject(new EmmettError('boom'));
  };
};

void describe('Processors', () => {
  void describe('reactor', () => {
    void it('should create reactor with default options', () => {
      // Given
      const processorId = uuid();

      // When
      const processor = reactor({
        processorId,
        eachMessage: () => Promise.resolve(),
      });

      // Then
      assertMatches(
        {
          id: processorId,
          type: 'reactor',
        },
        processor,
      );
      assertOk(isString(processor.instanceId));
    });

    void it('should call onStart hook on start', async () => {
      // Given
      const processorId = uuid();
      let onStartCalled = false;

      await using processor = reactor({
        processorId,
        eachMessage: () => Promise.resolve(),
        hooks: {
          onStart: () => {
            onStartCalled = true;
            return Promise.resolve();
          },
        },
      });

      // When
      await processor.start();

      // Then
      assertEqual(true, onStartCalled);
    });

    void it('should call onClose hook on close', async () => {
      // Given
      const processorId = uuid();
      let onCloseCalled = false;

      const processor = reactor({
        processorId,
        eachMessage: () => Promise.resolve(),
        hooks: {
          onClose: () => {
            onCloseCalled = true;
            return Promise.resolve();
          },
        },
      });

      await processor.start();

      // When
      await processor.close();

      // Then
      assertEqual(true, onCloseCalled);
    });

    void it('runs the close hook once when it is closed twice at the same time', async () => {
      // Given
      let closeHookCalls = 0;
      const processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        hooks: {
          onClose: () => {
            closeHookCalls++;
            return Promise.resolve();
          },
        },
      });

      await processor.start();

      // When
      await Promise.all([processor.close(), processor.close()]);

      // Then
      assertEqual(1, closeHookCalls);
    });

    void it('runs the close hook when it leaves an await using block', async () => {
      // Given
      let closeHookCalls = 0;
      {
        await using processor = reactor({
          processorId: uuid(),
          eachMessage: () => Promise.resolve(),
          hooks: {
            onClose: () => {
              closeHookCalls++;
              return Promise.resolve();
            },
          },
        });

        await processor.start();
      }

      // Then
      assertEqual(1, closeHookCalls);
    });

    void it('runs the close hook again when it is closed after it was started again', async () => {
      // Given
      let closeHookCalls = 0;
      const processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        hooks: {
          onClose: () => {
            closeHookCalls++;
            return Promise.resolve();
          },
        },
      });

      await processor.start();
      await processor.close();
      await processor.start();

      // When
      await processor.close();

      // Then
      assertEqual(2, closeHookCalls);
    });

    void it('should set isActive to false when close is called', async () => {
      // Given
      const processorId = uuid();
      const processor = reactor({
        processorId,
        eachMessage: () => Promise.resolve(),
      });

      // When
      await processor.start();
      assertEqual(true, processor.isActive);

      await processor.close();

      // Then
      assertEqual(false, processor.isActive);
    });

    // TODO: Fix this when active is aligned in close method
    void it.skip('should be idempotent - calling close multiple times is safe', async () => {
      // Given
      const processorId = uuid();
      let closeCount = 0;

      const processor = reactor({
        processorId,
        eachMessage: () => Promise.resolve(),
        hooks: {
          onClose: () => {
            closeCount++;
            return Promise.resolve();
          },
        },
      });

      await processor.start();

      // When
      await processor.close();
      await processor.close();
      await processor.close();

      // Then
      assertEqual(1, closeCount);
    });

    void it('should work even without onClose hook', async () => {
      // Given
      const processorId = uuid();
      const processor = reactor({
        processorId,
        eachMessage: () => Promise.resolve(),
      });

      await processor.start();

      // When/Then - should not throw
      await processor.close();
      assertEqual(false, processor.isActive);
    });

    void it('should automatically close on SIGTERM', async () => {
      // Given
      const processorId = uuid();
      let closeCalled = false;

      const processor = reactor({
        processorId,
        eachMessage: () => Promise.resolve(),
        hooks: {
          onClose: () => {
            closeCalled = true;
            return Promise.resolve();
          },
        },
      });

      await processor.start();
      assertEqual(true, processor.isActive);

      // When - emit SIGTERM
      process.emit('SIGTERM');

      await Promise.resolve();

      // Then
      assertEqual(false, processor.isActive);
      assertEqual(true, closeCalled);
    });

    void it('should automatically close on SIGINT', async () => {
      // Given
      const processorId = uuid();
      const processor = reactor({
        processorId,
        eachMessage: () => Promise.resolve(),
      });

      await processor.start();
      assertEqual(true, processor.isActive);

      // When
      process.emit('SIGINT');
      await Promise.resolve();

      // Then
      assertEqual(false, processor.isActive);
    });

    void it('should pass startOptions to onClose hook on SIGTERM', async () => {
      // Given
      const processorId = uuid();
      let receivedContext: Record<string, unknown> | undefined;

      const startOptions = {
        connectionString: 'postgresql://localhost:5432/testdb',
      };

      const processor = reactor({
        processorId,
        eachMessage: () => Promise.resolve(),
        hooks: {
          onClose: (context) => {
            receivedContext = context;
            return Promise.resolve();
          },
        },
      });

      await processor.start(startOptions);

      // When - emit SIGTERM
      process.emit('SIGTERM');
      await Promise.resolve();

      // Then - onClose should have received the connection context
      assertOk(receivedContext !== undefined);
      assertEqual(
        'postgresql://localhost:5432/testdb',
        receivedContext!.connectionString,
      );
    });

    void it('should cleanup signal handlers when closed manually', async () => {
      // Given
      const processorId = uuid();
      let closeCount = 0;

      const processor = reactor({
        processorId,
        eachMessage: () => Promise.resolve(),
        hooks: {
          onClose: () => {
            closeCount++;
            return Promise.resolve();
          },
        },
      });

      await processor.start();

      // When - close manually
      await processor.close();
      assertEqual(1, closeCount);
      assertEqual(false, processor.isActive);

      // Then - signal should not trigger another close
      process.emit('SIGTERM');
      await Promise.resolve();
      assertEqual(1, closeCount);
    });

    void it('should release shutdown signal listeners when closed after being restarted from a stop', async () => {
      // Given
      const sigtermListeners = process.listeners('SIGTERM');
      const sigintListeners = process.listeners('SIGINT');
      onTestFinished(() => {
        for (const listener of process.listeners('SIGTERM'))
          if (!sigtermListeners.includes(listener))
            process.off('SIGTERM', listener);
        for (const listener of process.listeners('SIGINT'))
          if (!sigintListeners.includes(listener))
            process.off('SIGINT', listener);
      });

      const processor = reactor<TestEvent>({
        processorId: uuid(),
        eachMessage: () => ({ type: 'STOP' }),
      });

      const stoppingEvent: RecordedMessage<
        TestEvent,
        ReadEventMetadata & { globalPosition: bigint; streamPosition: bigint }
      > = {
        type: 'test',
        kind: 'Event',
        schemaVersion: 1,
        data: { counter: 1 },
        metadata: {
          streamName: 'test-stream',
          messageId: uuid(),
          checkpoint: bigIntProcessorCheckpoint(1n),
          globalPosition: 1n,
          streamPosition: 1n,
        },
      };

      // When - stopped by its handler and restarted a few times, then closed
      for (let i = 0; i < 3; i++) {
        await processor.start();
        await processor.handle([stoppingEvent], {});
        assertEqual(false, processor.isActive);
      }
      await processor.close();

      // Then
      assertEqual(
        sigtermListeners.length,
        process.listenerCount('SIGTERM'),
        'SIGTERM listeners leaked',
      );
      assertEqual(
        sigintListeners.length,
        process.listenerCount('SIGINT'),
        'SIGINT listeners leaked',
      );
    });

    [
      { name: 'not defined' },
      { canHandle: undefined, name: 'undefined' },
      { canHandle: ['test'], name: 'array with matching event type' },
      {
        canHandle: ['test', 'some other type'],
        name: 'array with multiple event types including matching',
      },
    ].forEach(({ canHandle, name }) => {
      void it(`should call eachMessage for each message in handle (${name})`, async () => {
        // Given
        const processorId = uuid();
        const handledMessages: RecordedMessage[] = [];

        await using processor = reactor({
          processorId,
          canHandle,
          eachMessage: (message) => {
            handledMessages.push(message);
            return Promise.resolve();
          },
        });

        const event1: TestEvent = { type: 'test', data: { counter: 1 } };
        const event2: TestEvent = { type: 'test', data: { counter: 2 } };

        const recordedEvents: RecordedMessage<
          TestEvent,
          ReadEventMetadata & { globalPosition: bigint; streamPosition: bigint }
        >[] = [
          {
            ...event1,
            kind: 'Event',
            schemaVersion: 1,
            metadata: {
              streamName: 'test-stream',
              messageId: uuid(),
              checkpoint: bigIntProcessorCheckpoint(1n),
              globalPosition: 1n,
              streamPosition: 1n,
            },
          },
          {
            ...event2,
            kind: 'Event',
            schemaVersion: 1,
            metadata: {
              streamName: 'test-stream',
              messageId: uuid(),
              checkpoint: bigIntProcessorCheckpoint(2n),
              globalPosition: 2n,
              streamPosition: 2n,
            },
          },
        ];

        await processor.start();

        // When
        await processor.handle(recordedEvents, {});

        // Then
        assertEqual(2, handledMessages.length);
        assertDeepEqual(recordedEvents, handledMessages);
      });
    });

    [
      { canHandle: [], name: 'empty array' },
      {
        canHandle: ['some other type'],
        name: 'array with non-matching event type',
      },
      {
        canHandle: ['some other type', 'and another'],
        name: 'array with multiple non-matching event types',
      },
    ].forEach(({ canHandle, name }) => {
      void it(`should NOT call eachMessage for each message in handle (${name})`, async () => {
        // Given
        const processorId = uuid();
        const handledMessages: RecordedMessage[] = [];

        await using processor = reactor({
          processorId,
          canHandle,
          eachMessage: (message) => {
            handledMessages.push(message);
            return Promise.resolve();
          },
        });

        const event1: TestEvent = { type: 'test', data: { counter: 1 } };
        const event2: TestEvent = { type: 'test', data: { counter: 2 } };

        const recordedEvents: RecordedMessage<
          TestEvent,
          ReadEventMetadata & { globalPosition: bigint; streamPosition: bigint }
        >[] = [
          {
            ...event1,
            kind: 'Event',
            schemaVersion: 1,
            metadata: {
              streamName: 'test-stream',
              messageId: uuid(),
              checkpoint: bigIntProcessorCheckpoint(1n),
              globalPosition: 1n,
              streamPosition: 1n,
            },
          },
          {
            ...event2,
            kind: 'Event',
            schemaVersion: 1,
            metadata: {
              streamName: 'test-stream',
              messageId: uuid(),
              checkpoint: bigIntProcessorCheckpoint(2n),
              globalPosition: 2n,
              streamPosition: 2n,
            },
          },
        ];

        await processor.start();

        // When
        await processor.handle(recordedEvents, {});

        // Then
        assertEqual(0, handledMessages.length);
      });
    });

    void it('should continue processing after skipping non-matching events in a mixed batch', async () => {
      // Given
      const processorId = uuid();
      const handledMessages: RecordedMessage[] = [];

      await using processor = reactor({
        processorId,
        canHandle: ['test'],
        eachMessage: (message) => {
          handledMessages.push(message);
          return Promise.resolve();
        },
      });

      const event1: Event = { type: 'other', data: { value: 'skip me' } };
      const event2: TestEvent = { type: 'test', data: { counter: 1 } };
      const event3: Event = {
        type: 'another',
        data: { value: 'skip me too' },
      };
      const event4: TestEvent = { type: 'test', data: { counter: 2 } };

      const recordedEvents: RecordedMessage<
        Event,
        ReadEventMetadata & { globalPosition: bigint; streamPosition: bigint }
      >[] = [
        {
          ...event1,
          kind: 'Event',
          schemaVersion: 1,
          metadata: {
            streamName: 'test-stream',
            messageId: uuid(),
            checkpoint: bigIntProcessorCheckpoint(1n),
            globalPosition: 1n,
            streamPosition: 1n,
          },
        },
        {
          ...event2,
          kind: 'Event',
          schemaVersion: 1,
          metadata: {
            streamName: 'test-stream',
            messageId: uuid(),
            checkpoint: bigIntProcessorCheckpoint(2n),
            globalPosition: 2n,
            streamPosition: 2n,
          },
        },
        {
          ...event3,
          kind: 'Event',
          schemaVersion: 1,
          metadata: {
            streamName: 'test-stream',
            messageId: uuid(),
            checkpoint: bigIntProcessorCheckpoint(3n),
            globalPosition: 3n,
            streamPosition: 3n,
          },
        },
        {
          ...event4,
          kind: 'Event',
          schemaVersion: 1,
          metadata: {
            streamName: 'test-stream',
            messageId: uuid(),
            checkpoint: bigIntProcessorCheckpoint(4n),
            globalPosition: 4n,
            streamPosition: 4n,
          },
        },
      ];

      await processor.start({});

      // When
      await processor.handle(recordedEvents, {});

      // Then
      assertEqual(2, handledMessages.length);
      assertDeepEqual(recordedEvents[1], handledMessages[0]);
      assertDeepEqual(recordedEvents[3], handledMessages[1]);
    });

    void it('should read checkpoint on start', async () => {
      // Given
      const processorId = uuid();
      const checkpoint = bigIntProcessorCheckpoint(123n);

      await using processor = reactor({
        processorId,
        eachMessage: () => Promise.resolve(),
        checkpoints: {
          read: () => Promise.resolve({ lastCheckpoint: checkpoint }),
          store: () => Promise.resolve({ success: true, newCheckpoint: null }),
          reset: () => Promise.resolve({ success: true, newCheckpoint: null }),
        },
      });

      // When
      const startPosition = await processor.start({});

      // Then
      assertDeepEqual({ lastCheckpoint: checkpoint }, startPosition);
    });

    void it('should store checkpoint after handling message', async () => {
      // Given
      const processorId = uuid();
      let storedCheckpoint: ProcessorCheckpoint | null = null;

      const checkpoints: Checkpointer<
        TestEvent,
        ReadEventMetadata & { globalPosition: bigint; streamPosition: bigint }
      > = {
        read: () => Promise.resolve({ lastCheckpoint: null }),
        store: (options) => {
          const newCheckpoint = bigIntProcessorCheckpoint(
            options.message.metadata.globalPosition,
          );
          storedCheckpoint = newCheckpoint;
          return Promise.resolve({ success: true, newCheckpoint });
        },
        reset: () => Promise.resolve({ success: true, newCheckpoint: null }),
      };

      await using processor = reactor({
        processorId,
        eachMessage: () => Promise.resolve(),
        checkpoints,
      });

      const event: TestEvent = { type: 'test', data: { counter: 1 } };
      const recordedEvent: RecordedMessage<
        TestEvent,
        ReadEventMetadata & { globalPosition: bigint; streamPosition: bigint }
      > = {
        ...event,
        kind: 'Event',
        schemaVersion: 1,
        metadata: {
          streamName: 'test-stream',
          messageId: uuid(),
          checkpoint: bigIntProcessorCheckpoint(0n),
          globalPosition: 1n,
          streamPosition: 1n,
        },
      };
      await processor.start();

      // When
      await processor.handle([recordedEvent], {});

      // Then
      assertEqual(storedCheckpoint, bigIntProcessorCheckpoint(1n));
    });

    void it('stores the checkpoint of the last handled message when a later message fails', async () => {
      // Given
      const processorId = uuid();
      const failure = new EmmettError('boom');
      let storedCheckpoint: ProcessorCheckpoint | null = null;

      const checkpoints: Checkpointer<
        TestEvent,
        ReadEventMetadata & { globalPosition: bigint; streamPosition: bigint }
      > = {
        read: () => Promise.resolve({ lastCheckpoint: null }),
        store: (options) => {
          const newCheckpoint = bigIntProcessorCheckpoint(
            options.message.metadata.globalPosition,
          );
          storedCheckpoint = newCheckpoint;
          return Promise.resolve({ success: true, newCheckpoint });
        },
        reset: () => Promise.resolve({ success: true, newCheckpoint: null }),
      };

      await using processor = reactor({
        processorId,
        eachMessage: (message) =>
          message.data.counter === 2
            ? Promise.reject(failure)
            : Promise.resolve(),
        checkpoints,
      });

      const recorded = (
        counter: number,
      ): RecordedMessage<
        TestEvent,
        ReadEventMetadata & { globalPosition: bigint; streamPosition: bigint }
      > => ({
        type: 'test',
        data: { counter },
        kind: 'Event',
        schemaVersion: 1,
        metadata: {
          streamName: 'test-stream',
          messageId: uuid(),
          checkpoint: bigIntProcessorCheckpoint(BigInt(counter)),
          globalPosition: BigInt(counter),
          streamPosition: BigInt(counter),
        },
      });
      const handled = recorded(1);
      await processor.start();

      // When
      const result = await processor.handle([handled, recorded(2)], {});

      // Then
      assertEqual(storedCheckpoint, bigIntProcessorCheckpoint(1n));
      assertDeepEqual(
        {
          type: 'STOP',
          reason: 'Error during message processing',
          error: failure,
          lastSuccessfulMessage: handled,
        },
        result,
      );
      assertEqual(false, processor.isActive);
    });

    void it('handles a message again after it failed with a transient error by default', async () => {
      // Given
      let attempts = 0;
      const scheduler = Scheduler.fixed();
      await using processor = reactor<TestEvent>({
        processorId: uuid(),
        checkpoints: 'DISABLED',
        scheduler,
        eachMessage: () =>
          ++attempts === 1
            ? Promise.reject(new TransientError('Lost'))
            : Promise.resolve(),
      });

      await processor.start({});

      // When
      const result = await scheduler.advanceUntil(
        processor.handle([recordedAt(1n)], {}),
      );

      // Then
      assertEqual(2, attempts);
      assertEqual(undefined, result);
      assertTrue(processor.isActive);
    });

    void it('stops after three retries of a transient error by default', async () => {
      // Given
      let attempts = 0;
      const failure = new TransientError('Lost');
      const scheduler = Scheduler.fixed();
      await using processor = reactor<TestEvent>({
        processorId: uuid(),
        checkpoints: 'DISABLED',
        scheduler,
        eachMessage: () => {
          attempts++;
          return Promise.reject(failure);
        },
      });

      await processor.start({});

      // When
      await scheduler.advanceUntil(processor.handle([recordedAt(1n)], {}));

      // Then
      assertEqual(4, attempts);
      assertFalse(processor.isActive);
    });

    void it('retries a TransientError that its handler throws by default', async () => {
      // Given
      let attempts = 0;
      const sendToGateway = (_message: TestEvent) =>
        Promise.resolve({ status: ++attempts === 1 ? 503 : 200 });
      const scheduler = Scheduler.fixed();

      // #region reactor-transient-error
      await using processor = reactor<TestEvent>({
        processorId: uuid(),
        checkpoints: 'DISABLED',
        eachMessage: async (message) => {
          const response = await sendToGateway(message);
          if (response.status === 503)
            throw new TransientError('The payment gateway is unavailable');
        },
        // #endregion reactor-transient-error
        scheduler,
        // #region reactor-transient-error
      });
      // #endregion reactor-transient-error

      await processor.start({});

      // When
      const result = await scheduler.advanceUntil(
        processor.handle([recordedAt(1n)], {}),
      );

      // Then
      assertEqual(undefined, result);
      assertEqual(2, attempts);
      assertTrue(processor.isActive);
    });

    void it('waits between batch retries on the processor scheduler', async () => {
      // Given
      const clock = Clock.fixed(0);
      const scheduler = Scheduler.fixed(clock);
      const handledAt: number[] = [];
      await using processor = reactor<TestEvent>({
        processorId: uuid(),
        checkpoints: 'DISABLED',
        clock,
        scheduler,
        retry: { retries: 2, minTimeout: 100, randomize: false },
        eachMessage: () => {
          handledAt.push(clock.now());
          return handledAt.length < 3
            ? Promise.reject(new TransientError('Lost'))
            : Promise.resolve();
        },
      });

      await processor.start({});

      // When
      const result = await scheduler.advanceUntil(
        processor.handle([recordedAt(1n)], {}),
      );

      // Then
      assertEqual(undefined, result);
      assertDeepEqual([0, 100, 300], handledAt);
    });

    void it('retries a third-party error added to the default shouldRetryError', async () => {
      // Given
      let attempts = 0;
      const sendToGateway = (_message: TestEvent) =>
        ++attempts === 1
          ? Promise.reject(
              new DOMException('The operation timed out.', 'TimeoutError'),
            )
          : Promise.resolve();
      const scheduler = Scheduler.fixed();

      // #region reactor-third-party-error
      await using processor = reactor<TestEvent>({
        processorId: uuid(),
        checkpoints: 'DISABLED',
        retry: {
          ...DefaultMessageHandlerRetryOptions,
          shouldRetryError: (error) =>
            isTransientError(error) ||
            (error instanceof DOMException && error.name === 'TimeoutError'),
        },
        eachMessage: (message) => sendToGateway(message),
        // #endregion reactor-third-party-error
        scheduler,
        // #region reactor-third-party-error
      });
      // #endregion reactor-third-party-error

      await processor.start({});

      // When
      const result = await scheduler.advanceUntil(
        processor.handle([recordedAt(1n)], {}),
      );

      // Then
      assertEqual(undefined, result);
      assertEqual(2, attempts);
      assertTrue(processor.isActive);
    });

    void it('handles a message again when its command handler without retries conflicted on the version it read', async () => {
      // Given
      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      await using eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [conflicts],
      });
      conflicts.times(1);
      const streamName = `counter-${uuid()}`;
      let attempts = 0;
      const scheduler = Scheduler.fixed();

      // #region reactor-command-handler
      const handleCommand = CommandHandler<number, TestEvent>({
        evolve: (state, event) => state + event.data.counter,
        initialState: () => 0,
        retry: NoRetries,
      });

      await using processor = reactor<TestEvent>({
        processorId: uuid(),
        checkpoints: 'DISABLED',
        eachMessage: async (received) => {
          attempts++;
          await handleCommand(eventStore, streamName, () => ({
            type: 'test',
            data: received.data,
          }));
        },
        // #endregion reactor-command-handler
        scheduler,
        // #region reactor-command-handler
      });
      // #endregion reactor-command-handler

      await processor.start({});

      // When
      const result = await scheduler.advanceUntil(
        processor.handle([recordedAt(1n)], {}),
      );

      // Then
      const { state } = await eventStore.aggregateStream(streamName, {
        evolve: (state: number, event: TestEvent) => state + event.data.counter,
        initialState: () => 0,
      });
      assertEqual(undefined, result);
      assertEqual(2, attempts);
      assertEqual(1, state);
    });

    void it('handles a message once when its command handler retries the conflict on the version it read', async () => {
      // Given
      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      await using eventStore = WrapEventStore(getInMemoryEventStore(), {
        behaviours: [conflicts],
      });
      conflicts.times(1);
      const streamName = `counter-${uuid()}`;
      let attempts = 0;
      let decisions = 0;
      const scheduler = Scheduler.fixed();

      const handleCommand = CommandHandler<number, TestEvent>({
        evolve: (state, event) => state + event.data.counter,
        initialState: () => 0,
        scheduler,
      });

      await using processor = reactor<TestEvent>({
        processorId: uuid(),
        checkpoints: 'DISABLED',
        eachMessage: async (received) => {
          attempts++;
          await handleCommand(eventStore, streamName, () => {
            decisions++;
            return { type: 'test', data: received.data };
          });
        },
      });

      await processor.start({});

      // When
      const result = await scheduler.advanceUntil(
        processor.handle([recordedAt(1n)], {}),
      );

      // Then
      const { state } = await eventStore.aggregateStream(streamName, {
        evolve: (state: number, event: TestEvent) => state + event.data.counter,
        initialState: () => 0,
      });
      assertEqual(undefined, result);
      assertEqual(1, attempts);
      assertEqual(2, decisions);
      assertEqual(1, state);
    });

    void it('does not retry a version conflict on an explicit expected version by default', async () => {
      // Given
      let attempts = 0;
      await using processor = reactor<TestEvent>({
        processorId: uuid(),
        checkpoints: 'DISABLED',
        eachMessage: () => {
          attempts++;
          return Promise.reject(new ExpectedVersionConflictError(1n, 0n));
        },
      });

      await processor.start({});

      // When
      await processor.handle([recordedAt(1n)], {});

      // Then
      assertEqual(1, attempts);
    });

    void it('does not retry an error that cannot clear by default', async () => {
      // Given
      let attempts = 0;
      await using processor = reactor<TestEvent>({
        processorId: uuid(),
        checkpoints: 'DISABLED',
        eachMessage: () => {
          attempts++;
          return Promise.reject(new EmmettError('boom'));
        },
      });

      await processor.start({});

      // When
      await processor.handle([recordedAt(1n)], {});

      // Then
      assertEqual(1, attempts);
    });

    void it('reads its checkpoint again only before a retry', async () => {
      // Given
      let reads = 0;
      const checkpoints: Checkpointer<
        TestEvent,
        ReadEventMetadata & { globalPosition: bigint; streamPosition: bigint }
      > = {
        read: () => {
          reads++;
          return Promise.resolve({ lastCheckpoint: null });
        },
        store: (options) =>
          Promise.resolve({
            success: true,
            newCheckpoint: bigIntProcessorCheckpoint(
              options.message.metadata.globalPosition,
            ),
          }),
        reset: () => Promise.resolve({ success: true, newCheckpoint: null }),
      };
      await using processor = reactor({
        processorId: uuid(),
        checkpoints,
        eachMessage: () => Promise.reject(new EmmettError('boom')),
      });

      await processor.start({});

      // When
      await processor.handle([recordedAt(1n)], {});

      // Then
      assertEqual(1, reads);
    });

    void it('handles only messages after the resolved checkpoint', async () => {
      // Given
      const processorId = uuid();
      const handledMessages: RecordedMessage[] = [];

      await using processor = reactor({
        processorId,
        startFrom: { lastCheckpoint: bigIntProcessorCheckpoint(2n) },
        eachMessage: (message) => {
          handledMessages.push(message);
          return Promise.resolve();
        },
      });

      const event: TestEvent = { type: 'test', data: { counter: 1 } };

      const recordedEvents: RecordedMessage<
        TestEvent,
        ReadEventMetadata & { globalPosition: bigint; streamPosition: bigint }
      >[] = [1n, 2n, 3n, 4n].map((position) => ({
        ...event,
        kind: 'Event',
        schemaVersion: 1,
        metadata: {
          streamName: 'test-stream',
          messageId: uuid(),
          checkpoint: bigIntProcessorCheckpoint(position),
          globalPosition: position,
          streamPosition: position,
        },
      }));

      await processor.start({});

      // When
      await processor.handle(recordedEvents, {});

      // Then
      assertEqual(2, handledMessages.length);
      assertDeepEqual(recordedEvents[2], handledMessages[0]);
      assertDeepEqual(recordedEvents[3], handledMessages[1]);
    });

    const recordedAt = (
      position: bigint,
    ): RecordedMessage<
      TestEvent,
      ReadEventMetadata & { globalPosition: bigint; streamPosition: bigint }
    > => ({
      type: 'test',
      data: { counter: Number(position) },
      kind: 'Event',
      schemaVersion: 1,
      metadata: {
        streamName: 'test-stream',
        messageId: uuid(),
        checkpoint: bigIntProcessorCheckpoint(position),
        globalPosition: position,
        streamPosition: position,
      },
    });

    void it('handles a message delivered twice in one batch once when it has checkpoints', async () => {
      // Given
      const handledCounters: number[] = [];
      await using processor = reactor<TestEvent>({
        processorId: uuid(),
        checkpoints: 'DISABLED',
        eachMessage: (message) => {
          handledCounters.push(message.data.counter);
          return Promise.resolve();
        },
      });
      const first = recordedAt(1n);

      await processor.start({});

      // When
      await processor.handle([first, first, recordedAt(2n)], {});

      // Then
      assertDeepEqual([1, 2], handledCounters);
    });

    void it('handles every delivery of a message delivered twice in one batch when it has no checkpoints', async () => {
      // Given
      const handledCounters: number[] = [];
      await using processor = reactor<TestEvent>({
        processorId: uuid(),
        eachMessage: (message) => {
          handledCounters.push(message.data.counter);
          return Promise.resolve();
        },
      });
      const first = recordedAt(1n);

      await processor.start({});

      // When
      await processor.handle([first, first, recordedAt(2n)], {});

      // Then
      assertDeepEqual([1, 1, 2], handledCounters);
    });
  });

  void describe('waiting until a processor catches up to appended messages', () => {
    const positionCheckpointer = (): Checkpointer<
      TestEvent,
      ReadEventMetadata & { globalPosition: bigint; streamPosition: bigint }
    > => ({
      read: () => Promise.resolve({ lastCheckpoint: null }),
      store: (options) =>
        Promise.resolve({
          success: true,
          newCheckpoint: bigIntProcessorCheckpoint(
            options.message.metadata.globalPosition,
          ),
        }),
      reset: () => Promise.resolve({ success: true, newCheckpoint: null }),
    });

    const recordedEvent = (
      position: bigint,
    ): RecordedMessage<
      TestEvent,
      ReadEventMetadata & { globalPosition: bigint; streamPosition: bigint }
    > => ({
      type: 'test',
      kind: 'Event',
      schemaVersion: 1,
      data: { counter: Number(position) },
      metadata: {
        streamName: 'test-stream',
        messageId: uuid(),
        checkpoint: bigIntProcessorCheckpoint(position),
        globalPosition: position,
        streamPosition: position,
      },
    });

    void it('lets a test wait for its appended messages to be processed before asserting', async () => {
      // Given
      await using processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        checkpoints: positionCheckpointer(),
      });
      await processor.start();

      let resolved = false;
      const whenProcessed = processor
        .whenProcessed(bigIntProcessorCheckpoint(2n))
        .then(() => {
          resolved = true;
        });

      // When - not yet at the target
      await processor.handle([recordedEvent(1n)], {});
      await Promise.resolve();

      // Then
      assertEqual(false, resolved);

      // When - reaching the target
      await processor.handle([recordedEvent(2n)], {});
      await whenProcessed;

      // Then
      assertEqual(true, resolved);
    });

    void it('does not hang when the messages were already processed before the wait', async () => {
      // Given
      await using processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        checkpoints: positionCheckpointer(),
      });
      await processor.start();
      await processor.handle([recordedEvent(5n)], {});

      // When / Then - resolves without any further handling
      await processor.whenProcessed(bigIntProcessorCheckpoint(3n));
    });

    void it('fails fast with a clear error instead of hanging when the processor never catches up', async () => {
      // Given
      const scheduler = Scheduler.fixed();
      await using processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        checkpoints: positionCheckpointer(),
        scheduler,
      });
      await processor.start();

      // When
      const rejected = assertRejects(
        processor.whenProcessed(bigIntProcessorCheckpoint(2n), { timeout: 20 }),
        (error: EmmettError) => error instanceof EmmettError,
      );
      await scheduler.advanceBy(20);

      // Then
      await rejected;
    });

    void it('releases timed out waits while the processor keeps running', async () => {
      // Given
      const scheduler = Scheduler.fixed();
      await using processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        checkpoints: positionCheckpointer(),
        scheduler,
      });
      await processor.start();

      const waitCount = 200;
      const checkpointLength = 100_000;
      const allCheckpointsSize = waitCount * checkpointLength;

      const heapBefore = await heapUsedAfterCollecting();

      // When
      const timedOut = Promise.all(
        Array.from({ length: waitCount }, (_, index) =>
          assertRejects(
            processor.whenProcessed(
              ProcessorCheckpoint(`${index}:`.padEnd(checkpointLength, '-')),
              { timeout: 10 },
            ),
            (error: EmmettError) =>
              error instanceof EmmettError &&
              error.message.includes('did not process checkpoint'),
          ),
        ),
      );
      await scheduler.advanceBy(10);
      await timedOut;

      const heapGrowth = (await heapUsedAfterCollecting()) - heapBefore;

      // Then
      assertEqual(true, processor.isActive);
      assertOk(
        heapGrowth < allCheckpointsSize / 4,
        `Heap grew by ${heapGrowth} bytes after ${waitCount} timed out waits`,
      );
    });

    void it('resolves when the target batch is skipped', async () => {
      // Given
      await using processor = reactor({
        processorId: uuid(),
        eachMessage: () => ({ type: 'SKIP' }),
        checkpoints: positionCheckpointer(),
      });
      await processor.start();

      let resolved = false;
      const whenProcessed = processor
        .whenProcessed(bigIntProcessorCheckpoint(2n))
        .then(() => {
          resolved = true;
        });

      // When
      await processor.handle([recordedEvent(1n), recordedEvent(2n)], {});
      await whenProcessed;

      // Then
      assertEqual(true, resolved);
    });

    void it('resolves a wait for the checkpoint where the processor stopped', async () => {
      // Given
      await using processor = reactor({
        processorId: uuid(),
        eachMessage: () => ({ type: 'STOP' }),
        checkpoints: positionCheckpointer(),
      });
      await processor.start();

      const whenProcessed = processor
        .whenProcessed(bigIntProcessorCheckpoint(1n))
        .then(
          () => 'resolved' as const,
          (error: unknown) => error,
        );

      // When
      await processor.handle([recordedEvent(1n), recordedEvent(2n)], {});

      // Then
      const outcome = await whenProcessed;

      assertEqual('resolved', outcome);
    });

    void it('does not resolve past a stopped batch', async () => {
      // Given
      const scheduler = Scheduler.fixed();
      await using processor = reactor({
        processorId: uuid(),
        eachMessage: () => ({ type: 'STOP' }),
        checkpoints: positionCheckpointer(),
        scheduler,
      });
      await processor.start();

      // When
      await processor.handle([recordedEvent(1n), recordedEvent(2n)], {});

      // Then
      const rejected = assertRejects(
        processor.whenProcessed(bigIntProcessorCheckpoint(2n), {
          timeout: 20,
        }),
        (error: EmmettError) => error instanceof EmmettError,
      );
      await scheduler.advanceBy(20);
      await rejected;
    });

    void it('fails the wait instead of hanging when the processor is closed before catching up', async () => {
      // Given
      const processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        checkpoints: positionCheckpointer(),
      });
      await processor.start();

      const whenProcessed = processor
        .whenProcessed(bigIntProcessorCheckpoint(2n))
        .then(
          () => 'resolved' as const,
          (error: unknown) => error,
        );

      // When
      await processor.close();

      // Then
      const outcome = await whenProcessed;

      assertOk(
        outcome instanceof EmmettError,
        `Expected the wait to fail with EmmettError after close, got: ${String(outcome)}`,
      );
    });

    void it('fails the wait instead of hanging when requested after the processor was closed', async () => {
      // Given
      const processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        checkpoints: positionCheckpointer(),
      });
      await processor.start();
      await processor.close();

      // When
      const whenProcessed = processor
        .whenProcessed(bigIntProcessorCheckpoint(2n))
        .then(
          () => 'resolved' as const,
          (error: unknown) => error,
        );

      // Then
      const outcome = await whenProcessed;

      assertOk(
        outcome instanceof EmmettError,
        `Expected the wait to fail with EmmettError after close, got: ${String(outcome)}`,
      );
    });

    void it('rejects whenProcessed only once the exact timeout elapses', async () => {
      const scheduler = Scheduler.fixed();
      await using processor = reactor({
        processorId: uuid(),
        eachMessage: () => {},
        checkpoints: positionCheckpointer(),
        scheduler,
      });
      await processor.start();

      let settled = false;
      const wait = processor.whenProcessed(bigIntProcessorCheckpoint(1n), {
        timeout: 50,
      });
      const rejected = assertRejects(wait, (error: EmmettError) => {
        settled = true;
        return error instanceof EmmettError;
      });

      await scheduler.advanceBy(49);
      assertFalse(settled);

      await scheduler.advanceBy(1);
      await rejected;
      assertTrue(settled);
    });

    void it('cancels the timeout timer when whenProcessed resolves before the timeout', async () => {
      const scheduler = Scheduler.fixed();
      await using processor = reactor({
        processorId: uuid(),
        eachMessage: () => {},
        checkpoints: positionCheckpointer(),
        scheduler,
      });
      await processor.start();

      const wait = processor.whenProcessed(bigIntProcessorCheckpoint(1n), {
        timeout: 50,
      });
      assertEqual(1, scheduler.countPending());

      await processor.handle([recordedEvent(1n)], {});
      await wait;

      assertEqual(0, scheduler.countPending());
    });
  });

  void describe('skipping and stopping from a reactor', () => {
    type OrderPlaced = Event<'OrderPlaced', { amount: number }>;

    let charged: number[];
    beforeEach(() => {
      charged = [];
    });

    // the payment gateway the reactor calls on the critical revenue path
    const chargeCustomer = (amount: number): Promise<void> => {
      if (amount === 999) return Promise.reject(new Error('gateway timeout'));
      charged.push(amount);
      return Promise.resolve();
    };

    const paymentReactor = (processorId: string) => {
      // #region reactor-skip-stop
      const { skip, stop } = MessageProcessor.result;

      return reactor<OrderPlaced>({
        processorId,
        canHandle: ['OrderPlaced'],
        eachMessage: async (message) => {
          const { amount } = message.data;

          // a free order has nothing to charge: skip it, the reactor rolls on
          if (amount === 0) return skip({ reason: 'free order' });

          try {
            await chargeCustomer(amount);
          } catch {
            // charging is a critical path: a lost charge must not be skipped,
            // so stop the reactor and resume here once the problem is fixed
            return stop({
              reason: 'charge failed on the critical path',
              error: new EmmettError('payment charge failed'),
            });
          }
        },
      });
      // #endregion reactor-skip-stop
    };

    const orders = (
      amounts: number[],
    ): RecordedMessage<
      OrderPlaced,
      ReadEventMetadata & { globalPosition: bigint; streamPosition: bigint }
    >[] =>
      amounts.map((amount, i) => ({
        type: 'OrderPlaced',
        kind: 'Event',
        schemaVersion: 1,
        data: { amount },
        metadata: {
          streamName: 'orders',
          messageId: uuid(),
          checkpoint: bigIntProcessorCheckpoint(BigInt(i + 1)),
          globalPosition: BigInt(i + 1),
          streamPosition: BigInt(i + 1),
        },
      }));

    void it('skips a message with nothing to do and keeps processing', async () => {
      // Given
      await using processor = paymentReactor(uuid());
      await processor.start();

      // When
      await processor.handle(orders([0, 100]), {});

      // Then
      // the free order is skipped, so the reactor stays active and charges the next
      assertEqual(true, processor.isActive);
      assertDeepEqual([100], charged);
    });

    void it('stops the reactor when the critical path fails', async () => {
      // Given
      await using processor = paymentReactor(uuid());
      await processor.start();

      // When
      const result = await processor.handle(orders([999, 100]), {});

      // Then
      // the stop halts the reactor, so the order after the failure never charges
      assertMatches({ type: 'STOP' }, result);
      assertEqual(false, processor.isActive);
      assertDeepEqual([], charged);
    });
  });

  void describe('last handled position', () => {
    void it('follows the handled messages and forgets them when started again without a stored position', async () => {
      const processor = reactor<TestEvent, Metadata>({
        processorId: uuid(),
        eachMessage: () => {},
      });

      await processor.start({});
      await processor.handle([message(1), message(2)], {});
      const afterHandling = processor.lastHandledCheckpoint;
      await processor.close({});
      await processor.start({});

      assertDeepEqual(
        { afterHandling: bigIntProcessorCheckpoint(2n), afterRestart: null },
        {
          afterHandling,
          afterRestart: processor.lastHandledCheckpoint,
        },
      );
      await processor.close({});
    });
  });

  void describe('start position resolution', () => {
    const trackingCheckpointer = (
      stored: ProcessorCheckpoint | null,
    ): {
      checkpoints: Checkpointer<TestEvent>;
      wasRead: () => boolean;
    } => {
      let read = false;
      return {
        checkpoints: {
          read: () => {
            read = true;
            return Promise.resolve({ lastCheckpoint: stored });
          },
          store: () => Promise.resolve({ success: true, newCheckpoint: null }),
          reset: () => Promise.resolve({ success: true, newCheckpoint: null }),
        },
        wasRead: () => read,
      };
    };

    void it('resumes from the stored checkpoint when startFrom BEGINNING is specified', async () => {
      // Given
      const stored = bigIntProcessorCheckpoint(9n);
      const { checkpoints, wasRead } = trackingCheckpointer(stored);
      await using processor = reactor({
        processorId: uuid(),
        startFrom: 'BEGINNING',
        eachMessage: () => Promise.resolve(),
        checkpoints,
      });

      // When
      const startPosition = await processor.start({});

      // Then
      assertDeepEqual({ lastCheckpoint: stored }, startPosition);
      assertEqual(true, wasRead());
    });

    void it('resumes from the stored checkpoint when an explicit start position is specified', async () => {
      // Given
      const provided = bigIntProcessorCheckpoint(5n);
      const stored = bigIntProcessorCheckpoint(9n);
      const { checkpoints, wasRead } = trackingCheckpointer(stored);
      await using processor = reactor({
        processorId: uuid(),
        startFrom: { lastCheckpoint: provided },
        eachMessage: () => Promise.resolve(),
        checkpoints,
      });

      // When
      const startPosition = await processor.start({});

      // Then
      assertDeepEqual({ lastCheckpoint: stored }, startPosition);
      assertEqual(true, wasRead());
    });

    void it('resolves the default to BEGINNING when no checkpoint is stored', async () => {
      // Given
      const { checkpoints } = trackingCheckpointer(null);
      await using processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        checkpoints,
      });

      // When
      const startPosition = await processor.start({});

      // Then
      assertEqual<unknown>('BEGINNING', startPosition);
    });

    void it('resolves the default to the stored checkpoint when present', async () => {
      // Given
      const stored = bigIntProcessorCheckpoint(7n);
      const { checkpoints } = trackingCheckpointer(stored);
      await using processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        checkpoints,
      });

      // When
      const startPosition = await processor.start({});

      // Then
      assertDeepEqual({ lastCheckpoint: stored }, startPosition);
    });

    void it('treats CURRENT as a deprecated alias of the default', async () => {
      // Given
      const stored = bigIntProcessorCheckpoint(7n);
      await using withCurrent = reactor({
        processorId: uuid(),
        startFrom: 'CURRENT',
        eachMessage: () => Promise.resolve(),
        checkpoints: trackingCheckpointer(stored).checkpoints,
      });
      await using withDefault = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        checkpoints: trackingCheckpointer(stored).checkpoints,
      });

      // When
      const currentPosition = await withCurrent.start({});
      const defaultPosition = await withDefault.start({});

      // Then
      assertDeepEqual(defaultPosition, currentPosition);
      assertDeepEqual({ lastCheckpoint: stored }, currentPosition);
    });

    void it('resumes from the stored checkpoint when startFrom END is specified', async () => {
      // Given
      const stored = bigIntProcessorCheckpoint(9n);
      const { checkpoints, wasRead } = trackingCheckpointer(stored);
      await using processor = reactor({
        processorId: uuid(),
        startFrom: 'END',
        eachMessage: () => Promise.resolve(),
        checkpoints,
      });

      // When
      const startPosition = await processor.start({});

      // Then
      assertDeepEqual({ lastCheckpoint: stored }, startPosition);
      assertEqual(true, wasRead());
    });

    void it.each([
      'BEGINNING' as const,
      'END' as const,
      { lastCheckpoint: bigIntProcessorCheckpoint(5n) },
    ])('uses startFrom %j when no checkpoint is stored', async (startFrom) => {
      // Given
      const { checkpoints, wasRead } = trackingCheckpointer(null);
      await using processor = reactor({
        processorId: uuid(),
        startFrom,
        eachMessage: () => Promise.resolve(),
        checkpoints,
      });

      // When
      const startPosition = await processor.start({});

      // Then
      assertDeepEqual(startFrom, startPosition);
      assertEqual(true, wasRead());
    });
  });

  void describe('projector', () => {
    void it('should create projector with default options', () => {
      // Given
      const projectionName = uuid();

      // When
      const processor = projector({
        projection: {
          name: projectionName,
          canHandle: [],
          handle: () => Promise.resolve(),
        },
      });

      // Then
      assertMatches(
        {
          id: `emt:processor:projector:${projectionName}`,
          type: 'projector',
        },
        processor,
      );
      assertOk(isString(processor.instanceId));
    });

    void it('should call truncate on start if truncateOnStart is true', async () => {
      // Given
      const projectionName = uuid();
      let truncateCalled = false;

      await using processor = projector({
        truncateOnStart: true,
        projection: {
          name: projectionName,
          canHandle: [],
          handle: () => Promise.resolve(),
          truncate: () => {
            truncateCalled = true;
            return Promise.resolve();
          },
        },
      });

      // When
      await processor.start();

      // Then
      assertEqual(true, truncateCalled);
    });

    void it('should call projection handle for events it can handle', async () => {
      // Given
      const projectionName = uuid();
      const handledEvents: RecordedMessage<Event>[] = [];

      await using processor = projector({
        projection: {
          name: projectionName,
          canHandle: ['test'],
          handle: (events) => {
            handledEvents.push(...events);
            return Promise.resolve();
          },
        },
      });

      const event1: TestEvent = { type: 'test', data: { counter: 1 } };
      const event2: Event = {
        type: 'other',
        data: { counter: 2 },
      };

      const recordedEvents: RecordedMessage<
        Event,
        ReadEventMetadata & { globalPosition: bigint; streamPosition: bigint }
      >[] = [
        {
          ...event1,
          kind: 'Event',
          schemaVersion: 1,
          metadata: {
            streamName: 'test-stream',
            messageId: uuid(),
            checkpoint: bigIntProcessorCheckpoint(1n),
            globalPosition: 1n,
            streamPosition: 1n,
          },
        },
        {
          ...event2,
          kind: 'Event',
          schemaVersion: 1,
          metadata: {
            streamName: 'test-stream',
            messageId: uuid(),
            checkpoint: bigIntProcessorCheckpoint(2n),
            globalPosition: 2n,
            streamPosition: 2n,
          },
        },
      ];

      await processor.start();

      // When
      await processor.handle(recordedEvents, {});

      // Then
      assertEqual(1, handledEvents.length);
      assertDeepEqual(recordedEvents[0], handledEvents[0]);
    });

    void it('should use custom processorId when provided', () => {
      // Given
      const projectionName = uuid();
      const customProcessorId = `custom:processor:${uuid()}`;

      // When
      const processor = projector({
        processorId: customProcessorId,
        projection: {
          name: projectionName,
          canHandle: [],
          handle: () => Promise.resolve(),
        },
      });

      // Then
      assertEqual(customProcessorId, processor.id);
    });

    void it('should not call truncate on start if truncateOnStart is false', async () => {
      // Given
      const projectionName = uuid();
      let truncateCalled = false;

      await using processor = projector({
        truncateOnStart: false,
        projection: {
          name: projectionName,
          canHandle: [],
          handle: () => Promise.resolve(),
          truncate: () => {
            truncateCalled = true;
            return Promise.resolve();
          },
        },
      });

      // When
      await processor.start();

      // Then
      assertEqual(false, truncateCalled);
    });

    void it('should not call truncate on start by default', async () => {
      // Given
      const projectionName = uuid();
      let truncateCalled = false;

      await using processor = projector({
        projection: {
          name: projectionName,
          canHandle: [],
          handle: () => Promise.resolve(),
          truncate: () => {
            truncateCalled = true;
            return Promise.resolve();
          },
        },
      });

      // When
      await processor.start();

      // Then
      assertEqual(false, truncateCalled);
    });

    void it('should call onStart hook before projection init', async () => {
      // Given
      const projectionName = uuid();
      const callOrder: string[] = [];

      await using processor = projector({
        truncateOnStart: true,
        projection: {
          name: projectionName,
          canHandle: [],
          handle: () => Promise.resolve(),
          truncate: () => {
            callOrder.push('truncate');
            return Promise.resolve();
          },
        },
        hooks: {
          onStart: () => {
            callOrder.push('onStart');
            return Promise.resolve();
          },
        },
      });

      // When
      await processor.start();

      // Then
      assertDeepEqual(['truncate', 'onStart'], callOrder);
    });

    void it('should generate unique instanceId for each projector', () => {
      // Given
      const projectionName = uuid();

      // When
      const processor1 = projector({
        projection: {
          name: projectionName,
          canHandle: [],
          handle: () => Promise.resolve(),
        },
      });

      const processor2 = projector({
        projection: {
          name: projectionName,
          canHandle: [],
          handle: () => Promise.resolve(),
        },
      });

      // Then
      assertOk(processor1.instanceId !== processor2.instanceId);
    });

    void it('should use provided processorInstanceId when specified', () => {
      // Given
      const projectionName = uuid();
      const customInstanceId = `instance:${uuid()}`;

      // When
      const processor = projector({
        processorInstanceId: customInstanceId,
        projection: {
          name: projectionName,
          canHandle: [],
          handle: () => Promise.resolve(),
        },
      });

      // Then
      assertEqual(customInstanceId, processor.instanceId);
    });
  });
  void describe('an error result', () => {
    const failure = new EmmettError('boom');

    void it('is a stop that carries an error', () => {
      // When / Then
      assertEqual(
        true,
        MessageProcessor.result.isError(
          MessageProcessor.result.stop({ error: failure }),
        ),
      );
    });

    void it('is not a stop without an error', () => {
      // When / Then
      assertEqual(
        false,
        MessageProcessor.result.isError(
          MessageProcessor.result.stop({ reason: 'Stop condition reached' }),
        ),
      );
    });

    void it('is not an acknowledgement, a skip or no result', () => {
      // When / Then
      assertEqual(false, MessageProcessor.result.isError({ type: 'ACK' }));
      assertEqual(
        false,
        MessageProcessor.result.isError(MessageProcessor.result.skip()),
      );
      assertEqual(false, MessageProcessor.result.isError(undefined));
    });
  });

  void describe('a processor started again after its handler failed', () => {
    void it('handles the whole batch again when the processing scope rolled it back', async () => {
      // Given
      const handled: number[] = [];
      const { checkpointer, processingScope } = database({
        rollsBackErrors: true,
      });
      await using processor = reactor<TestEvent, Metadata>({
        processorId: uuid(),
        processingScope,
        checkpoints: checkpointer,
        eachMessage: failingOnTheSecondMessage(handled, 1),
      });

      // When
      await processor.start({});
      await processor.handle([message(1), message(2)], {});
      await processor.start({});
      await processor.handle([message(1), message(2)], {});

      // Then
      assertDeepEqual([1, 2, 1, 2], handled);
    });

    void it('continues after the last succeeded message when the processing scope kept its writes', async () => {
      // Given
      const handled: number[] = [];
      const { checkpointer, processingScope } = database({
        rollsBackErrors: false,
      });
      await using processor = reactor<TestEvent, Metadata>({
        processorId: uuid(),
        processingScope,
        checkpoints: checkpointer,
        eachMessage: failingOnTheSecondMessage(handled, 1),
      });

      // When
      await processor.start({});
      await processor.handle([message(1), message(2)], {});
      await processor.start({});
      await processor.handle([message(1), message(2)], {});

      // Then
      assertDeepEqual([1, 2, 2], handled);
    });
  });
  void describe('a processor with a retry policy', () => {
    const retry = { retries: 2, minTimeout: 1, factor: 1 };
    const scheduler = Scheduler.fixed();

    const retrying = (
      rollsBackErrors: boolean,
      handled: number[],
      failures: number,
      options: { retry?: AsyncRetryOptions } = { retry },
    ) => {
      const { checkpointer, processingScope } = database({ rollsBackErrors });

      return reactor<TestEvent, Metadata>({
        processorId: uuid(),
        processingScope,
        checkpoints: checkpointer,
        scheduler,
        ...options,
        eachMessage: failingOnTheSecondMessage(handled, failures),
      });
    };

    void it('handles the whole batch again when the processing scope rolled the failed attempt back', async () => {
      // Given
      const handled: number[] = [];
      await using processor = retrying(true, handled, 1);
      await processor.start({});

      // When
      const result = await scheduler.advanceUntil(
        processor.handle([message(1), message(2)], {}),
      );

      // Then
      assertEqual(undefined, result);
      assertDeepEqual([1, 2, 1, 2], handled);
      assertEqual(true, processor.isActive);
    });

    void it('continues from the failing message when the processing scope kept the writes of the failed attempt', async () => {
      // Given
      const handled: number[] = [];
      await using processor = retrying(false, handled, 1);
      await processor.start({});

      // When
      const result = await scheduler.advanceUntil(
        processor.handle([message(1), message(2)], {}),
      );

      // Then
      assertEqual(undefined, result);
      assertDeepEqual([1, 2, 2], handled);
    });

    void it('stops with the error after the last attempt', async () => {
      // Given
      const handled: number[] = [];
      await using processor = retrying(true, handled, Infinity);
      await processor.start({});

      // When
      const result = await scheduler.advanceUntil(
        processor.handle([message(1), message(2)], {}),
      );

      // Then
      assertMatches(
        {
          type: 'STOP',
          reason: 'Error during message processing',
        },
        result,
      );
      assertEqual(true, MessageProcessor.result.isError(result));
      assertDeepEqual([1, 2, 1, 2, 1, 2], handled);
      assertEqual(false, processor.isActive);
    });

    void it('stops at the first error without a retry policy', async () => {
      // Given
      const handled: number[] = [];
      await using processor = retrying(true, handled, 1, {});
      await processor.start({});

      // When
      const result = await scheduler.advanceUntil(
        processor.handle([message(1), message(2)], {}),
      );

      // Then
      assertEqual(true, MessageProcessor.result.isError(result));
      assertDeepEqual([1, 2], handled);
    });

    void it('retries only the errors that shouldRetryError accepts', async () => {
      // Given
      const handled: number[] = [];
      const seenErrors: unknown[] = [];
      await using processor = retrying(true, handled, Infinity, {
        retry: {
          ...retry,
          shouldRetryError: (error) => {
            seenErrors.push(error);
            return false;
          },
        },
      });
      await processor.start({});

      // When
      const result = await scheduler.advanceUntil(
        processor.handle([message(1), message(2)], {}),
      );

      // Then
      assertEqual(true, MessageProcessor.result.isError(result));
      assertDeepEqual([1, 2], handled);
      assertEqual(1, seenErrors.length);
      assertMatches({ message: 'boom' }, seenErrors[0]);
    });

    void it('retries a version conflict on the version a handler read by default', async () => {
      // Given
      const handled: number[] = [];
      const { checkpointer, processingScope } = database({
        rollsBackErrors: true,
      });
      let conflicted = false;
      await using processor = reactor<TestEvent, Metadata>({
        processorId: uuid(),
        processingScope,
        checkpoints: checkpointer,
        scheduler,
        eachMessage: (received) => {
          handled.push(received.data.counter);
          if (received.data.counter !== 2 || conflicted)
            return Promise.resolve();

          conflicted = true;
          return Promise.reject(
            new ExpectedVersionConflictError(1n, 0n, undefined, true),
          );
        },
      });
      await processor.start({});

      // When
      const result = await scheduler.advanceUntil(
        processor.handle([message(1), message(2)], {}),
      );

      // Then
      assertEqual(undefined, result);
      assertDeepEqual([1, 2, 1, 2], handled);
    });

    void it('makes no more attempts once the processor is closed', async () => {
      // Given
      const handled: number[] = [];
      const secondMessageFailed = asyncAwaiter();
      const failing = failingOnTheSecondMessage(handled, Infinity);
      const { checkpointer, processingScope } = database({
        rollsBackErrors: true,
      });
      const processor = reactor<TestEvent, Metadata>({
        processorId: uuid(),
        processingScope,
        checkpoints: checkpointer,
        retry: { retries: 5, minTimeout: 100, factor: 1 },
        eachMessage: (received) => {
          const handling = failing(received);
          if (received.data.counter === 2) secondMessageFailed.resolve();
          return handling;
        },
      });
      await processor.start({});

      // When
      const handling = processor.handle([message(1), message(2)], {});
      await secondMessageFailed.wait;
      await processor.close();
      const result = await handling;

      // Then
      assertEqual(true, MessageProcessor.result.isError(result));
      assertDeepEqual([1, 2], handled);
    });
    void it('retries a failed batch of a projector', async () => {
      // Given
      const handled: number[] = [];
      const { checkpointer, processingScope } = database({
        rollsBackErrors: true,
      });
      const failing = failingOnTheSecondMessage(handled, 1);
      await using processor = projector<TestEvent, Metadata>({
        processingScope,
        checkpoints: checkpointer,
        scheduler,
        retry,
        projection: {
          name: uuid(),
          canHandle: ['test'],
          handle: async (events) => {
            for (const event of events) await failing(event);
          },
        },
      });
      await processor.start({});

      // When
      const result = await scheduler.advanceUntil(
        processor.handle([message(1), message(2)], {}),
      );

      // Then
      assertEqual(undefined, result);
      assertDeepEqual([1, 2, 1, 2], handled);
    });
  });
});
