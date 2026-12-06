import { EmmettTelemetryNaming } from '../observability/attributes';
import {
  collectingMeter,
  collectingTracer,
  ObservabilitySpec,
} from '@event-driven-io/almanac';
import { describe, expectTypeOf, it, onTestFinished, vi } from 'vitest';
import { getInMemoryEventStore } from '../eventStore';
import { MessageSourceCaughtUp } from '../eventStore/events';
import { EmmettError, TransientError, ValidationError } from '../errors';
import {
  ProcessorCheckpoint,
  type AnyMessageProcessor,
  type CompatibleProcessor,
  type CurrentMessageProcessorPosition,
  type MessageProcessor,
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
import { NoRetries } from '../utils';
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
import { consumer, type MessageConsumerSetup } from './consumers';
import { DefaultConsumerReadRetryOptions } from './consumerReadRetry';
import type {
  MessageSource,
  MessageSourceMessage,
} from './messageSources/messageSource';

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

const fastRetries = { ...DefaultConsumerReadRetryOptions, minTimeout: 0 };

type TestProcessorState = {
  handled: RecordedMessage[][];
  inits: number;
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
    ) => { type: 'STOP'; reason?: string } | undefined;
  },
): {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  processor: MessageProcessor<any, any, any>;
  state: TestProcessorState;
} => {
  const state: TestProcessorState = {
    handled: [],
    inits: 0,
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
      close: (context: unknown) => {
        state.closes++;
        state.contexts.push(context);
        return Promise.resolve();
      },
      get isActive() {
        return isActive;
      },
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

    assertEqual(registered, processor);
    assertEqual(messageConsumer.processors[0], processor);
  });

  void it('does not register the same processor instance twice', () => {
    const { source } = testSource([]);
    const { processor } = testProcessor('a');
    const messageConsumer = testConsumer({ source });

    messageConsumer.reactor(processor);
    messageConsumer.reactor(processor);

    assertEqual(messageConsumer.processors.length, 1);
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
    assertEqual(messageConsumer.processors.length, 1);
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

    assertEqual(registered, processor);
    assertEqual(messageConsumer.processors[0], processor);
  });

  void it('creates, registers and returns a processor through the projector factory', () => {
    const { source } = testSource([]);
    const { processor } = testProcessor('a');
    const messageConsumer = testConsumer({ source });

    const registered = messageConsumer.projector({ processor });

    assertEqual(registered, processor);
    assertEqual(messageConsumer.processors[0], processor);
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

    assertEqual(registered, processor);
    assertEqual(messageConsumer.processors[0], processor);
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

    assertEqual(receivedOptions.length, 3);
    for (const factoryOptions of receivedOptions) {
      assertEqual(factoryOptions.observability?.tracer, processorTracer);
      assertEqual(factoryOptions.observability?.meter, meter);
    }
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
        received.map(({ factory, options }) => [factory, options.retry]),
        [
          ['reactor', defaultRetry],
          ['projector', defaultRetry],
          ['workflow', defaultRetry],
        ],
      );
    });

    void it('retries a longer outage with the consumer default, while a reactor without retries stops at once', async () => {
      // Given
      type PaymentConfirmed = Event<'PaymentConfirmed', { paymentId: string }>;
      const eventStore = getInMemoryEventStore();
      const forwarded: string[] = [];
      let brokerCalls = 0;
      let auditCalls = 0;
      const forwardToBroker = (message: PaymentConfirmed) => {
        if (++brokerCalls <= 4)
          return Promise.reject(new TransientError('The broker is down'));
        forwarded.push(message.data.paymentId);
        return Promise.resolve();
      };
      const audit = () => {
        auditCalls++;
        return Promise.reject(new TransientError('The audit log is down'));
      };

      // #region processor-defaults-retry
      const consumer = eventStore.consumer<PaymentConfirmed>({
        processorDefaults: {
          retry: { ...DefaultMessageHandlerRetryOptions, retries: 10 },
        },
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

      const consuming = consumer.start();
      onTestFinished(async () => {
        await consumer.close();
        await consuming;
      });
      await consumer.whenStarted();

      // When
      await eventStore.appendToStream<PaymentConfirmed>('payment-1', [
        { type: 'PaymentConfirmed', data: { paymentId: 'payment-1' } },
      ]);
      await vi.waitFor(() => assertDeepEqual(forwarded, ['payment-1']), {
        timeout: 5_000,
      });

      // Then
      assertEqual(brokerCalls, 5);
      assertEqual(auditCalls, 1);
    });

    void it('keeps the retry that a processor sets itself', () => {
      const { messageConsumer, received } = consumerWithDefaults();
      const ownRetry = { retries: 0 };

      messageConsumer.reactor({
        processor: testProcessor('a').processor,
        retry: ownRetry,
      });

      assertEqual(received[0]?.options.retry, ownRetry);
    });
  });

  void it('strips caught up control messages before processor fan out', async () => {
    const { source } = testSource([
      messageAt('1'),
      caughtUpAt('1'),
      messageAt('2'),
      caughtUpAt('2'),
    ]);
    const { processor, state } = testProcessor('a');

    const messageConsumer = testConsumer({
      source,
      processors: [processor],
      until: { noMessagesLeft: true },
    });

    await messageConsumer.start();
    await messageConsumer.stop();

    const handled = state.handled.flat();

    assertDeepEqual(
      handled.map((m) => m.type),
      ['Tested', 'Tested'],
    );
  });

  void it('stops on the first caught up signal when until.noMessagesLeft is set', async () => {
    const { source, state: sourceState } = testSource([
      messageAt('1'),
      caughtUpAt('1'),
      messageAt('2'),
    ]);
    const { processor, state } = testProcessor('a');

    const messageConsumer = testConsumer({
      source,
      processors: [processor],
      until: { noMessagesLeft: true },
    });

    await messageConsumer.start();

    assertDeepEqual(
      state.handled.flat().map((m) => m.metadata.checkpoint),
      [ProcessorCheckpoint('1'), ProcessorCheckpoint('2')],
    );
    assertEqual(sourceState.teardowns, 1);
    assertFalse(messageConsumer.isRunning);
  });

  void it('stops once the source has nothing left when until.caughtUp is set', async () => {
    const { source, state: sourceState } = testSource([
      messageAt('1'),
      messageAt('2'),
      messageAt('3'),
      caughtUpAt('3'),
    ]);
    const { processor, state } = testProcessor('a');

    const messageConsumer = testConsumer({
      source,
      processors: [processor],
      until: { caughtUp: true },
    });

    await messageConsumer.start();

    assertDeepEqual(
      state.handled.flat().map((m) => m.metadata.checkpoint),
      [
        ProcessorCheckpoint('1'),
        ProcessorCheckpoint('2'),
        ProcessorCheckpoint('3'),
      ],
    );
    assertEqual(sourceState.teardowns, 1);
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

    assertEqual(sourceState.teardowns, 1);
    assertFalse(messageConsumer.isRunning);
  });

  void it('hands over a message that arrived alone once the batch deadline passes', async () => {
    vi.useFakeTimers();

    try {
      const { source } = testSource([messageAt('1')]);
      const { processor, state } = testProcessor('a');

      const messageConsumer = testConsumer({
        source,
        processors: [processor],
        batchSize: 100,
        batchDeadlineInMs: 50,
      });

      void messageConsumer.start();
      await messageConsumer.whenStarted();

      await vi.advanceTimersByTimeAsync(49);

      assertDeepEqual(state.handled, []);

      await vi.advanceTimersByTimeAsync(1);

      assertDeepEqual(
        state.handled.flat().map((m) => m.metadata.checkpoint),
        [ProcessorCheckpoint('1')],
      );

      await messageConsumer.stop();
    } finally {
      vi.useRealTimers();
    }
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

    assertEqual(state.starts, 1);
    assertDeepEqual(state.handled, []);
    assertTrue(messageConsumer.isRunning);

    releaseSource();
    await start;
  });

  void it('stops reading once every processor went inactive', async () => {
    const { source, state: sourceState } = testSource([
      messageAt('1'),
      messageAt('2'),
      messageAt('3'),
    ]);
    const { processor, state } = testProcessor('a', {
      onHandle: () => ({ type: 'STOP', reason: 'done' }),
    });

    const messageConsumer = testConsumer({ source, processors: [processor] });

    await messageConsumer.start();

    assertEqual(state.handled.length, 1);
    assertEqual(sourceState.teardowns, 1);
  });

  void it('rejects the start when there is no processor registered', async () => {
    const { source } = testSource([]);

    const messageConsumer = testConsumer({ source });

    await assertRejects(messageConsumer.start());
  });

  void it('resolves start positions again on restart', async () => {
    const { source, state: sourceState } = testSource([
      messageAt('1'),
      caughtUpAt('1'),
    ]);
    const { processor, state } = testProcessor('a');

    const messageConsumer = testConsumer({
      source,
      processors: [processor],
      until: { noMessagesLeft: true },
    });

    await messageConsumer.start();
    await messageConsumer.stop();
    await messageConsumer.start();

    assertEqual(state.starts, 2);
    assertEqual(sourceState.teardowns, 2);
  });

  void it('wraps init, start position resolution, fan out and close in the scope', async () => {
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
      source,
      processors: [processor],
      until: { noMessagesLeft: true },
      scope: (handler) => {
        scopeCalls++;
        return handler(scopeContext);
      },
    });

    await messageConsumer.start();

    assertTrue(scopeCalls >= 4);
    assertTrue(
      state.contexts.every(
        (context) => (context as { marker?: string }).marker === 'scoped',
      ),
    );
  });

  void it('never reads the last checkpoint from inside the scope', async () => {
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

    await messageConsumer.start();

    assertFalse(readFromInsideScope);
  });

  void it('does not read the last checkpoint when no processor starts from END', async () => {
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
      source,
      processors: [processor],
      until: { noMessagesLeft: true },
    });

    await messageConsumer.start();

    assertEqual(lastCheckpointReads, 0);
  });

  void it('closes a processor that failed to initialise exactly once', async () => {
    const { source } = testSource([]);
    const { processor, state } = testProcessor('a');

    const failure = new Error('Init failed');
    processor.init = () => Promise.reject(failure);

    const messageConsumer = testConsumer({
      source,
      processors: [processor],
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      await assertRejects(messageConsumer.start(), failure);
    } finally {
      log.mockRestore();
    }

    assertEqual(state.closes, 1);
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

    assertEqual(sourceState.closed, 1);
    assertEqual(closeHookCalls, 1);
  });

  void it('runs the init hook once before the processors initialise', async () => {
    const { source } = testSource([caughtUpAt('0')]);
    const { processor } = testProcessor('a');

    const calls: string[] = [];
    processor.init = () => {
      calls.push('processor init');
      return Promise.resolve();
    };

    const messageConsumer = testConsumer({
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
    await messageConsumer.start();

    assertDeepEqual(calls, ['init hook', 'processor init']);
  });

  void it('lets the consumer start again after the init hook failed', async () => {
    const { source } = testSource([caughtUpAt('0')]);
    const { processor, state } = testProcessor('a');

    const failure = new Error('Init hook failed');
    let initHookCalls = 0;

    const messageConsumer = testConsumer({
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

    try {
      await assertRejects(messageConsumer.start(), failure);
    } finally {
      log.mockRestore();
    }

    await messageConsumer.start();

    assertEqual(initHookCalls, 2);
    assertEqual(state.inits, 1);
  });
});

void describe('consumer reading the source again', () => {
  void it('reads again from the last message it got after a read failed with a transient error', async () => {
    const { source, reads } = sourceFailingReads([
      { messages: [messageAt('1')], error: new TransientError('Lost') },
      { messages: [messageAt('2'), caughtUpAt('2')] },
    ]);
    const { processor, state } = testProcessor('a');

    await testConsumer({
      source,
      processors: [processor],
      until: { noMessagesLeft: true },
      resilience: { retryOptions: fastRetries },
    }).start();

    assertDeepEqual(reads, [
      'BEGINNING',
      { lastCheckpoint: ProcessorCheckpoint('1') },
    ]);
    assertDeepEqual(
      state.handled.flat().map(({ metadata }) => metadata.checkpoint),
      [ProcessorCheckpoint('1'), ProcessorCheckpoint('2')],
    );
  });

  void it('reads again after a read failed with a transient error without any configuration', async () => {
    const { source, reads } = sourceFailingReads([
      { messages: [], error: new TransientError('Lost') },
      { messages: [messageAt('1'), caughtUpAt('1')] },
    ]);
    const { processor } = testProcessor('a');

    await testConsumer({
      source,
      processors: [processor],
      until: { noMessagesLeft: true },
    }).start();

    assertEqual(reads.length, 2);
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
        resilience: { retryOptions: fastRetries },
      }).start(),
      failure,
    );

    assertEqual(reads.length, 1);
  });

  void it('starts again after the start failed with a transient error', async () => {
    const { processor, state } = testProcessor('a');
    const start = processor.start;
    let starts = 0;
    processor.start = (context) =>
      ++starts === 1
        ? Promise.reject(new TransientError('Lost'))
        : start(context);

    await testConsumer({
      source: testSource([messageAt('1'), caughtUpAt('1')]).source,
      processors: [processor],
      until: { noMessagesLeft: true },
      resilience: { retryOptions: fastRetries },
    }).start();

    assertEqual(starts, 2);
    assertEqual(state.handled.flat().length, 1);
  });

  void it('fails the start at once on an error that cannot clear', async () => {
    const failure = new ValidationError('Invalid');
    const { processor } = testProcessor('a');
    processor.start = () => Promise.reject(failure);

    await assertRejects(
      testConsumer({
        source: testSource([]).source,
        processors: [processor],
        resilience: { retryOptions: fastRetries },
      }).start(),
      failure,
    );
  });

  void it('closes a processor whose init succeeded on a retry when stopped', async () => {
    const { processor, state } = testProcessor('a');
    const init = processor.init;
    let inits = 0;
    processor.init = (context) =>
      ++inits === 1
        ? Promise.reject(new TransientError('Lost'))
        : init(context);

    await testConsumer({
      source: testSource([messageAt('1'), caughtUpAt('1')]).source,
      processors: [processor],
      until: { noMessagesLeft: true },
      resilience: { retryOptions: fastRetries },
    }).start();

    assertEqual(state.closes, 2);
  });

  void it('stops waiting for the next read when stopped', async () => {
    const { source, reads } = sourceFailingReads([
      { messages: [], error: new TransientError('Lost') },
    ]);
    const { processor } = testProcessor('a');
    const consumer = testConsumer({
      source,
      processors: [processor],
      resilience: {
        retryOptions: {
          ...DefaultConsumerReadRetryOptions,
          minTimeout: 60_000,
        },
      },
    });

    const started = consumer.start();
    await consumer.whenStarted();
    await vi.waitFor(() => assertEqual(reads.length, 1));

    await consumer.stop();
    await started;

    assertEqual(reads.length, 1);
  });
});

void describe('consumer observability', () => {
  const given = ObservabilitySpec.for({ naming: EmmettTelemetryNaming });
  const A = EmmettAttributes;
  const S = EmmettSpans;

  void it('starting a consumer opens an emmett.consumer.start span with the consumer id and logs that it started', async () => {
    await given((config) =>
      testConsumer({
        consumerId: 'orders-consumer',
        source: testSource([messageAt('1'), caughtUpAt('1')]).source,
        processors: [testProcessor('a').processor],
        until: { noMessagesLeft: true },
        observability: config,
      }),
    )
      .when((consumer) => consumer.start())
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed(S.consumer.start.operation)
          .hasNoParent()
          .hasNoError()
          .hasAttributes({
            [A.consumer.id]: 'orders-consumer',
            [A.consumer.processorCount]: 1,
            [A.consumer.start.result]: 'started',
            [A.scope.main]: true,
          })
          .logged('info', 'emmett.consumer.start.completed', {
            attributes: { [A.consumer.id]: 'orders-consumer' },
          })
          .loggedCount(1),
      );
  });

  void it('records how long each batch took in seconds and a delivery duration for each processor', async () => {
    let now = 0;
    await given(
      (config) =>
        testConsumer({
          consumerId: 'orders-consumer',
          source: testSource([messageAt('1'), caughtUpAt('1')]).source,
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
      .when((consumer) => consumer.start())
      .then(({ metrics }) => {
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.pollDuration.name)
          .recordedTimes(1)
          .hasValue(0.6)
          .hasUnit('s');
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.deliveryDuration.name)
          .recordedTimes(2)
          .hasUnit('s');
      });
  });

  void it('traces each batch with a delivery span per processor when poll tracing is active', async () => {
    await given((config) =>
      testConsumer({
        consumerId: 'orders-consumer',
        source: testSource([messageAt('1'), caughtUpAt('1')]).source,
        processors: [
          testProcessor('a').processor,
          testProcessor('b').processor,
        ],
        until: { noMessagesLeft: true },
        observability: { ...config, pollTracing: 'active' },
      }),
    )
      .when((consumer) => consumer.start())
      .then(({ spans }) => {
        spans.hasSingleSpanNamed(S.consumer.poll.operation).hasAttributes({
          [A.consumer.batchSize]: 1,
          [A.consumer.processorCount]: 2,
        });
        spans
          .hasSingleSpanNamed(`${S.consumer.deliver.operation} a`)
          .hasParentSpanNamed(S.consumer.poll.operation)
          .hasAttributes({ [A.consumer.delivery.processorId]: 'a' });
        spans
          .hasSingleSpanNamed(`${S.consumer.deliver.operation} b`)
          .hasParentSpanNamed(S.consumer.poll.operation)
          .hasAttributes({ [A.consumer.delivery.processorId]: 'b' });
      });
  });

  void it('processor start spans are children of the consumer start span', async () => {
    await given((config) =>
      testConsumer({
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
      .when((consumer) => consumer.start())
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed(S.processor.start.operation)
          .hasParentSpanNamed(S.consumer.start.operation),
      );
  });

  void it('stopping a consumer opens an emmett.consumer.stop span in its own trace, linked to the start span, and logs that it stopped', async () => {
    await given((config) =>
      testConsumer({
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
        await consumer.start();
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
            [A.consumer.processorCount]: 1,
            [A.scope.main]: true,
          })
          .logged('info', 'emmett.consumer.stop.completed', {
            attributes: { [A.consumer.id]: 'orders-consumer' },
          })
          .loggedCount(1);
        spans
          .hasSingleSpanNamed(S.processor.close.operation)
          .hasParentSpanNamed(S.consumer.stop.operation);
      });
  });

  void it('a consumer that fails logs that it stopped as one error, with the consumer and processor ids', async () => {
    const failure = new EmmettError('handling failed');
    const { processor } = testProcessor('a');
    processor.handle = () => Promise.reject(failure);

    await given((config) =>
      testConsumer({
        consumerId: 'orders-consumer',
        source: testSource([messageAt('1'), caughtUpAt('1')]).source,
        processors: [processor],
        until: { noMessagesLeft: true },
        observability: config,
      }),
    )
      .when((consumer) => consumer.start().catch((error: unknown) => error))
      .then(({ result: error, spans }) => {
        assertDeepEqual(error, failure);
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
    let stdoutCalls: number | undefined;

    try {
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
          assertDeepEqual(error, failure);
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
      stdoutCalls = stdout.mock.calls.length;
    } finally {
      stdout.mockRestore();
    }

    assertEqual(stdoutCalls, 0);
  });

  void it('a failing cleanup after init failure logs a warning with the processor id', async () => {
    const initFailure = new EmmettError('init failed');
    const closeFailure = new EmmettError('close failed');
    const { processor } = testProcessor('a');
    processor.init = () => Promise.reject(initFailure);
    processor.close = () => Promise.reject(closeFailure);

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
          .logged('warn', 'emmett.processor.close.exception', {
            attributes: {
              [A.processor.id]: 'a',
            },
          })
          .loggedCount(1),
      );
  });

  void it('a read that will be retried logs a warning with the attempt in its own span', async () => {
    const failure = new TransientError('Lost');
    const { source } = sourceFailingReads([
      { messages: [], error: failure },
      { messages: [caughtUpAt('0')] },
    ]);

    await given((config) =>
      testConsumer({
        consumerId: 'orders-consumer',
        source,
        processors: [testProcessor('a').processor],
        until: { noMessagesLeft: true },
        resilience: { retryOptions: fastRetries },
        observability: config,
      }),
    )
      .when((consumer) => consumer.start())
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed(S.consumer.readRetry.operation)
          .hasNoError()
          .hasAttributes({
            [A.consumer.id]: 'orders-consumer',
            [A.consumer.processorCount]: 1,
          })
          .logged('warn', 'emmett.consumer.read.retry', {
            attributes: {
              [A.consumer.id]: 'orders-consumer',
              [A.consumer.retryAttempt]: 1,
            },
          })
          .loggedCount(1);
      });
  });

  void it('a start that will be retried logs a warning with the attempt in the start span', async () => {
    const { processor } = testProcessor('a');
    const start = processor.start;
    let starts = 0;
    processor.start = (context) =>
      ++starts === 1
        ? Promise.reject(new TransientError('Lost'))
        : start(context);

    await given((config) =>
      testConsumer({
        consumerId: 'orders-consumer',
        source: testSource([caughtUpAt('0')]).source,
        processors: [processor],
        until: { noMessagesLeft: true },
        resilience: { retryOptions: fastRetries },
        observability: config,
      }),
    )
      .when((consumer) => consumer.start())
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed(S.consumer.start.operation)
          .hasNoError()
          .logged('warn', 'emmett.consumer.start.retry', {
            attributes: {
              [A.consumer.id]: 'orders-consumer',
              [A.consumer.retryAttempt]: 1,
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

  void it('each read of the source logs where it started, how it ended and what it delivered', async () => {
    const failure = new TransientError('Lost');
    const { source } = sourceFailingReads([
      { messages: [messageAt('1')], error: failure },
      { messages: [caughtUpAt('1')] },
    ]);

    await given((config) =>
      testConsumer({
        consumerId: 'orders-consumer',
        source,
        processors: [testProcessor('a').processor],
        until: { noMessagesLeft: true },
        resilience: { retryOptions: fastRetries },
        observability: config,
      }),
    )
      .when(async (consumer, config) => {
        await consumer.start();
        return config.tracer.spans
          .flatMap((span) => span.logs)
          .map((log) => typeof log.data.attributes?.[A.consumer.readDuration])
          .filter((type) => type !== 'undefined');
      })
      .then(({ result: durationTypes, spans }) => {
        spans
          .haveSpansNamed(S.consumer.read.operation)
          .hasCount(2)
          .haveAttributes({ [A.consumer.id]: 'orders-consumer' });
        spans
          .logged('debug', 'emmett.consumer.read.ended', {
            body: 'Consumer stopped reading source',
            attributes: {
              [A.consumer.readFrom]: 'BEGINNING',
              [A.consumer.readEnd]: 'failed',
              [A.consumer.readMessages]: 1,
            },
            error: failure,
          })
          .logged('debug', 'emmett.consumer.read.ended', {
            body: 'Consumer stopped reading source',
            attributes: {
              [A.consumer.readFrom]: '1',
              [A.consumer.readEnd]: 'stopped',
              [A.consumer.readMessages]: 0,
            },
          });
        assertDeepEqual(durationTypes, ['number', 'number']);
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
