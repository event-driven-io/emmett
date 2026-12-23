import { collectingTracer, ObservabilitySpec } from '@event-driven-io/almanac';
import { ConnectionError } from '@event-driven-io/dumbo';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertNotEqual,
  assertRejects,
  assertThrowsAsync,
  assertTrue,
  asyncAwaiter,
  Clock,
  EmmettAttributes,
  EmmettError,
  EmmettSpans,
  EmmettTelemetryNaming,
  isTransientError,
  MessageProcessor,
  NoRetries,
  Scheduler,
  TransientError,
  type AnyMessageHandlerContext,
  type AnyMessageProcessor,
  type AnyRecordedMessageMetadata,
  type AsyncRetryOptions,
  type BatchRecordedMessageHandlerWithContext,
  type Clock as ClockType,
  type ConsumerHooks,
  type ConsumerObservabilityConfig,
  type ConsumerStatus,
  type CurrentMessageProcessorPosition,
  type Event,
  type FixedClock,
  type FixedScheduler,
  type LockAcquisitionPolicy,
  type MessageConsumer,
  type MessageConsumerResilienceOptions,
  type MessageHandlerContext,
  type PartialHandlerContext,
  type ProcessorCheckpoint,
  type ProcessorHooks,
  type ProcessorLock,
  type SingleRecordedMessageHandlerWithContext,
} from '@event-driven-io/emmett';
import { v4 as uuid } from 'uuid';
import { describe, it, onTestFinished } from 'vitest';

export type LifecycleEvent = Event<'LifecycleEvent', { id: string }>;

export type LifecycleLockOption =
  | 'default'
  | 'none'
  | {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      lock?: ProcessorLock<any>;
      acquisitionPolicy?: LockAcquisitionPolicy;
    };

export type LifecycleReactorOptions = {
  processorId: string;
  processorInstanceId?: string;
  eachMessage?: SingleRecordedMessageHandlerWithContext<
    LifecycleEvent,
    AnyRecordedMessageMetadata,
    AnyMessageHandlerContext
  >;
  eachBatch?: BatchRecordedMessageHandlerWithContext<
    LifecycleEvent,
    AnyRecordedMessageMetadata,
    AnyMessageHandlerContext
  >;
  retry?: AsyncRetryOptions;
  startFrom?: CurrentMessageProcessorPosition | 'CURRENT';
  scheduler?: Scheduler;
  clock?: ClockType;
  hooks?: ProcessorHooks<AnyMessageHandlerContext>;
  lock?: LifecycleLockOption;
};

export type LifecycleConsumerOptions = {
  stopWhen?: { noMessagesLeft?: boolean };
  batchSize?: number;
  batchDeadlineInMs?: number;
  clock?: ClockType;
  observability?: ConsumerObservabilityConfig;
  resilience?: MessageConsumerResilienceOptions;
  hooks?: ConsumerHooks;
};

export type LifecycleProcessorLockRow = {
  status: string;
  processorInstanceId: string;
};

export type LifecycleLockSupport = {
  createDefaultLock: (options: {
    processorId: string;
    processorInstanceId: string;
  }) => ProcessorLock<never>;
  readProcessorLockRow: (
    processorId: string,
  ) => Promise<LifecycleProcessorLockRow | null>;
  seedCrashedLockRow: (options: {
    processorId: string;
    processorInstanceId: string;
    at: FixedClock;
  }) => Promise<void>;
};

export type LifecycleTestContext = {
  streamName: string;
  appendEvents: (events: LifecycleEvent[]) => Promise<void>;
  createConsumer: (
    options?: LifecycleConsumerOptions,
  ) => MessageConsumer<LifecycleEvent>;
  registerReactor: (
    consumer: MessageConsumer<LifecycleEvent>,
    options: LifecycleReactorOptions,
  ) => AnyMessageProcessor<LifecycleEvent>;
  withProcessorContext: <T>(
    handler: (
      context: PartialHandlerContext<
        MessageHandlerContext<Record<string, unknown>, Record<string, unknown>>
      >,
    ) => Promise<T>,
  ) => Promise<T>;
  readStoredCheckpoint: (
    processorId: string,
  ) => Promise<ProcessorCheckpoint | null>;
  isBatchSettled?: (processorId: string) => Promise<boolean>;
  advanceLeaseExpiry?: () => Promise<void> | void;
  readLastStoreCheckpoint?: () => Promise<ProcessorCheckpoint | null>;
  resetCheckpoint?: (processorId: string) => Promise<void>;
  locks?: LifecycleLockSupport;
  teardown?: () => Promise<void>;
};

export type LifecycleTestCapabilities = {
  supportsStopWhen: boolean;
  supportsUnlockedReset: boolean;
  supportsLocks: boolean;
  supportsCheckpoints?: boolean;
};

export type LifecycleTestFactory = () => Promise<LifecycleTestContext>;

const withDeadline = { timeout: 30_000 };

const givenObservability = ObservabilitySpec.for({
  naming: { ...EmmettTelemetryNaming, externalNames: ['almanac.scope.main'] },
});

const lifecycleEvent = (id: string): LifecycleEvent => ({
  type: 'LifecycleEvent',
  data: { id },
});

const isEmmettError = (error: unknown): boolean => error instanceof EmmettError;

const isEmmettErrorNaming =
  (processorId: string) =>
  (error: unknown): boolean =>
    error instanceof EmmettError && error.message.includes(processorId);

const flushMicrotasks = async (turns = 10): Promise<void> => {
  for (let i = 0; i < turns; i++) await Promise.resolve();
};

const advanceRetrySteps = async (
  waitScheduler: FixedScheduler,
  until: Promise<unknown>,
  options?: {
    maxSteps?: number;
    afterStep?: () => Promise<void>;
  },
): Promise<void> => {
  const maxSteps = options?.maxSteps ?? 100;
  let done = false;
  const settled = until.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );

  for (let step = 0; step < maxSteps; step++) {
    await Promise.race([waitScheduler.whenPending(), settled]);
    if (done) return;
    await waitScheduler.advanceToNext();
    if (options?.afterStep) await options.afterStep();
  }

  throw new EmmettError(
    `Expected awaited promise to settle within ${maxSteps} retry steps`,
  );
};

const createTestLock = (options?: {
  processorInstanceId?: string;
  timeoutInMs?: number;
  renewIntervalInMs?: number;
  tryAcquire?: (attempt: number) => boolean | Promise<boolean>;
  renew?: (attempt: number) => boolean | Promise<boolean>;
  release?: (attempt: number) => void | Promise<void>;
}): {
  lock: ProcessorLock<Record<string, unknown>>;
  attempts: () => number;
  isHeld: () => boolean;
} => {
  let acquireAttempts = 0;
  let renewAttempts = 0;
  let releaseAttempts = 0;
  let held = false;

  const lock: ProcessorLock<Record<string, unknown>> = {
    processorInstanceId: options?.processorInstanceId,
    timeoutInMs: options?.timeoutInMs ?? 30_000,
    renewIntervalInMs: options?.renewIntervalInMs ?? 10_000,
    tryAcquire: async () => {
      acquireAttempts++;
      const acquired = options?.tryAcquire
        ? await options.tryAcquire(acquireAttempts)
        : true;
      if (acquired) held = true;
      return acquired;
    },
    renew: async () => {
      renewAttempts++;
      if (!held) return false;
      const renewed = options?.renew
        ? await options.renew(renewAttempts)
        : true;
      if (!renewed) held = false;
      return renewed;
    },
    release: async () => {
      if (!held) return;
      releaseAttempts++;
      try {
        await options?.release?.(releaseAttempts);
      } finally {
        held = false;
      }
    },
  };

  return {
    lock,
    attempts: () => acquireAttempts,
    isHeld: () => held,
  };
};

export function testConsumerLifecycle(
  factory: LifecycleTestFactory,
  capabilities: LifecycleTestCapabilities,
) {
  const setupContext = async (): Promise<LifecycleTestContext> => {
    const context = await factory();
    if (context.teardown) onTestFinished(() => context.teardown!());
    return context;
  };

  const isBatchSettled = async (
    context: LifecycleTestContext,
    processorId: string,
  ): Promise<boolean> =>
    context.isBatchSettled
      ? context.isBatchSettled(processorId)
      : (await context.readStoredCheckpoint(processorId)) !== null;

  describe('consumer lifecycle', () => {
    it(
      'keeps concurrent stop and close calls waiting until the in-flight batch stores its checkpoint and releases its lock',
      withDeadline,
      async () => {
        // Given
        const context = await setupContext();
        const processorId = `p0-${uuid()}`;
        const batchEntered = asyncAwaiter<void>();
        const releaseBatch = asyncAwaiter<void>();
        await using consumer = context.createConsumer();

        context.registerReactor(consumer, {
          processorId,
          lock: capabilities.supportsLocks ? 'default' : undefined,
          eachMessage: async (message) => {
            if (message.metadata.streamName !== context.streamName) return;
            batchEntered.resolve();
            await releaseBatch.wait;
          },
        });

        const run = consumer.start();
        await consumer.whenStarted();
        await context.appendEvents([lifecycleEvent('e1')]);
        await batchEntered.wait;

        // When
        let stop1Settled = false;
        let stop2Settled = false;
        let closeSettled = false;

        const stop1 = consumer.stop().then(() => {
          stop1Settled = true;
        });
        const stop2 = consumer.stop().then(() => {
          stop2Settled = true;
        });
        const closing = consumer.close().then(() => {
          closeSettled = true;
        });

        await flushMicrotasks();

        // Then
        assertFalse(stop1Settled);
        assertFalse(stop2Settled);
        assertFalse(closeSettled);

        releaseBatch.resolve();
        await Promise.all([stop1, stop2, closing, run]);

        assertTrue(stop1Settled);
        assertTrue(stop2Settled);
        assertTrue(closeSettled);
        assertTrue(await isBatchSettled(context, processorId));
        if (context.locks) {
          const row = await context.locks.readProcessorLockRow(processorId);
          assertEqual('stopped', row?.status);
        }
      },
    );

    it(
      'starts a new run after an in-flight stop finishes and handles newly appended events',
      withDeadline,
      async () => {
        // Given
        const context = await setupContext();
        const processorId = `p0-${uuid()}`;
        const batchEntered = asyncAwaiter<void>();
        const releaseBatch = asyncAwaiter<void>();
        const handled: string[] = [];
        const secondHandled = asyncAwaiter<void>();
        const events: string[] = [];

        await using consumer = context.createConsumer({
          hooks: {
            onStop: () => {
              events.push('consumer:onStop');
              return Promise.resolve();
            },
          },
        });

        context.registerReactor(consumer, {
          processorId,
          lock: capabilities.supportsLocks ? 'default' : undefined,
          hooks: {
            onStart: () => {
              events.push('processor:start');
              return Promise.resolve();
            },
          },
          eachMessage: async (message) => {
            if (message.metadata.streamName !== context.streamName) return;
            handled.push(message.data.id);
            if (message.data.id === 'e1') {
              batchEntered.resolve();
              await releaseBatch.wait;
            }
            if (message.data.id === 'e2') {
              secondHandled.resolve();
            }
          },
        });

        const firstRun = consumer.start();
        await consumer.whenStarted();
        await context.appendEvents([lifecycleEvent('e1')]);
        await batchEntered.wait;

        // When
        const stopping = consumer.stop();
        const secondRun = consumer.start();

        releaseBatch.resolve();
        await Promise.all([stopping, firstRun]);
        await consumer.whenStarted();

        await context.appendEvents([lifecycleEvent('e2')]);
        await secondHandled.wait;
        await consumer.stop();
        await secondRun;

        // Then
        assertDeepEqual(['e1', 'e2'], handled);
        assertDeepEqual(
          [
            'processor:start',
            'consumer:onStop',
            'processor:start',
            'consumer:onStop',
          ],
          events,
        );
      },
    );

    if (capabilities.supportsStopWhen) {
      it(
        'waits for the last batch to store its checkpoint and release locks when close is called during a stopWhen run',
        withDeadline,
        async () => {
          // Given
          const context = await setupContext();
          const processorId = `p0-${uuid()}`;
          const batchEntered = asyncAwaiter<void>();
          const releaseBatch = asyncAwaiter<void>();

          await context.appendEvents([lifecycleEvent('e1')]);

          await using consumer = context.createConsumer({
            stopWhen: { noMessagesLeft: true },
          });

          context.registerReactor(consumer, {
            processorId,
            lock: capabilities.supportsLocks ? 'default' : undefined,
            eachMessage: async (message) => {
              if (message.metadata.streamName !== context.streamName) return;
              batchEntered.resolve();
              await releaseBatch.wait;
            },
          });

          const run = consumer.start();
          await batchEntered.wait;

          // When
          let closeSettled = false;
          const closing = consumer.close().then(() => {
            closeSettled = true;
          });
          await flushMicrotasks();

          // Then
          assertFalse(closeSettled);

          releaseBatch.resolve();
          await Promise.all([closing, run]);

          assertTrue(closeSettled);
          assertTrue(await isBatchSettled(context, processorId));
          if (context.locks) {
            const row = await context.locks.readProcessorLockRow(processorId);
            assertEqual('stopped', row?.status);
          }
        },
      );
    }

    it(
      'rejects consumer start with EmmettError after close',
      withDeadline,
      async () => {
        // Given
        const context = await setupContext();
        await using consumer = context.createConsumer();
        context.registerReactor(consumer, {
          processorId: `p0-${uuid()}`,
          lock: capabilities.supportsLocks ? 'default' : undefined,
          eachMessage: () => {},
        });
        await consumer.close();

        // When / Then
        await assertRejects(consumer.start(), isEmmettError);
      },
    );

    it(
      'restarts a stopped processor and rejects processor start with EmmettError after close',
      withDeadline,
      async () => {
        // Given
        const context = await setupContext();
        await using consumer = context.createConsumer();

        const processor = context.registerReactor(consumer, {
          processorId: `p0-${uuid()}`,
          lock: capabilities.supportsLocks ? 'default' : undefined,
          eachMessage: () => {},
        });

        await consumer.init();

        // When
        const firstStart = await context.withProcessorContext((ctx) =>
          processor.start(ctx),
        );
        await context.withProcessorContext((ctx) => processor.stop(ctx));
        const secondStart = await context.withProcessorContext((ctx) =>
          processor.start(ctx),
        );
        await context.withProcessorContext((ctx) => processor.close(ctx));

        // Then
        assertDeepEqual<unknown>('BEGINNING', firstStart);
        assertDeepEqual<unknown>('BEGINNING', secondStart);
        await assertRejects(
          context.withProcessorContext((ctx) => processor.start(ctx)),
          isEmmettError,
        );
      },
    );

    it(
      'finishes the in-flight batch and stores its checkpoint before processor onClose runs once on SIGTERM',
      withDeadline,
      async () => {
        // Given
        const context = await setupContext();
        const processorId = `p0-${uuid()}`;
        const batchEntered = asyncAwaiter<void>();
        const releaseBatch = asyncAwaiter<void>();
        const onCloseDone = asyncAwaiter<void>();
        let onCloseCount = 0;
        let batchSettledWhenOnCloseRan = false;
        let batchFinished = false;
        let batchWasFinishedWhenOnCloseRan = false;

        await using consumer = context.createConsumer();

        context.registerReactor(consumer, {
          processorId,
          lock: capabilities.supportsLocks ? 'default' : undefined,
          hooks: {
            onClose: async () => {
              onCloseCount++;
              batchWasFinishedWhenOnCloseRan = batchFinished;
              batchSettledWhenOnCloseRan = await isBatchSettled(
                context,
                processorId,
              );
              onCloseDone.resolve();
            },
          },
          eachMessage: async (message) => {
            if (message.metadata.streamName !== context.streamName) return;
            batchEntered.resolve();
            await releaseBatch.wait;
            batchFinished = true;
          },
        });

        const run = consumer.start();
        await consumer.whenStarted();
        await context.appendEvents([lifecycleEvent('e1')]);
        await batchEntered.wait;

        // When
        process.emit('SIGTERM');
        await flushMicrotasks();
        assertEqual(0, onCloseCount);

        releaseBatch.resolve();
        await Promise.all([onCloseDone.wait, run]);

        // Then
        assertEqual(1, onCloseCount);
        assertTrue(batchWasFinishedWhenOnCloseRan);
        assertTrue(batchSettledWhenOnCloseRan);
      },
    );

    if (capabilities.supportsCheckpoints !== false) {
      it(
        'aborts handler context.signal on stop while finishing all three messages in the batch and reading no new batch',
        withDeadline,
        async () => {
          // Given
          const context = await setupContext();
          const processorId = `p0-${uuid()}`;
          const batchEntered = asyncAwaiter<void>();
          const releaseBatch = asyncAwaiter<void>();
          const handled: string[] = [];
          let signalAbortedBeforeStop: boolean | undefined;
          let signalAbortedAfterStop: boolean | undefined;

          const tailBeforeAppend = await context.readLastStoreCheckpoint?.();

          await context.appendEvents([
            lifecycleEvent('e1'),
            lifecycleEvent('e2'),
            lifecycleEvent('e3'),
            lifecycleEvent('e4'),
          ]);

          await using consumer = context.createConsumer({
            batchSize: 3,
            batchDeadlineInMs: 500,
          });

          context.registerReactor(consumer, {
            processorId,
            startFrom:
              tailBeforeAppend != null
                ? { lastCheckpoint: tailBeforeAppend }
                : 'BEGINNING',
            lock: capabilities.supportsLocks ? 'default' : undefined,
            eachBatch: async (messages, handlerContext) => {
              const mine = messages.filter(
                (m) => m.metadata.streamName === context.streamName,
              );
              if (mine.length === 0) return;

              signalAbortedBeforeStop = handlerContext.signal?.aborted;
              batchEntered.resolve();
              await releaseBatch.wait;
              signalAbortedAfterStop = handlerContext.signal?.aborted;

              for (const message of mine) {
                handled.push(message.data.id);
              }
            },
          });

          const run = consumer.start();
          await consumer.whenStarted();
          await batchEntered.wait;

          // When
          let stopSettled = false;
          const stopping = consumer.stop().then(() => {
            stopSettled = true;
          });
          await flushMicrotasks();
          assertFalse(stopSettled);

          releaseBatch.resolve();
          await Promise.all([stopping, run]);

          // Then
          assertTrue(stopSettled);
          assertEqual(false, signalAbortedBeforeStop);
          assertEqual(true, signalAbortedAfterStop);
          assertDeepEqual(['e1', 'e2', 'e3'], handled);
          assertNotEqual(null, await context.readStoredCheckpoint(processorId));
        },
      );
    }

    it(
      'ends a batch retry wait immediately on stop without advancing the scheduler and handles the batch again on restart',
      withDeadline,
      async () => {
        // Given
        const context = await setupContext();
        const processorId = `p0-${uuid()}`;
        const scheduler = Scheduler.fixed();
        let attempts = 0;
        const firstAttemptDone = asyncAwaiter<void>();
        const handledOnRestart = asyncAwaiter<void>();

        await using consumer = context.createConsumer();

        context.registerReactor(consumer, {
          processorId,
          scheduler,
          lock: capabilities.supportsLocks ? 'default' : undefined,
          retry: {
            retries: 3,
            minTimeout: 60_000,
            maxTimeout: 60_000,
          },
          eachMessage: (message) => {
            if (message.metadata.streamName !== context.streamName) return;
            attempts++;
            if (attempts === 1) {
              firstAttemptDone.resolve();
              throw new TransientError('temporary handler failure');
            }
            handledOnRestart.resolve();
          },
        });

        const firstRun = consumer.start();
        await consumer.whenStarted();
        await consumer.whenCaughtUp();
        const checkpointBefore =
          capabilities.supportsCheckpoints !== false
            ? await context.readStoredCheckpoint(processorId)
            : null;

        await context.appendEvents([lifecycleEvent('e1')]);
        await firstAttemptDone.wait;
        await scheduler.whenPending();

        // When
        await consumer.stop();
        await firstRun;

        // Then
        assertEqual(1, attempts);
        if (capabilities.supportsCheckpoints !== false) {
          assertEqual(
            checkpointBefore,
            await context.readStoredCheckpoint(processorId),
          );
        } else {
          assertFalse(await isBatchSettled(context, processorId));
        }

        await context.advanceLeaseExpiry?.();

        void consumer.start();
        await consumer.whenStarted();
        await handledOnRestart.wait;
        await consumer.stop();

        assertEqual(2, attempts);
        if (capabilities.supportsCheckpoints !== false) {
          assertNotEqual(
            checkpointBefore,
            await context.readStoredCheckpoint(processorId),
          );
        } else {
          assertTrue(await isBatchSettled(context, processorId));
        }
      },
    );

    if (capabilities.supportsUnlockedReset) {
      it(
        'replays all messages of an unlocked processor after its checkpoint is reset and the stopped consumer starts again',
        withDeadline,
        async () => {
          // Given
          const context = await setupContext();
          const processorId = `p1-${uuid()}`;
          const handled: string[] = [];
          const firstPassDone = asyncAwaiter<void>();
          const secondPassDone = asyncAwaiter<void>();

          await using consumer = context.createConsumer();

          context.registerReactor(consumer, {
            processorId,
            lock: 'none',
            eachMessage: (message) => {
              if (message.metadata.streamName !== context.streamName) return;
              handled.push(message.data.id);
              if (handled.length === 3) firstPassDone.resolve();
              if (handled.length === 6) secondPassDone.resolve();
            },
          });

          void consumer.start();
          await consumer.whenStarted();
          await context.appendEvents([
            lifecycleEvent('e1'),
            lifecycleEvent('e2'),
            lifecycleEvent('e3'),
          ]);
          await firstPassDone.wait;
          await consumer.stop();

          // When
          await context.resetCheckpoint!(processorId);

          void consumer.start();
          await consumer.whenStarted();
          await secondPassDone.wait;
          await consumer.stop();

          // Then
          assertDeepEqual(['e1', 'e2', 'e3', 'e1', 'e2', 'e3'], handled);
        },
      );
    }

    it(
      'cancels a start waiting for an in-flight stop when close is called and rejects a start after close',
      withDeadline,
      async () => {
        // Given
        const context = await setupContext();
        const processorId = `p0-${uuid()}`;
        const batchEntered = asyncAwaiter<void>();
        const releaseBatch = asyncAwaiter<void>();
        let startCount = 0;

        await using consumer = context.createConsumer();

        context.registerReactor(consumer, {
          processorId,
          lock: capabilities.supportsLocks ? 'default' : undefined,
          hooks: {
            onStart: () => {
              startCount++;
              return Promise.resolve();
            },
          },
          eachMessage: async (message) => {
            if (message.metadata.streamName !== context.streamName) return;
            batchEntered.resolve();
            await releaseBatch.wait;
          },
        });

        const firstRun = consumer.start();
        await consumer.whenStarted();
        await context.appendEvents([lifecycleEvent('e1')]);
        await batchEntered.wait;

        // When
        const stopping = consumer.stop();
        const waitingStart = consumer.start();
        const waitingStarted = consumer.whenStarted();
        const closing = consumer.close();

        releaseBatch.resolve();
        await Promise.all([stopping, firstRun, waitingStart, closing]);

        // Then
        assertEqual(1, startCount);
        await assertRejects(waitingStarted, isEmmettError);
        await assertRejects(consumer.start(), isEmmettError);
      },
    );

    it(
      'records emmett.processor.stop when stop is called on a started consumer',
      withDeadline,
      async () => {
        // Given
        const context = await setupContext();
        const processorId = `p0-${uuid()}`;

        await givenObservability((observability) => {
          const consumer = context.createConsumer({ observability });
          onTestFinished(() => consumer.close());
          context.registerReactor(consumer, {
            processorId,
            lock: capabilities.supportsLocks ? 'default' : undefined,
            eachMessage: () => {},
          });
          return consumer;
        })
          .when(async (consumer) => {
            void consumer.start();
            await consumer.whenStarted();
            await consumer.stop();
          })
          .then(({ spans }) => {
            spans
              .hasSingleSpanNamed(EmmettSpans.processor.stop.operation)
              .hasAttributes({
                [EmmettAttributes.processor.id]: processorId,
              });
          });
      },
    );

    it(
      'opens no second emmett.consumer.start span when close cancels a start waiting on an earlier stop',
      withDeadline,
      async () => {
        // Given
        const context = await setupContext();
        const processorId = `p0-${uuid()}`;
        const batchEntered = asyncAwaiter<void>();
        const releaseBatch = asyncAwaiter<void>();

        await givenObservability((observability) => {
          const consumer = context.createConsumer({ observability });
          onTestFinished(() => consumer.close());
          context.registerReactor(consumer, {
            processorId,
            lock: capabilities.supportsLocks ? 'default' : undefined,
            eachMessage: async (message) => {
              if (message.metadata.streamName !== context.streamName) return;
              batchEntered.resolve();
              await releaseBatch.wait;
            },
          });
          return consumer;
        })
          .when(async (consumer) => {
            const firstRun = consumer.start();
            await consumer.whenStarted();
            await context.appendEvents([lifecycleEvent('e1')]);
            await batchEntered.wait;

            const stopping = consumer.stop();
            const waitingStart = consumer.start();
            const closing = consumer.close();

            releaseBatch.resolve();
            await Promise.all([stopping, firstRun, waitingStart, closing]);
          })
          .then(({ spans }) => {
            spans.hasSingleSpanNamed(EmmettSpans.consumer.start.operation);
          });
      },
    );

    it(
      'moves status from uninitialized through initializing to stopped on init without calling hooks.onStop',
      withDeadline,
      async () => {
        // Given
        const context = await setupContext();
        let onStopCalls = 0;
        let statusInOnInit: ConsumerStatus | undefined;
        let isRunningInOnInit: boolean | undefined;

        await using consumer = context.createConsumer({
          hooks: {
            onInit: () => {
              statusInOnInit = consumer.status;
              isRunningInOnInit = consumer.isRunning;
              return Promise.resolve();
            },
            onStop: () => {
              onStopCalls++;
              return Promise.resolve();
            },
          },
        });

        context.registerReactor(consumer, {
          processorId: `p0-${uuid()}`,
          lock: capabilities.supportsLocks ? 'default' : undefined,
          eachMessage: () => {},
        });

        assertEqual('uninitialized', consumer.status);
        assertFalse(consumer.isRunning);

        // When
        await consumer.init();

        // Then
        assertEqual('initializing', statusInOnInit);
        assertEqual(false, isRunningInOnInit);
        assertEqual('stopped', consumer.status);
        assertFalse(consumer.isRunning);
        assertEqual(0, onStopCalls);
      },
    );

    it(
      'reports exact status and isRunning across start, stop, and close including inside hooks and rejects start while closing',
      withDeadline,
      async () => {
        // Given
        const context = await setupContext();
        const processorId = `p0-${uuid()}`;
        const onStartGate = asyncAwaiter<void>();
        const onStartEntered = asyncAwaiter<void>();
        const batchEntered = asyncAwaiter<void>();
        const releaseBatch = asyncAwaiter<void>();
        const secondBatchEntered = asyncAwaiter<void>();
        const releaseSecondBatch = asyncAwaiter<void>();
        const observed: Array<{
          at: string;
          status: ConsumerStatus;
          isRunning: boolean;
        }> = [];
        let startRejectedDuringClosing = false;
        let onStartCalls = 0;
        let onStopCalls = 0;

        await using consumer = context.createConsumer({
          hooks: {
            onStop: () => {
              onStopCalls++;
              observed.push({
                at: `onStop:${onStopCalls}`,
                status: consumer.status,
                isRunning: consumer.isRunning,
              });
              return Promise.resolve();
            },
            onClose: async () => {
              observed.push({
                at: 'onClose',
                status: consumer.status,
                isRunning: consumer.isRunning,
              });
              try {
                await consumer.start();
              } catch (error) {
                startRejectedDuringClosing = error instanceof EmmettError;
              }
            },
          },
        });

        context.registerReactor(consumer, {
          processorId,
          lock: capabilities.supportsLocks ? 'default' : undefined,
          hooks: {
            onStart: async () => {
              onStartCalls++;
              if (onStartCalls === 1) {
                observed.push({
                  at: 'onStart',
                  status: consumer.status,
                  isRunning: consumer.isRunning,
                });
                onStartEntered.resolve();
                await onStartGate.wait;
              }
            },
          },
          eachMessage: async (message) => {
            if (message.metadata.streamName !== context.streamName) return;
            if (message.data.id === 'e1') {
              batchEntered.resolve();
              await releaseBatch.wait;
            }
            if (message.data.id === 'e2') {
              secondBatchEntered.resolve();
              await releaseSecondBatch.wait;
            }
          },
        });

        await consumer.init();

        // When
        const firstRun = consumer.start();
        await onStartEntered.wait;
        observed.push({
          at: 'duringStarting',
          status: consumer.status,
          isRunning: consumer.isRunning,
        });
        onStartGate.resolve();
        await consumer.whenStarted();
        observed.push({
          at: 'running',
          status: consumer.status,
          isRunning: consumer.isRunning,
        });

        await context.appendEvents([lifecycleEvent('e1')]);
        await batchEntered.wait;
        const stopping = consumer.stop();
        observed.push({
          at: 'duringStop',
          status: consumer.status,
          isRunning: consumer.isRunning,
        });
        releaseBatch.resolve();
        await Promise.all([stopping, firstRun]);
        observed.push({
          at: 'afterStop',
          status: consumer.status,
          isRunning: consumer.isRunning,
        });

        const secondRun = consumer.start();
        await consumer.whenStarted();
        await context.appendEvents([lifecycleEvent('e2')]);
        await secondBatchEntered.wait;

        const closing = consumer.close();
        observed.push({
          at: 'rightAfterCloseCall',
          status: consumer.status,
          isRunning: consumer.isRunning,
        });
        releaseSecondBatch.resolve();
        await Promise.all([closing, secondRun]);
        observed.push({
          at: 'afterClose',
          status: consumer.status,
          isRunning: consumer.isRunning,
        });

        // Then
        assertTrue(startRejectedDuringClosing);
        assertDeepEqual(
          [
            { at: 'onStart', status: 'starting', isRunning: true },
            { at: 'duringStarting', status: 'starting', isRunning: true },
            { at: 'running', status: 'running', isRunning: true },
            { at: 'duringStop', status: 'stopping', isRunning: true },
            { at: 'onStop:1', status: 'stopping', isRunning: true },
            { at: 'afterStop', status: 'stopped', isRunning: false },
            { at: 'rightAfterCloseCall', status: 'stopping', isRunning: true },
            { at: 'onStop:2', status: 'stopping', isRunning: true },
            { at: 'onClose', status: 'closing', isRunning: false },
            { at: 'afterClose', status: 'closed', isRunning: false },
          ],
          observed,
        );
      },
    );

    it(
      'starts one new run and shares one promise when start is called twice during an in-flight stop',
      withDeadline,
      async () => {
        // Given
        const context = await setupContext();
        const processorId = `p0-${uuid()}`;
        const batchEntered = asyncAwaiter<void>();
        const releaseBatch = asyncAwaiter<void>();
        const secondHandled = asyncAwaiter<void>();
        const observed: Array<{
          at: string;
          status: ConsumerStatus;
          isRunning: boolean;
        }> = [];
        let startCount = 0;

        const tracer = collectingTracer();
        await using consumer = context.createConsumer({
          observability: { tracer },
          hooks: {
            onStop: () => {
              if (observed.length === 1) {
                observed.push({
                  at: 'onStop',
                  status: consumer.status,
                  isRunning: consumer.isRunning,
                });
              }
              return Promise.resolve();
            },
          },
        });

        context.registerReactor(consumer, {
          processorId,
          lock: capabilities.supportsLocks ? 'default' : undefined,
          hooks: {
            onStart: () => {
              startCount++;
              if (startCount === 2) {
                observed.push({
                  at: 'secondOnStart',
                  status: consumer.status,
                  isRunning: consumer.isRunning,
                });
              }
              return Promise.resolve();
            },
          },
          eachMessage: async (message) => {
            if (message.metadata.streamName !== context.streamName) return;
            if (message.data.id === 'e1') {
              batchEntered.resolve();
              await releaseBatch.wait;
            }
            if (message.data.id === 'e2') {
              secondHandled.resolve();
            }
          },
        });

        const firstRun = consumer.start();
        await consumer.whenStarted();
        await context.appendEvents([lifecycleEvent('e1')]);
        await batchEntered.wait;

        // When
        const stopping = consumer.stop();
        const restart1 = consumer.start();
        const restart2 = consumer.start();
        const samePromise = restart1 === restart2;

        observed.push({
          at: 'duringStop',
          status: consumer.status,
          isRunning: consumer.isRunning,
        });

        releaseBatch.resolve();
        await Promise.all([stopping, firstRun]);
        await consumer.whenStarted();

        observed.push({
          at: 'secondRunning',
          status: consumer.status,
          isRunning: consumer.isRunning,
        });

        await context.appendEvents([lifecycleEvent('e2')]);
        await secondHandled.wait;
        await consumer.stop();
        await Promise.all([restart1, restart2]);

        // Then
        assertTrue(samePromise);
        assertEqual(2, startCount);
        assertDeepEqual(
          [
            { at: 'duringStop', status: 'stopping', isRunning: true },
            { at: 'onStop', status: 'stopping', isRunning: true },
            { at: 'secondOnStart', status: 'starting', isRunning: true },
            { at: 'secondRunning', status: 'running', isRunning: true },
          ],
          observed,
        );
        const startSpans = tracer.spans.filter(
          (span) => span.name === EmmettSpans.consumer.start.operation,
        );
        assertDeepEqual(
          ['started', 'already_running', 'started'],
          startSpans.map(
            (span) => span.attributes[EmmettAttributes.consumer.start.result],
          ),
        );
      },
    );

    it(
      'calls hooks.onStop once during stopping and releases locks when the only processor returns STOP',
      withDeadline,
      async () => {
        // Given
        const context = await setupContext();
        const processorId = `p0-${uuid()}`;
        const onStopObserved: Array<{
          status: ConsumerStatus;
          isRunning: boolean;
        }> = [];

        await using consumer = context.createConsumer({
          hooks: {
            onStop: () => {
              onStopObserved.push({
                status: consumer.status,
                isRunning: consumer.isRunning,
              });
              return Promise.resolve();
            },
          },
        });

        context.registerReactor(consumer, {
          processorId,
          lock: capabilities.supportsLocks ? 'default' : undefined,
          eachMessage: (message) => {
            if (message.metadata.streamName !== context.streamName) return;
            return MessageProcessor.result.stop();
          },
        });

        const run = consumer.start();
        await consumer.whenStarted();

        // When
        await context.appendEvents([lifecycleEvent('e1')]);
        await run;

        // Then
        assertDeepEqual(
          [{ status: 'stopping', isRunning: true }],
          onStopObserved,
        );
        assertEqual('stopped', consumer.status);
        if (context.locks) {
          const row = await context.locks.readProcessorLockRow(processorId);
          assertEqual('stopped', row?.status);
        }
      },
    );

    if (capabilities.supportsStopWhen) {
      it(
        'calls hooks.onStop once during stopping and releases locks when a stopWhen run completes',
        withDeadline,
        async () => {
          // Given
          const context = await setupContext();
          const processorId = `p0-${uuid()}`;
          const handled: string[] = [];
          const onStopObserved: Array<{
            status: ConsumerStatus;
            isRunning: boolean;
          }> = [];

          await context.appendEvents([
            lifecycleEvent('e1'),
            lifecycleEvent('e2'),
          ]);

          await using consumer = context.createConsumer({
            stopWhen: { noMessagesLeft: true },
            hooks: {
              onStop: () => {
                onStopObserved.push({
                  status: consumer.status,
                  isRunning: consumer.isRunning,
                });
                return Promise.resolve();
              },
            },
          });

          context.registerReactor(consumer, {
            processorId,
            lock: capabilities.supportsLocks ? 'default' : undefined,
            eachMessage: (message) => {
              if (message.metadata.streamName !== context.streamName) return;
              handled.push(message.data.id);
            },
          });

          // When
          await consumer.start();

          // Then
          assertDeepEqual(['e1', 'e2'], handled);
          assertDeepEqual(
            [{ status: 'stopping', isRunning: true }],
            onStopObserved,
          );
          assertEqual('stopped', consumer.status);
          if (context.locks) {
            const row = await context.locks.readProcessorLockRow(processorId);
            assertEqual('stopped', row?.status);
          }
        },
      );
    }

    it(
      'runs processor and consumer onClose hooks and rejects close with the hook error when hooks.onStop throws',
      withDeadline,
      async () => {
        // Given
        const context = await setupContext();
        const stopError = new Error('onStop failed');
        const closeOrder: string[] = [];

        const consumer = context.createConsumer({
          hooks: {
            onStop: () => Promise.reject(stopError),
            onClose: () => {
              closeOrder.push('consumer:onClose');
              return Promise.resolve();
            },
          },
        });
        onTestFinished(() =>
          consumer.close().catch((error: unknown) => {
            if (error !== stopError) throw error;
          }),
        );

        context.registerReactor(consumer, {
          processorId: `p0-${uuid()}`,
          lock: capabilities.supportsLocks ? 'default' : undefined,
          hooks: {
            onClose: () => {
              closeOrder.push('processor:onClose');
              return Promise.resolve();
            },
          },
          eachMessage: () => {},
        });

        const run = consumer.start();
        await consumer.whenStarted();

        // When / Then
        await assertRejects(consumer.close(), (error) => error === stopError);
        await run.catch((error: unknown) => {
          if (error !== stopError) throw error;
        });

        assertEqual('closed', consumer.status);
        assertDeepEqual(['processor:onClose', 'consumer:onClose'], closeOrder);
      },
    );

    if (capabilities.supportsStopWhen) {
      it(
        'rejects start with the hook error and reaches stopped when hooks.onStop throws on stopWhen',
        withDeadline,
        async () => {
          // Given
          const context = await setupContext();
          const stopError = new Error('onStop failed on stopWhen');
          const handled: string[] = [];

          await context.appendEvents([lifecycleEvent('e1')]);

          await using consumer = context.createConsumer({
            stopWhen: { noMessagesLeft: true },
            hooks: {
              onStop: () => Promise.reject(stopError),
            },
          });

          context.registerReactor(consumer, {
            processorId: `p0-${uuid()}`,
            lock: capabilities.supportsLocks ? 'default' : undefined,
            eachMessage: (message) => {
              if (message.metadata.streamName !== context.streamName) return;
              handled.push(message.data.id);
            },
          });

          // When / Then
          await assertRejects(consumer.start(), (error) => error === stopError);
          assertDeepEqual(['e1'], handled);
          assertEqual('stopped', consumer.status);
        },
      );
    }

    it(
      'rejects start with an AggregateError when processor onStart and consumer hooks.onStop both throw',
      withDeadline,
      async () => {
        // Given
        const context = await setupContext();
        const startError = new Error('processor onStart failed');
        const stopError = new Error('consumer onStop failed');

        await using consumer = context.createConsumer({
          resilience: { retryOptions: NoRetries },
          hooks: {
            onStop: () => Promise.reject(stopError),
          },
        });

        context.registerReactor(consumer, {
          processorId: `p1-${uuid()}`,
          lock: capabilities.supportsLocks ? 'default' : undefined,
          hooks: {
            onStart: () => Promise.reject(startError),
          },
          eachMessage: () => {},
        });

        // When
        const error = await assertThrowsAsync(() => consumer.start());

        // Then
        assertTrue(error instanceof AggregateError);
        const errors = (error as AggregateError).errors;
        assertTrue(errors.includes(startError));
        assertTrue(errors.includes(stopError));
        assertEqual('stopped', consumer.status);
      },
    );

    if (capabilities.supportsLocks) {
      describe('processor lock lifecycle', () => {
        it(
          'defaults processor lock timeoutInMs to 30000 and renewIntervalInMs to 10000',
          withDeadline,
          async () => {
            // Given
            const context = await setupContext();

            // When
            const lock = context.locks!.createDefaultLock({
              processorId: `p0-${uuid()}`,
              processorInstanceId: 'worker-1',
            });

            // Then
            assertEqual(30_000, lock.timeoutInMs);
            assertEqual(10_000, lock.renewIntervalInMs);
          },
        );

        it(
          'acquires a crashed instance lock once the 30-second timeout expires',
          withDeadline,
          async () => {
            // Given
            const context = await setupContext();
            const processorId = `p0-${uuid()}`;
            const clock = Clock.fixed('2026-12-22T10:00:00.000Z');
            const crashedAt = clock.now();

            await context.locks!.seedCrashedLockRow({
              processorId,
              processorInstanceId: 'crashed-worker',
              at: clock,
            });

            clock.advanceBy(5_000);
            const waitScheduler = Scheduler.fixed(clock);

            await using consumer = context.createConsumer({
              clock,
              resilience: { retryOptions: NoRetries },
            });

            const processor = context.registerReactor(consumer, {
              processorId,
              clock,
              scheduler: waitScheduler,
              lock: 'default',
              eachMessage: () => {},
            });

            // When
            void consumer.start();
            const started = consumer.whenStarted();
            await advanceRetrySteps(waitScheduler, started);
            await started;

            // Then
            assertTrue(clock.now() > crashedAt + 30_000);
            assertEqual('running', consumer.status);
            const row = await context.locks!.readProcessorLockRow(processorId);
            assertEqual('running', row?.status);
            assertEqual(processor.instanceId, row?.processorInstanceId);
          },
        );

        it(
          'rejects start with an EmmettError naming the processor after 40 seconds while a live instance keeps renewing the lock',
          withDeadline,
          async () => {
            // Given
            const context = await setupContext();
            const processorId = `p0-${uuid()}`;
            const clock = Clock.fixed('2026-12-22T10:00:00.000Z');
            const ownerScheduler = Scheduler.fixed(clock);
            const waitScheduler = Scheduler.fixed(clock);
            let renewed = asyncAwaiter<void>();

            await using liveConsumer = context.createConsumer({ clock });
            context.registerReactor(liveConsumer, {
              processorId,
              processorInstanceId: 'live-owner',
              clock,
              scheduler: ownerScheduler,
              lock: 'default',
              hooks: {
                onLockRenewed: () => {
                  renewed.resolve();
                  return Promise.resolve();
                },
              },
              eachMessage: () => {},
            });
            void liveConsumer.start();
            await liveConsumer.whenStarted();

            const startAt = clock.now();
            let nextRenewAt = startAt + 10_000;

            await using waiter = context.createConsumer({
              clock,
              resilience: { retryOptions: NoRetries },
            });
            context.registerReactor(waiter, {
              processorId,
              clock,
              scheduler: waitScheduler,
              lock: 'default',
              eachMessage: () => {},
            });

            // When
            const waitingRun = waiter.start();
            const rejected = assertRejects(
              waitingRun,
              isEmmettErrorNaming(processorId),
            );
            await advanceRetrySteps(waitScheduler, waitingRun, {
              afterStep: async () => {
                while (clock.now() >= nextRenewAt) {
                  renewed = asyncAwaiter<void>();
                  await ownerScheduler.whenPending();
                  await ownerScheduler.advanceToNext();
                  await renewed.wait;
                  nextRenewAt += 10_000;
                }
              },
            });
            await rejected;

            // Then
            assertTrue(clock.now() - startAt >= 40_000);
          },
        );

        it(
          'reacquires a crashed instance lock immediately when started with the same processorInstanceId',
          withDeadline,
          async () => {
            // Given
            const context = await setupContext();
            const processorId = `p0-${uuid()}`;
            const instanceId = `worker-${uuid()}`;
            const clock = Clock.fixed('2026-12-22T10:00:00.000Z');

            await context.locks!.seedCrashedLockRow({
              processorId,
              processorInstanceId: instanceId,
              at: clock,
            });

            clock.advanceBy(5_000);
            const scheduler = Scheduler.fixed(clock);

            await using consumer = context.createConsumer({ clock });
            context.registerReactor(consumer, {
              processorId,
              processorInstanceId: instanceId,
              clock,
              scheduler,
              lock: 'default',
              eachMessage: () => {},
            });

            // When
            void consumer.start();
            await consumer.whenStarted();

            // Then
            assertEqual('running', consumer.status);
          },
        );

        it(
          'generates distinct instance ids when processorInstanceId is omitted',
          withDeadline,
          async () => {
            // Given
            const context = await setupContext();
            const processorId = `p0-${uuid()}`;
            await using firstConsumer = context.createConsumer();
            await using secondConsumer = context.createConsumer();

            // When
            const firstProcessor = context.registerReactor(firstConsumer, {
              processorId,
              lock: 'default',
              eachMessage: () => {},
            });
            const secondProcessor = context.registerReactor(secondConsumer, {
              processorId,
              lock: 'default',
              eachMessage: () => {},
            });

            // Then
            assertNotEqual(
              firstProcessor.instanceId,
              secondProcessor.instanceId,
            );
          },
        );

        it(
          'stores the configured processorInstanceId as the lock owner',
          withDeadline,
          async () => {
            // Given
            const context = await setupContext();
            const processorId = `p0-${uuid()}`;
            await using consumer = context.createConsumer();
            context.registerReactor(consumer, {
              processorId,
              processorInstanceId: 'worker-1',
              lock: 'default',
              eachMessage: () => {},
            });

            // When
            void consumer.start();
            await consumer.whenStarted();

            // Then
            const row = await context.locks!.readProcessorLockRow(processorId);
            assertEqual('worker-1', row?.processorInstanceId);
            assertEqual('running', row?.status);
          },
        );

        it(
          'cancels a lock-waiting start on stop, releases already-acquired sibling locks, and rejects whenStarted',
          withDeadline,
          async () => {
            // Given
            const context = await setupContext();
            const p0Id = `p0-${uuid()}`;
            const p1Id = `p1-${uuid()}`;
            const clock = Clock.fixed('2026-12-22T10:00:00.000Z');
            const ownerScheduler = Scheduler.fixed(clock);
            const waitScheduler = Scheduler.fixed(clock);

            await using owner = context.createConsumer({ clock });
            context.registerReactor(owner, {
              processorId: p0Id,
              processorInstanceId: 'owner-p0',
              clock,
              scheduler: ownerScheduler,
              lock: 'default',
              eachMessage: () => {},
            });
            void owner.start();
            await owner.whenStarted();

            const p1Acquired = asyncAwaiter<void>();
            await using consumer = context.createConsumer({ clock });
            context.registerReactor(consumer, {
              processorId: p0Id,
              clock,
              scheduler: waitScheduler,
              lock: 'default',
              eachMessage: () => {},
            });
            context.registerReactor(consumer, {
              processorId: p1Id,
              clock,
              scheduler: waitScheduler,
              lock: 'default',
              hooks: {
                onStart: () => {
                  p1Acquired.resolve();
                  return Promise.resolve();
                },
              },
              eachMessage: () => {},
            });

            const run = consumer.start();
            const started = consumer.whenStarted();
            await p1Acquired.wait;
            await waitScheduler.whenPending();
            await waitScheduler.advanceBy(5_000);

            // When
            await consumer.stop();
            await run;

            // Then
            await assertRejects(started, isEmmettError);
            const p1Row = await context.locks!.readProcessorLockRow(p1Id);
            assertEqual('stopped', p1Row?.status);
          },
        );

        it(
          'runs every close step and rejects close with the release error when one processor lock release fails',
          withDeadline,
          async () => {
            // Given
            const context = await setupContext();
            const p0Id = `p0-${uuid()}`;
            const p1Id = `p1-${uuid()}`;
            const releaseError = new Error('lock release failed');
            const p0Lock = createTestLock({
              processorInstanceId: 'inst-p0',
              release: () => Promise.reject(releaseError),
            });
            const closedHooks: string[] = [];

            await givenObservability((observability) => {
              const consumer = context.createConsumer({ observability });
              onTestFinished(() =>
                consumer.close().catch((error: unknown) => {
                  if (error !== releaseError) throw error;
                }),
              );
              context.registerReactor(consumer, {
                processorId: p0Id,
                lock: { lock: p0Lock.lock },
                hooks: {
                  onClose: () => {
                    closedHooks.push('p0');
                    return Promise.resolve();
                  },
                },
                eachMessage: () => {},
              });
              context.registerReactor(consumer, {
                processorId: p1Id,
                lock: 'default',
                hooks: {
                  onClose: () => {
                    closedHooks.push('p1');
                    return Promise.resolve();
                  },
                },
                eachMessage: () => {},
              });
              return consumer;
            })
              .when(async (consumer) => {
                const run = consumer.start();
                await consumer.whenStarted();

                const closeError = await consumer.close().then(
                  () => undefined,
                  (error: unknown) => error,
                );
                await run.catch((error: unknown) => {
                  if (error !== releaseError) throw error;
                });

                const p1Row = await context.locks!.readProcessorLockRow(p1Id);
                return {
                  closeError,
                  status: consumer.status,
                  p1Status: p1Row?.status,
                };
              })
              .then(({ result, spans }) => {
                assertEqual(releaseError, result.closeError);
                assertEqual('closed', result.status);
                assertDeepEqual(['p0', 'p1'], closedHooks.sort());
                assertEqual('stopped', result.p1Status);
                spans.logged(
                  'error',
                  `${EmmettSpans.processor.lock.release.operation}.exception`,
                  {
                    attributes: {
                      [EmmettAttributes.processor.id]: p0Id,
                    },
                  },
                );
              });
          },
        );

        it(
          'runs every close step and rejects close with an AggregateError when lock release and hooks.onStop both fail',
          withDeadline,
          async () => {
            // Given
            const context = await setupContext();
            const p0Id = `p0-${uuid()}`;
            const p1Id = `p1-${uuid()}`;
            const releaseError = new Error('lock release failed');
            const stopHookError = new Error('onStop hook failed');
            const p0Lock = createTestLock({
              processorInstanceId: 'inst-p0',
              release: () => Promise.reject(releaseError),
            });
            const closedHooks: string[] = [];

            await givenObservability((observability) => {
              const consumer = context.createConsumer({
                observability,
                hooks: {
                  onStop: () => Promise.reject(stopHookError),
                  onClose: () => {
                    closedHooks.push('consumer');
                    return Promise.resolve();
                  },
                },
              });
              onTestFinished(() =>
                consumer.close().catch((error: unknown) => {
                  if (!(error instanceof AggregateError)) throw error;
                }),
              );
              context.registerReactor(consumer, {
                processorId: p0Id,
                lock: { lock: p0Lock.lock },
                hooks: {
                  onClose: () => {
                    closedHooks.push('p0');
                    return Promise.resolve();
                  },
                },
                eachMessage: () => {},
              });
              context.registerReactor(consumer, {
                processorId: p1Id,
                lock: 'default',
                hooks: {
                  onClose: () => {
                    closedHooks.push('p1');
                    return Promise.resolve();
                  },
                },
                eachMessage: () => {},
              });
              return consumer;
            })
              .when(async (consumer) => {
                const run = consumer.start();
                await consumer.whenStarted();

                const closeError = await consumer.close().then(
                  () => undefined,
                  (error: unknown) => error,
                );
                await run.catch((error: unknown) => {
                  if (!(error instanceof AggregateError)) throw error;
                });

                const p1Row = await context.locks!.readProcessorLockRow(p1Id);
                return {
                  closeError,
                  status: consumer.status,
                  p1Status: p1Row?.status,
                };
              })
              .then(({ result, spans }) => {
                assertTrue(result.closeError instanceof AggregateError);
                const errors = (result.closeError as AggregateError).errors;
                assertTrue(errors.includes(releaseError));
                assertTrue(errors.includes(stopHookError));
                assertEqual('closed', result.status);
                assertDeepEqual(['consumer', 'p0', 'p1'], closedHooks.sort());
                assertEqual('stopped', result.p1Status);
                spans
                  .logged(
                    'error',
                    `${EmmettSpans.processor.lock.release.operation}.exception`,
                    {
                      attributes: {
                        [EmmettAttributes.processor.id]: p0Id,
                      },
                    },
                  )
                  .logged(
                    'error',
                    `${EmmettSpans.consumer.hooks.onStop.operation}.exception`,
                  );
              });
          },
        );

        it(
          'moves from starting through stopping and closing to closed when close cancels a lock-waiting start',
          withDeadline,
          async () => {
            // Given
            const context = await setupContext();
            const processorId = `p0-${uuid()}`;
            const clock = Clock.fixed('2026-12-22T10:00:00.000Z');
            const ownerScheduler = Scheduler.fixed(clock);
            const waitScheduler = Scheduler.fixed(clock);

            await using owner = context.createConsumer({ clock });
            context.registerReactor(owner, {
              processorId,
              processorInstanceId: 'live-owner',
              clock,
              scheduler: ownerScheduler,
              lock: 'default',
              eachMessage: () => {},
            });
            void owner.start();
            await owner.whenStarted();

            const observed: Array<{ at: string; status: ConsumerStatus }> = [];
            await using consumer = context.createConsumer({
              clock,
              hooks: {
                onStop: () => {
                  observed.push({ at: 'onStop', status: consumer.status });
                  return Promise.resolve();
                },
                onClose: () => {
                  observed.push({ at: 'onClose', status: consumer.status });
                  return Promise.resolve();
                },
              },
            });
            context.registerReactor(consumer, {
              processorId,
              clock,
              scheduler: waitScheduler,
              lock: 'default',
              eachMessage: () => {},
            });

            const run = consumer.start();
            await waitScheduler.whenPending();
            observed.push({ at: 'waiting', status: consumer.status });

            // When
            await consumer.close();
            await run;
            observed.push({ at: 'afterClose', status: consumer.status });

            // Then
            assertDeepEqual(
              [
                { at: 'waiting', status: 'starting' },
                { at: 'onStop', status: 'stopping' },
                { at: 'onClose', status: 'closing' },
                { at: 'afterClose', status: 'closed' },
              ],
              observed,
            );
          },
        );

        it.each([
          {
            label: 'deprecated flat retries: 3',
            policy: {
              type: 'retry' as const,
              retries: 3,
              minTimeout: 100,
              maxTimeout: 100,
            },
            expectedAttempts: 3,
          },
          {
            label: 'nested retry.retries: 3',
            policy: {
              type: 'retry' as const,
              retry: { retries: 3, minTimeout: 100, maxTimeout: 100 },
            },
            expectedAttempts: 4,
          },
          {
            label: 'nested retry.retries: 3 overriding flat retries: 10',
            policy: {
              type: 'retry' as const,
              retry: { retries: 3, minTimeout: 100, maxTimeout: 100 },
              retries: 10,
            },
            expectedAttempts: 4,
          },
        ])(
          'tries the configured number of attempts for $label',
          withDeadline,
          async ({ policy, expectedAttempts }) => {
            // Given
            const context = await setupContext();
            const processorId = `p0-${uuid()}`;
            const scheduler = Scheduler.fixed();
            const testLock = createTestLock({
              tryAcquire: () => false,
            });

            await using consumer = context.createConsumer({
              resilience: { retryOptions: NoRetries },
            });
            context.registerReactor(consumer, {
              processorId,
              scheduler,
              lock: { lock: testLock.lock, acquisitionPolicy: policy },
              eachMessage: () => {},
            });

            // When
            const run = consumer.start();
            const rejected = assertRejects(
              run,
              isEmmettErrorNaming(processorId),
            );
            for (let retry = 1; retry < expectedAttempts; retry++) {
              await scheduler.whenPending();
              await scheduler.advanceToNext();
            }
            await rejected;

            // Then
            assertEqual(expectedAttempts, testLock.attempts());
          },
        );

        it(
          'logs warn emmett.processor.lock.acquire.retry per held-lock retry and records cancelled on consumer and processor start spans on stop',
          withDeadline,
          async () => {
            // Given
            const context = await setupContext();
            const processorId = `p0-${uuid()}`;
            const clock = Clock.fixed('2026-12-22T10:00:00.000Z');
            const ownerScheduler = Scheduler.fixed(clock);
            const waitScheduler = Scheduler.fixed(clock);

            await using owner = context.createConsumer({ clock });
            context.registerReactor(owner, {
              processorId,
              processorInstanceId: 'live-owner',
              clock,
              scheduler: ownerScheduler,
              lock: 'default',
              eachMessage: () => {},
            });
            void owner.start();
            await owner.whenStarted();

            await givenObservability((observability) => {
              const consumer = context.createConsumer({
                clock,
                observability,
              });
              onTestFinished(() => consumer.close());
              context.registerReactor(consumer, {
                processorId,
                clock,
                scheduler: waitScheduler,
                lock: 'default',
                eachMessage: () => {},
              });
              return consumer;
            })
              .when(async (consumer) => {
                const run = consumer.start();
                await waitScheduler.whenPending();
                await waitScheduler.advanceToNext();
                await waitScheduler.whenPending();

                await consumer.stop();
                await run;
              })
              .then(({ spans }) => {
                spans
                  .hasSingleSpanNamed(EmmettSpans.consumer.start.operation)
                  .hasAttributes({
                    [EmmettAttributes.consumer.start.result]: 'cancelled',
                  });
                spans
                  .hasSingleSpanNamed(EmmettSpans.processor.start.operation)
                  .hasAttributes({
                    [EmmettAttributes.processor.id]: processorId,
                    [EmmettAttributes.processor.start.result]: 'cancelled',
                  });
                spans
                  .logged(
                    'warn',
                    `${EmmettSpans.processor.lock.acquire.operation}.retry`,
                  )
                  .loggedCount(2, 'warn');
              });
          },
        );

        it.each([
          {
            label: 'the 40-second default lock wait expires',
            acquisitionPolicy: undefined as LockAcquisitionPolicy | undefined,
            knownRetries: undefined as number | undefined,
          },
          {
            label: 'acquisitionPolicy is fail',
            acquisitionPolicy: { type: 'fail' as const },
            knownRetries: 0,
          },
          {
            label: 'retry attempts are exhausted',
            acquisitionPolicy: {
              type: 'retry' as const,
              retry: { retries: 2, minTimeout: 100, maxTimeout: 100 },
            },
            knownRetries: 2,
          },
        ])(
          'throws EmmettError naming the processor and records it on emmett.processor.start when $label',
          withDeadline,
          async ({ acquisitionPolicy, knownRetries }) => {
            // Given
            const context = await setupContext();
            const processorId = `p0-${uuid()}`;
            const clock = Clock.fixed('2026-12-22T10:00:00.000Z');
            const scheduler = Scheduler.fixed(clock);
            const testLock = createTestLock({
              timeoutInMs: 30_000,
              renewIntervalInMs: 10_000,
              tryAcquire: () => false,
            });

            await givenObservability((observability) => {
              const consumer = context.createConsumer({
                clock,
                observability,
                resilience: { retryOptions: NoRetries },
              });
              onTestFinished(() => consumer.close());
              context.registerReactor(consumer, {
                processorId,
                clock,
                scheduler,
                lock: {
                  lock: testLock.lock,
                  ...(acquisitionPolicy !== undefined
                    ? { acquisitionPolicy }
                    : {}),
                },
                eachMessage: () => {},
              });
              return consumer;
            })
              .when(async (consumer) => {
                const run = consumer.start();
                const errorPromise = run.then(
                  () => undefined,
                  (error: unknown) => error,
                );
                if (knownRetries !== undefined) {
                  for (let retry = 0; retry < knownRetries; retry++) {
                    await scheduler.whenPending();
                    await scheduler.advanceToNext();
                  }
                } else {
                  await advanceRetrySteps(scheduler, run);
                }
                return errorPromise;
              })
              .then(({ result, spans }) => {
                assertTrue(isEmmettErrorNaming(processorId)(result));
                spans
                  .hasSingleSpanNamed(EmmettSpans.processor.start.operation)
                  .hasAttributes({
                    [EmmettAttributes.processor.id]: processorId,
                  })
                  .hasError();
              });
          },
        );

        it(
          'retries transient lock errors with warning logs and acquires the lock within the 40-second window',
          withDeadline,
          async () => {
            // Given
            const context = await setupContext();
            const processorId = `p0-${uuid()}`;
            const clock = Clock.fixed('2026-12-22T10:00:00.000Z');
            const scheduler = Scheduler.fixed(clock);
            const testLock = createTestLock({
              timeoutInMs: 30_000,
              renewIntervalInMs: 10_000,
              tryAcquire: (attempt) => {
                if (attempt <= 2)
                  throw new EmmettError({
                    status: EmmettError.Codes.ServiceUnavailable,
                    message: 'db restarting',
                  });
                return true;
              },
            });

            await givenObservability((observability) => {
              const consumer = context.createConsumer({
                clock,
                observability,
                resilience: { retryOptions: NoRetries },
              });
              onTestFinished(() => consumer.close());
              context.registerReactor(consumer, {
                processorId,
                clock,
                scheduler,
                lock: { lock: testLock.lock },
                eachMessage: () => {},
              });
              return consumer;
            })
              .when(async (consumer) => {
                void consumer.start();
                await scheduler.whenPending();
                await scheduler.advanceToNext();
                await scheduler.whenPending();
                await scheduler.advanceToNext();
                await consumer.whenStarted();
                return {
                  isHeld: testLock.isHeld(),
                  attempts: testLock.attempts(),
                };
              })
              .then(({ result, spans }) => {
                assertTrue(result.isHeld);
                assertEqual(3, result.attempts);
                spans
                  .logged(
                    'warn',
                    `${EmmettSpans.processor.lock.acquire.operation}.retry`,
                  )
                  .loggedCount(2, 'warn');
              });
          },
        );

        it(
          'ends the lock wait immediately on a non-transient error with a mapped EmmettError',
          withDeadline,
          async () => {
            // Given
            const context = await setupContext();
            const processorId = `p0-${uuid()}`;
            const clock = Clock.fixed('2026-12-22T10:00:00.000Z');
            const scheduler = Scheduler.fixed(clock);
            const testLock = createTestLock({
              timeoutInMs: 30_000,
              renewIntervalInMs: 10_000,
              tryAcquire: () => {
                throw new Error('permission denied');
              },
            });

            await using consumer = context.createConsumer({
              clock,
              resilience: { retryOptions: NoRetries },
            });
            context.registerReactor(consumer, {
              processorId,
              clock,
              scheduler,
              lock: { lock: testLock.lock },
              eachMessage: () => {},
            });

            // When / Then
            await assertRejects(
              consumer.start(),
              (error) =>
                error instanceof EmmettError &&
                error.message.includes('permission denied'),
            );
            assertEqual(1, testLock.attempts());
          },
        );

        it(
          'ends the wait after 40 seconds with a transient ServiceUnavailable EmmettError when Dumbo ConnectionError persists',
          withDeadline,
          async () => {
            // Given
            const context = await setupContext();
            const processorId = `p0-${uuid()}`;
            const clock = Clock.fixed('2026-12-22T10:00:00.000Z');
            const startAt = clock.now();
            const scheduler = Scheduler.fixed(clock);
            const testLock = createTestLock({
              timeoutInMs: 30_000,
              renewIntervalInMs: 10_000,
              tryAcquire: () => {
                throw new ConnectionError('connection refused');
              },
            });

            await using consumer = context.createConsumer({
              clock,
              resilience: { retryOptions: NoRetries },
            });
            context.registerReactor(consumer, {
              processorId,
              clock,
              scheduler,
              lock: { lock: testLock.lock },
              eachMessage: () => {},
            });

            // When
            const run = consumer.start();
            const failure = run.then(
              () => undefined,
              (error: unknown) => error,
            );
            await advanceRetrySteps(scheduler, run);
            const error = await failure;

            // Then
            assertTrue(clock.now() - startAt >= 40_000);
            assertTrue(error instanceof EmmettError);
            assertEqual(503, (error as EmmettError).status);
            assertTrue(isTransientError(error));
          },
        );

        it(
          'still retries a held lock when shouldRetryError returns false',
          withDeadline,
          async () => {
            // Given
            const context = await setupContext();
            const processorId = `p0-${uuid()}`;
            const scheduler = Scheduler.fixed();
            const testLock = createTestLock({
              tryAcquire: (attempt) => attempt >= 3,
            });

            await using consumer = context.createConsumer({
              resilience: { retryOptions: NoRetries },
            });
            context.registerReactor(consumer, {
              processorId,
              scheduler,
              lock: {
                lock: testLock.lock,
                acquisitionPolicy: {
                  type: 'retry',
                  retry: {
                    retries: 5,
                    minTimeout: 100,
                    maxTimeout: 100,
                    shouldRetryError: () => false,
                  },
                },
              },
              eachMessage: () => {},
            });

            // When
            void consumer.start();
            await scheduler.whenPending();
            await scheduler.advanceToNext();
            await scheduler.whenPending();
            await scheduler.advanceToNext();
            await consumer.whenStarted();

            // Then
            assertEqual(3, testLock.attempts());
            assertTrue(testLock.isHeld());
          },
        );

        it(
          'keeps a waiting sibling starting when another processor fails its lock with a non-transient error',
          withDeadline,
          async () => {
            // Given
            const context = await setupContext();
            const p0Id = `p0-${uuid()}`;
            const p1Id = `p1-${uuid()}`;
            const clock = Clock.fixed('2026-12-22T10:00:00.000Z');
            const scheduler = Scheduler.fixed(clock);
            const p1Failed = asyncAwaiter<void>();
            const p0Handled = asyncAwaiter<void>();
            let p0Free = false;

            const p0Lock = createTestLock({
              timeoutInMs: 30_000,
              renewIntervalInMs: 10_000,
              tryAcquire: () => p0Free,
            });
            const p1Lock = createTestLock({
              timeoutInMs: 30_000,
              renewIntervalInMs: 10_000,
              tryAcquire: () => {
                p1Failed.resolve();
                throw new Error('fatal lock error');
              },
            });

            await using consumer = context.createConsumer({
              clock,
              resilience: { retryOptions: NoRetries },
            });

            const p0 = context.registerReactor(consumer, {
              processorId: p0Id,
              clock,
              scheduler,
              lock: { lock: p0Lock.lock },
              eachMessage: (message) => {
                if (message.metadata.streamName !== context.streamName) return;
                p0Handled.resolve();
              },
            });
            const p1 = context.registerReactor(consumer, {
              processorId: p1Id,
              clock,
              scheduler,
              lock: { lock: p1Lock.lock },
              eachMessage: () => {},
            });

            // When
            void consumer.start();
            await p1Failed.wait;
            await scheduler.whenPending();
            p0Free = true;
            await scheduler.advanceToNext();
            await consumer.whenStarted();

            await context.appendEvents([lifecycleEvent('e1')]);
            await p0Handled.wait;

            // Then
            assertTrue(p0.isActive);
            assertFalse(p1.isActive);
            assertEqual('running', consumer.status);
          },
        );

        it(
          'rejects start and runs hooks.onStop once during stopping when every processor fails to start',
          withDeadline,
          async () => {
            // Given
            const context = await setupContext();
            const onStopObserved: Array<{
              status: ConsumerStatus;
              isRunning: boolean;
            }> = [];
            const failLockA = createTestLock({
              tryAcquire: () => {
                throw new Error('p0 lock failed');
              },
            });
            const failLockB = createTestLock({
              tryAcquire: () => {
                throw new Error('p1 lock failed');
              },
            });

            await using consumer = context.createConsumer({
              resilience: { retryOptions: NoRetries },
              hooks: {
                onStop: () => {
                  onStopObserved.push({
                    status: consumer.status,
                    isRunning: consumer.isRunning,
                  });
                  return Promise.resolve();
                },
              },
            });

            context.registerReactor(consumer, {
              processorId: `p0-${uuid()}`,
              lock: { lock: failLockA.lock },
              eachMessage: () => {},
            });
            context.registerReactor(consumer, {
              processorId: `p1-${uuid()}`,
              lock: { lock: failLockB.lock },
              eachMessage: () => {},
            });

            // When
            const error = await assertThrowsAsync(() => consumer.start());

            // Then
            assertTrue(error instanceof AggregateError);
            assertEqual(2, (error as AggregateError).errors.length);
            assertDeepEqual(
              [{ status: 'stopping', isRunning: true }],
              onStopObserved,
            );
            assertEqual('stopped', consumer.status);
          },
        );

        it(
          'keeps a started processor running with its lock when a sibling fails with fail acquisition policy',
          withDeadline,
          async () => {
            // Given
            const context = await setupContext();
            const p0Id = `p0-${uuid()}`;
            const p1Id = `p1-${uuid()}`;
            const p0Handled: string[] = [];
            const handled = asyncAwaiter<void>();
            let p0StartCount = 0;

            await using ownerOfP1 = context.createConsumer();
            context.registerReactor(ownerOfP1, {
              processorId: p1Id,
              processorInstanceId: 'owner-p1',
              lock: 'default',
              eachMessage: () => {},
            });
            void ownerOfP1.start();
            await ownerOfP1.whenStarted();

            await givenObservability((observability) => {
              const consumer = context.createConsumer({ observability });
              onTestFinished(() => consumer.close());
              const p0 = context.registerReactor(consumer, {
                processorId: p0Id,
                lock: 'default',
                hooks: {
                  onStart: () => {
                    p0StartCount++;
                    return Promise.resolve();
                  },
                },
                eachMessage: (message) => {
                  if (message.metadata.streamName !== context.streamName)
                    return;
                  p0Handled.push(message.data.id);
                  handled.resolve();
                },
              });
              const p1 = context.registerReactor(consumer, {
                processorId: p1Id,
                lock: { acquisitionPolicy: { type: 'fail' } },
                eachMessage: () => {},
              });
              return { consumer, p0, p1 };
            })
              .when(async ({ consumer, p0, p1 }) => {
                void consumer.start();
                await consumer.whenStarted();
                await context.appendEvents([lifecycleEvent('e1')]);
                await handled.wait;
                const p0Row = await context.locks!.readProcessorLockRow(p0Id);
                return {
                  p0Active: p0.isActive,
                  p1Active: p1.isActive,
                  p0InstanceId: p0.instanceId,
                  p0Row,
                };
              })
              .then(({ result, spans }) => {
                assertTrue(result.p0Active);
                assertFalse(result.p1Active);
                assertEqual(1, p0StartCount);
                assertDeepEqual(['e1'], p0Handled);
                assertEqual('running', result.p0Row?.status);
                assertEqual(
                  result.p0InstanceId,
                  result.p0Row?.processorInstanceId,
                );
                spans.hasSingleSpanNamed(
                  EmmettSpans.processor.start.operation,
                  {
                    attributes: { [EmmettAttributes.processor.id]: p0Id },
                  },
                );
                spans.hasSingleSpanNamed(
                  EmmettSpans.processor.lock.acquire.operation,
                  {
                    attributes: { [EmmettAttributes.processor.id]: p0Id },
                  },
                );
                spans.hasSingleSpanNamed(EmmettSpans.processor.stop.operation, {
                  attributes: { [EmmettAttributes.processor.id]: p1Id },
                });
                spans
                  .haveSpansNamed(EmmettSpans.processor.lock.release.operation)
                  .hasCount(0);
              });
          },
        );

        it.each([
          {
            label: 'default lock policy',
            acquisitionPolicy: undefined as LockAcquisitionPolicy | undefined,
          },
          {
            label: 'explicit retry policy with 99 retries',
            acquisitionPolicy: {
              type: 'retry' as const,
              retry: { retries: 99, minTimeout: 1_000, maxTimeout: 1_000 },
            },
          },
        ])(
          'ends a processor lock wait immediately when processor.stop is called during start ($label)',
          withDeadline,
          async ({ acquisitionPolicy }) => {
            // Given
            const context = await setupContext();
            const processorId = `p0-${uuid()}`;
            const clock = Clock.fixed('2026-12-22T10:00:00.000Z');
            const ownerScheduler = Scheduler.fixed(clock);
            const waitScheduler = Scheduler.fixed(clock);

            await using owner = context.createConsumer({ clock });
            context.registerReactor(owner, {
              processorId,
              processorInstanceId: 'live-owner',
              clock,
              scheduler: ownerScheduler,
              lock: 'default',
              eachMessage: () => {},
            });
            void owner.start();
            await owner.whenStarted();

            await using consumer = context.createConsumer({ clock });
            const processor = context.registerReactor(consumer, {
              processorId,
              clock,
              scheduler: waitScheduler,
              lock:
                acquisitionPolicy !== undefined
                  ? { acquisitionPolicy }
                  : 'default',
              eachMessage: () => {},
            });
            await consumer.init();

            // When
            const settled: string[] = [];
            const startPromise = context
              .withProcessorContext((ctx) => processor.start(ctx))
              .then((result) => {
                settled.push('start');
                return result;
              });
            await waitScheduler.whenPending();
            const stopPromise = context
              .withProcessorContext((ctx) => processor.stop(ctx))
              .then(() => {
                settled.push('stop');
              });

            const [startResult] = await Promise.all([
              startPromise,
              stopPromise,
            ]);

            // Then
            assertEqual(undefined, startResult);
            assertDeepEqual(['start', 'stop'], settled);
            assertFalse(processor.isActive);
            const row = await context.locks!.readProcessorLockRow(processorId);
            assertEqual('live-owner', row?.processorInstanceId);
          },
        );

        it(
          'calls hooks.onStop once during stopping when the only processor loses its lock on renewal',
          withDeadline,
          async () => {
            // Given
            const context = await setupContext();
            const processorId = `p0-${uuid()}`;
            const clock = Clock.fixed('2026-12-22T10:00:00.000Z');
            const scheduler = Scheduler.fixed(clock);
            const onStopObserved: Array<{
              status: ConsumerStatus;
              isRunning: boolean;
            }> = [];
            const testLock = createTestLock({
              processorInstanceId: 'worker-a',
              timeoutInMs: 30_000,
              renewIntervalInMs: 10_000,
              renew: () => false,
            });

            await using consumer = context.createConsumer({
              clock,
              hooks: {
                onStop: () => {
                  onStopObserved.push({
                    status: consumer.status,
                    isRunning: consumer.isRunning,
                  });
                  return Promise.resolve();
                },
              },
            });
            context.registerReactor(consumer, {
              processorId,
              clock,
              scheduler,
              lock: { lock: testLock.lock },
              eachMessage: () => {},
            });

            const run = consumer.start();
            await consumer.whenStarted();

            // When
            await scheduler.whenPending();
            await scheduler.advanceBy(10_000);
            await run;

            // Then
            assertDeepEqual(
              [{ status: 'stopping', isRunning: true }],
              onStopObserved,
            );
            assertEqual('stopped', consumer.status);
          },
        );

        it(
          'starts a waiting start after an in-flight stop whose lock release failed',
          withDeadline,
          async () => {
            // Given
            const context = await setupContext();
            const processorId = `p0-${uuid()}`;
            const releaseError = new Error('first release failed');
            const batchEntered = asyncAwaiter<void>();
            const releaseBatch = asyncAwaiter<void>();
            const secondHandled = asyncAwaiter<void>();
            const handled: string[] = [];

            const testLock = createTestLock({
              processorInstanceId: 'worker-1',
              release: (attempt) =>
                attempt === 1
                  ? Promise.reject(releaseError)
                  : Promise.resolve(),
            });

            await using consumer = context.createConsumer();
            context.registerReactor(consumer, {
              processorId,
              lock: { lock: testLock.lock },
              eachMessage: async (message) => {
                if (message.metadata.streamName !== context.streamName) return;
                handled.push(message.data.id);
                if (message.data.id === 'e1') {
                  batchEntered.resolve();
                  await releaseBatch.wait;
                }
                if (message.data.id === 'e2') {
                  secondHandled.resolve();
                }
              },
            });

            const firstRun = consumer.start();
            await consumer.whenStarted();
            await context.appendEvents([lifecycleEvent('e1')]);
            await batchEntered.wait;

            // When
            const stopping = consumer.stop();
            const secondRun = consumer.start();

            releaseBatch.resolve();
            await assertRejects(stopping, (error) => error === releaseError);
            await firstRun.catch((error: unknown) => {
              if (error !== releaseError) throw error;
            });
            await consumer.whenStarted();

            // Then
            assertEqual('running', consumer.status);
            await context.appendEvents([lifecycleEvent('e2')]);
            await secondHandled.wait;
            assertDeepEqual(['e1', 'e2'], handled);

            await consumer.stop();
            await secondRun;
          },
        );
      });
    }
  });
}
