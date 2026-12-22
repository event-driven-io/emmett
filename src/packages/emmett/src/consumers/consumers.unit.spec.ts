import { EmmettTelemetryNaming } from '../observability/attributes';
import {
  assertThatSpans,
  collectingMeter,
  collectingTracer,
  MessagingAttributes,
  ObservabilitySpec,
} from '@event-driven-io/almanac';
import { describe, expectTypeOf, it, onTestFinished, vi } from 'vitest';
import { getInMemoryEventStore } from '../eventStore';
import { MessageSourceCaughtUp } from '../eventStore/events';
import { EmmettError, TransientError, ValidationError } from '../errors';
import {
  getCheckpoint,
  inMemoryCheckpointer,
  ProcessorCheckpoint,
  type AnyMessageProcessor,
  type CompatibleProcessor,
  type CurrentMessageProcessorPosition,
  type MessageProcessor,
  type ProcessorLock,
} from '../processors';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertRejects,
  assertTrue,
} from '../testing';
import {
  EmmettAttributes,
  EmmettMetrics,
  EmmettSpans,
  type EmmettObservabilityConfig,
} from '../observability';
import { reactor } from '../processors';
import { DefaultMessageHandlerRetryOptions } from '../typing';
import { flushPendingCallbacks } from '../taskProcessing/gatedWork.testHelpers';
import { asyncAwaiter, Clock } from '../utils';
import { NoRetries } from '../resiliency';
import { Scheduler } from '../utils/scheduler';
import type {
  AnyEvent,
  AnyMessage,
  AnyReadEventMetadata,
  Command,
  Event,
  Message,
  AnyMessageHandlerContext,
  MessageHandlerContext,
  RecordedMessage,
} from '../typing';
import {
  consumer,
  type ConsumerStatus,
  type MessageConsumerSetup,
} from './consumers';
import { DefaultConsumerReadRetryOptions } from './consumerReadRetry';
import type {
  MessageSource,
  MessageSourceMessage,
} from './messageSources/messageSource';
import { pollingMessageSource } from './messageSources/pollingMessageSource';

const messageAt = (checkpoint: string): RecordedMessage =>
  ({
    type: 'Tested',
    data: {},
    metadata: { checkpoint: ProcessorCheckpoint(checkpoint) },
  }) as unknown as RecordedMessage;

const caughtUpAt = (checkpoint: string): MessageSourceMessage =>
  MessageSourceCaughtUp(ProcessorCheckpoint(checkpoint));

type TestSourceState = {
  readOptions: { from: CurrentMessageProcessorPosition } | undefined;
  teardowns: number;
  closed: number;
};

const testSource = (
  messages: MessageSourceMessage[],
  options?: {
    lastCheckpoint?: string;
  },
): {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  source: MessageSource<any, any>;
  state: TestSourceState;
} => {
  const state: TestSourceState = {
    readOptions: undefined,
    teardowns: 0,
    closed: 0,
  };

  const lastCheckpoint =
    options?.lastCheckpoint !== undefined
      ? ProcessorCheckpoint(options.lastCheckpoint)
      : null;

  return {
    state,
    source: {
      read: async function* (readOptions) {
        state.readOptions = readOptions;
        try {
          for (const message of messages) {
            if (readOptions.signal.aborted) return;
            yield message;
          }

          await new Promise<void>((resolve) => {
            if (readOptions.signal.aborted) {
              resolve();
              return;
            }
            readOptions.signal.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
        } finally {
          state.teardowns++;
        }
      },
      readLastMessageCheckpoint: () => Promise.resolve(lastCheckpoint),
      close: () => {
        state.closed++;
        return Promise.resolve();
      },
    },
  };
};

type ReadStep = { messages: MessageSourceMessage[]; error?: Error };

const sourceFailingReads = (
  steps: ReadStep[],
): {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  source: MessageSource<any, any>;
  reads: CurrentMessageProcessorPosition[];
} => {
  const reads: CurrentMessageProcessorPosition[] = [];

  return {
    reads,
    source: {
      read: async function* (readOptions) {
        const step = steps[reads.length] ?? steps[steps.length - 1]!;
        reads.push(readOptions.from);

        await Promise.resolve();
        yield* step.messages;

        if (step.error) throw step.error;

        await new Promise<void>((resolve) => {
          if (readOptions.signal.aborted) return resolve();
          readOptions.signal.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
      readLastMessageCheckpoint: () => Promise.resolve(null),
      close: () => Promise.resolve(),
    },
  };
};

const pollingSource = (
  fetches: (() => RecordedMessage[])[],
  options?: { pullingFrequencyInMs?: number; scheduler?: Scheduler },
) => {
  let fetch = 0;
  return pollingMessageSource({
    readBatch: () => {
      const messages = fetches[fetch]?.() ?? [];
      fetch++;
      return {
        messages,
        currentCheckpoint: null,
        areMessagesLeft: fetch < fetches.length,
      };
    },
    readLastMessageCheckpoint: () => null,
    pullingFrequencyInMs: options?.pullingFrequencyInMs ?? 1,
    scheduler: options?.scheduler,
  });
};

const finishingSource = (
  messages: MessageSourceMessage[],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): MessageSource<any, any> => ({
  read: async function* () {
    await Promise.resolve();
    yield* messages;
  },
  readLastMessageCheckpoint: () => Promise.resolve(null),
  close: () => Promise.resolve(),
});

type TestProcessorState = {
  handled: RecordedMessage[][];
  inits: number;
  stops: number;
  closes: number;
  starts: number;
  contexts: unknown[];
};

const testProcessor = (
  id: string,
  options?: {
    startFrom?: CurrentMessageProcessorPosition;
    onHandle?: (
      messages: RecordedMessage[],
    ) => { type: 'STOP'; reason?: string; error?: EmmettError } | undefined;
  },
): {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  processor: MessageProcessor<any, any, any>;
  state: TestProcessorState;
} => {
  const state: TestProcessorState = {
    handled: [],
    inits: 0,
    stops: 0,
    closes: 0,
    starts: 0,
    contexts: [],
  };
  let isActive = true;

  return {
    state,
    processor: {
      id,
      instanceId: id,
      type: 'reactor',
      init: (context: unknown) => {
        state.inits++;
        state.contexts.push(context);
        return Promise.resolve();
      },
      start: (context: unknown) => {
        state.starts++;
        state.contexts.push(context);
        return Promise.resolve(options?.startFrom);
      },
      stop: (context: unknown) => {
        state.stops++;
        state.contexts.push(context);
        return Promise.resolve();
      },
      [Symbol.asyncDispose]: () => Promise.resolve(),
      close: (context: unknown) => {
        state.closes++;
        state.contexts.push(context);
        return Promise.resolve();
      },
      get isActive() {
        return isActive;
      },
      lastHandledCheckpoint: null,
      whenProcessed: () => Promise.resolve(),
      handle: (messages: RecordedMessage[], context: unknown) => {
        state.handled.push(messages);
        state.contexts.push(context);
        const result = options?.onHandle?.(messages);
        if (result?.type === 'STOP') isActive = false;
        return result;
      },
    },
  };
};

type TestProcessorFactory = (options: {
  processor: AnyMessageProcessor;
}) => AnyMessageProcessor;

const testProcessorFactory: TestProcessorFactory = ({ processor }) => processor;

const testConsumer = <
  ConsumerMessageType extends Message = AnyMessage,
  MessageMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
  HandlerContext extends AnyMessageHandlerContext = AnyMessageHandlerContext,
>(
  options: Omit<
    MessageConsumerSetup<
      ConsumerMessageType,
      MessageMetadataType,
      HandlerContext,
      TestProcessorFactory,
      TestProcessorFactory,
      TestProcessorFactory
    >,
    'reactorFactory' | 'projectorFactory' | 'workflowProcessorFactory'
  >,
) =>
  consumer<
    ConsumerMessageType,
    MessageMetadataType,
    HandlerContext,
    TestProcessorFactory,
    TestProcessorFactory,
    TestProcessorFactory
  >({
    ...options,
    reactorFactory: testProcessorFactory,
    projectorFactory: testProcessorFactory,
    workflowProcessorFactory: testProcessorFactory,
  });

void describe('consumer', () => {
  void it('registers and returns a processor through reactor', () => {
    const { source } = testSource([]);
    const { processor } = testProcessor('a');
    const messageConsumer = testConsumer({ source });

    const registered = messageConsumer.reactor(processor);

    assertEqual(processor, registered);
    assertEqual(processor, messageConsumer.processors[0]);
  });

  void it('does not register the same processor instance twice', () => {
    const { source } = testSource([]);
    const { processor } = testProcessor('a');
    const messageConsumer = testConsumer({ source });

    messageConsumer.reactor(processor);
    messageConsumer.reactor(processor);

    assertEqual(1, messageConsumer.processors.length);
  });

  void it('rejects registering a second processor with the same id', () => {
    const { source } = testSource([]);
    const messageConsumer = testConsumer({ source });

    messageConsumer.reactor(testProcessor('a').processor);

    let error: unknown;
    try {
      messageConsumer.reactor(testProcessor('a').processor);
    } catch (e) {
      error = e;
    }

    assertTrue(error instanceof EmmettError);
    assertEqual(1, messageConsumer.processors.length);
  });

  void it('rejects creating a consumer with two processors with the same id', () => {
    const { source } = testSource([]);

    let error: unknown;
    try {
      testConsumer({
        source,
        processors: [
          testProcessor('a').processor,
          testProcessor('a').processor,
        ],
      });
    } catch (e) {
      error = e;
    }

    assertTrue(error instanceof EmmettError);
  });

  void it('creates, registers and returns a processor through the reactor factory', () => {
    const { source } = testSource([]);
    const { processor } = testProcessor('a');
    const messageConsumer = testConsumer({ source });

    const registered = messageConsumer.reactor({ processor });

    assertEqual(processor, registered);
    assertEqual(processor, messageConsumer.processors[0]);
  });

  void it('creates, registers and returns a processor through the projector factory', () => {
    const { source } = testSource([]);
    const { processor } = testProcessor('a');
    const messageConsumer = testConsumer({ source });

    const registered = messageConsumer.projector({ processor });

    assertEqual(processor, registered);
    assertEqual(processor, messageConsumer.processors[0]);
  });

  void it('only accepts event processors through projector registration', () => {
    type TestedEvent = Event<'EventTested', Record<string, never>>;
    type TestedCommand = Command<'CommandTested', Record<string, never>>;
    type TestedMessage = TestedEvent | TestedCommand;

    const { source } = testSource([]);
    const messageConsumer = testConsumer<TestedMessage>({ source });
    const eventProcessor = testProcessor('event')
      .processor as AnyMessageProcessor<TestedEvent>;

    const registered = messageConsumer.projector(eventProcessor);

    expectTypeOf(registered).toEqualTypeOf<AnyMessageProcessor<TestedEvent>>();
    expectTypeOf<
      CompatibleProcessor<
        TestedMessage & AnyEvent,
        AnyMessageProcessor<TestedCommand>
      >
    >().toBeNever();
  });

  void it('creates, registers and returns a processor through the workflow factory', () => {
    const { source } = testSource([]);
    const { processor } = testProcessor('a');
    const messageConsumer = testConsumer({ source });

    const registered = messageConsumer.workflowProcessor({ processor });

    assertEqual(processor, registered);
    assertEqual(processor, messageConsumer.processors[0]);
  });

  void it('merges consumer observability into all processor factory options', () => {
    const { source } = testSource([]);
    const { processor } = testProcessor('a');
    const consumerTracer = collectingTracer();
    const processorTracer = collectingTracer();
    const meter = collectingMeter();
    const receivedOptions: {
      processor: AnyMessageProcessor;
      observability?: EmmettObservabilityConfig;
    }[] = [];

    const processorFactory = (factoryOptions: {
      processor: AnyMessageProcessor;
      observability?: EmmettObservabilityConfig;
    }) => {
      receivedOptions.push(factoryOptions);
      return factoryOptions.processor;
    };

    const messageConsumer = consumer({
      source,
      observability: { tracer: consumerTracer, meter },
      reactorFactory: processorFactory,
      projectorFactory: processorFactory,
      workflowProcessorFactory: processorFactory,
    });

    const processorOptions = {
      processor,
      observability: { tracer: processorTracer },
    };

    messageConsumer.reactor(processorOptions);
    messageConsumer.projector(processorOptions);
    messageConsumer.workflowProcessor(processorOptions);

    assertEqual(3, receivedOptions.length);
    for (const factoryOptions of receivedOptions) {
      assertEqual(processorTracer, factoryOptions.observability?.tracer);
      assertEqual(meter, factoryOptions.observability?.meter);
    }
  });

  void it('forwards the consumer clock to processor factories unless the processor sets its own', () => {
    const { source } = testSource([]);
    const consumerClock: Clock = { now: () => 1_000 };
    const processorClock: Clock = { now: () => 2_000 };
    const receivedClocks: (Clock | undefined)[] = [];

    const processorFactory = (factoryOptions: {
      processor: AnyMessageProcessor;
      clock?: Clock;
    }) => {
      receivedClocks.push(factoryOptions.clock);
      return factoryOptions.processor;
    };

    const messageConsumer = consumer({
      source,
      clock: consumerClock,
      reactorFactory: processorFactory,
      projectorFactory: processorFactory,
      workflowProcessorFactory: processorFactory,
    });

    messageConsumer.reactor({ processor: testProcessor('a').processor });
    messageConsumer.projector({
      processor: testProcessor('b').processor,
      clock: processorClock,
    });
    messageConsumer.workflowProcessor({
      processor: testProcessor('c').processor,
    });

    assertDeepEqual(
      [consumerClock, processorClock, consumerClock],
      receivedClocks,
    );
  });

  void it('stops retrying reads once maxRetryTime has passed on the consumer clock', async () => {
    const failure = new TransientError('Lost');
    let now = 1_000;
    let reads = 0;

    const source: MessageSource = {
      read: async function* () {
        reads++;
        await Promise.resolve();
        yield* [];
        throw failure;
      },
      readLastMessageCheckpoint: () => Promise.resolve(null),
      close: () => Promise.resolve(),
    };

    const scheduler = Scheduler.fixed();
    const messageConsumer = testConsumer({
      source,
      processors: [testProcessor('a').processor],
      clock: { now: () => now },
      scheduler,
      resilience: {
        retryOptions: {
          forever: true,
          maxRetryTime: 500,
          shouldRetryError: () => true,
          onRetry: () => {
            now += 300;
          },
        },
      },
    });

    await assertRejects(
      scheduler.advanceUntil(messageConsumer.start()),
      failure,
    );
    assertEqual(3, reads);
  });

  void describe('processor defaults', () => {
    const defaultRetry = { retries: 5, minTimeout: 100 };

    const consumerWithDefaults = () => {
      const { source } = testSource([]);
      const received: {
        factory: string;
        options: { processor: AnyMessageProcessor; retry?: unknown };
      }[] = [];
      const factoryOf =
        (factory: string) =>
        (options: { processor: AnyMessageProcessor; retry?: unknown }) => {
          received.push({ factory, options });
          return options.processor;
        };

      const messageConsumer = consumer({
        source,
        processorDefaults: { retry: defaultRetry },
        reactorFactory: factoryOf('reactor'),
        projectorFactory: factoryOf('projector'),
        workflowProcessorFactory: factoryOf('workflow'),
      });

      return { messageConsumer, received };
    };

    void it('gives the default retry to the processors registered through the consumer', () => {
      const { messageConsumer, received } = consumerWithDefaults();

      messageConsumer.reactor({ processor: testProcessor('a').processor });
      messageConsumer.projector({ processor: testProcessor('b').processor });
      messageConsumer.workflowProcessor({
        processor: testProcessor('c').processor,
      });

      assertDeepEqual(
        [
          ['reactor', defaultRetry],
          ['projector', defaultRetry],
          ['workflow', defaultRetry],
        ],
        received.map(({ factory, options }) => [factory, options.retry]),
      );
    });

    void it('retries a longer outage with the consumer default, while a reactor without retries stops at once', async () => {
      // Given
      type PaymentConfirmed = Event<'PaymentConfirmed', { paymentId: string }>;
      await using eventStore = getInMemoryEventStore();
      const forwarded: string[] = [];
      const paymentForwarded = asyncAwaiter();
      let brokerCalls = 0;
      let auditCalls = 0;
      const forwardToBroker = (message: PaymentConfirmed) => {
        if (++brokerCalls <= 4)
          return Promise.reject(new TransientError('The broker is down'));
        forwarded.push(message.data.paymentId);
        paymentForwarded.resolve();
        return Promise.resolve();
      };
      const audit = () => {
        auditCalls++;
        return Promise.reject(new TransientError('The audit log is down'));
      };

      const scheduler = Scheduler.fixed();

      // #region processor-defaults-retry
      const consumer = eventStore.consumer<PaymentConfirmed>({
        processorDefaults: {
          retry: { ...DefaultMessageHandlerRetryOptions, retries: 10 },
        },
        // #endregion processor-defaults-retry
        scheduler,
        // #region processor-defaults-retry
      });

      consumer.reactor({
        processorId: 'payments-forwarder',
        eachMessage: forwardToBroker,
      });

      consumer.reactor({
        processorId: 'audit',
        retry: NoRetries,
        eachMessage: audit,
      });
      // #endregion processor-defaults-retry

      void consumer.start();
      await consumer.whenStarted();

      // When
      await eventStore.appendToStream<PaymentConfirmed>('payment-1', [
        { type: 'PaymentConfirmed', data: { paymentId: 'payment-1' } },
      ]);
      await scheduler.advanceUntil(paymentForwarded.wait);

      // Then
      assertEqual(5, brokerCalls);
      assertEqual(1, auditCalls);
    });

    void it('keeps the retry that a processor sets itself', () => {
      const { messageConsumer, received } = consumerWithDefaults();
      const ownRetry = { retries: 0 };

      messageConsumer.reactor({
        processor: testProcessor('a').processor,
        retry: ownRetry,
      });

      assertEqual(ownRetry, received[0]?.options.retry);
    });
  });

  void it('strips caught up control messages before processor fan out', async () => {
    const scheduler = Scheduler.fixed();
    const { source } = testSource([
      messageAt('1'),
      caughtUpAt('1'),
      messageAt('2'),
      caughtUpAt('2'),
    ]);
    const { processor, state } = testProcessor('a');

    const messageConsumer = testConsumer({
      scheduler,
      source,
      processors: [processor],
      until: { noMessagesLeft: true },
    });

    await scheduler.advanceUntil(messageConsumer.start());
    await messageConsumer.stop();

    const handled = state.handled.flat();

    assertDeepEqual(
      ['Tested', 'Tested'],
      handled.map((m) => m.type),
    );
  });

  void it('stops on the first caught up signal when until.noMessagesLeft is set', async () => {
    const scheduler = Scheduler.fixed();
    const { source, state: sourceState } = testSource([
      messageAt('1'),
      caughtUpAt('1'),
      messageAt('2'),
    ]);
    const { processor, state } = testProcessor('a');

    const messageConsumer = testConsumer({
      scheduler,
      source,
      processors: [processor],
      until: { noMessagesLeft: true },
    });

    await scheduler.advanceUntil(messageConsumer.start());

    assertDeepEqual(
      [ProcessorCheckpoint('1'), ProcessorCheckpoint('2')],
      state.handled.flat().map((m) => m.metadata.checkpoint),
    );
    assertEqual(1, sourceState.teardowns);
    assertFalse(messageConsumer.isRunning);
  });

  void it('stops once the source has nothing left when until.caughtUp is set', async () => {
    const scheduler = Scheduler.fixed();
    const { source, state: sourceState } = testSource([
      messageAt('1'),
      messageAt('2'),
      messageAt('3'),
      caughtUpAt('3'),
    ]);
    const { processor, state } = testProcessor('a');

    const messageConsumer = testConsumer({
      scheduler,
      source,
      processors: [processor],
      until: { caughtUp: true },
    });

    await scheduler.advanceUntil(messageConsumer.start());

    assertDeepEqual(
      [
        ProcessorCheckpoint('1'),
        ProcessorCheckpoint('2'),
        ProcessorCheckpoint('3'),
      ],
      state.handled.flat().map((m) => m.metadata.checkpoint),
    );
    assertEqual(1, sourceState.teardowns);
    assertFalse(messageConsumer.isRunning);
  });

  void it('tears the source down when stopped mid read', async () => {
    const { source, state: sourceState } = testSource([messageAt('1')]);
    const { processor } = testProcessor('a');

    const messageConsumer = testConsumer({ source, processors: [processor] });

    void messageConsumer.start();
    await messageConsumer.whenStarted();

    assertTrue(messageConsumer.isRunning);

    await messageConsumer.stop();

    assertEqual(1, sourceState.teardowns);
    assertFalse(messageConsumer.isRunning);
  });

  void it('hands over a message that arrived alone once the batch deadline passes', async () => {
    const scheduler = Scheduler.fixed();
    const { source } = testSource([messageAt('1')]);
    const { processor, state } = testProcessor('a');

    const messageConsumer = testConsumer({
      source,
      processors: [processor],
      batchSize: 100,
      batchDeadlineInMs: 50,
      scheduler,
    });

    void messageConsumer.start();
    await messageConsumer.whenStarted();

    await scheduler.advanceBy(49);

    assertDeepEqual([], state.handled);

    await scheduler.advanceBy(1);

    assertDeepEqual(
      [ProcessorCheckpoint('1')],
      state.handled.flat().map((m) => m.metadata.checkpoint),
    );

    await messageConsumer.stop();
  });

  void it('keeps whenProcessed waiting until a retrying sibling processor succeeds', async () => {
    const scheduler = Scheduler.fixed();
    const { source } = testSource([messageAt('1')]);
    let retryingAttempts = 0;

    const fast = reactor({
      processorId: 'fast',
      checkpoints: 'DISABLED',
      scheduler,
      eachMessage: () => {},
    });
    const retrying = reactor({
      processorId: 'retrying',
      checkpoints: 'DISABLED',
      scheduler,
      retry: { retries: 2, minTimeout: 100, randomize: false },
      eachMessage: () => {
        retryingAttempts++;
        if (retryingAttempts === 1) throw new TransientError('transient');
      },
    });

    const messageConsumer = testConsumer({
      source,
      processors: [fast, retrying],
      batchSize: 100,
      batchDeadlineInMs: 50,
      scheduler,
    });

    void messageConsumer.start();
    await messageConsumer.whenStarted();

    let caughtUp = false;
    const processed = messageConsumer
      .whenProcessed(ProcessorCheckpoint('1'))
      .then(() => {
        caughtUp = true;
      });

    await scheduler.advanceBy(50);
    assertEqual(1, retryingAttempts);
    assertFalse(caughtUp);

    await scheduler.advanceBy(99);
    assertEqual(1, retryingAttempts);
    assertFalse(caughtUp);

    await scheduler.advanceBy(1);
    await processed;

    assertEqual(2, retryingAttempts);
    assertTrue(caughtUp);
    await messageConsumer.stop();
  });

  void it('reports started as soon as messages appended from now on will be picked up', async () => {
    let releaseSource!: () => void;
    const sourceReleased = new Promise<void>((resolve) => {
      releaseSource = resolve;
    });
    const { processor, state } = testProcessor('a');
    const source: MessageSource = {
      read: async function* () {
        await sourceReleased;
        yield caughtUpAt('0');
      },
      readLastMessageCheckpoint: () => null,
      close: () => {},
    };
    const messageConsumer = testConsumer({
      source,
      processors: [processor],
      until: { noMessagesLeft: true },
    });

    const start = messageConsumer.start();

    await messageConsumer.whenStarted();

    assertEqual(1, state.starts);
    assertDeepEqual([], state.handled);
    assertTrue(messageConsumer.isRunning);

    releaseSource();
    await start;
  });

  void it('stops reading once every processor went inactive', async () => {
    const scheduler = Scheduler.fixed();
    const { source, state: sourceState } = testSource([
      messageAt('1'),
      messageAt('2'),
      messageAt('3'),
    ]);
    const { processor, state } = testProcessor('a', {
      onHandle: () => ({ type: 'STOP', reason: 'done' }),
    });

    const messageConsumer = testConsumer({
      scheduler,
      source,
      processors: [processor],
    });

    await scheduler.advanceUntil(messageConsumer.start());

    assertEqual(1, state.handled.length);
    assertEqual(1, sourceState.teardowns);
  });

  void it('rejects the start when there is no processor registered', async () => {
    const { source } = testSource([]);

    const messageConsumer = testConsumer({ source });

    await assertRejects(messageConsumer.start());
  });

  void it('resolves start positions again on restart', async () => {
    const scheduler = Scheduler.fixed();
    const { source, state: sourceState } = testSource([
      messageAt('1'),
      caughtUpAt('1'),
    ]);
    const { processor, state } = testProcessor('a');

    const messageConsumer = testConsumer({
      scheduler,
      source,
      processors: [processor],
      until: { noMessagesLeft: true },
    });

    await scheduler.advanceUntil(messageConsumer.start());
    await messageConsumer.stop();
    await scheduler.advanceUntil(messageConsumer.start());

    assertEqual(2, state.starts);
    assertEqual(2, sourceState.teardowns);
  });

  void it('wraps init, start position resolution, fan out and close in the scope', async () => {
    const scheduler = Scheduler.fixed();
    const { source } = testSource([messageAt('1'), caughtUpAt('1')]);
    const { processor, state } = testProcessor('a');

    let scopeCalls = 0;
    const scopeContext = {
      marker: 'scoped',
    } as unknown as MessageHandlerContext<{ marker: string }>;

    const messageConsumer = testConsumer<
      AnyMessage,
      AnyReadEventMetadata,
      typeof scopeContext
    >({
      scheduler,
      source,
      processors: [processor],
      until: { noMessagesLeft: true },
      scope: (handler) => {
        scopeCalls++;
        return handler(scopeContext);
      },
    });

    await scheduler.advanceUntil(messageConsumer.start());

    assertTrue(scopeCalls >= 4);
    assertTrue(
      state.contexts.every(
        (context) => (context as { marker?: string }).marker === 'scoped',
      ),
    );
  });

  void it('never reads the last checkpoint from inside the scope', async () => {
    const scheduler = Scheduler.fixed();
    const { source } = testSource([caughtUpAt('1')], {
      lastCheckpoint: '1',
    });
    const { processor } = testProcessor('a', { startFrom: 'END' });

    let isInScope = false;
    let readFromInsideScope = false;

    const readLastMessageCheckpoint =
      source.readLastMessageCheckpoint.bind(source);
    source.readLastMessageCheckpoint = () => {
      if (isInScope) readFromInsideScope = true;
      return readLastMessageCheckpoint();
    };

    const messageConsumer = testConsumer<
      AnyMessage,
      AnyReadEventMetadata,
      MessageHandlerContext
    >({
      scheduler,
      source,
      processors: [processor],
      until: { noMessagesLeft: true },
      scope: async (handler) => {
        isInScope = true;
        try {
          return await handler({});
        } finally {
          isInScope = false;
        }
      },
    });

    await scheduler.advanceUntil(messageConsumer.start());

    assertFalse(readFromInsideScope);
  });

  void it('does not read the last checkpoint when no processor starts from END', async () => {
    const scheduler = Scheduler.fixed();
    const { source } = testSource([caughtUpAt('1')], {
      lastCheckpoint: '1',
    });
    const { processor } = testProcessor('a', { startFrom: 'BEGINNING' });

    let lastCheckpointReads = 0;

    const readLastMessageCheckpoint =
      source.readLastMessageCheckpoint.bind(source);
    source.readLastMessageCheckpoint = () => {
      lastCheckpointReads++;
      return readLastMessageCheckpoint();
    };

    const messageConsumer = testConsumer({
      scheduler,
      source,
      processors: [processor],
      until: { noMessagesLeft: true },
    });

    await scheduler.advanceUntil(messageConsumer.start());

    assertEqual(0, lastCheckpointReads);
  });

  void it('stops a processor that failed to initialise exactly once', async () => {
    const { source } = testSource([]);
    const { processor, state } = testProcessor('a');

    const failure = new Error('Init failed');
    processor.init = () => Promise.reject(failure);

    const messageConsumer = testConsumer({
      source,
      processors: [processor],
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    onTestFinished(() => log.mockRestore());

    await assertRejects(messageConsumer.start(), failure);

    assertEqual(1, state.stops);
  });

  void it('closes the source and runs the close hook', async () => {
    const { source, state: sourceState } = testSource([]);
    const { processor } = testProcessor('a');

    let closeHookCalls = 0;

    const messageConsumer = testConsumer({
      source,
      processors: [processor],
      hooks: {
        onClose: () => {
          closeHookCalls++;
          return Promise.resolve();
        },
      },
    });

    await messageConsumer.close();

    assertEqual(1, sourceState.closed);
    assertEqual(1, closeHookCalls);
  });

  void it('closes the source and runs the close hook once when closed twice', async () => {
    const { source, state: sourceState } = testSource([]);
    const { processor } = testProcessor('a');

    let closeHookCalls = 0;

    const messageConsumer = testConsumer({
      source,
      processors: [processor],
      hooks: {
        onClose: () => {
          closeHookCalls++;
          return Promise.resolve();
        },
      },
    });

    await messageConsumer.close();
    await messageConsumer.close();

    assertEqual(1, sourceState.closed);
    assertEqual(1, closeHookCalls);
  });

  void it('closes the source and runs the close hook when it leaves an await using block', async () => {
    const { source, state: sourceState } = testSource([]);
    const { processor } = testProcessor('a');

    let closeHookCalls = 0;
    {
      await using _messageConsumer = testConsumer({
        source,
        processors: [processor],
        hooks: {
          onClose: () => {
            closeHookCalls++;
            return Promise.resolve();
          },
        },
      });
    }

    assertEqual(1, sourceState.closed);
    assertEqual(1, closeHookCalls);
  });

  void it('closes a started consumer when the process receives SIGTERM', async () => {
    const { source, state: sourceState } = testSource([]);
    const { processor } = testProcessor('a');
    const closed = asyncAwaiter<void>();

    await using messageConsumer = testConsumer({
      source,
      processors: [processor],
      hooks: {
        onClose: () => {
          closed.resolve();
          return Promise.resolve();
        },
      },
    });

    void messageConsumer.start();
    await messageConsumer.whenStarted();

    process.emit('SIGTERM');
    await closed.wait;

    assertEqual(1, sourceState.closed);
    assertFalse(messageConsumer.isRunning);
  });

  void it('does not close the consumer again on SIGTERM after it was closed', async () => {
    const { source, state: sourceState } = testSource([]);
    const { processor } = testProcessor('a');

    const messageConsumer = testConsumer({
      source,
      processors: [processor],
    });

    void messageConsumer.start();
    await messageConsumer.whenStarted();
    await messageConsumer.close();

    process.emit('SIGTERM');
    await Promise.resolve();

    assertEqual(1, sourceState.closed);
  });

  void it('runs the init hook once before the processors initialise', async () => {
    const scheduler = Scheduler.fixed();
    const { source } = testSource([caughtUpAt('0')]);
    const { processor } = testProcessor('a');

    const calls: string[] = [];
    processor.init = () => {
      calls.push('processor init');
      return Promise.resolve();
    };

    const messageConsumer = testConsumer({
      scheduler,
      source,
      processors: [processor],
      until: { noMessagesLeft: true },
      hooks: {
        onInit: () => {
          calls.push('init hook');
          return Promise.resolve();
        },
      },
    });

    await messageConsumer.init();
    await scheduler.advanceUntil(messageConsumer.start());

    assertDeepEqual(['init hook', 'processor init'], calls);
  });

  void it('lets the consumer start again after the init hook failed', async () => {
    const scheduler = Scheduler.fixed();
    const { source } = testSource([caughtUpAt('0')]);
    const { processor, state } = testProcessor('a');

    const failure = new Error('Init hook failed');
    let initHookCalls = 0;

    const messageConsumer = testConsumer({
      scheduler,
      source,
      processors: [processor],
      until: { noMessagesLeft: true },
      hooks: {
        onInit: () => {
          initHookCalls++;
          return initHookCalls === 1
            ? Promise.reject(failure)
            : Promise.resolve();
        },
      },
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());

    await assertRejects(messageConsumer.start(), failure);

    await scheduler.advanceUntil(messageConsumer.start());

    assertEqual(2, initHookCalls);
    assertEqual(1, state.inits);
  });
});

void describe('consumer reading the source again', () => {
  void it('reads again from the last message it got after a read failed with a transient error', async () => {
    const scheduler = Scheduler.fixed();
    const { source, reads } = sourceFailingReads([
      { messages: [messageAt('1')], error: new TransientError('Lost') },
      { messages: [messageAt('2'), caughtUpAt('2')] },
    ]);
    const { processor, state } = testProcessor('a');

    await scheduler.advanceUntil(
      testConsumer({
        scheduler,
        source,
        processors: [processor],
        until: { noMessagesLeft: true },
      }).start(),
    );

    assertDeepEqual(
      ['BEGINNING', { lastCheckpoint: ProcessorCheckpoint('1') }],
      reads,
    );
    assertDeepEqual(
      [ProcessorCheckpoint('1'), ProcessorCheckpoint('2')],
      state.handled.flat().map(({ metadata }) => metadata.checkpoint),
    );
  });

  void it('reads again after a read failed with a transient error without any configuration', async () => {
    const scheduler = Scheduler.fixed();
    const { source, reads } = sourceFailingReads([
      { messages: [], error: new TransientError('Lost') },
      { messages: [messageAt('1'), caughtUpAt('1')] },
    ]);
    const { processor } = testProcessor('a');

    await scheduler.advanceUntil(
      testConsumer({
        scheduler,
        source,
        processors: [processor],
        until: { noMessagesLeft: true },
      }).start(),
    );

    assertEqual(2, reads.length);
  });

  void it('stops with the error of a read that failed with an error that cannot clear', async () => {
    const failure = new ValidationError('Invalid query');
    const { source, reads } = sourceFailingReads([
      { messages: [], error: failure },
    ]);
    const { processor } = testProcessor('a');

    await assertRejects(
      testConsumer({
        source,
        processors: [processor],
      }).start(),
      failure,
    );

    assertEqual(1, reads.length);
  });

  void it('starts again after the start failed with a transient error', async () => {
    const scheduler = Scheduler.fixed();
    const { processor, state } = testProcessor('a');
    const start = processor.start;
    let starts = 0;
    processor.start = (context) =>
      ++starts === 1
        ? Promise.reject(new TransientError('Lost'))
        : start(context);

    await scheduler.advanceUntil(
      testConsumer({
        scheduler,
        source: testSource([messageAt('1'), caughtUpAt('1')]).source,
        processors: [processor],
        until: { noMessagesLeft: true },
      }).start(),
    );

    assertEqual(2, starts);
    assertEqual(1, state.handled.flat().length);
  });

  void it('fails the start at once on an error that cannot clear', async () => {
    const failure = new ValidationError('Invalid');
    const { processor } = testProcessor('a');
    processor.start = () => Promise.reject(failure);

    await assertRejects(
      testConsumer({
        source: testSource([]).source,
        processors: [processor],
      }).start(),
      failure,
    );
  });

  void it('stops a processor whose init succeeded on a retry when stopped', async () => {
    const scheduler = Scheduler.fixed();
    const { processor, state } = testProcessor('a');
    const init = processor.init;
    let inits = 0;
    processor.init = (context) =>
      ++inits === 1
        ? Promise.reject(new TransientError('Lost'))
        : init(context);

    await scheduler.advanceUntil(
      testConsumer({
        scheduler,
        source: testSource([messageAt('1'), caughtUpAt('1')]).source,
        processors: [processor],
        until: { noMessagesLeft: true },
      }).start(),
    );

    assertEqual(2, state.stops);
  });

  void it('stops waiting for the next read when stopped', async () => {
    const { source, reads } = sourceFailingReads([
      { messages: [], error: new TransientError('Lost') },
    ]);
    const { processor } = testProcessor('a');
    const firstReadFailed = asyncAwaiter();
    const consumer = testConsumer({
      source,
      processors: [processor],
      resilience: {
        retryOptions: {
          ...DefaultConsumerReadRetryOptions,
          minTimeout: 60_000,
          maxTimeout: 60_000,
          onRetry: () => firstReadFailed.resolve(),
        },
      },
    });

    void consumer.start();
    await firstReadFailed.wait;

    await consumer.stop();

    assertEqual(1, reads.length);
  });
});

void describe('consumer observability', () => {
  const given = ObservabilitySpec.for({ naming: EmmettTelemetryNaming });
  const A = EmmettAttributes;
  const S = EmmettSpans;

  void it('starting a consumer opens an emmett.consumer.start span with the consumer id and logs that it started', async () => {
    const scheduler = Scheduler.fixed();
    await given((config) =>
      testConsumer({
        scheduler,
        consumerId: 'orders-consumer',
        source: testSource([messageAt('1'), caughtUpAt('1')]).source,
        processors: [testProcessor('a').processor],
        until: { noMessagesLeft: true },
        observability: config,
      }),
    )
      .when((consumer) => scheduler.advanceUntil(consumer.start()))
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed(S.consumer.start.operation)
          .hasNoParent()
          .hasNoError()
          .hasAttributes({
            [A.consumer.id]: 'orders-consumer',
            [A.consumer.processor.count]: 1,
            [A.consumer.start.result]: 'started',
            [A.scope.main]: true,
          })
          .logged('info', 'emmett.consumer.start.completed', {
            attributes: { [A.consumer.id]: 'orders-consumer' },
          })
          .loggedCount(1),
      );
  });

  void it('records how long each fetch took as the poll duration, and a delivery duration for each processor', async () => {
    const scheduler = Scheduler.fixed();
    let now = 0;
    await given(
      (config) =>
        testConsumer({
          scheduler,
          consumerId: 'orders-consumer',
          source: pollingSource([
            () => {
              now += 100;
              return [messageAt('1')];
            },
          ]),
          processors: [
            testProcessor('a', {
              onHandle: () => {
                now += 200;
                return undefined;
              },
            }).processor,
            testProcessor('b', {
              onHandle: () => {
                now += 400;
                return undefined;
              },
            }).processor,
          ],
          until: { noMessagesLeft: true },
          observability: config,
        }),
      { clock: { now: () => now } },
    )
      .when(async (consumer, config) => {
        await scheduler.advanceUntil(consumer.start());
        return config.meter.histograms
          .filter(
            ({ name }) => name === EmmettMetrics.consumer.poll.duration.name,
          )
          .map(({ value }) => value);
      })
      .then(({ result: pollDurations, metrics }) => {
        assertEqual(0.1, pollDurations[0]);
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.poll.duration.name)
          .hasUnit('s');
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.deliver.duration.name)
          .recordedTimes(2)
          .hasUnit('s');
      });
  });

  void it('records a root deliver span per processor, with the processor id on the span and the duration, when poll tracing is active', async () => {
    const scheduler = Scheduler.fixed();
    await given((config) =>
      testConsumer({
        scheduler,
        consumerId: 'orders-consumer',
        source: pollingSource([() => [messageAt('1')]], { scheduler }),
        processors: [
          testProcessor('cart-summary').processor,
          testProcessor('b').processor,
        ],
        until: { noMessagesLeft: true },
        observability: { ...config, pollTracing: 'active' },
      }),
    )
      .when((consumer) => scheduler.advanceUntil(consumer.start()))
      .then(({ spans, metrics }) => {
        spans
          .hasSingleSpanNamed(`${S.consumer.deliver.operation} cart-summary`)
          .hasNoParent()
          .hasAttributes({ [A.processor.id]: 'cart-summary' });
        spans
          .hasSingleSpanNamed(`${S.consumer.deliver.operation} b`)
          .hasNoParent();
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.deliver.duration.name, {
            attributes: { [A.processor.id]: 'cart-summary' },
          })
          .recordedTimes(1);
      });
  });

  void it('records no deliver span when poll tracing is off, and still records the delivery duration', async () => {
    const scheduler = Scheduler.fixed();
    await given((config) =>
      testConsumer({
        scheduler,
        source: pollingSource([() => [messageAt('1')]], { scheduler }),
        processors: [testProcessor('a').processor],
        until: { noMessagesLeft: true },
        observability: { ...config, pollTracing: 'off' },
      }),
    )
      .when((consumer) => scheduler.advanceUntil(consumer.start()))
      .then(({ spans, metrics }) => {
        spans.haveSpansNamed(`${S.consumer.deliver.operation} a`).hasCount(0);
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.deliver.duration.name)
          .recordedTimes(1);
      });
  });

  void it('records the poll as a CLIENT span with its messaging attributes and no destination', async () => {
    const scheduler = Scheduler.fixed();
    await given((config) =>
      testConsumer({
        scheduler,
        consumerId: 'c-1',
        source: pollingSource([() => [messageAt('1')]], { scheduler }),
        processors: [testProcessor('a').processor],
        until: { noMessagesLeft: true },
        observability: { ...config, pollTracing: 'verbose' },
      }),
    )
      .when((consumer) => scheduler.advanceUntil(consumer.start()))
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed(S.consumer.poll.operation, {
            attributes: { [A.consumer.poll.message.count]: 1 },
          })
          .hasKind('client')
          .hasAttributes({
            [A.consumer.id]: 'c-1',
            [MessagingAttributes.system.name]: 'emmett',
            [MessagingAttributes.operation.name]: 'poll',
            [MessagingAttributes.operation.type]: 'receive',
            [MessagingAttributes.client.id]: 'c-1',
            [MessagingAttributes.batch.messageCount]: 1,
          })
          .hasNoAttributeStartingWith('messaging.destination.'),
      );
  });

  void it("records the source's name and partition on the poll, batch and message spans, and hands them to the handler", async () => {
    const scheduler = Scheduler.fixed();
    const handlerContexts: unknown[] = [];

    await given((config) =>
      testConsumer({
        scheduler,
        source: {
          ...pollingSource([() => [messageAt('1')]], { scheduler }),
          name: 'orders.emt_messages',
          partition: 'tenant-a',
        },
        processors: [
          reactor({
            processorId: 'cart-summary',
            eachMessage: (_, context: MessageHandlerContext) => {
              handlerContexts.push(context.messageSource);
            },
            observability: config,
          }),
        ],
        until: { noMessagesLeft: true },
        observability: { ...config, pollTracing: 'verbose' },
      }),
    )
      .when((consumer) => scheduler.advanceUntil(consumer.start()))
      .then(({ spans }) => {
        const tableAndPartition = {
          [MessagingAttributes.destination.name]: 'orders.emt_messages',
          [MessagingAttributes.destination.partition.id]: 'tenant-a',
        };
        spans
          .hasSingleSpanNamed(S.consumer.poll.operation, {
            attributes: { [A.consumer.poll.message.count]: 1 },
          })
          .hasAttributes(tableAndPartition);
        spans
          .hasSingleSpanNamed(`${S.processor.handle.operation} cart-summary`)
          .hasAttributes(tableAndPartition);
        spans
          .hasSingleSpanNamed(`${S.processor.message.handle.operation} Tested`)
          .hasAttributes(tableAndPartition);
        assertDeepEqual(
          [{ name: 'orders.emt_messages', partition: 'tenant-a' }],
          handlerContexts,
        );
      });
  });

  void it('records processor spans with neither table nor partition for a source without them', async () => {
    const scheduler = Scheduler.fixed();
    await given((config) =>
      testConsumer({
        scheduler,
        source: testSource([messageAt('1'), caughtUpAt('1')]).source,
        processors: [
          reactor({
            processorId: 'cart-summary',
            eachMessage: () => {},
            observability: config,
          }),
        ],
        until: { noMessagesLeft: true },
        observability: config,
      }),
    )
      .when((consumer) => scheduler.advanceUntil(consumer.start()))
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed(`${S.processor.handle.operation} cart-summary`)
          .hasNoAttributeStartingWith('messaging.destination.');
        spans
          .hasSingleSpanNamed(`${S.processor.message.handle.operation} Tested`)
          .hasNoAttributeStartingWith('messaging.destination.');
      });
  });

  void it('records no processor lag for a source that cannot count its messages', async () => {
    await given((config) =>
      testConsumer({
        source: pollingSource([() => [messageAt('1')]]),
        processors: [testProcessor('a').processor],
        observability: config,
      }),
    )
      .when(async (consumer, { meter }) => {
        void consumer.start();
        await consumer.whenStarted();
        await meter.collect();
        await consumer.stop();
        return meter.gauges.map(({ name }) => name);
      })
      .then(({ result: gauges }) =>
        assertFalse(gauges.includes(EmmettMetrics.processor.lag.count.name)),
      );
  });

  void it('records no lag duration when the last handled message has no timestamp', async () => {
    const scheduler = Scheduler.fixed();
    await given((config) =>
      testConsumer({
        scheduler,
        source: {
          ...testSource([messageAt('1')], { lastCheckpoint: '2' }).source,
          countMessagesBetween: () => 1,
        },
        processors: [
          reactor({
            processorId: 'cart-summary',
            checkpoints: 'DISABLED',
            eachMessage: () => {},
            clock: { now: () => 30_000 },
            observability: config,
          }),
        ],
        observability: config,
      }),
    )
      .when(async (consumer, { meter }) => {
        void consumer.start();
        await scheduler.advanceUntil(
          consumer.whenProcessed(ProcessorCheckpoint('1')),
        );
        await meter.collect();
        await consumer.stop();
        return meter.gauges.map(({ name, value }) => ({ name, value }));
      })
      .then(({ result }) =>
        assertDeepEqual(
          [{ name: EmmettMetrics.processor.lag.count.name, value: 1 }],
          result,
        ),
      );
  });

  void it('skips countMessagesBetween for caught-up processors and deduplicates shared checkpoints in one scrape', async () => {
    const scheduler = Scheduler.fixed();
    const countCalls: [ProcessorCheckpoint | null, ProcessorCheckpoint][] = [];
    const lastCheckpoint = ProcessorCheckpoint('2');

    await given((config) =>
      testConsumer({
        scheduler,
        source: {
          ...testSource([messageAt('1')], { lastCheckpoint: '2' }).source,
          countMessagesBetween: (after, upTo) => {
            countCalls.push([after, upTo]);
            return 1;
          },
        },
        processors: [
          reactor({
            processorId: 'behind-a',
            checkpoints: 'DISABLED',
            eachMessage: () => {},
            observability: config,
          }),
          reactor({
            processorId: 'behind-b',
            checkpoints: 'DISABLED',
            eachMessage: () => {},
            observability: config,
          }),
        ],
        observability: config,
      }),
    )
      .when(async (consumer, { meter }) => {
        void consumer.start();
        await scheduler.advanceUntil(
          consumer.whenProcessed(ProcessorCheckpoint('1')),
        );
        await meter.collect();
        await consumer.stop();
        return meter.gauges
          .filter(({ name }) => name === EmmettMetrics.processor.lag.count.name)
          .map(({ value, attributes }) => ({
            processorId: attributes?.[EmmettAttributes.processor.id],
            value,
          }));
      })
      .then(({ result }) => {
        assertDeepEqual(
          [
            { processorId: 'behind-a', value: 1 },
            { processorId: 'behind-b', value: 1 },
          ],
          result,
        );
        assertDeepEqual(
          [[ProcessorCheckpoint('1'), lastCheckpoint]],
          countCalls,
        );
      });

    const caughtUpCalls: [ProcessorCheckpoint | null, ProcessorCheckpoint][] =
      [];

    await given((config) =>
      testConsumer({
        scheduler,
        source: {
          ...testSource([messageAt('1')], { lastCheckpoint: '1' }).source,
          countMessagesBetween: (after, upTo) => {
            caughtUpCalls.push([after, upTo]);
            return 0;
          },
        },
        processors: [
          reactor({
            processorId: 'caught-up',
            checkpoints: 'DISABLED',
            eachMessage: () => {},
            observability: config,
          }),
        ],
        observability: config,
      }),
    )
      .when(async (consumer, { meter }) => {
        void consumer.start();
        await scheduler.advanceUntil(
          consumer.whenProcessed(ProcessorCheckpoint('1')),
        );
        await meter.collect();
        await consumer.stop();
        return meter.gauges
          .filter(({ name }) => name === EmmettMetrics.processor.lag.count.name)
          .map(({ value }) => value);
      })
      .then(({ result }) => {
        assertDeepEqual([0], result);
        assertDeepEqual([], caughtUpCalls);
      });
  });

  void it('records the poll message and processor counts on the poll span', async () => {
    const scheduler = Scheduler.fixed();
    await given((config) =>
      testConsumer({
        scheduler,
        source: pollingSource(
          [() => ['1', '2', '3', '4', '5'].map(messageAt)],
          { scheduler },
        ),
        processors: [
          testProcessor('a').processor,
          testProcessor('b').processor,
        ],
        until: { noMessagesLeft: true },
        observability: { ...config, pollTracing: 'verbose' },
      }),
    )
      .when((consumer) => scheduler.advanceUntil(consumer.start()))
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed(S.consumer.poll.operation, {
            attributes: { [A.consumer.poll.message.count]: 5 },
          })
          .hasAttribute(A.consumer.processor.count, 2),
      );
  });

  void it('reads the processor count of the next poll after one of two processors stopped', async () => {
    const scheduler = Scheduler.fixed();
    const stopping = testProcessor('a', { onHandle: () => ({ type: 'STOP' }) });
    const unread = ['1', '2'];
    const source = pollingMessageSource({
      scheduler,
      readBatch: () => {
        const canRead =
          unread.length === 2 || stopping.state.handled.length > 0;
        const messages = canRead ? unread.splice(0, 1).map(messageAt) : [];
        return {
          messages,
          currentCheckpoint: null,
          areMessagesLeft: unread.length > 0,
        };
      },
      readLastMessageCheckpoint: () => null,
      pullingFrequencyInMs: 1,
    });

    await given((config) =>
      testConsumer({
        scheduler,
        source,
        processors: [stopping.processor, testProcessor('b').processor],
        until: { noMessagesLeft: true },
        observability: { ...config, pollTracing: 'verbose' },
      }),
    )
      .when((consumer) => scheduler.advanceUntil(consumer.start()))
      .then(({ spans }) => {
        spans.hasSingleSpanNamed(S.consumer.poll.operation, {
          attributes: {
            [A.consumer.poll.message.count]: 1,
            [A.consumer.processor.count]: 2,
          },
        });
        spans.hasSingleSpanNamed(S.consumer.poll.operation, {
          attributes: {
            [A.consumer.poll.message.count]: 1,
            [A.consumer.processor.count]: 1,
          },
        });
      });
  });

  void it('records the time the consumer waited for a batch on the deliver span, not on the poll span', async () => {
    const scheduler = Scheduler.fixed();
    await given((config) =>
      testConsumer({
        scheduler,
        source: pollingSource([() => [messageAt('1')]]),
        processors: [testProcessor('a').processor],
        until: { noMessagesLeft: true },
        observability: { ...config, pollTracing: 'verbose' },
      }),
    )
      .when(async (consumer, config) => {
        await scheduler.advanceUntil(consumer.start());
        return config.tracer.spans
          .filter((span) => span.name === `${S.consumer.deliver.operation} a`)
          .map((span) => typeof span.attributes[A.consumer.poll.wait.duration]);
      })
      .then(({ result: waitTypes, spans }) => {
        assertDeepEqual(['number'], waitTypes);
        spans
          .haveSpansNamed(S.consumer.poll.operation)
          .haveAttribute(A.consumer.poll.wait.duration, undefined);
      });
  });

  void it('records error.type on the poll duration when a fetch fails with an EmmettError and the consumer stops', async () => {
    await given((config) =>
      testConsumer({
        source: pollingMessageSource({
          readBatch: () => {
            throw new EmmettError('boom');
          },
          readLastMessageCheckpoint: () => null,
          pullingFrequencyInMs: 1,
        }),
        processors: [testProcessor('a').processor],
        until: { noMessagesLeft: true },
        observability: { ...config, pollTracing: 'verbose' },
      }),
    )
      .when((consumer) => consumer.start())
      .thenThrows(({ spans, metrics }) => {
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.poll.duration.name, {
            attributes: { 'error.type': 'EmmettError' },
          })
          .recordedTimes(1);
        spans
          .hasSingleSpanNamed(S.consumer.poll.operation)
          .hasStatus('error')
          .hasAttribute('error.type', 'EmmettError');
      });
  });

  void it('records error.type on the durations of a failed fetch and of a delivery whose processor stopped with an error, and not on successful ones', async () => {
    const scheduler = Scheduler.fixed();
    let failFetch = true;
    await given((config) =>
      testConsumer({
        scheduler,
        source: pollingMessageSource({
          readBatch: () => {
            if (failFetch) {
              failFetch = false;
              throw new TransientError('Lost');
            }
            return {
              messages: [messageAt('1')],
              currentCheckpoint: null,
              areMessagesLeft: false,
            };
          },
          readLastMessageCheckpoint: () => null,
          pullingFrequencyInMs: 1,
        }),
        processors: [
          testProcessor('a', {
            onHandle: () => ({ type: 'STOP', error: new EmmettError('boom') }),
          }).processor,
          testProcessor('b').processor,
        ],
        until: { noMessagesLeft: true },
        observability: config,
      }),
    )
      .when((consumer) => scheduler.advanceUntil(consumer.start()))
      .then(({ metrics }) => {
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.poll.duration.name, {
            attributes: { 'error.type': 'TransientError' },
          })
          .recordedTimes(1);
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.poll.duration.name, {
            attributes: { 'error.type': undefined },
          })
          .hasUnit('s');
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.deliver.duration.name, {
            attributes: { [A.processor.id]: 'a' },
          })
          .hasAttribute('error.type', 'EmmettError');
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.deliver.duration.name, {
            attributes: { [A.processor.id]: 'b' },
          })
          .hasAttributes({
            'error.type': undefined,
            'emmett.consumer.deliver.status': undefined,
          });
      });
  });

  void it('marks the deliver span failed when a reactor handler throws', async () => {
    const scheduler = Scheduler.fixed();
    await given((config) =>
      testConsumer({
        scheduler,
        source: pollingSource([() => [messageAt('1')]], { scheduler }),
        processors: [
          reactor({
            processorId: 'cart-summary',
            eachMessage: () => Promise.reject(new EmmettError('boom')),
            observability: config,
          }),
        ],
        until: { noMessagesLeft: true },
        observability: { ...config, pollTracing: 'active' },
      }),
    )
      .when((consumer) =>
        scheduler.advanceUntil(consumer.start()).catch(() => undefined),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed(`${S.consumer.deliver.operation} cart-summary`)
          .hasStatus('error')
          .hasAttribute('error.type', 'EmmettError'),
      );
  });

  void it('records no poll span and no poll duration for a source that is not polled', async () => {
    const scheduler = Scheduler.fixed();
    await given((config) =>
      testConsumer({
        scheduler,
        source: testSource([messageAt('1'), caughtUpAt('1')]).source,
        processors: [testProcessor('a').processor],
        until: { noMessagesLeft: true },
        observability: { ...config, pollTracing: 'verbose' },
      }),
    )
      .when(async (consumer, config) => {
        await scheduler.advanceUntil(consumer.start());
        return config.meter.histograms.map(({ name }) => name);
      })
      .then(({ result: histograms, spans }) => {
        spans.haveSpansNamed(S.consumer.poll.operation).hasCount(0);
        assertTrue(
          histograms.includes(EmmettMetrics.consumer.deliver.duration.name),
        );
        assertFalse(
          histograms.includes(EmmettMetrics.consumer.poll.duration.name),
        );
      });
  });

  void it('processor start spans are children of the consumer start span', async () => {
    const scheduler = Scheduler.fixed();
    await given((config) =>
      testConsumer({
        scheduler,
        source: testSource([messageAt('1'), caughtUpAt('1')]).source,
        processors: [
          reactor({
            processorId: 'orders',
            eachMessage: () => Promise.resolve(),
            observability: config,
          }),
        ],
        until: { noMessagesLeft: true },
        observability: config,
      }),
    )
      .when((consumer) => scheduler.advanceUntil(consumer.start()))
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed(S.processor.start.operation)
          .hasParentSpanNamed(S.consumer.start.operation),
      );
  });

  void it('stopping a consumer opens an emmett.consumer.stop span in its own trace, linked to the start span, and logs that it stopped', async () => {
    const scheduler = Scheduler.fixed();
    await given((config) =>
      testConsumer({
        scheduler,
        consumerId: 'orders-consumer',
        source: testSource([messageAt('1'), caughtUpAt('1')]).source,
        processors: [
          reactor({
            processorId: 'orders',
            eachMessage: () => Promise.resolve(),
            observability: config,
          }),
        ],
        until: { noMessagesLeft: true },
        observability: config,
      }),
    )
      .when(async (consumer, config) => {
        await scheduler.advanceUntil(consumer.start());
        return config.tracer.spans.find(
          (s) => s.name === S.consumer.start.operation,
        )!.ownContext;
      })
      .then(({ result: startContext, spans }) => {
        spans
          .hasSingleSpanNamed(S.consumer.stop.operation)
          .hasNoParent()
          .hasNoError()
          .hasCreationLinks([startContext])
          .hasAttributes({
            [A.consumer.id]: 'orders-consumer',
            [A.consumer.processor.count]: 1,
            [A.scope.main]: true,
          })
          .logged('info', 'emmett.consumer.stop.completed', {
            attributes: { [A.consumer.id]: 'orders-consumer' },
          })
          .loggedCount(1);
        spans
          .hasSingleSpanNamed(S.processor.stop.operation)
          .hasParentSpanNamed(S.consumer.stop.operation);
      });
  });

  void it('a consumer that fails logs that it stopped as one error, with the consumer and processor ids', async () => {
    const scheduler = Scheduler.fixed();
    const failure = new EmmettError('handling failed');
    const { processor } = testProcessor('a');
    processor.handle = () => Promise.reject(failure);

    await given((config) =>
      testConsumer({
        scheduler,
        consumerId: 'orders-consumer',
        source: testSource([messageAt('1'), caughtUpAt('1')]).source,
        processors: [processor],
        until: { noMessagesLeft: true },
        observability: config,
      }),
    )
      .when((consumer) =>
        scheduler
          .advanceUntil(consumer.start())
          .catch((error: unknown) => error),
      )
      .then(({ result: error, spans }) => {
        assertDeepEqual(failure, error);
        spans.loggedCount(1, 'error');
        spans
          .hasSingleSpanNamed(S.consumer.stop.operation)
          .logged('error', 'emmett.consumer.stop.completed', {
            attributes: {
              [A.consumer.id]: 'orders-consumer',
              [A.processor.id]: 'a',
            },
            error: failure,
          })
          .loggedCount(1);
      });
  });

  void it('a failing processor init logs nothing but the stopped consumer', async () => {
    const failure = new EmmettError('init failed');
    const { processor } = testProcessor('a');
    processor.init = () => Promise.reject(failure);
    const stdout = vi.spyOn(console, 'log');

    onTestFinished(() => stdout.mockRestore());

    await given((config) =>
      testConsumer({
        consumerId: 'orders-consumer',
        source: testSource([]).source,
        processors: [processor],
        observability: config,
      }),
    )
      .when((consumer) => consumer.start().catch((error: unknown) => error))
      .then(({ result: error, spans }) => {
        assertDeepEqual(failure, error);
        spans.loggedCount(1);
        spans
          .hasSingleSpanNamed(S.consumer.start.operation)
          .hasError(failure)
          .noLogs();
        spans
          .hasSingleSpanNamed(S.consumer.stop.operation)
          .logged('error', 'emmett.consumer.stop.completed', {
            attributes: {
              [A.consumer.id]: 'orders-consumer',
              [A.processor.id]: 'a',
            },
          });
      });
    const stdoutCalls = stdout.mock.calls.length;

    assertEqual(0, stdoutCalls);
  });

  void it('a failing cleanup after init failure logs a warning with the processor id', async () => {
    const initFailure = new EmmettError('init failed');
    const stopFailure = new EmmettError('stop failed');
    const { processor } = testProcessor('a');
    processor.init = () => Promise.reject(initFailure);
    processor.stop = () => Promise.reject(stopFailure);

    await given((config) =>
      testConsumer({
        source: testSource([]).source,
        processors: [processor],
        observability: config,
      }),
    )
      .when((consumer) => consumer.start().catch(() => {}))
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed(S.consumer.start.operation)
          .logged('warn', 'emmett.processor.stop.exception', {
            attributes: {
              [A.processor.id]: 'a',
            },
          })
          .loggedCount(1),
      );
  });

  void it('a read that will be retried logs a warning with the attempt in its own span', async () => {
    const scheduler = Scheduler.fixed();
    const failure = new TransientError('Lost');
    const { source } = sourceFailingReads([
      { messages: [], error: failure },
      { messages: [caughtUpAt('0')] },
    ]);

    await given((config) =>
      testConsumer({
        scheduler,
        consumerId: 'orders-consumer',
        source,
        processors: [testProcessor('a').processor],
        until: { noMessagesLeft: true },
        observability: config,
      }),
    )
      .when((consumer) => scheduler.advanceUntil(consumer.start()))
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed(S.consumer.readRetry.operation)
          .hasNoError()
          .hasAttributes({
            [A.consumer.id]: 'orders-consumer',
            [A.consumer.processor.count]: 1,
          })
          .logged('warn', 'emmett.consumer.read.retry', {
            attributes: {
              [A.consumer.id]: 'orders-consumer',
              [A.consumer.retry.attempt]: 1,
            },
          })
          .loggedCount(1);
      });
  });

  void it('a start that will be retried logs a warning with the attempt in the start span', async () => {
    const scheduler = Scheduler.fixed();
    const { processor } = testProcessor('a');
    const start = processor.start;
    let starts = 0;
    processor.start = (context) =>
      ++starts === 1
        ? Promise.reject(new TransientError('Lost'))
        : start(context);

    await given((config) =>
      testConsumer({
        scheduler,
        consumerId: 'orders-consumer',
        source: testSource([caughtUpAt('0')]).source,
        processors: [processor],
        until: { noMessagesLeft: true },
        observability: config,
      }),
    )
      .when((consumer) => scheduler.advanceUntil(consumer.start()))
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed(S.consumer.start.operation)
          .hasNoError()
          .logged('warn', 'emmett.consumer.start.retry', {
            attributes: {
              [A.consumer.id]: 'orders-consumer',
              [A.consumer.retry.attempt]: 1,
            },
          })
          .logged('info', 'emmett.consumer.start.completed')
          .loggedCount(2);
      });
  });

  void it('closing a consumer opens an emmett.consumer.close span with a child span per step', async () => {
    await given((config) =>
      testConsumer({
        consumerId: 'orders-consumer',
        source: testSource([]).source,
        processors: [testProcessor('a').processor],
        hooks: { onClose: () => Promise.resolve() },
        observability: config,
      }),
    )
      .when(() => Promise.resolve())
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed(S.consumer.close.operation)
          .hasNoError()
          .hasAttributes({ [A.consumer.id]: 'orders-consumer' })
          .noLogs();
        spans
          .hasSingleSpanNamed(S.consumer.source.close.operation)
          .hasParentSpanNamed(S.consumer.close.operation);
        spans
          .hasSingleSpanNamed(S.consumer.hooks.onClose.operation)
          .hasParentSpanNamed(S.consumer.close.operation);
      });
  });

  void it('each read of the source records where it started, how it ended and what it delivered on its span', async () => {
    const scheduler = Scheduler.fixed();
    const failure = new TransientError('Lost');
    const { source } = sourceFailingReads([
      { messages: [messageAt('1')], error: failure },
      { messages: [caughtUpAt('1')] },
    ]);

    await given((config) =>
      testConsumer({
        scheduler,
        consumerId: 'orders-consumer',
        source,
        processors: [testProcessor('a').processor],
        until: { noMessagesLeft: true },
        observability: config,
      }),
    )
      .when((consumer) => scheduler.advanceUntil(consumer.start()))
      .then(({ spans }) => {
        spans
          .haveSpansNamed(S.consumer.read.operation)
          .hasCount(2)
          .haveAttributes({
            [A.consumer.id]: 'orders-consumer',
            'emmett.consumer.read.duration': undefined,
          });
        spans
          .hasSingleSpanNamed(S.consumer.read.operation, {
            attributes: {
              [A.consumer.read.from]: 'BEGINNING',
              [A.consumer.read.end]: 'failed',
              [A.consumer.read.message.count]: 1,
            },
          })
          .hasStatus('error')
          .hasAttribute('error.type', 'TransientError')
          .noLogs();
        spans
          .hasSingleSpanNamed(S.consumer.read.operation, {
            attributes: {
              [A.consumer.read.from]: '1',
              [A.consumer.read.end]: 'stopped',
              [A.consumer.read.message.count]: 0,
            },
          })
          .hasStatus('unset')
          .noLogs();
      });
  });

  void it('records a completed read with its message count', async () => {
    await given((config) =>
      testConsumer({
        source: finishingSource(
          ['1', '2', '3', '4', '5', '6', '7'].map(messageAt),
        ),
        processors: [testProcessor('a').processor],
        observability: config,
      }),
    )
      .when((consumer) => consumer.start())
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed(S.consumer.read.operation)
          .hasNoParent()
          .hasStatus('unset')
          .hasAttributes({
            [A.consumer.read.end]: 'completed',
            [A.consumer.read.message.count]: 7,
            'emmett.consumer.read.duration': undefined,
          }),
      );
  });

  void it('marks a read that failed with an error that cannot clear', async () => {
    const failure = new EmmettError('boom');
    const { source } = sourceFailingReads([{ messages: [], error: failure }]);
    await given((config) =>
      testConsumer({
        source,
        processors: [testProcessor('a').processor],
        observability: config,
      }),
    )
      .when((consumer) => consumer.start().catch(() => undefined))
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed(S.consumer.read.operation)
          .hasStatus('error')
          .hasAttributes({
            [A.consumer.read.end]: 'failed',
            'error.type': 'EmmettError',
          }),
      );
  });

  void it('records no metric named after messaging, with a stream or destination label, or with a status label', async () => {
    const scheduler = Scheduler.fixed();
    await given((config) => {
      const eventStore = getInMemoryEventStore({ observability: config });
      return {
        eventStore,
        consumer: testConsumer({
          scheduler,
          source: pollingSource([() => [messageAt('1')]]),
          processors: [
            reactor({
              processorId: 'cart-summary',
              eachMessage: async () => {
                await eventStore.appendToStream('shopping_cart-123', [
                  { type: 'ProductItemAdded', data: {} },
                ]);
                await eventStore.readStream('shopping_cart-123');
              },
              observability: config,
            }),
          ],
          until: { noMessagesLeft: true },
          observability: { ...config, pollTracing: 'verbose' },
        }),
      };
    })
      .when(async ({ consumer }, config) => {
        await scheduler.advanceUntil(consumer.start());
        return [
          ...config.meter.counters,
          ...config.meter.histograms,
          ...config.meter.gauges,
        ];
      })
      .then(({ result: recorded }) => {
        assertTrue(recorded.length > 0);
        assertDeepEqual(
          [],
          recorded.filter(
            ({ name, attributes }) =>
              name.startsWith('messaging.') ||
              Object.keys(attributes ?? {}).some(
                (key) =>
                  key === A.stream.name ||
                  key === 'messaging.destination.name' ||
                  key.endsWith('.status'),
              ),
          ),
        );
      });
  });

  void it('starting an already running consumer is recorded on its start span', async () => {
    await given((config) =>
      testConsumer({
        consumerId: 'orders-consumer',
        source: testSource([]).source,
        processors: [testProcessor('a').processor],
        observability: config,
      }),
    )
      .when(async (consumer) => {
        const first = consumer.start();
        await consumer.whenStarted();
        const second = consumer.start();
        await consumer.stop();
        await first;
        return first === second;
      })
      .then(({ result: sameStart, spans }) => {
        assertTrue(sameStart);
        spans.haveSpansNamed(S.consumer.start.operation).hasCount(2);
        spans
          .hasSingleSpanNamed(S.consumer.start.operation, {
            attributes: { [A.consumer.start.result]: 'already_running' },
          })
          .hasAttribute(A.consumer.id, 'orders-consumer')
          .noLogs();
        spans
          .hasSingleSpanNamed(S.consumer.start.operation, {
            attributes: { [A.consumer.start.result]: 'started' },
          })
          .logged('info', 'emmett.consumer.start.completed');
      });
  });
});

void describe('consumer lifecycle pipeline', () => {
  const given = ObservabilitySpec.for({ naming: EmmettTelemetryNaming });
  const A = EmmettAttributes;
  const S = EmmettSpans;

  void it('exposes ConsumerStatus as the six lifecycle states', () => {
    expectTypeOf<ConsumerStatus>().toEqualTypeOf<
      'stopped' | 'starting' | 'running' | 'stopping' | 'closing' | 'closed'
    >();
  });

  void it('reports exact status and isRunning across start, stop, and close including inside hooks', async () => {
    const scheduler = Scheduler.fixed();
    const startEntered = asyncAwaiter<void>();
    const releaseStart = asyncAwaiter<void>();
    const batchEntered = asyncAwaiter<void>();
    const releaseBatch = asyncAwaiter<void>();
    const closeEntered = asyncAwaiter<void>();
    const releaseClose = asyncAwaiter<void>();
    const observed: Array<{
      at: string;
      status: ConsumerStatus;
      isRunning: boolean;
    }> = [];

    const checkpointer = inMemoryCheckpointer();
    await using messageConsumer = testConsumer({
      scheduler,
      source: testSource([messageAt('1')]).source,
      processors: [
        reactor({
          processorId: 'p0',
          checkpoints: checkpointer,
          scheduler,
          hooks: {
            onStart: async () => {
              observed.push({
                at: 'onStart',
                status: messageConsumer.status,
                isRunning: messageConsumer.isRunning,
              });
              startEntered.resolve();
              await releaseStart.wait;
            },
          },
          eachMessage: async () => {
            batchEntered.resolve();
            await releaseBatch.wait;
          },
        }),
      ],
      hooks: {
        onStop: () => {
          observed.push({
            at: 'onStop',
            status: messageConsumer.status,
            isRunning: messageConsumer.isRunning,
          });
          return Promise.resolve();
        },
        onClose: async () => {
          observed.push({
            at: 'onClose',
            status: messageConsumer.status,
            isRunning: messageConsumer.isRunning,
          });
          closeEntered.resolve();
          await releaseClose.wait;
        },
      },
    });

    observed.push({
      at: 'initial',
      status: messageConsumer.status,
      isRunning: messageConsumer.isRunning,
    });

    const running = messageConsumer.start();
    await startEntered.wait;
    observed.push({
      at: 'starting',
      status: messageConsumer.status,
      isRunning: messageConsumer.isRunning,
    });

    releaseStart.resolve();
    await messageConsumer.whenStarted();
    observed.push({
      at: 'running',
      status: messageConsumer.status,
      isRunning: messageConsumer.isRunning,
    });

    await scheduler.advanceUntil(batchEntered.wait);

    const closing = messageConsumer.close();
    observed.push({
      at: 'afterCloseCall',
      status: messageConsumer.status,
      isRunning: messageConsumer.isRunning,
    });

    releaseBatch.resolve();
    await closeEntered.wait;

    await assertRejects(
      messageConsumer.start(),
      (error: unknown) => error instanceof EmmettError,
    );

    releaseClose.resolve();
    await Promise.all([running, closing]);
    observed.push({
      at: 'afterCloseResolved',
      status: messageConsumer.status,
      isRunning: messageConsumer.isRunning,
    });

    await assertRejects(
      messageConsumer.start(),
      (error: unknown) => error instanceof EmmettError,
    );

    assertDeepEqual(
      [
        { at: 'initial', status: 'stopped', isRunning: false },
        { at: 'onStart', status: 'starting', isRunning: true },
        { at: 'starting', status: 'starting', isRunning: true },
        { at: 'running', status: 'running', isRunning: true },
        { at: 'afterCloseCall', status: 'stopping', isRunning: true },
        { at: 'onStop', status: 'stopped', isRunning: false },
        { at: 'onClose', status: 'closing', isRunning: false },
        { at: 'afterCloseResolved', status: 'closed', isRunning: false },
      ],
      observed,
    );
  });

  void it('keeps concurrent stop and close calls waiting until the in-flight batch stores its checkpoint and releases its lock', async () => {
    const scheduler = Scheduler.fixed();
    const batchEntered = asyncAwaiter<void>();
    const releaseBatch = asyncAwaiter<void>();
    const checkpointer = inMemoryCheckpointer();
    let lockHeld = false;
    const events: string[] = [];

    const lock: ProcessorLock = {
      tryAcquire: () => {
        lockHeld = true;
        return Promise.resolve(true);
      },
      release: () => {
        lockHeld = false;
        events.push('lockReleased');
        return Promise.resolve();
      },
    };

    await using messageConsumer = testConsumer({
      scheduler,
      source: testSource([messageAt('1')]).source,
      processors: [
        reactor({
          processorId: 'p0',
          checkpoints: checkpointer,
          lock: { lock },
          scheduler,
          eachMessage: async () => {
            batchEntered.resolve();
            await releaseBatch.wait;
            events.push('batchHandled');
          },
        }),
      ],
    });

    const running = messageConsumer.start();
    await messageConsumer.whenStarted();
    assertTrue(lockHeld);

    await scheduler.advanceUntil(batchEntered.wait);

    let stop1Done = false;
    let stop2Done = false;
    let closeDone = false;

    const stop1 = messageConsumer.stop().then(() => {
      stop1Done = true;
    });
    const stop2 = messageConsumer.stop().then(() => {
      stop2Done = true;
    });
    const closing = messageConsumer.close().then(() => {
      closeDone = true;
    });

    await Promise.resolve();
    assertFalse(stop1Done);
    assertFalse(stop2Done);
    assertFalse(closeDone);
    assertTrue(lockHeld);

    releaseBatch.resolve();
    await Promise.all([stop1, stop2, closing, running]);

    assertTrue(stop1Done);
    assertTrue(stop2Done);
    assertTrue(closeDone);
    assertFalse(lockHeld);
    assertEqual('closed', messageConsumer.status);
    assertDeepEqual(['batchHandled', 'lockReleased'], events);
    const { lastCheckpoint } = await checkpointer.read(
      { processorId: 'p0' },
      { session: {} },
    );
    assertEqual(ProcessorCheckpoint('1'), lastCheckpoint);
  });

  void it('aborts handler signal on stop while finishing all three messages in the in-flight batch and reading no new batch', async () => {
    const scheduler = Scheduler.fixed();
    const firstEntered = asyncAwaiter<void>();
    const releaseFirst = asyncAwaiter<void>();
    const checkpointer = inMemoryCheckpointer();
    const handled: string[] = [];
    const abortedStates: boolean[] = [];

    await using messageConsumer = testConsumer({
      scheduler,
      batchSize: 3,
      source: testSource([
        messageAt('1'),
        messageAt('2'),
        messageAt('3'),
        messageAt('4'),
      ]).source,
      processors: [
        reactor({
          processorId: 'p0',
          checkpoints: checkpointer,
          scheduler,
          eachMessage: async (message, context) => {
            handled.push(String(getCheckpoint(message)));
            if (handled.length === 1) {
              firstEntered.resolve();
              await releaseFirst.wait;
            }
            abortedStates.push(context.signal?.aborted ?? false);
          },
        }),
      ],
    });

    const running = messageConsumer.start();
    await messageConsumer.whenStarted();
    await scheduler.advanceUntil(firstEntered.wait);

    const stopping = messageConsumer.stop();
    assertEqual('stopping', messageConsumer.status);
    releaseFirst.resolve();

    await Promise.all([stopping, running]);

    assertDeepEqual(['1', '2', '3'], handled);
    assertDeepEqual([true, true, true], abortedStates);
    assertEqual('stopped', messageConsumer.status);
    const { lastCheckpoint } = await checkpointer.read(
      { processorId: 'p0' },
      { session: {} },
    );
    assertEqual(ProcessorCheckpoint('3'), lastCheckpoint);
  });

  void it('aborts batch retry wait immediately on stop without advancing the scheduler and handles the batch on next start', async () => {
    const scheduler = Scheduler.fixed();
    const firstAttemptFailed = asyncAwaiter<void>();
    const checkpointer = inMemoryCheckpointer();
    let attempts = 0;
    const handled: string[] = [];

    await using messageConsumer = testConsumer({
      scheduler,
      source: testSource([messageAt('1')]).source,
      processors: [
        reactor({
          processorId: 'p0',
          checkpoints: checkpointer,
          scheduler,
          retry: {
            retries: 5,
            minTimeout: 60_000,
            maxTimeout: 60_000,
            shouldRetryError: () => true,
            onRetry: () => firstAttemptFailed.resolve(),
          },
          eachMessage: (message) => {
            attempts++;
            if (attempts === 1)
              return Promise.reject(new TransientError('tmp'));
            handled.push(String(getCheckpoint(message)));
            return Promise.resolve();
          },
        }),
      ],
    });

    const firstRun = messageConsumer.start();
    await messageConsumer.whenStarted();
    await scheduler.advanceUntil(firstAttemptFailed.wait);

    await messageConsumer.stop();
    await firstRun;

    assertEqual(1, attempts);
    const checkpointAfterStop = await checkpointer.read(
      { processorId: 'p0' },
      { session: {} },
    );
    assertEqual(null, checkpointAfterStop.lastCheckpoint);

    const secondRun = messageConsumer.start();
    await messageConsumer.whenStarted();
    await scheduler.advanceUntil(
      messageConsumer.whenProcessed(ProcessorCheckpoint('1')),
    );
    await messageConsumer.stop();
    await secondRun;

    assertEqual(2, attempts);
    assertDeepEqual(['1'], handled);
  });

  void it('aborts read retry wait immediately on stop without advancing the scheduler', async () => {
    const scheduler = Scheduler.fixed();
    const retryEntered = asyncAwaiter<void>();
    const { source, reads } = sourceFailingReads([
      { messages: [], error: new TransientError('Lost') },
    ]);

    await using messageConsumer = testConsumer({
      scheduler,
      source,
      processors: [testProcessor('p0').processor],
      resilience: {
        retryOptions: {
          ...DefaultConsumerReadRetryOptions,
          minTimeout: 60_000,
          maxTimeout: 60_000,
          onRetry: () => retryEntered.resolve(),
        },
      },
    });

    const running = messageConsumer.start();
    await messageConsumer.whenStarted();
    await retryEntered.wait;

    await messageConsumer.stop();
    await running;

    assertEqual(1, reads.length);
    assertEqual('stopped', messageConsumer.status);
  });

  void it('waits for the last batch and lock release when close is called during a stopWhen run', async () => {
    const scheduler = Scheduler.fixed();
    const batchEntered = asyncAwaiter<void>();
    const releaseBatch = asyncAwaiter<void>();
    const checkpointer = inMemoryCheckpointer();
    let lockHeld = false;

    const lock: ProcessorLock = {
      tryAcquire: () => {
        lockHeld = true;
        return Promise.resolve(true);
      },
      release: () => {
        lockHeld = false;
        return Promise.resolve();
      },
    };

    await using messageConsumer = testConsumer({
      scheduler,
      source: testSource([messageAt('1'), caughtUpAt('1')]).source,
      until: { noMessagesLeft: true },
      processors: [
        reactor({
          processorId: 'p0',
          checkpoints: checkpointer,
          lock: { lock },
          scheduler,
          eachMessage: async () => {
            batchEntered.resolve();
            await releaseBatch.wait;
          },
        }),
      ],
    });

    const running = messageConsumer.start();
    await messageConsumer.whenStarted();
    await scheduler.advanceUntil(batchEntered.wait);

    let closeResolved = false;
    const closing = messageConsumer.close().then(() => {
      closeResolved = true;
    });

    await Promise.resolve();
    assertFalse(closeResolved);
    assertTrue(lockHeld);

    releaseBatch.resolve();
    await Promise.all([running, closing]);

    assertTrue(closeResolved);
    assertFalse(lockHeld);
    assertEqual('closed', messageConsumer.status);
    const { lastCheckpoint } = await checkpointer.read(
      { processorId: 'p0' },
      { session: {} },
    );
    assertEqual(ProcessorCheckpoint('1'), lastCheckpoint);
  });

  void it('finishes the in-flight batch and stores its checkpoint before processor onClose runs once on SIGTERM', async () => {
    const scheduler = Scheduler.fixed();
    const batchEntered = asyncAwaiter<void>();
    const releaseBatch = asyncAwaiter<void>();
    const closed = asyncAwaiter<void>();
    const checkpointer = inMemoryCheckpointer();
    const order: string[] = [];
    let processorCloseCalls = 0;

    await using messageConsumer = testConsumer({
      scheduler,
      source: testSource([messageAt('1')]).source,
      processors: [
        reactor({
          processorId: 'p0',
          checkpoints: checkpointer,
          scheduler,
          eachMessage: async () => {
            batchEntered.resolve();
            await releaseBatch.wait;
            order.push('batchFinished');
          },
          hooks: {
            onClose: () => {
              processorCloseCalls++;
              order.push('processorOnClose');
              return Promise.resolve();
            },
          },
        }),
      ],
      hooks: {
        onClose: () => {
          order.push('consumerOnClose');
          closed.resolve();
          return Promise.resolve();
        },
      },
    });

    const running = messageConsumer.start();
    await messageConsumer.whenStarted();
    await scheduler.advanceUntil(batchEntered.wait);

    process.emit('SIGTERM');
    await Promise.resolve();
    assertEqual(0, processorCloseCalls);

    releaseBatch.resolve();
    await closed.wait;
    await running;

    assertEqual(1, processorCloseCalls);
    assertDeepEqual(
      ['batchFinished', 'processorOnClose', 'consumerOnClose'],
      order,
    );
    const { lastCheckpoint } = await checkpointer.read(
      { processorId: 'p0' },
      { session: {} },
    );
    assertEqual(ProcessorCheckpoint('1'), lastCheckpoint);
  });

  void it('starts one new run after an in-flight stop when start is called twice during stop', async () => {
    const scheduler = Scheduler.fixed();
    const batchEntered = asyncAwaiter<void>();
    const releaseBatch = asyncAwaiter<void>();
    const observed: Array<{
      at: string;
      status: ConsumerStatus;
      isRunning: boolean;
    }> = [];
    let startCount = 0;
    const handled: string[] = [];
    let readCall = 0;

    const source: MessageSource<AnyMessage, AnyReadEventMetadata> = {
      read: async function* (readOptions) {
        readCall++;
        if (readCall === 1) yield messageAt('1');
        else yield messageAt('2');
        await new Promise<void>((resolve) => {
          if (readOptions.signal.aborted) return resolve();
          readOptions.signal.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
      readLastMessageCheckpoint: () => Promise.resolve(null),
      close: () => Promise.resolve(),
    };

    const tracer = collectingTracer();
    await using messageConsumer = testConsumer({
      scheduler,
      consumerId: 'orders-consumer',
      source,
      observability: { tracer },
      processors: [
        reactor({
          processorId: 'p0',
          checkpoints: inMemoryCheckpointer(),
          scheduler,
          observability: { tracer },
          hooks: {
            onStart: () => {
              startCount++;
              if (startCount === 2) {
                observed.push({
                  at: 'secondOnStart',
                  status: messageConsumer.status,
                  isRunning: messageConsumer.isRunning,
                });
              }
              return Promise.resolve();
            },
          },
          eachMessage: async (message) => {
            const checkpoint = String(getCheckpoint(message));
            handled.push(checkpoint);
            if (checkpoint === '1') {
              batchEntered.resolve();
              await releaseBatch.wait;
            }
          },
        }),
      ],
      hooks: {
        onStop: () => {
          if (observed.length === 1) {
            observed.push({
              at: 'onStop',
              status: messageConsumer.status,
              isRunning: messageConsumer.isRunning,
            });
          }
          return Promise.resolve();
        },
      },
    });

    const firstRun = messageConsumer.start();
    await messageConsumer.whenStarted();
    await scheduler.advanceUntil(batchEntered.wait);

    const stopping = messageConsumer.stop();
    const restart1 = messageConsumer.start();
    const restart2 = messageConsumer.start();

    observed.push({
      at: 'duringStop',
      status: messageConsumer.status,
      isRunning: messageConsumer.isRunning,
    });

    releaseBatch.resolve();
    await Promise.all([stopping, firstRun]);
    await messageConsumer.whenStarted();

    observed.push({
      at: 'secondRunning',
      status: messageConsumer.status,
      isRunning: messageConsumer.isRunning,
    });

    await scheduler.advanceUntil(
      messageConsumer.whenProcessed(ProcessorCheckpoint('2')),
    );
    await messageConsumer.stop();
    await Promise.all([restart1, restart2]);

    assertTrue(restart1 === restart2);
    assertEqual(2, startCount);
    assertDeepEqual(['1', '2'], handled);
    assertDeepEqual(
      [
        { at: 'duringStop', status: 'stopping', isRunning: true },
        { at: 'onStop', status: 'stopped', isRunning: false },
        { at: 'secondOnStart', status: 'starting', isRunning: true },
        { at: 'secondRunning', status: 'running', isRunning: true },
      ],
      observed,
    );
    const startSpans = tracer.spans.filter(
      (span) => span.name === S.consumer.start.operation,
    );
    assertDeepEqual(
      ['started', 'already_running', 'started'],
      startSpans.map((span) => span.attributes[A.consumer.start.result]),
    );
    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed(S.consumer.start.operation, {
        attributes: { [A.consumer.start.result]: 'already_running' },
      })
      .noLogs();
  });

  void it('records emmett.processor.stop for each processor when stop is called on a started consumer', async () => {
    await given((config) =>
      testConsumer({
        source: testSource([]).source,
        observability: config,
        processors: [
          reactor({
            processorId: 'p0',
            observability: config,
            eachMessage: () => Promise.resolve(),
          }),
        ],
      }),
    )
      .when(async (messageConsumer) => {
        const running = messageConsumer.start();
        await messageConsumer.whenStarted();
        await messageConsumer.stop();
        await running;
      })
      .then(({ spans }) => {
        spans.hasSingleSpanNamed(S.processor.stop.operation, {
          attributes: { [A.processor.id]: 'p0' },
        });
      });
  });

  void it('returns the same promise and records already_running when start is called again while starting', async () => {
    const startEntered = asyncAwaiter<void>();
    const releaseStart = asyncAwaiter<void>();
    let onStartCalls = 0;

    await given((config) =>
      testConsumer({
        source: testSource([]).source,
        observability: config,
        processors: [
          reactor({
            processorId: 'p0',
            observability: config,
            hooks: {
              onStart: async () => {
                onStartCalls++;
                startEntered.resolve();
                await releaseStart.wait;
              },
            },
            eachMessage: () => Promise.resolve(),
          }),
        ],
      }),
    )
      .when(async (messageConsumer) => {
        const start1 = messageConsumer.start();
        await startEntered.wait;
        assertEqual('starting', messageConsumer.status);

        const start2 = messageConsumer.start();
        releaseStart.resolve();
        await messageConsumer.whenStarted();
        await messageConsumer.stop();
        await Promise.all([start1, start2]);

        return start1 === start2;
      })
      .then(({ result: samePromise, spans }) => {
        assertTrue(samePromise);
        assertEqual(1, onStartCalls);
        spans.haveSpansNamed(S.consumer.start.operation).hasCount(2);
        spans.hasSingleSpanNamed(S.consumer.start.operation, {
          attributes: { [A.consumer.start.result]: 'started' },
        });
        spans
          .hasSingleSpanNamed(S.consumer.start.operation, {
            attributes: { [A.consumer.start.result]: 'already_running' },
          })
          .noLogs();
      });
  });

  void it('cancels a lock-waiting start on stop, releases already-acquired sibling locks, and records cancelled telemetry', async () => {
    const clock = Clock.fixed();
    const scheduler = Scheduler.fixed();
    const p0Waiting = asyncAwaiter<void>();
    let p1LockHeld = false;

    const p0Lock: ProcessorLock = {
      timeoutInMs: 30_000,
      renewIntervalInMs: 10_000,
      tryAcquire: () => {
        p0Waiting.resolve();
        return Promise.resolve(false);
      },
      release: () => Promise.resolve(),
    };
    const p1Lock: ProcessorLock = {
      timeoutInMs: 30_000,
      renewIntervalInMs: 10_000,
      tryAcquire: () => {
        p1LockHeld = true;
        return Promise.resolve(true);
      },
      release: () => {
        p1LockHeld = false;
        return Promise.resolve();
      },
    };

    await given((config) =>
      testConsumer({
        clock,
        scheduler,
        source: testSource([]).source,
        observability: config,
        processors: [
          reactor({
            processorId: 'p0',
            lock: { lock: p0Lock },
            clock,
            scheduler,
            observability: config,
            eachMessage: () => Promise.resolve(),
          }),
          reactor({
            processorId: 'p1',
            lock: { lock: p1Lock },
            clock,
            scheduler,
            observability: config,
            eachMessage: () => Promise.resolve(),
          }),
        ],
      }),
    )
      .when(async (messageConsumer) => {
        const starting = messageConsumer.start();
        const waitStarted = messageConsumer.whenStarted();
        await p0Waiting.wait;
        assertEqual('starting', messageConsumer.status);
        assertTrue(p1LockHeld);

        await messageConsumer.stop();
        await starting;

        let startedError: unknown;
        try {
          await waitStarted;
        } catch (error) {
          startedError = error;
        }

        return {
          status: messageConsumer.status,
          p1LockHeld,
          startedError,
        };
      })
      .then(({ result, spans }) => {
        assertEqual('stopped', result.status);
        assertFalse(result.p1LockHeld);
        assertTrue(result.startedError instanceof EmmettError);
        spans
          .hasSingleSpanNamed(S.consumer.start.operation)
          .hasNoError()
          .hasAttribute(A.consumer.start.result, 'cancelled');
        spans
          .hasSingleSpanNamed(S.processor.start.operation, {
            attributes: { [A.processor.id]: 'p0' },
          })
          .hasNoError()
          .hasAttribute(A.processor.start.result, 'cancelled');
      });
  });

  void it('cancels a start waiting on an earlier stop when close is called and records cancelled on the start span', async () => {
    const scheduler = Scheduler.fixed();
    const batchEntered = asyncAwaiter<void>();
    const releaseBatch = asyncAwaiter<void>();
    let starts = 0;

    await given((config) =>
      testConsumer({
        scheduler,
        source: testSource([messageAt('1')]).source,
        observability: config,
        processors: [
          reactor({
            processorId: 'p0',
            checkpoints: inMemoryCheckpointer(),
            scheduler,
            observability: config,
            hooks: {
              onStart: () => {
                starts++;
                return Promise.resolve();
              },
            },
            eachMessage: async () => {
              batchEntered.resolve();
              await releaseBatch.wait;
            },
          }),
        ],
      }),
    )
      .when(async (messageConsumer) => {
        const firstRun = messageConsumer.start();
        await messageConsumer.whenStarted();
        await scheduler.advanceUntil(batchEntered.wait);

        const stopping = messageConsumer.stop();
        const waitingStart = messageConsumer.start();
        const waitStarted = messageConsumer.whenStarted();
        const closing = messageConsumer.close();

        releaseBatch.resolve();
        await Promise.all([firstRun, stopping, waitingStart, closing]);

        let startedError: unknown;
        try {
          await waitStarted;
        } catch (error) {
          startedError = error;
        }

        let afterCloseError: unknown;
        try {
          await messageConsumer.start();
        } catch (error) {
          afterCloseError = error;
        }

        return {
          starts,
          status: messageConsumer.status,
          startedError,
          afterCloseError,
        };
      })
      .then(({ result, spans }) => {
        assertEqual(1, result.starts);
        assertEqual('closed', result.status);
        assertTrue(result.startedError instanceof EmmettError);
        assertTrue(result.afterCloseError instanceof EmmettError);
        spans
          .hasSingleSpanNamed(S.consumer.start.operation, {
            attributes: { [A.consumer.start.result]: 'cancelled' },
          })
          .hasNoError();
      });
  });

  void it('moves through stopping, stopped, closing, and closed when close cancels a lock-waiting start', async () => {
    const clock = Clock.fixed();
    const scheduler = Scheduler.fixed();
    const lockWaiting = asyncAwaiter<void>();
    const p1Started = asyncAwaiter<void>();
    const observed: Array<{ at: string; status: ConsumerStatus }> = [];

    const p0Lock: ProcessorLock = {
      timeoutInMs: 30_000,
      renewIntervalInMs: 10_000,
      tryAcquire: () => {
        lockWaiting.resolve();
        return Promise.resolve(false);
      },
      release: () => Promise.resolve(),
    };
    const p1Lock: ProcessorLock = {
      timeoutInMs: 30_000,
      renewIntervalInMs: 10_000,
      tryAcquire: () => Promise.resolve(true),
      release: () => {
        observed.push({ at: 'p1Release', status: messageConsumer.status });
        return Promise.resolve();
      },
    };

    const p1 = reactor({
      processorId: 'p1',
      lock: { lock: p1Lock },
      clock,
      scheduler,
      hooks: {
        onStart: () => {
          p1Started.resolve();
          return Promise.resolve();
        },
      },
      eachMessage: () => Promise.resolve(),
    });

    await using messageConsumer = testConsumer({
      clock,
      scheduler,
      source: testSource([]).source,
      processors: [
        reactor({
          processorId: 'p0',
          lock: { lock: p0Lock },
          clock,
          scheduler,
          eachMessage: () => Promise.resolve(),
        }),
        p1,
      ],
      hooks: {
        onStop: () => {
          observed.push({ at: 'onStop', status: messageConsumer.status });
          return Promise.resolve();
        },
        onClose: () => {
          observed.push({ at: 'onClose', status: messageConsumer.status });
          return Promise.resolve();
        },
      },
    });

    const starting = messageConsumer.start();
    await Promise.all([lockWaiting.wait, p1Started.wait]);
    await flushPendingCallbacks();
    assertTrue(p1.isActive);
    observed.push({ at: 'waiting', status: messageConsumer.status });

    await messageConsumer.close();
    await starting;
    observed.push({ at: 'closed', status: messageConsumer.status });

    assertDeepEqual(
      [
        { at: 'waiting', status: 'starting' },
        { at: 'p1Release', status: 'stopping' },
        { at: 'onStop', status: 'stopped' },
        { at: 'onClose', status: 'closing' },
        { at: 'closed', status: 'closed' },
      ],
      observed,
    );
  });

  void it('runs every stop and close step and rejects close with the release error when only one processor lock release fails', async () => {
    const releaseError = new Error('release boom');
    let p1LockHeld = false;
    let p0Closed = false;
    let p1Closed = false;
    let consumerClosed = false;

    await given((config) =>
      testConsumer({
        consumerId: 'orders-consumer',
        source: testSource([]).source,
        observability: config,
        processors: [
          reactor({
            processorId: 'p0',
            observability: config,
            lock: {
              lock: {
                tryAcquire: () => Promise.resolve(true),
                release: () => Promise.reject(releaseError),
              },
            },
            hooks: {
              onClose: () => {
                p0Closed = true;
                return Promise.resolve();
              },
            },
            eachMessage: () => Promise.resolve(),
          }),
          reactor({
            processorId: 'p1',
            observability: config,
            lock: {
              lock: {
                tryAcquire: () => {
                  p1LockHeld = true;
                  return Promise.resolve(true);
                },
                release: () => {
                  p1LockHeld = false;
                  return Promise.resolve();
                },
              },
            },
            hooks: {
              onClose: () => {
                p1Closed = true;
                return Promise.resolve();
              },
            },
            eachMessage: () => Promise.resolve(),
          }),
        ],
        hooks: {
          onClose: () => {
            consumerClosed = true;
            return Promise.resolve();
          },
        },
      }),
    )
      .when(async (messageConsumer) => {
        const running = messageConsumer.start();
        await messageConsumer.whenStarted();

        let closeError: unknown;
        try {
          await messageConsumer.close();
        } catch (error) {
          closeError = error;
        }
        await running;

        return {
          status: messageConsumer.status,
          closeError,
        };
      })
      .then(({ result, spans }) => {
        assertEqual('closed', result.status);
        assertFalse(p1LockHeld);
        assertTrue(p0Closed);
        assertTrue(p1Closed);
        assertTrue(consumerClosed);
        assertEqual(releaseError, result.closeError);
        spans
          .hasSingleSpanNamed(S.processor.lock.release.operation, {
            attributes: { 'error.type': 'Error' },
          })
          .hasStatus('error')
          .logged('error', 'emmett.processor.lock.release.exception', {
            attributes: { [A.processor.id]: 'p0' },
          });
      });
  });

  void it('runs every stop and close step when a processor lock release fails and combines it with a failing onStop hook', async () => {
    const releaseError = new Error('release boom');
    const onStopError = new Error('onStop boom');
    let p1LockHeld = false;
    let p0Closed = false;
    let p1Closed = false;
    let consumerClosed = false;

    await given((config) =>
      testConsumer({
        consumerId: 'orders-consumer',
        source: testSource([]).source,
        observability: config,
        processors: [
          reactor({
            processorId: 'p0',
            observability: config,
            lock: {
              lock: {
                tryAcquire: () => Promise.resolve(true),
                release: () => Promise.reject(releaseError),
              },
            },
            hooks: {
              onClose: () => {
                p0Closed = true;
                return Promise.resolve();
              },
            },
            eachMessage: () => Promise.resolve(),
          }),
          reactor({
            processorId: 'p1',
            observability: config,
            lock: {
              lock: {
                tryAcquire: () => {
                  p1LockHeld = true;
                  return Promise.resolve(true);
                },
                release: () => {
                  p1LockHeld = false;
                  return Promise.resolve();
                },
              },
            },
            hooks: {
              onClose: () => {
                p1Closed = true;
                return Promise.resolve();
              },
            },
            eachMessage: () => Promise.resolve(),
          }),
        ],
        hooks: {
          onStop: () => Promise.reject(onStopError),
          onClose: () => {
            consumerClosed = true;
            return Promise.resolve();
          },
        },
      }),
    )
      .when(async (messageConsumer) => {
        const running = messageConsumer.start();
        await messageConsumer.whenStarted();

        let closeError: unknown;
        try {
          await messageConsumer.close();
        } catch (error) {
          closeError = error;
        }
        await running;

        return {
          status: messageConsumer.status,
          closeError,
        };
      })
      .then(({ result, spans }) => {
        assertEqual('closed', result.status);
        assertFalse(p1LockHeld);
        assertTrue(p0Closed);
        assertTrue(p1Closed);
        assertTrue(consumerClosed);
        assertTrue(result.closeError instanceof AggregateError);
        assertDeepEqual(
          [releaseError, onStopError],
          (result.closeError as AggregateError).errors,
        );
        spans
          .hasSingleSpanNamed(S.processor.lock.release.operation, {
            attributes: { 'error.type': 'Error' },
          })
          .hasStatus('error')
          .logged('error', 'emmett.processor.lock.release.exception', {
            attributes: { [A.processor.id]: 'p0' },
          });
        spans
          .hasSingleSpanNamed(S.consumer.hooks.onStop.operation)
          .hasStatus('error')
          .logged('error', 'emmett.consumer.hooks.on_stop.exception');
      });
  });

  void it('aborts sibling lock waits immediately on non-transient sibling lock failure and runs onStop with stopped status', async () => {
    const clock = Clock.fixed();
    const scheduler = Scheduler.fixed();
    const p0Waiting = asyncAwaiter<void>();
    const failP1 = asyncAwaiter<void>();
    const p1Failure = new ValidationError('bad lock config');
    let p0LockHeld = false;
    const onStopObserved: Array<{
      status: ConsumerStatus;
      isRunning: boolean;
    }> = [];

    await using messageConsumer = testConsumer({
      clock,
      scheduler,
      source: testSource([]).source,
      processors: [
        reactor({
          processorId: 'p0',
          clock,
          scheduler,
          lock: {
            lock: {
              timeoutInMs: 30_000,
              renewIntervalInMs: 10_000,
              tryAcquire: () => {
                p0Waiting.resolve();
                return Promise.resolve(false);
              },
              release: () => {
                p0LockHeld = false;
                return Promise.resolve();
              },
            },
          },
          eachMessage: () => Promise.resolve(),
        }),
        reactor({
          processorId: 'p1',
          clock,
          scheduler,
          lock: {
            lock: {
              timeoutInMs: 30_000,
              renewIntervalInMs: 10_000,
              tryAcquire: async () => {
                await failP1.wait;
                throw p1Failure;
              },
              release: () => Promise.resolve(),
            },
          },
          eachMessage: () => Promise.resolve(),
        }),
      ],
      hooks: {
        onStop: () => {
          onStopObserved.push({
            status: messageConsumer.status,
            isRunning: messageConsumer.isRunning,
          });
          return Promise.resolve();
        },
      },
    });

    const starting = messageConsumer.start();
    await p0Waiting.wait;
    failP1.resolve();

    await assertRejects(
      starting,
      (error: unknown) =>
        error instanceof EmmettError && error.message === p1Failure.message,
    );

    assertFalse(p0LockHeld);
    assertEqual('stopped', messageConsumer.status);
    assertDeepEqual([{ status: 'stopped', isRunning: false }], onStopObserved);
  });

  void it('releases already-acquired sibling locks before resilience retries a failed start', async () => {
    const clock = Clock.fixed();
    const scheduler = Scheduler.fixed();
    let p0LockHeld = false;
    let p0Releases = 0;
    let p1Tries = 0;
    let p0ReleasedBeforeSecondTry = false;
    const handled: string[] = [];

    await using messageConsumer = testConsumer({
      clock,
      scheduler,
      source: testSource([messageAt('1')]).source,
      resilience: {
        retryOptions: {
          retries: 3,
          minTimeout: 100,
          maxTimeout: 100,
          randomize: false,
          shouldRetryError: () => true,
        },
      },
      processors: [
        reactor({
          processorId: 'p0',
          checkpoints: inMemoryCheckpointer(),
          clock,
          scheduler,
          lock: {
            lock: {
              tryAcquire: () => {
                p0LockHeld = true;
                return Promise.resolve(true);
              },
              release: () => {
                p0LockHeld = false;
                p0Releases++;
                return Promise.resolve();
              },
            },
            acquisitionPolicy: { type: 'fail' },
          },
          eachMessage: (message) => {
            handled.push(String(getCheckpoint(message)));
          },
        }),
        reactor({
          processorId: 'p1',
          checkpoints: inMemoryCheckpointer(),
          clock,
          scheduler,
          lock: {
            lock: {
              tryAcquire: () => {
                p1Tries++;
                if (p1Tries === 1) {
                  return Promise.reject(new TransientError('db blip'));
                }
                p0ReleasedBeforeSecondTry = p0Releases >= 1;
                return Promise.resolve(true);
              },
              release: () => Promise.resolve(),
            },
            acquisitionPolicy: { type: 'fail' },
          },
          eachMessage: () => Promise.resolve(),
        }),
      ],
    });

    const running = messageConsumer.start();
    const waitStarted = messageConsumer.whenStarted();
    await scheduler.advanceUntil(waitStarted);

    assertTrue(p0ReleasedBeforeSecondTry);
    assertTrue(p0LockHeld);

    await scheduler.advanceUntil(
      messageConsumer.whenProcessed(ProcessorCheckpoint('1')),
    );
    await messageConsumer.stop();
    await running;

    assertDeepEqual(['1'], handled);
    assertFalse(p0LockHeld);
  });

  void it('preserves processor lock release errors into AggregateError when finite start retries exhaust', async () => {
    const clock = Clock.fixed();
    const scheduler = Scheduler.fixed();
    const transientFailure = new TransientError('db down');
    const releaseError = new Error('release failed on final stop');
    let p0Releases = 0;

    await using messageConsumer = testConsumer({
      clock,
      scheduler,
      source: testSource([]).source,
      resilience: {
        retryOptions: {
          retries: 1,
          minTimeout: 10,
          maxTimeout: 10,
          randomize: false,
          shouldRetryError: () => true,
        },
      },
      processors: [
        reactor({
          processorId: 'p0',
          clock,
          scheduler,
          lock: {
            lock: {
              tryAcquire: () => Promise.resolve(true),
              release: () => {
                p0Releases++;
                return p0Releases === 2
                  ? Promise.reject(releaseError)
                  : Promise.resolve();
              },
            },
            acquisitionPolicy: { type: 'fail' },
          },
          eachMessage: () => Promise.resolve(),
        }),
        reactor({
          processorId: 'p1',
          clock,
          scheduler,
          lock: {
            lock: {
              tryAcquire: () => Promise.reject(transientFailure),
              release: () => Promise.resolve(),
            },
            acquisitionPolicy: { type: 'fail' },
          },
          eachMessage: () => Promise.resolve(),
        }),
      ],
    });

    await assertRejects(
      scheduler.advanceUntil(messageConsumer.start()),
      (error: unknown) =>
        error instanceof AggregateError &&
        error.errors.length === 2 &&
        error.errors[0] instanceof EmmettError &&
        error.errors[0].message === transientFailure.message &&
        error.errors[1] === releaseError,
    );
    assertEqual('stopped', messageConsumer.status);
  });

  void it('runs onStop once with stopped status and releases locks when the only processor returns STOP', async () => {
    const scheduler = Scheduler.fixed();
    const stopResults: Array<{ status: ConsumerStatus; isRunning: boolean }> =
      [];
    let lockHeld = false;

    await using stopConsumer = testConsumer({
      scheduler,
      source: testSource([messageAt('1')]).source,
      processors: [
        reactor({
          processorId: 'p0',
          scheduler,
          lock: {
            lock: {
              tryAcquire: () => {
                lockHeld = true;
                return Promise.resolve(true);
              },
              release: () => {
                lockHeld = false;
                return Promise.resolve();
              },
            },
          },
          eachMessage: () => ({ type: 'STOP' }),
        }),
      ],
      hooks: {
        onStop: () => {
          stopResults.push({
            status: stopConsumer.status,
            isRunning: stopConsumer.isRunning,
          });
          return Promise.resolve();
        },
      },
    });

    await scheduler.advanceUntil(stopConsumer.start());

    assertFalse(lockHeld);
    assertDeepEqual([{ status: 'stopped', isRunning: false }], stopResults);
  });

  void it('runs onStop once with stopped status and releases locks when stopWhen completes', async () => {
    const scheduler = Scheduler.fixed();
    const stopWhenResults: Array<{
      status: ConsumerStatus;
      isRunning: boolean;
    }> = [];
    const handled: string[] = [];
    let lockHeld = false;

    await using stopWhenConsumer = testConsumer({
      scheduler,
      source: testSource([messageAt('1'), messageAt('2'), caughtUpAt('2')])
        .source,
      until: { noMessagesLeft: true },
      processors: [
        reactor({
          processorId: 'p0',
          scheduler,
          lock: {
            lock: {
              tryAcquire: () => {
                lockHeld = true;
                return Promise.resolve(true);
              },
              release: () => {
                lockHeld = false;
                return Promise.resolve();
              },
            },
          },
          eachMessage: (message) => {
            handled.push(String(getCheckpoint(message)));
          },
        }),
      ],
      hooks: {
        onStop: () => {
          stopWhenResults.push({
            status: stopWhenConsumer.status,
            isRunning: stopWhenConsumer.isRunning,
          });
          return Promise.resolve();
        },
      },
    });

    await scheduler.advanceUntil(stopWhenConsumer.start());

    assertDeepEqual(['1', '2'], handled);
    assertFalse(lockHeld);
    assertDeepEqual([{ status: 'stopped', isRunning: false }], stopWhenResults);
  });

  void it('runs onStop once with stopped status when the only processor loses its lock on renewal', async () => {
    const scheduler = Scheduler.fixed();
    const clock = Clock.fixed();
    const takeoverResults: Array<{
      status: ConsumerStatus;
      isRunning: boolean;
    }> = [];

    await using takeoverConsumer = testConsumer({
      clock,
      scheduler,
      source: pollingSource([() => [], () => []], {
        pullingFrequencyInMs: 500,
        scheduler,
      }),
      processors: [
        reactor({
          processorId: 'p0',
          clock,
          scheduler,
          lock: {
            lock: {
              renewIntervalInMs: 1_000,
              tryAcquire: () => Promise.resolve(true),
              renew: () => Promise.resolve(false),
              release: () => Promise.resolve(),
            },
          },
          eachMessage: () => Promise.resolve(),
        }),
      ],
      hooks: {
        onStop: () => {
          takeoverResults.push({
            status: takeoverConsumer.status,
            isRunning: takeoverConsumer.isRunning,
          });
          return Promise.resolve();
        },
      },
    });

    const takeoverRun = takeoverConsumer.start();
    await takeoverConsumer.whenStarted();
    await scheduler.advanceUntil(takeoverRun);

    assertDeepEqual([{ status: 'stopped', isRunning: false }], takeoverResults);
  });

  void it('runs processor and consumer onClose hooks and rejects close with E when hooks.onStop throws E', async () => {
    const onStopError = new Error('onStop failed on close');
    let processorClosed = false;
    let consumerClosed = false;

    await using messageConsumer = testConsumer({
      source: testSource([]).source,
      processors: [
        reactor({
          processorId: 'p0',
          hooks: {
            onClose: () => {
              processorClosed = true;
              return Promise.resolve();
            },
          },
          eachMessage: () => Promise.resolve(),
        }),
      ],
      hooks: {
        onStop: () => Promise.reject(onStopError),
        onClose: () => {
          consumerClosed = true;
          return Promise.resolve();
        },
      },
    });

    const running = messageConsumer.start();
    await messageConsumer.whenStarted();

    await assertRejects(messageConsumer.close(), onStopError);
    await running;

    assertTrue(processorClosed);
    assertTrue(consumerClosed);
    assertEqual('closed', messageConsumer.status);
  });

  void it('rejects start with E and moves to stopped when hooks.onStop throws E on stopWhen', async () => {
    const scheduler = Scheduler.fixed();
    const onStopError = new Error('onStop failed');

    await using stopWhenConsumer = testConsumer({
      scheduler,
      source: testSource([messageAt('1'), caughtUpAt('1')]).source,
      until: { noMessagesLeft: true },
      processors: [testProcessor('p0').processor],
      hooks: {
        onStop: () => Promise.reject(onStopError),
      },
    });

    await assertRejects(
      scheduler.advanceUntil(stopWhenConsumer.start()),
      onStopError,
    );
    assertEqual('stopped', stopWhenConsumer.status);
  });

  void it('combines processor onStart and consumer hooks.onStop errors into AggregateError on failed start', async () => {
    const scheduler = Scheduler.fixed();
    const onStartError = new ValidationError('onStart failed');
    const onStopError = new Error('onStop also failed');

    await using failedStartConsumer = testConsumer({
      scheduler,
      source: testSource([]).source,
      processors: [
        reactor({
          processorId: 'p1',
          scheduler,
          hooks: {
            onStart: () => Promise.reject(onStartError),
          },
          eachMessage: () => Promise.resolve(),
        }),
      ],
      hooks: {
        onStop: () => Promise.reject(onStopError),
      },
    });

    await assertRejects(
      failedStartConsumer.start(),
      (error: unknown) =>
        error instanceof AggregateError &&
        error.errors.length === 2 &&
        error.errors[0] === onStartError &&
        error.errors[1] === onStopError,
    );
    assertEqual('stopped', failedStartConsumer.status);
  });

  void it('runs all close steps, logs exceptions, and rejects with AggregateError when processor.close, source.close, and hooks.onClose all throw', async () => {
    const p0CloseError = new Error('p0 close failed');
    const sourceCloseError = new Error('source close failed');
    const consumerCloseError = new Error('consumer close failed');
    let p1Closed = false;

    const source: MessageSource<AnyMessage, AnyReadEventMetadata> = {
      ...testSource([]).source,
      close: () => Promise.reject(sourceCloseError),
    };

    await given((config) =>
      testConsumer({
        consumerId: 'orders-consumer',
        source,
        observability: config,
        processors: [
          reactor({
            processorId: 'p0',
            observability: config,
            hooks: {
              onClose: () => Promise.reject(p0CloseError),
            },
            eachMessage: () => Promise.resolve(),
          }),
          reactor({
            processorId: 'p1',
            observability: config,
            hooks: {
              onClose: () => {
                p1Closed = true;
                return Promise.resolve();
              },
            },
            eachMessage: () => Promise.resolve(),
          }),
        ],
        hooks: {
          onClose: () => Promise.reject(consumerCloseError),
        },
      }),
    )
      .when(async (messageConsumer) => {
        const running = messageConsumer.start();
        await messageConsumer.whenStarted();

        let closeError: unknown;
        try {
          await messageConsumer.close();
        } catch (error) {
          closeError = error;
        }
        await running;

        return { status: messageConsumer.status, closeError };
      })
      .then(({ result, spans }) => {
        assertTrue(p1Closed);
        assertEqual('closed', result.status);
        assertTrue(result.closeError instanceof AggregateError);
        assertDeepEqual(
          [p0CloseError, sourceCloseError, consumerCloseError],
          (result.closeError as AggregateError).errors,
        );
        spans
          .hasSingleSpanNamed(S.consumer.source.close.operation)
          .hasStatus('error')
          .logged('error', 'emmett.consumer.source.close.exception');
        spans
          .hasSingleSpanNamed(S.consumer.hooks.onClose.operation)
          .hasStatus('error')
          .logged('error', 'emmett.consumer.hooks.on_close.exception');
      });
  });

  void it('combines batch failure and hooks.onStop error into AggregateError when a batch error stops the consumer', async () => {
    const scheduler = Scheduler.fixed();
    const batchError = new ValidationError('bad message');
    const onStopError = new Error('onStop failed after batch error');
    const { processor } = testProcessor('p0');
    processor.handle = () => Promise.reject(batchError);

    await using messageConsumer = testConsumer({
      scheduler,
      source: testSource([messageAt('1')]).source,
      processors: [processor],
      hooks: {
        onStop: () => Promise.reject(onStopError),
      },
    });

    await assertRejects(
      scheduler.advanceUntil(messageConsumer.start()),
      (error: unknown) =>
        error instanceof AggregateError &&
        error.errors.length === 2 &&
        error.errors[0] instanceof EmmettError &&
        error.errors[0].message === batchError.message &&
        error.errors[1] === onStopError,
    );
    assertEqual('stopped', messageConsumer.status);
  });

  void it('rejects start with the batch error and resolves stop when stop is called while an in-flight batch throws', async () => {
    const scheduler = Scheduler.fixed();
    const batchEntered = asyncAwaiter<void>();
    const failBatch = asyncAwaiter<void>();
    const batchError = new ValidationError('batch exploded during stop');
    const { processor } = testProcessor('p0');
    processor.handle = async () => {
      batchEntered.resolve();
      await failBatch.wait;
      throw batchError;
    };

    await using messageConsumer = testConsumer({
      scheduler,
      source: testSource([messageAt('1')]).source,
      processors: [processor],
    });

    const running = messageConsumer.start();
    await messageConsumer.whenStarted();
    await scheduler.advanceUntil(batchEntered.wait);

    const stopping = messageConsumer.stop();
    failBatch.resolve();

    await stopping;
    await assertRejects(
      running,
      (error: unknown) =>
        error instanceof EmmettError && error.message === batchError.message,
    );
    assertEqual('stopped', messageConsumer.status);
  });

  void it('queues a new start when start is called during a self-ending run stopping phase', async () => {
    const scheduler = Scheduler.fixed();
    const releaseEntered = asyncAwaiter<void>();
    const finishRelease = asyncAwaiter<void>();
    let releaseCalls = 0;
    let startCalls = 0;

    await using messageConsumer = testConsumer({
      scheduler,
      source: testSource([messageAt('1'), caughtUpAt('1')]).source,
      until: { noMessagesLeft: true },
      processors: [
        reactor({
          processorId: 'p0',
          checkpoints: inMemoryCheckpointer(),
          scheduler,
          lock: {
            lock: {
              tryAcquire: () => Promise.resolve(true),
              release: async () => {
                releaseCalls++;
                if (releaseCalls === 1) {
                  releaseEntered.resolve();
                  await finishRelease.wait;
                }
              },
            },
          },
          hooks: {
            onStart: () => {
              startCalls++;
              return Promise.resolve();
            },
          },
          eachMessage: () => Promise.resolve(),
        }),
      ],
    });

    const firstRun = messageConsumer.start();
    await messageConsumer.whenStarted();
    await scheduler.advanceUntil(releaseEntered.wait);
    assertEqual('stopping', messageConsumer.status);

    const secondRun = messageConsumer.start();
    assertTrue(secondRun !== firstRun);

    finishRelease.resolve();
    await firstRun;
    await scheduler.advanceUntil(secondRun);

    assertEqual(2, startCalls);
    assertEqual('stopped', messageConsumer.status);
  });

  void it('queues a new start when start is called during a failed start teardown', async () => {
    const scheduler = Scheduler.fixed();
    const onStopEntered = asyncAwaiter<void>();
    const finishOnStop = asyncAwaiter<void>();
    const startError = new ValidationError('first start failed');
    let startCalls = 0;

    await using messageConsumer = testConsumer({
      scheduler,
      source: testSource([]).source,
      processors: [
        reactor({
          processorId: 'p0',
          scheduler,
          hooks: {
            onStart: () => {
              startCalls++;
              return startCalls === 1
                ? Promise.reject(startError)
                : Promise.resolve();
            },
          },
          eachMessage: () => Promise.resolve(),
        }),
      ],
      hooks: {
        onStop: async () => {
          if (startCalls === 1) {
            onStopEntered.resolve();
            await finishOnStop.wait;
          }
        },
      },
    });

    const firstStart = messageConsumer.start();
    await onStopEntered.wait;

    const secondStart = messageConsumer.start();
    const secondStarted = messageConsumer.whenStarted();
    assertTrue(secondStart !== firstStart);

    finishOnStop.resolve();
    await assertRejects(firstStart, startError);
    await secondStarted;
    assertEqual('running', messageConsumer.status);
    assertEqual(2, startCalls);

    await messageConsumer.stop();
    await secondStart;
  });

  void it('still starts a waiting start after a stop whose lock release failed', async () => {
    const scheduler = Scheduler.fixed();
    const batchEntered = asyncAwaiter<void>();
    const releaseBatch = asyncAwaiter<void>();
    const releaseError = new Error('first release failed');
    let releaseAttempts = 0;
    let readCall = 0;
    const handled: string[] = [];

    const source: MessageSource<AnyMessage, AnyReadEventMetadata> = {
      read: async function* (readOptions) {
        readCall++;
        yield messageAt(String(readCall));
        await new Promise<void>((resolve) => {
          if (readOptions.signal.aborted) return resolve();
          readOptions.signal.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
      readLastMessageCheckpoint: () => Promise.resolve(null),
      close: () => Promise.resolve(),
    };

    await using messageConsumer = testConsumer({
      scheduler,
      source,
      processors: [
        reactor({
          processorId: 'p0',
          checkpoints: inMemoryCheckpointer(),
          scheduler,
          lock: {
            lock: {
              tryAcquire: () => Promise.resolve(true),
              release: () => {
                releaseAttempts++;
                return releaseAttempts === 1
                  ? Promise.reject(releaseError)
                  : Promise.resolve();
              },
            },
          },
          eachMessage: async (message) => {
            const checkpoint = String(getCheckpoint(message));
            handled.push(checkpoint);
            if (checkpoint === '1') {
              batchEntered.resolve();
              await releaseBatch.wait;
            }
          },
        }),
      ],
    });

    const firstRun = messageConsumer.start();
    await messageConsumer.whenStarted();
    await scheduler.advanceUntil(batchEntered.wait);

    const stopping = messageConsumer.stop();
    const secondRun = messageConsumer.start();
    const secondStarted = messageConsumer.whenStarted();

    releaseBatch.resolve();
    await assertRejects(stopping, releaseError);
    await firstRun;

    await secondStarted;
    assertEqual('running', messageConsumer.status);

    await scheduler.advanceUntil(
      messageConsumer.whenProcessed(ProcessorCheckpoint('2')),
    );
    await messageConsumer.stop();
    await secondRun;

    assertDeepEqual(['1', '2'], handled);
  });
});
