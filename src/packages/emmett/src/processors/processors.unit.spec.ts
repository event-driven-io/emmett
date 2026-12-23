import { ObservabilitySpec } from '@event-driven-io/almanac';
import { v7 as uuid } from 'uuid';
import { beforeEach, describe, expectTypeOf, it } from 'vitest';
import { EmmettError, isTransientError, TransientError } from '../errors';
import { CommandHandler } from '../commandHandling';
import {
  ExpectedVersionConflictError,
  getInMemoryEventStore,
} from '../eventStore';
import {
  EmmettAttributes,
  EmmettSpans,
  EmmettTelemetryNaming,
} from '../observability';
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
  type AnyMessageHandlerContext,
  type Event,
  type HandlerContextRoot,
  type MessageHandlerContext,
  type PartialHandlerContext,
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
import { inMemoryCheckpointer } from './inMemoryProcessors';
import {
  defaultProcessingMessageProcessingScope,
  MessageProcessor,
  projector,
  reactor,
  type MessageProcessingScope,
} from './processors';

type TestEvent = Event<'test', { counter: number }>;

const givenObservability = ObservabilitySpec.for({
  naming: {
    ...EmmettTelemetryNaming,
    externalNames: ['almanac.scope.main'],
  },
});

type Metadata = ReadEventMetadata & {
  globalPosition: ProcessorCheckpoint;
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
    globalPosition: bigIntProcessorCheckpoint(BigInt(counter)),
    streamPosition: BigInt(counter),
  },
});

const database = ({ rollsBackErrors }: { rollsBackErrors: boolean }) => {
  let committed: ProcessorCheckpoint | null = null;
  let written: ProcessorCheckpoint | null = null;

  const checkpointer: Checkpointer<TestEvent, Metadata> = {
    read: () => Promise.resolve({ lastCheckpoint: committed }),
    store: (options) => {
      written = options.message.metadata.globalPosition;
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

    void it('restarts cleanly after stop without running onClose until close', async () => {
      // Given
      let closeHookCalls = 0;
      let startHookCalls = 0;
      const processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        hooks: {
          onStart: () => {
            startHookCalls++;
            return Promise.resolve();
          },
          onClose: () => {
            closeHookCalls++;
            return Promise.resolve();
          },
        },
      });

      await processor.start();
      await processor.stop();
      assertEqual(false, processor.isActive);
      assertEqual(0, closeHookCalls);

      // When
      await processor.start();

      // Then
      assertEqual(true, processor.isActive);
      assertEqual(2, startHookCalls);
      assertEqual(0, closeHookCalls);

      await processor.close();
      assertEqual(false, processor.isActive);
      assertEqual(1, closeHookCalls);
    });

    void it('rejects start with EmmettError after close', async () => {
      // Given
      const processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
      });

      await processor.start();
      await processor.close();

      // When / Then
      await assertRejects(
        processor.start(),
        (error: unknown) => error instanceof EmmettError,
      );
    });

    void it('rejects start with EmmettError while close is in progress', async () => {
      // Given
      const onCloseStarted = asyncAwaiter<void>();
      const finishOnClose = asyncAwaiter<void>();
      const processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        hooks: {
          onClose: async () => {
            onCloseStarted.resolve();
            await finishOnClose.wait;
          },
        },
      });

      await processor.start();

      // When
      const closing = processor.close();
      await onCloseStarted.wait;

      // Then
      await assertRejects(
        processor.start(),
        (error: unknown) => error instanceof EmmettError,
      );

      finishOnClose.resolve();
      await closing;
    });

    void it('shares one promise across concurrent stop calls', async () => {
      // Given
      const releaseStarted = asyncAwaiter<void>();
      const finishRelease = asyncAwaiter<void>();
      let releaseCalls = 0;
      const processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        lock: {
          lock: {
            tryAcquire: () => Promise.resolve(true),
            release: async () => {
              releaseCalls++;
              releaseStarted.resolve();
              await finishRelease.wait;
            },
          },
        },
      });

      await processor.start();

      // When
      const firstStop = processor.stop();
      await releaseStarted.wait;
      const secondStop = processor.stop();

      assertEqual(firstStop, secondStop);

      finishRelease.resolve();
      await Promise.all([firstStop, secondStop]);

      // Then
      assertEqual(1, releaseCalls);
      assertEqual(false, processor.isActive);
    });

    void it.each([
      'never started',
      'already stopped',
      'already closed',
    ] as const)(
      'resolves stop at once on a %s processor',
      async (initialState) => {
        const processor = reactor({
          processorId: uuid(),
          eachMessage: () => Promise.resolve(),
        });

        if (initialState === 'already stopped') {
          await processor.start();
          await processor.stop();
        } else if (initialState === 'already closed') {
          await processor.start();
          await processor.close();
        }

        await processor.stop();

        assertEqual(false, processor.isActive);
      },
    );

    void it('shares one promise across concurrent start calls while start is in progress', async () => {
      const onStartEntered = asyncAwaiter<void>();
      const finishOnStart = asyncAwaiter<void>();
      let acquireCalls = 0;
      let onStartCalls = 0;
      await using processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        lock: {
          lock: {
            tryAcquire: () => {
              acquireCalls++;
              return Promise.resolve(true);
            },
            release: () => Promise.resolve(),
          },
        },
        hooks: {
          onStart: async () => {
            onStartCalls++;
            onStartEntered.resolve();
            await finishOnStart.wait;
          },
        },
      });

      const firstStart = processor.start();
      await onStartEntered.wait;
      const secondStart = processor.start();

      assertEqual(firstStart, secondStart);

      finishOnStart.resolve();
      await Promise.all([firstStart, secondStart]);

      assertEqual(true, processor.isActive);
      assertEqual(1, acquireCalls);
      assertEqual(1, onStartCalls);
    });

    void it('waits for an in-progress stop to finish before starting again', async () => {
      const releaseEntered = asyncAwaiter<void>();
      const finishRelease = asyncAwaiter<void>();
      const order: string[] = [];
      let releaseCount = 0;
      await using processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        lock: {
          lock: {
            tryAcquire: () => {
              order.push('acquire');
              return Promise.resolve(true);
            },
            release: async () => {
              releaseCount++;
              order.push('release-start');
              if (releaseCount === 1) {
                releaseEntered.resolve();
                await finishRelease.wait;
              }
              order.push('release-end');
            },
          },
        },
      });

      await processor.start();

      const stopping = processor.stop();
      await releaseEntered.wait;
      const restarting = processor.start();

      finishRelease.resolve();
      await stopping;
      await restarting;

      assertEqual(true, processor.isActive);
      assertDeepEqual(
        ['acquire', 'release-start', 'release-end', 'acquire'],
        order,
      );
    });

    void it('shares one promise across concurrent starts queued behind an in-progress stop', async () => {
      const releaseEntered = asyncAwaiter<void>();
      const finishRelease = asyncAwaiter<void>();
      let acquireCalls = 0;
      await using processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        lock: {
          lock: {
            tryAcquire: () => {
              acquireCalls++;
              return Promise.resolve(true);
            },
            release: async () => {
              if (acquireCalls === 1) {
                releaseEntered.resolve();
                await finishRelease.wait;
              }
            },
          },
        },
      });

      await processor.start();

      const stopping = processor.stop();
      await releaseEntered.wait;
      const firstRestart = processor.start();
      const secondRestart = processor.start();

      assertEqual(firstRestart, secondRestart);

      finishRelease.resolve();
      await stopping;
      await Promise.all([firstRestart, secondRestart]);

      assertEqual(true, processor.isActive);
      assertEqual(2, acquireCalls);
    });

    void it('waits for close stop phase when stop is called while close is releasing the lock', async () => {
      const releaseEntered = asyncAwaiter<void>();
      const finishRelease = asyncAwaiter<void>();
      let releaseCalls = 0;
      const processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        lock: {
          lock: {
            tryAcquire: () => Promise.resolve(true),
            release: async () => {
              releaseCalls++;
              releaseEntered.resolve();
              await finishRelease.wait;
            },
          },
        },
      });

      await processor.start();

      const closing = processor.close();
      await releaseEntered.wait;
      let stopResolved = false;
      const stopping = processor.stop().then(() => {
        stopResolved = true;
      });
      await Promise.resolve();
      assertEqual(false, stopResolved);

      finishRelease.resolve();
      await Promise.all([closing, stopping]);

      assertEqual(true, stopResolved);
      assertEqual(1, releaseCalls);
    });

    void it('rejects a start waiting for an in-progress stop when close is called during that stop', async () => {
      const releaseEntered = asyncAwaiter<void>();
      const finishRelease = asyncAwaiter<void>();
      const processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        lock: {
          lock: {
            tryAcquire: () => Promise.resolve(true),
            release: async () => {
              releaseEntered.resolve();
              await finishRelease.wait;
            },
          },
        },
      });

      await processor.start();

      const stopping = processor.stop();
      await releaseEntered.wait;
      const restarting = processor.start();
      const closing = processor.close();

      finishRelease.resolve();

      await stopping;
      await closing;
      assertEqual(undefined, await restarting);
    });

    void it('aborts a start queued behind an in-progress stop when another stop is called before the first stop finishes', async () => {
      const releaseEntered = asyncAwaiter<void>();
      const finishRelease = asyncAwaiter<void>();
      let acquireCalls = 0;
      let lockHeld = false;
      const processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        lock: {
          lock: {
            tryAcquire: () => {
              acquireCalls++;
              lockHeld = true;
              return Promise.resolve(true);
            },
            release: async () => {
              releaseEntered.resolve();
              await finishRelease.wait;
              lockHeld = false;
            },
          },
        },
      });

      await processor.start();

      const firstStop = processor.stop();
      await releaseEntered.wait;
      const restarting = processor.start();
      const secondStop = processor.stop();

      finishRelease.resolve();

      await Promise.all([firstStop, secondStop]);
      assertEqual(undefined, await restarting);
      assertEqual(false, processor.isActive);
      assertEqual(false, lockHeld);
      assertEqual(1, acquireCalls);
    });

    void it.each(['stop', 'close'] as const)(
      'aborts a start queued behind stop when %s is called right after the first stop resolves',
      async (followUp) => {
        const releaseEntered = asyncAwaiter<void>();
        const finishRelease = asyncAwaiter<void>();
        let lockHeld = false;
        let releaseCount = 0;
        const processor = reactor({
          processorId: uuid(),
          eachMessage: () => Promise.resolve(),
          lock: {
            lock: {
              tryAcquire: () => {
                lockHeld = true;
                return Promise.resolve(true);
              },
              release: async () => {
                releaseCount++;
                if (releaseCount === 1) {
                  releaseEntered.resolve();
                  await finishRelease.wait;
                }
                lockHeld = false;
              },
            },
          },
        });

        await processor.start();

        const firstStop = processor.stop();
        await releaseEntered.wait;
        const restarting = processor.start();

        finishRelease.resolve();
        await firstStop;

        if (followUp === 'stop') await processor.stop();
        else await processor.close();

        assertEqual(undefined, await restarting);
        assertEqual(false, processor.isActive);
        assertEqual(false, lockHeld);
      },
    );

    void it('aborts an in-progress start waiting on lock retry when stop is called without advancing time', async () => {
      const scheduler = Scheduler.fixed();
      let acquireCalls = 0;
      const processor = reactor({
        processorId: uuid(),
        scheduler,
        eachMessage: () => Promise.resolve(),
        lock: {
          lock: {
            tryAcquire: () => {
              acquireCalls++;
              return Promise.resolve(false);
            },
            release: () => Promise.resolve(),
          },
          acquisitionPolicy: { type: 'retry', retries: 5, minTimeout: 5_000 },
        },
      });

      const starting = processor.start();
      await scheduler.whenPending();
      assertEqual(1, scheduler.countPending());

      await processor.stop();

      assertEqual(undefined, await starting);
      assertEqual(0, scheduler.countPending());
      assertEqual(1, acquireCalls);
      assertEqual(false, processor.isActive);
    });

    void it('aborts an in-progress start on stop and releases the lock once start settles', async () => {
      const onStartEntered = asyncAwaiter<void>();
      const finishOnStart = asyncAwaiter<void>();
      let lockHeld = false;
      let releaseCalls = 0;
      const processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        lock: {
          lock: {
            tryAcquire: () => {
              lockHeld = true;
              return Promise.resolve(true);
            },
            release: () => {
              releaseCalls++;
              lockHeld = false;
              return Promise.resolve();
            },
          },
        },
        hooks: {
          onStart: async () => {
            onStartEntered.resolve();
            await finishOnStart.wait;
          },
        },
      });

      const starting = processor.start();
      await onStartEntered.wait;

      let stopResolved = false;
      const stopping = processor.stop().then(() => {
        stopResolved = true;
      });
      await Promise.resolve();
      assertEqual(false, stopResolved);

      finishOnStart.resolve();

      assertEqual(undefined, await starting);
      await stopping;
      assertEqual(false, processor.isActive);
      assertEqual(false, lockHeld);
      assertEqual(1, releaseCalls);
    });

    void it('runs onInit once across repeated init calls and subsequent start', async () => {
      let initCalls = 0;
      let startCalls = 0;
      await using processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        hooks: {
          onInit: () => {
            initCalls++;
            return Promise.resolve();
          },
          onStart: () => {
            startCalls++;
            return Promise.resolve();
          },
        },
      });

      await processor.init();
      await processor.init();
      await processor.start();
      await processor.init();

      assertEqual(1, initCalls);
      assertEqual(1, startCalls);
      assertEqual(true, processor.isActive);
    });

    void it('shares one promise across concurrent init calls and runs onInit once', async () => {
      const initEntered = asyncAwaiter<void>();
      const finishInit = asyncAwaiter<void>();
      let initCalls = 0;
      await using processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        hooks: {
          onInit: async () => {
            initCalls++;
            initEntered.resolve();
            await finishInit.wait;
          },
        },
      });

      const firstInit = processor.init();
      await initEntered.wait;
      const secondInit = processor.init();

      assertEqual(firstInit, secondInit);

      finishInit.resolve();
      await Promise.all([firstInit, secondInit]);

      assertEqual(1, initCalls);
    });

    void it('queues start behind an in-progress init without running onInit again', async () => {
      const initEntered = asyncAwaiter<void>();
      const finishInit = asyncAwaiter<void>();
      const order: string[] = [];
      await using processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        hooks: {
          onInit: async () => {
            order.push('init-start');
            initEntered.resolve();
            await finishInit.wait;
            order.push('init-end');
          },
          onStart: () => {
            order.push('start');
            return Promise.resolve();
          },
        },
      });

      const initializing = processor.init();
      await initEntered.wait;
      const starting = processor.start();

      finishInit.resolve();
      await Promise.all([initializing, starting]);

      assertEqual(true, processor.isActive);
      assertDeepEqual(['init-start', 'init-end', 'start'], order);
    });

    void it('does not acquire lock or run onStart when onInit fails during start and retries onInit next time', async () => {
      const initError = new EmmettError('init failed');
      let initCalls = 0;
      let acquireCalls = 0;
      let releaseCalls = 0;
      let startCalls = 0;
      await using processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        lock: {
          lock: {
            tryAcquire: () => {
              acquireCalls++;
              return Promise.resolve(true);
            },
            release: () => {
              releaseCalls++;
              return Promise.resolve();
            },
          },
        },
        hooks: {
          onInit: () => {
            initCalls++;
            return initCalls === 1
              ? Promise.reject(initError)
              : Promise.resolve();
          },
          onStart: () => {
            startCalls++;
            return Promise.resolve();
          },
        },
      });

      await assertRejects(
        processor.start(),
        (error: unknown) => error === initError,
      );

      assertEqual(1, initCalls);
      assertEqual(0, acquireCalls);
      assertEqual(0, releaseCalls);
      assertEqual(0, startCalls);
      assertEqual(false, processor.isActive);

      await processor.start();

      assertEqual(2, initCalls);
      assertEqual(1, acquireCalls);
      assertEqual(1, startCalls);
      assertEqual(true, processor.isActive);
    });

    void it('does not re-run onInit when a later start retries after onStart failed', async () => {
      const startError = new EmmettError('start failed');
      let initCalls = 0;
      let startCalls = 0;
      await using processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        hooks: {
          onInit: () => {
            initCalls++;
            return Promise.resolve();
          },
          onStart: () => {
            startCalls++;
            return startCalls === 1
              ? Promise.reject(startError)
              : Promise.resolve();
          },
        },
      });

      await assertRejects(
        processor.start(),
        (error: unknown) => error === startError,
      );
      await processor.start();

      assertEqual(1, initCalls);
      assertEqual(2, startCalls);
      assertEqual(true, processor.isActive);
    });

    void it('waits for an in-progress init to finish before stop resolves without re-running onInit on next start', async () => {
      const initEntered = asyncAwaiter<void>();
      const finishInit = asyncAwaiter<void>();
      let initCalls = 0;
      let startCalls = 0;
      await using processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        hooks: {
          onInit: async () => {
            initCalls++;
            initEntered.resolve();
            await finishInit.wait;
          },
          onStart: () => {
            startCalls++;
            return Promise.resolve();
          },
        },
      });

      const initializing = processor.init();
      await initEntered.wait;

      let stopResolved = false;
      const stopping = processor.stop().then(() => {
        stopResolved = true;
      });
      await Promise.resolve();
      assertEqual(false, stopResolved);

      finishInit.resolve();
      await Promise.all([initializing, stopping]);

      assertEqual(true, stopResolved);
      assertEqual(false, processor.isActive);

      await processor.start();

      assertEqual(1, initCalls);
      assertEqual(1, startCalls);
      assertEqual(true, processor.isActive);
    });

    void it('waits for an in-progress init to finish before closing, runs onClose, and rejects subsequent init with EmmettError', async () => {
      const initEntered = asyncAwaiter<void>();
      const finishInit = asyncAwaiter<void>();
      const order: string[] = [];
      const processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        hooks: {
          onInit: async () => {
            order.push('init-start');
            initEntered.resolve();
            await finishInit.wait;
            order.push('init-end');
          },
          onClose: () => {
            order.push('close');
            return Promise.resolve();
          },
        },
      });

      const initializing = processor.init();
      await initEntered.wait;

      const closing = processor.close();
      finishInit.resolve();
      await Promise.all([initializing, closing]);

      assertDeepEqual(['init-start', 'init-end', 'close'], order);
      await assertRejects(
        processor.init(),
        (error: unknown) => error instanceof EmmettError,
      );
    });

    void it('aborts start and releases the lock without reading checkpoints when the caller signal aborts during onStart', async () => {
      const onStartEntered = asyncAwaiter<void>();
      const finishOnStart = asyncAwaiter<void>();
      let lockHeld = false;
      let releaseCalls = 0;
      let checkpointReads = 0;
      await using processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        checkpoints: {
          ...inMemoryCheckpointer(),
          read: () => {
            checkpointReads++;
            return Promise.resolve({
              lastCheckpoint: bigIntProcessorCheckpoint(5n),
            });
          },
        },
        lock: {
          lock: {
            tryAcquire: () => {
              lockHeld = true;
              return Promise.resolve(true);
            },
            release: () => {
              releaseCalls++;
              lockHeld = false;
              return Promise.resolve();
            },
          },
        },
        hooks: {
          onStart: async () => {
            onStartEntered.resolve();
            await finishOnStart.wait;
          },
        },
      });

      const controller = new AbortController();
      const starting = processor.start({ signal: controller.signal });
      await onStartEntered.wait;

      controller.abort(new EmmettError('caller aborted start'));
      finishOnStart.resolve();

      assertEqual(undefined, await starting);
      assertEqual(false, processor.isActive);
      assertEqual(false, lockHeld);
      assertEqual(1, releaseCalls);
      assertEqual(0, checkpointReads);
      assertEqual(null, processor.lastHandledCheckpoint);
    });

    void it('propagates a non-abort error from onStart even when the caller signal also aborted', async () => {
      const onStartEntered = asyncAwaiter<void>();
      const finishOnStart = asyncAwaiter<void>();
      const hookFailure = new Error('onStart failed');
      await using processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        hooks: {
          onStart: async () => {
            onStartEntered.resolve();
            await finishOnStart.wait;
            throw hookFailure;
          },
        },
      });

      const controller = new AbortController();
      const starting = processor.start({ signal: controller.signal });
      await onStartEntered.wait;

      controller.abort(new EmmettError('caller aborted start'));
      finishOnStart.resolve();

      await assertRejects(starting, (error: unknown) => error === hookFailure);
      assertEqual(false, processor.isActive);
    });

    void it('still rejects start after close even when caller signal is already aborted', async () => {
      const processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
      });
      await processor.close();

      const controller = new AbortController();
      controller.abort();

      await assertRejects(
        processor.start({ signal: controller.signal }),
        (error: unknown) => error instanceof EmmettError,
      );
    });

    void it('registers no shutdown signal listeners on start', async () => {
      const sigtermBefore = process.listenerCount('SIGTERM');
      const sigintBefore = process.listenerCount('SIGINT');
      await using processor = reactor({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
      });

      await processor.start();

      assertEqual(sigtermBefore, process.listenerCount('SIGTERM'));
      assertEqual(sigintBefore, process.listenerCount('SIGINT'));
    });

    void it('should set isActive to false when close is called', async () => {
      const processorId = uuid();
      const processor = reactor({
        processorId,
        eachMessage: () => Promise.resolve(),
      });

      await processor.start();
      assertEqual(true, processor.isActive);

      await processor.close();

      assertEqual(false, processor.isActive);
    });

    void it('should be idempotent - calling close multiple times is safe', async () => {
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

      await processor.close();
      await processor.close();
      await processor.close();

      assertEqual(1, closeCount);
    });

    void it('should work even without onClose hook', async () => {
      const processorId = uuid();
      const processor = reactor({
        processorId,
        eachMessage: () => Promise.resolve(),
      });

      await processor.start();

      await processor.close();
      assertEqual(false, processor.isActive);
    });

    void it('passes context.signal to eachMessage and finishes all remaining messages in the batch storing its checkpoint when aborted', async () => {
      const controller = new AbortController();
      const handlerEntered = asyncAwaiter<void>();
      const finishHandler = asyncAwaiter<void>();
      const checkpointer = inMemoryCheckpointer<TestEvent, Metadata>();
      const processorId = uuid();
      const handledCounters: number[] = [];
      const observedAborted: boolean[] = [];

      await using processor = reactor<TestEvent, Metadata>({
        processorId,
        checkpoints: checkpointer,
        eachMessage: async (msg, context) => {
          handledCounters.push(msg.data.counter);
          observedAborted.push(context.signal?.aborted ?? false);
          if (msg.data.counter === 1) {
            handlerEntered.resolve();
            await finishHandler.wait;
            observedAborted.push(context.signal?.aborted ?? false);
          }
        },
      });

      await processor.start({});

      const handling = processor.handle([message(1), message(2), message(3)], {
        signal: controller.signal,
      });
      await handlerEntered.wait;
      controller.abort();
      finishHandler.resolve();
      const result = await handling;

      assertEqual(undefined, result);
      assertDeepEqual([1, 2, 3], handledCounters);
      assertDeepEqual([false, true, true, true], observedAborted);
      const stored = await checkpointer.read({ processorId }, {});
      assertEqual(bigIntProcessorCheckpoint(3n), stored.lastCheckpoint);
    });

    void it('runs attempt 1 and stores its checkpoint even when context.signal is already aborted before handle', async () => {
      const scheduler = Scheduler.fixed();
      const controller = new AbortController();
      controller.abort();
      const checkpointer = inMemoryCheckpointer<TestEvent, Metadata>();
      const processorId = uuid();
      const handledCounters: number[] = [];
      const observedAborted: (boolean | undefined)[] = [];

      await using processor = reactor<TestEvent, Metadata>({
        processorId,
        checkpoints: checkpointer,
        scheduler,
        retry: { retries: 3, minTimeout: 100, randomize: false },
        eachMessage: (msg, context) => {
          observedAborted.push(context.signal?.aborted);
          handledCounters.push(msg.data.counter);
          return Promise.resolve();
        },
      });

      await processor.start({});

      const result = await processor.handle([message(1)], {
        signal: controller.signal,
      });

      assertEqual(undefined, result);
      assertDeepEqual([true], observedAborted);
      assertDeepEqual([1], handledCounters);
      const stored = await checkpointer.read({ processorId }, {});
      assertEqual(bigIntProcessorCheckpoint(1n), stored.lastCheckpoint);
    });

    void it('passes context.signal to eachBatch and finishes the in-flight batch storing its checkpoint when aborted', async () => {
      const controller = new AbortController();
      const handlerEntered = asyncAwaiter<void>();
      const finishHandler = asyncAwaiter<void>();
      const checkpointer = inMemoryCheckpointer<TestEvent, Metadata>();
      const processorId = uuid();
      let abortedAfterWait: boolean | undefined;

      await using processor = reactor<TestEvent, Metadata>({
        processorId,
        checkpoints: checkpointer,
        eachBatch: async (_messages, context) => {
          handlerEntered.resolve();
          await finishHandler.wait;
          abortedAfterWait = context.signal?.aborted;
        },
      });

      await processor.start({});

      const handling = processor.handle([message(1), message(2)], {
        signal: controller.signal,
      });
      await handlerEntered.wait;
      controller.abort();
      finishHandler.resolve();
      const result = await handling;

      assertEqual(undefined, result);
      assertEqual(true, abortedAfterWait);
      const stored = await checkpointer.read({ processorId }, {});
      assertEqual(bigIntProcessorCheckpoint(2n), stored.lastCheckpoint);
    });

    void it('aborts a batch retry wait on Scheduler.fixed without advancing time and leaves checkpoint before the batch', async () => {
      const scheduler = Scheduler.fixed();
      const controller = new AbortController();
      const checkpointer = inMemoryCheckpointer<TestEvent, Metadata>();
      const processorId = uuid();
      let attempts = 0;

      await using processor = reactor<TestEvent, Metadata>({
        processorId,
        checkpoints: checkpointer,
        scheduler,
        retry: {
          retries: 3,
          minTimeout: 5_000,
          randomize: false,
          shouldRetryError: isTransientError,
        },
        eachMessage: (msg) => {
          if (msg.data.counter === 2) {
            attempts++;
            return Promise.reject(new TransientError('db temporarily away'));
          }
          return Promise.resolve();
        },
      });

      await processor.start({});
      await processor.handle([message(1)], {});

      const handling = processor.handle([message(2)], {
        signal: controller.signal,
      });
      await scheduler.whenPending();
      assertEqual(1, scheduler.countPending());

      controller.abort();
      const result = await handling;

      assertEqual(0, scheduler.countPending());
      assertMatches({ type: 'STOP' }, result);
      assertEqual(1, attempts);
      const stored = await checkpointer.read({ processorId }, {});
      assertEqual(bigIntProcessorCheckpoint(1n), stored.lastCheckpoint);
    });

    void it('does not schedule a batch retry, reload checkpoint, or log retry when context.signal aborts during attempt 1 before a transient error', async () => {
      const scheduler = Scheduler.fixed();
      const controller = new AbortController();
      const handlerEntered = asyncAwaiter<void>();
      const finishHandler = asyncAwaiter<void>();
      const baseCheckpointer = inMemoryCheckpointer<TestEvent, Metadata>();
      const processorId = uuid();
      let attempts = 0;
      let reads = 0;
      const checkpointer: Checkpointer<TestEvent, Metadata> = {
        ...baseCheckpointer,
        read: (opts, ctx) => {
          reads++;
          return baseCheckpointer.read(opts, ctx);
        },
      };

      await givenObservability((config) => ({
        processor: reactor<TestEvent, Metadata>({
          processorId,
          checkpoints: checkpointer,
          scheduler,
          observability: config,
          retry: {
            retries: 3,
            minTimeout: 5_000,
            randomize: false,
            shouldRetryError: isTransientError,
          },
          eachMessage: async (msg) => {
            if (msg.data.counter === 2) {
              attempts++;
              handlerEntered.resolve();
              await finishHandler.wait;
              throw new TransientError('db temporarily away');
            }
          },
        }),
      }))
        .when(async ({ processor }) => {
          await processor.start({});
          await processor.handle([message(1)], {});

          const secondMessage = message(2);
          const handling = processor.handle([secondMessage], {
            signal: controller.signal,
          });
          await handlerEntered.wait;
          controller.abort();
          finishHandler.resolve();
          const result = await handling;
          await processor.close({});
          const stored = await baseCheckpointer.read({ processorId }, {});
          return {
            result,
            stored,
            secondMessageId: secondMessage.metadata.messageId,
          };
        })
        .then(({ result: { result, stored, secondMessageId }, spans }) => {
          assertEqual(0, scheduler.countPending());
          assertMatches({ type: 'STOP' }, result);
          assertEqual(1, attempts);
          assertEqual(1, reads);
          assertEqual(bigIntProcessorCheckpoint(1n), stored.lastCheckpoint);

          spans
            .hasSingleSpanNamed(
              `${EmmettSpans.processor.handle.operation} ${processorId}`,
              {
                attributes: {
                  [EmmettAttributes.processor.checkpoint.before]:
                    bigIntProcessorCheckpoint(1n),
                },
              },
            )
            .hasAttributes({
              [EmmettAttributes.processor.retry.attempt]: 1,
              [EmmettAttributes.processor.retry.decision]: 'closed',
            });

          spans
            .hasSingleSpanNamed(
              `${EmmettSpans.processor.message.handle.operation} test`,
              {
                attributes: {
                  [EmmettAttributes.message.id]: secondMessageId,
                },
              },
            )
            .logged(
              'error',
              `${EmmettSpans.processor.message.handle.operation}.exception`,
            )
            .loggedCount(1);
        });
    });

    void it('does not reload checkpoint or schedule a batch retry when stop finishes during attempt 1 before a transient error', async () => {
      const scheduler = Scheduler.fixed();
      const handlerEntered = asyncAwaiter<void>();
      const finishHandler = asyncAwaiter<void>();
      const baseCheckpointer = inMemoryCheckpointer<TestEvent, Metadata>();
      const processorId = uuid();
      let attempts = 0;
      let reads = 0;
      const checkpointer: Checkpointer<TestEvent, Metadata> = {
        ...baseCheckpointer,
        read: (opts, ctx) => {
          reads++;
          return baseCheckpointer.read(opts, ctx);
        },
      };

      await givenObservability((config) => ({
        processor: reactor<TestEvent, Metadata>({
          processorId,
          checkpoints: checkpointer,
          scheduler,
          observability: config,
          retry: {
            retries: 3,
            minTimeout: 5_000,
            randomize: false,
            shouldRetryError: isTransientError,
          },
          eachMessage: async (msg) => {
            if (msg.data.counter === 2) {
              attempts++;
              handlerEntered.resolve();
              await finishHandler.wait;
              throw new TransientError('db temporarily away');
            }
          },
        }),
      }))
        .when(async ({ processor }) => {
          await processor.start({});
          await processor.handle([message(1)], {});

          const secondMessage = message(2);
          const handling = processor.handle([secondMessage], {});
          await handlerEntered.wait;
          await processor.stop({});
          finishHandler.resolve();
          const result = await handling;
          await processor.close({});
          const stored = await baseCheckpointer.read({ processorId }, {});
          return {
            result,
            stored,
            secondMessageId: secondMessage.metadata.messageId,
          };
        })
        .then(({ result: { result, stored, secondMessageId }, spans }) => {
          assertEqual(0, scheduler.countPending());
          assertMatches({ type: 'STOP' }, result);
          assertEqual(1, attempts);
          assertEqual(1, reads);
          assertEqual(bigIntProcessorCheckpoint(1n), stored.lastCheckpoint);

          spans
            .hasSingleSpanNamed(
              `${EmmettSpans.processor.handle.operation} ${processorId}`,
              {
                attributes: {
                  [EmmettAttributes.processor.checkpoint.before]:
                    bigIntProcessorCheckpoint(1n),
                },
              },
            )
            .hasAttributes({
              [EmmettAttributes.processor.retry.attempt]: 1,
              [EmmettAttributes.processor.retry.decision]: 'closed',
            });

          spans
            .hasSingleSpanNamed(
              `${EmmettSpans.processor.message.handle.operation} test`,
              {
                attributes: {
                  [EmmettAttributes.message.id]: secondMessageId,
                },
              },
            )
            .logged(
              'error',
              `${EmmettSpans.processor.message.handle.operation}.exception`,
            )
            .loggedCount(1);
        });
    });

    void it('aborts a batch retry wait on stop without advancing time even without a caller signal', async () => {
      const scheduler = Scheduler.fixed();
      const checkpointer = inMemoryCheckpointer<TestEvent, Metadata>();
      const processorId = uuid();
      let attempts = 0;

      await using processor = reactor<TestEvent, Metadata>({
        processorId,
        checkpoints: checkpointer,
        scheduler,
        retry: {
          retries: 3,
          minTimeout: 5_000,
          randomize: false,
          shouldRetryError: isTransientError,
        },
        eachMessage: (msg) => {
          if (msg.data.counter === 2) {
            attempts++;
            return Promise.reject(new TransientError('db temporarily away'));
          }
          return Promise.resolve();
        },
      });

      await processor.start({});
      await processor.handle([message(1)], {});

      const handling = processor.handle([message(2)], {});
      await scheduler.whenPending();
      assertEqual(1, scheduler.countPending());

      await processor.stop({});
      const result = await handling;

      assertEqual(0, scheduler.countPending());
      assertMatches({ type: 'STOP' }, result);
      assertEqual(1, attempts);
      const stored = await checkpointer.read({ processorId }, {});
      assertEqual(bigIntProcessorCheckpoint(1n), stored.lastCheckpoint);
    });

    void it('does not retry a stale batch or stop a restarted run when an earlier run fails after restart', async () => {
      const scheduler = Scheduler.fixed();
      const handlerEntered = asyncAwaiter<void>();
      const finishHandler = asyncAwaiter<void>();
      let attempts = 0;

      await using processor = reactor<TestEvent, Metadata>({
        processorId: uuid(),
        scheduler,
        retry: {
          retries: 3,
          minTimeout: 5_000,
          randomize: false,
          shouldRetryError: isTransientError,
        },
        eachMessage: async () => {
          attempts++;
          handlerEntered.resolve();
          await finishHandler.wait;
          throw new TransientError('stale run failed');
        },
      });

      await processor.start({});
      const staleHandling = processor.handle([message(1)], {});
      await handlerEntered.wait;

      await processor.stop({});
      await processor.start({});
      assertEqual(true, processor.isActive);

      finishHandler.resolve();
      const result = await staleHandling;

      assertMatches({ type: 'STOP' }, result);
      assertEqual(1, attempts);
      assertEqual(0, scheduler.countPending());
      assertEqual(true, processor.isActive);
    });

    void it.each(['stop', 'close'] as const)(
      'rejects pending whenProcessed waits on %s',
      async (action) => {
        const processor = reactor<TestEvent, Metadata>({
          processorId: uuid(),
          checkpoints: inMemoryCheckpointer(),
          eachMessage: () => Promise.resolve(),
        });
        await processor.start({});
        const pendingWait = processor.whenProcessed(
          bigIntProcessorCheckpoint(2n),
        );

        if (action === 'stop') await processor.stop({});
        else await processor.close({});

        await assertRejects(
          pendingWait,
          (error: unknown) => error instanceof EmmettError,
        );
        if (action === 'stop') await processor.close({});
      },
    );

    void it('drops cached checkpoint on stop so the next start reads from the checkpointer', async () => {
      const checkpointer = inMemoryCheckpointer<TestEvent, Metadata>();
      const processorId = uuid();
      let reads = 0;
      const countingCheckpointer: Checkpointer<TestEvent, Metadata> = {
        ...checkpointer,
        read: (opts, ctx) => {
          reads++;
          return checkpointer.read(opts, ctx);
        },
      };

      await using processor = reactor<TestEvent, Metadata>({
        processorId,
        checkpoints: countingCheckpointer,
        eachMessage: () => Promise.resolve(),
      });

      await processor.start({});
      await processor.handle([message(1), message(2)], {});
      assertEqual(
        bigIntProcessorCheckpoint(2n),
        processor.lastHandledCheckpoint,
      );

      await processor.stop({});
      assertEqual(
        bigIntProcessorCheckpoint(2n),
        processor.lastHandledCheckpoint,
      );
      await checkpointer.reset(
        { processorId, toPosition: bigIntProcessorCheckpoint(1n) },
        {},
      );
      const restarted = await processor.start({});

      assertEqual(2, reads);
      assertDeepEqual(
        { lastCheckpoint: bigIntProcessorCheckpoint(1n) },
        restarted,
      );
      assertEqual(
        bigIntProcessorCheckpoint(1n),
        processor.lastHandledCheckpoint,
      );
    });

    void it('enforces stop on MessageProcessor and signal on MessageHandlerContext at compile time', () => {
      expectTypeOf<MessageProcessor['stop']>().toEqualTypeOf<
        MessageProcessor['close']
      >();
      expectTypeOf<MessageHandlerContext['signal']>().toEqualTypeOf<
        AbortSignal | undefined
      >();
      expectTypeOf<AnyMessageHandlerContext['signal']>().toEqualTypeOf<
        AbortSignal | undefined
      >();
      expectTypeOf<
        PartialHandlerContext<MessageHandlerContext>['signal']
      >().toEqualTypeOf<AbortSignal | undefined>();
      expectTypeOf<HandlerContextRoot['signal']>().toEqualTypeOf<undefined>();
      const _invalidRoot: HandlerContextRoot = {
        // @ts-expect-error HandlerContextRoot forbids signal
        signal: new AbortController().signal,
      };
      void _invalidRoot;

      // @ts-expect-error MessageProcessor requires stop
      const _missingStop: MessageProcessor = {
        id: 'p1',
        instanceId: 'p1-1',
        type: 'reactor',
        init: () => Promise.resolve(),
        start: () => Promise.resolve('BEGINNING'),
        close: () => Promise.resolve(),
        [Symbol.asyncDispose]: () => Promise.resolve(),
        isActive: false,
        lastHandledCheckpoint: null,
        whenProcessed: () => Promise.resolve(),
        handle: () => Promise.resolve(),
      };
      void _missingStop;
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
          ReadEventMetadata & {
            globalPosition: ProcessorCheckpoint;
            streamPosition: bigint;
          }
        >[] = [
          {
            ...event1,
            kind: 'Event',
            schemaVersion: 1,
            metadata: {
              streamName: 'test-stream',
              messageId: uuid(),
              checkpoint: bigIntProcessorCheckpoint(1n),
              globalPosition: bigIntProcessorCheckpoint(1n),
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
              globalPosition: bigIntProcessorCheckpoint(2n),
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
          ReadEventMetadata & {
            globalPosition: ProcessorCheckpoint;
            streamPosition: bigint;
          }
        >[] = [
          {
            ...event1,
            kind: 'Event',
            schemaVersion: 1,
            metadata: {
              streamName: 'test-stream',
              messageId: uuid(),
              checkpoint: bigIntProcessorCheckpoint(1n),
              globalPosition: bigIntProcessorCheckpoint(1n),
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
              globalPosition: bigIntProcessorCheckpoint(2n),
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
        ReadEventMetadata & {
          globalPosition: ProcessorCheckpoint;
          streamPosition: bigint;
        }
      >[] = [
        {
          ...event1,
          kind: 'Event',
          schemaVersion: 1,
          metadata: {
            streamName: 'test-stream',
            messageId: uuid(),
            checkpoint: bigIntProcessorCheckpoint(1n),
            globalPosition: bigIntProcessorCheckpoint(1n),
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
            globalPosition: bigIntProcessorCheckpoint(2n),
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
            globalPosition: bigIntProcessorCheckpoint(3n),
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
            globalPosition: bigIntProcessorCheckpoint(4n),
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
        ReadEventMetadata & {
          globalPosition: ProcessorCheckpoint;
          streamPosition: bigint;
        }
      > = {
        read: () => Promise.resolve({ lastCheckpoint: null }),
        store: (options) => {
          const newCheckpoint = options.message.metadata.globalPosition;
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
        ReadEventMetadata & {
          globalPosition: ProcessorCheckpoint;
          streamPosition: bigint;
        }
      > = {
        ...event,
        kind: 'Event',
        schemaVersion: 1,
        metadata: {
          streamName: 'test-stream',
          messageId: uuid(),
          checkpoint: bigIntProcessorCheckpoint(0n),
          globalPosition: bigIntProcessorCheckpoint(1n),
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
        ReadEventMetadata & {
          globalPosition: ProcessorCheckpoint;
          streamPosition: bigint;
        }
      > = {
        read: () => Promise.resolve({ lastCheckpoint: null }),
        store: (options) => {
          const newCheckpoint = options.message.metadata.globalPosition;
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
        ReadEventMetadata & {
          globalPosition: ProcessorCheckpoint;
          streamPosition: bigint;
        }
      > => ({
        type: 'test',
        data: { counter },
        kind: 'Event',
        schemaVersion: 1,
        metadata: {
          streamName: 'test-stream',
          messageId: uuid(),
          checkpoint: bigIntProcessorCheckpoint(BigInt(counter)),
          globalPosition: bigIntProcessorCheckpoint(BigInt(counter)),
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
        ReadEventMetadata & {
          globalPosition: ProcessorCheckpoint;
          streamPosition: bigint;
        }
      > = {
        read: () => {
          reads++;
          return Promise.resolve({ lastCheckpoint: null });
        },
        store: (options) =>
          Promise.resolve({
            success: true,
            newCheckpoint: options.message.metadata.globalPosition,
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

    void it('retries transient checkpoint read errors during start and stops waiting when stopped', async () => {
      const scheduler = Scheduler.fixed();
      let reads = 0;
      const storedCheckpoint = bigIntProcessorCheckpoint(7n);
      const checkpoints: Checkpointer<
        TestEvent,
        ReadEventMetadata & {
          globalPosition: ProcessorCheckpoint;
          streamPosition: bigint;
        }
      > = {
        read: () => {
          reads++;
          if (reads < 3) return Promise.reject(new TransientError('db blip'));
          return Promise.resolve({ lastCheckpoint: storedCheckpoint });
        },
        store: () => Promise.resolve({ success: true, newCheckpoint: null }),
        reset: () => Promise.resolve({ success: true, newCheckpoint: null }),
      };

      await using processor = reactor({
        processorId: uuid(),
        checkpoints,
        scheduler,
        eachMessage: () => Promise.resolve(),
      });

      const position = await scheduler.advanceUntil(processor.start({}));

      assertEqual(3, reads);
      assertDeepEqual({ lastCheckpoint: storedCheckpoint }, position);

      let blockedReads = 0;
      const firstFailed = asyncAwaiter<void>();
      const failingCheckpoints: Checkpointer<
        TestEvent,
        ReadEventMetadata & {
          globalPosition: ProcessorCheckpoint;
          streamPosition: bigint;
        }
      > = {
        read: () => {
          blockedReads++;
          firstFailed.resolve();
          return Promise.reject(new TransientError('db down'));
        },
        store: () => Promise.resolve({ success: true, newCheckpoint: null }),
        reset: () => Promise.resolve({ success: true, newCheckpoint: null }),
      };

      await using cancellingProcessor = reactor({
        processorId: uuid(),
        checkpoints: failingCheckpoints,
        scheduler,
        eachMessage: () => Promise.resolve(),
      });

      const starting = cancellingProcessor.start({});
      await firstFailed.wait;

      await cancellingProcessor.stop();

      assertEqual(undefined, await starting);
      assertEqual(1, blockedReads);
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
        ReadEventMetadata & {
          globalPosition: ProcessorCheckpoint;
          streamPosition: bigint;
        }
      >[] = [1n, 2n, 3n, 4n].map((position) => ({
        ...event,
        kind: 'Event',
        schemaVersion: 1,
        metadata: {
          streamName: 'test-stream',
          messageId: uuid(),
          checkpoint: bigIntProcessorCheckpoint(position),
          globalPosition: bigIntProcessorCheckpoint(position),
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
      ReadEventMetadata & {
        globalPosition: ProcessorCheckpoint;
        streamPosition: bigint;
      }
    > => ({
      type: 'test',
      data: { counter: Number(position) },
      kind: 'Event',
      schemaVersion: 1,
      metadata: {
        streamName: 'test-stream',
        messageId: uuid(),
        checkpoint: bigIntProcessorCheckpoint(position),
        globalPosition: bigIntProcessorCheckpoint(position),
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

    void it('handles a message delivered twice in one batch once when messages carry checkpoints', async () => {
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
      assertDeepEqual([1, 2], handledCounters);
    });
  });

  void describe('waiting until a processor catches up to appended messages', () => {
    const positionCheckpointer = (): Checkpointer<
      TestEvent,
      ReadEventMetadata & {
        globalPosition: ProcessorCheckpoint;
        streamPosition: bigint;
      }
    > => ({
      read: () => Promise.resolve({ lastCheckpoint: null }),
      store: (options) =>
        Promise.resolve({
          success: true,
          newCheckpoint: options.message.metadata.globalPosition,
        }),
      reset: () => Promise.resolve({ success: true, newCheckpoint: null }),
    });

    const recordedEvent = (
      position: bigint,
    ): RecordedMessage<
      TestEvent,
      ReadEventMetadata & {
        globalPosition: ProcessorCheckpoint;
        streamPosition: bigint;
      }
    > => ({
      type: 'test',
      kind: 'Event',
      schemaVersion: 1,
      data: { counter: Number(position) },
      metadata: {
        streamName: 'test-stream',
        messageId: uuid(),
        checkpoint: bigIntProcessorCheckpoint(position),
        globalPosition: bigIntProcessorCheckpoint(position),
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
      ReadEventMetadata & {
        globalPosition: ProcessorCheckpoint;
        streamPosition: bigint;
      }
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
          globalPosition: bigIntProcessorCheckpoint(BigInt(i + 1)),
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
      await processor.stop({});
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

    void it('keeps last handled checkpoint and message age after stopping on a failed batch', async () => {
      const handledAt = new Date('2026-01-01T00:00:00.000Z');
      const clock = Clock.fixed(handledAt.getTime() + 30_000);
      await using processor = reactor<TestEvent, Metadata>({
        processorId: uuid(),
        clock,
        retry: NoRetries,
        eachMessage: (event) => {
          if (event.metadata.globalPosition === bigIntProcessorCheckpoint(3n)) {
            throw new EmmettError('boom');
          }
        },
      });

      await processor.start({});
      await processor.handle(
        [
          {
            ...message(1),
            metadata: { ...message(1).metadata, timestamp: handledAt },
          },
          {
            ...message(2),
            metadata: { ...message(2).metadata, timestamp: handledAt },
          },
        ],
        {},
      );
      await processor.handle([message(3)], {});

      assertEqual(false, processor.isActive);
      assertEqual(
        bigIntProcessorCheckpoint(2n),
        processor.lastHandledCheckpoint,
      );
      assertEqual(30, processor.lastHandledMessageAge?.());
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
        ReadEventMetadata & {
          globalPosition: ProcessorCheckpoint;
          streamPosition: bigint;
        }
      >[] = [
        {
          ...event1,
          kind: 'Event',
          schemaVersion: 1,
          metadata: {
            streamName: 'test-stream',
            messageId: uuid(),
            checkpoint: bigIntProcessorCheckpoint(1n),
            globalPosition: bigIntProcessorCheckpoint(1n),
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
            globalPosition: bigIntProcessorCheckpoint(2n),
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
