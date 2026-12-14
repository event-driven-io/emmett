import {
  ObservabilitySpec,
  type ObservabilityTestConfig,
} from '@event-driven-io/almanac';
import { v7 as uuid } from 'uuid';
import { afterEach, describe, it, vi } from 'vitest';
import { consumer } from '../consumers';
import { pollingMessageSource } from '../consumers/messageSources';
import { EmmettError, TransientError } from '../errors';
import {
  EmmettAttributes,
  EmmettSpans,
  EmmettTelemetryNaming,
} from '../observability';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertRejects,
  assertTrue,
} from '../testing';
import type { Event, RecordedMessage } from '../typing';
import { asyncAwaiter, NoRetries } from '../utils';
import {
  bigIntProcessorCheckpoint,
  type Checkpointer,
  type ProcessorCheckpoint,
} from './checkpoints';
import { inMemoryCheckpointer } from './inMemoryProcessors';
import type { ProcessorLock } from './processorLock';
import {
  defaultProcessingMessageProcessingScope,
  MessageProcessor,
  reactor,
  type MessageProcessingScope,
} from './processors';

type TestEvent = Event<'test', { counter: number }>;

const inMemoryProcessorLock = (
  options: { acquiresAfterAttempts?: number; acquires?: boolean } = {},
): ProcessorLock & { attempts: number; isHeld: boolean } => {
  const { acquiresAfterAttempts = 0, acquires = true } = options;

  const lock = {
    attempts: 0,
    isHeld: false,
    tryAcquire: () => {
      lock.attempts++;
      lock.isHeld = acquires && lock.attempts > acquiresAfterAttempts;
      return Promise.resolve(lock.isHeld);
    },
    release: () => {
      lock.isHeld = false;
      return Promise.resolve();
    },
  };

  return lock;
};

const recordingCheckpointer = (order: string[]): Checkpointer<TestEvent> => ({
  read: () => {
    order.push('checkpoint');
    return Promise.resolve({ lastCheckpoint: null });
  },
  store: () => Promise.resolve({ success: false, reason: 'IGNORED' }),
  reset: () => Promise.resolve({ success: true, newCheckpoint: null }),
});

void describe('Processor lock', () => {
  void it('starts without a lock when none is supplied', async () => {
    const processor = reactor<TestEvent>({
      processorId: uuid(),
      eachMessage: () => Promise.resolve(),
    });

    await processor.start();

    assertTrue(processor.isActive);
  });

  void describe('fail policy', () => {
    void it('throws when the lock is not acquired', async () => {
      const processorId = uuid();
      const lock = inMemoryProcessorLock({ acquires: false });

      const processor = reactor<TestEvent>({
        processorId,
        eachMessage: () => Promise.resolve(),
        lock: { lock, acquisitionPolicy: { type: 'fail' } },
      });

      await assertRejects(processor.start(), (error: EmmettError) =>
        error.message.includes(processorId),
      );
    });

    void it('is the default when a lock is supplied without a policy', async () => {
      const processorId = uuid();
      const lock = inMemoryProcessorLock({ acquires: false });

      const processor = reactor<TestEvent>({
        processorId,
        eachMessage: () => Promise.resolve(),
        lock: { lock },
      });

      await assertRejects(processor.start(), (error: EmmettError) =>
        error.message.includes(processorId),
      );
    });
  });

  void it('proceeds unlocked with the skip policy', async () => {
    const lock = inMemoryProcessorLock({ acquires: false });

    const processor = reactor<TestEvent>({
      processorId: uuid(),
      eachMessage: () => Promise.resolve(),
      lock: { lock, acquisitionPolicy: { type: 'skip' } },
    });

    await processor.start();

    assertTrue(processor.isActive);
    assertEqual(lock.attempts, 1);
  });

  void describe('retry policy', () => {
    void it('retries until acquired', async () => {
      const lock = inMemoryProcessorLock({ acquiresAfterAttempts: 2 });

      const processor = reactor<TestEvent>({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        lock: {
          lock,
          acquisitionPolicy: {
            type: 'retry',
            retries: 5,
            minTimeout: 0,
          },
        },
      });

      await processor.start();

      assertEqual(lock.attempts, 3);
      assertTrue(lock.isHeld);
    });

    void it('throws once the retries are exhausted', async () => {
      const lock = inMemoryProcessorLock({ acquires: false });

      const processor = reactor<TestEvent>({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        lock: {
          lock,
          acquisitionPolicy: {
            type: 'retry',
            retries: 3,
            minTimeout: 0,
          },
        },
      });

      // asyncRetry rejects from within the retry loop, so exhaustion surfaces
      // its own error rather than the tailored 'Failed to acquire lock' one
      await assertRejects(processor.start(), (error: EmmettError) =>
        error.message.includes('Retrying because of'),
      );

      assertEqual(lock.attempts, 3);
    });

    void it('falls back to failing when a single attempt is not acquired', async () => {
      const processorId = uuid();
      const lock = inMemoryProcessorLock({ acquires: false });

      const processor = reactor<TestEvent>({
        processorId,
        eachMessage: () => Promise.resolve(),
        lock: { lock, acquisitionPolicy: { type: 'retry', retries: 1 } },
      });

      await assertRejects(processor.start(), (error: EmmettError) =>
        error.message.includes(processorId),
      );

      assertEqual(lock.attempts, 1);
    });
  });

  void it('acquires the lock before the onStart hook and the checkpoint read', async () => {
    const order: string[] = [];
    const lock = inMemoryProcessorLock();

    const processor = reactor<TestEvent>({
      processorId: uuid(),
      eachMessage: () => Promise.resolve(),
      checkpoints: recordingCheckpointer(order),
      lock: {
        lock: {
          tryAcquire: (context) => {
            order.push('acquire');
            return lock.tryAcquire(context);
          },
          release: (context) => lock.release(context),
        },
      },
      hooks: {
        onStart: () => {
          order.push('onStart');
          return Promise.resolve();
        },
      },
    });

    await processor.start();

    assertDeepEqual(order, ['acquire', 'onStart', 'checkpoint']);
  });

  void it('does not read the checkpoint when acquisition fails', async () => {
    const processorId = uuid();
    const order: string[] = [];

    const processor = reactor<TestEvent>({
      processorId,
      eachMessage: () => Promise.resolve(),
      checkpoints: recordingCheckpointer(order),
      lock: { lock: inMemoryProcessorLock({ acquires: false }) },
    });

    await assertRejects(processor.start(), (error: EmmettError) =>
      error.message.includes(processorId),
    );

    assertDeepEqual(order, []);
  });

  void describe('release', () => {
    void it('releases the lock before the onClose hook runs', async () => {
      const order: string[] = [];
      const lock = inMemoryProcessorLock();

      const processor = reactor<TestEvent>({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        lock: {
          lock: {
            tryAcquire: (context) => lock.tryAcquire(context),
            release: (context) => {
              order.push('release');
              return lock.release(context);
            },
          },
        },
        hooks: {
          onClose: () => {
            // the PostgreSQL processor tears down its pool here, so the lock
            // has to be released first
            order.push('onClose');
            return Promise.resolve();
          },
        },
      });

      await processor.start();
      assertTrue(lock.isHeld);

      await processor.close();

      assertFalse(lock.isHeld);
      assertDeepEqual(order, ['release', 'onClose']);
    });

    void it('releases the lock even when the onClose hook throws', async () => {
      const lock = inMemoryProcessorLock();

      const processor = reactor<TestEvent>({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        lock: { lock },
        hooks: {
          onClose: () => Promise.reject(new EmmettError('onClose failed')),
        },
      });

      await processor.start();

      await assertRejects(processor.close(), (error: EmmettError) =>
        error.message.includes('onClose failed'),
      );

      assertFalse(lock.isHeld);
    });

    void it('does not release a lock it never acquired', async () => {
      let released = false;
      const lock: ProcessorLock = {
        tryAcquire: () => Promise.resolve(false),
        release: () => {
          released = true;
          return Promise.resolve();
        },
      };

      const processor = reactor<TestEvent>({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        lock: { lock, acquisitionPolicy: { type: 'skip' } },
      });

      await processor.start();
      await processor.close();

      assertFalse(released);
    });
  });

  void describe('renew and TAKEN_OVER fencing', () => {
    const givenObservability = ObservabilitySpec.for({
      naming: {
        ...EmmettTelemetryNaming,
        externalNames: ['almanac.scope.main'],
      },
    });

    type TestMetadata = {
      streamName: string;
      messageId: string;
      checkpoint: ProcessorCheckpoint;
      globalPosition: bigint;
      streamPosition: bigint;
    };

    const testMessage = (
      counter: number,
    ): RecordedMessage<TestEvent, TestMetadata> => ({
      type: 'test',
      kind: 'Event',
      schemaVersion: 1,
      data: { counter },
      metadata: {
        streamName: 'test-stream',
        messageId: uuid(),
        checkpoint: bigIntProcessorCheckpoint(BigInt(counter)),
        globalPosition: BigInt(counter),
        streamPosition: BigInt(counter),
      },
    });

    const renewingLock = (
      renew: () => Promise<boolean> = () => Promise.resolve(true),
      renewIntervalInMs = 1_000,
    ) => {
      const lock = {
        renewCalls: 0,
        renewIntervalInMs,
        tryAcquire: () => Promise.resolve(true),
        renew: () => {
          lock.renewCalls++;
          return renew();
        },
        release: () => Promise.resolve(),
      };
      return lock;
    };

    const emptySource = (readBatch?: () => void) =>
      pollingMessageSource<TestEvent, TestMetadata>({
        pullingFrequencyInMs: 100,
        backoff: { initialInMs: 100, maxInMs: 100 },
        readBatch: () => {
          readBatch?.();
          return {
            messages: [],
            currentCheckpoint: null,
            areMessagesLeft: false,
          };
        },
        readLastMessageCheckpoint: () => null,
      });

    const consumerOf = (
      source: ReturnType<typeof emptySource>,
      processors: MessageProcessor<TestEvent, TestMetadata>[],
      observability?: ObservabilityTestConfig,
    ) =>
      consumer({
        source,
        processors,
        reactorFactory: reactor,
        projectorFactory: reactor,
        workflowProcessorFactory: reactor,
        observability,
      });

    afterEach(() => {
      vi.useRealTimers();
    });

    void it('renews an idle lock once per renewal interval, not on every poll', async () => {
      vi.useFakeTimers();
      const processorId = uuid();
      const lock = renewingLock();
      let pollCount = 0;

      await givenObservability((config) =>
        consumerOf(
          emptySource(() => pollCount++),
          [
            reactor<TestEvent, TestMetadata>({
              processorId,
              eachMessage: () => {},
              lock: { lock },
              observability: config,
            }),
          ],
          config,
        ),
      )
        .when(async (idleConsumer) => {
          void idleConsumer.start();
          await idleConsumer.whenStarted();
          await vi.advanceTimersByTimeAsync(2_000);
          await idleConsumer.stop();
        })
        .then(({ spans }) => {
          assertEqual(2, lock.renewCalls);
          assertTrue(pollCount > lock.renewCalls);
          spans
            .haveSpansNamed(EmmettSpans.processor.lock.renew.operation)
            .hasCount(2)
            .haveAttributes({ [EmmettAttributes.processor.id]: processorId });
        });
    });

    void it('renews the lock while a slow batch is handled and stops renewing after close', async () => {
      vi.useFakeTimers();
      const lock = renewingLock();
      const finishBatch = asyncAwaiter<void>();

      const processor = reactor<TestEvent, TestMetadata>({
        processorId: uuid(),
        lock: { lock },
        eachMessage: () => finishBatch.wait,
      });

      await processor.start();
      const handling = processor.handle([testMessage(1)], {});
      await vi.advanceTimersByTimeAsync(1_000);
      assertEqual(1, lock.renewCalls);

      finishBatch.resolve();
      await handling;
      await processor.close();
      await vi.advanceTimersByTimeAsync(5_000);

      assertEqual(1, lock.renewCalls);
    });

    void it('stops only the processor whose lock another instance took over, while its sibling keeps receiving messages', async () => {
      vi.useFakeTimers();
      const takenOverProcessorId = uuid();
      const handledByTakenOver: number[] = [];
      const handledBySibling: number[] = [];
      const siblingHandled = asyncAwaiter<void>();
      let delivered = false;

      await givenObservability((config) => {
        const takenOver = reactor<TestEvent, TestMetadata>({
          processorId: takenOverProcessorId,
          lock: { lock: renewingLock(() => Promise.resolve(false)) },
          eachMessage: (message) => {
            handledByTakenOver.push(message.data.counter);
          },
          observability: config,
        });
        const sibling = reactor<TestEvent, TestMetadata>({
          processorId: uuid(),
          lock: { lock: renewingLock() },
          eachMessage: (message) => {
            handledBySibling.push(message.data.counter);
            siblingHandled.resolve();
          },
          observability: config,
        });
        const source = pollingMessageSource<TestEvent, TestMetadata>({
          pullingFrequencyInMs: 100,
          backoff: { initialInMs: 100, maxInMs: 100 },
          readBatch: () => {
            if (takenOver.isActive || delivered)
              return {
                messages: [],
                currentCheckpoint: null,
                areMessagesLeft: false,
              };
            delivered = true;
            const message = testMessage(1);
            return {
              messages: [message],
              currentCheckpoint: message.metadata.checkpoint,
              areMessagesLeft: false,
            };
          },
          readLastMessageCheckpoint: () => null,
        });

        return {
          runningConsumer: consumerOf(source, [takenOver, sibling], config),
          takenOver,
          sibling,
        };
      })
        .when(async ({ runningConsumer, takenOver, sibling }) => {
          void runningConsumer.start();
          await runningConsumer.whenStarted();
          await vi.advanceTimersByTimeAsync(1_100);
          await siblingHandled.wait;

          const states = {
            takenOverActive: takenOver.isActive,
            siblingActive: sibling.isActive,
            consumerRunning: runningConsumer.isRunning,
          };
          await runningConsumer.stop();
          return states;
        })
        .then(({ result, spans }) => {
          assertDeepEqual(result, {
            takenOverActive: false,
            siblingActive: true,
            consumerRunning: true,
          });
          assertDeepEqual(handledByTakenOver, []);
          assertDeepEqual(handledBySibling, [1]);
          spans
            .hasSingleSpanNamed(EmmettSpans.processor.lock.renew.operation, {
              attributes: {
                [EmmettAttributes.processor.id]: takenOverProcessorId,
              },
            })
            .hasKind('internal')
            .hasNoAttributeStartingWith('messaging.')
            .noLogs();
        });
    });

    void it('stops a running consumer when another instance took over the lock of its only processor', async () => {
      vi.useFakeTimers();
      const processor = reactor<TestEvent, TestMetadata>({
        processorId: uuid(),
        eachMessage: () => {},
        lock: { lock: renewingLock(() => Promise.resolve(false)) },
      });
      const runningConsumer = consumerOf(emptySource(), [processor]);

      const run = runningConsumer.start();
      await vi.advanceTimersByTimeAsync(1_000);
      await run;

      assertFalse(processor.isActive);
      assertFalse(runningConsumer.isRunning);
    });

    void it('does not commit the batch and stops without retrying when storing the checkpoint reports TAKEN_OVER', async () => {
      const processorId = uuid();
      const instanceA = `${processorId}:a`;
      let owner = instanceA;
      let storedCheckpoint: ProcessorCheckpoint | null = null;
      let committedRows: number[] = [];
      let pendingRows: number[] = [];
      let handlerCalls = 0;
      const handlerStarted = asyncAwaiter<void>();
      const finishHandler = asyncAwaiter<void>();

      const processingScope: MessageProcessingScope = async (
        handler,
        partialContext,
      ) => {
        pendingRows = [...committedRows];
        const result = await defaultProcessingMessageProcessingScope(
          handler,
          partialContext,
        );
        if (!MessageProcessor.result.isError(result))
          committedRows = [...pendingRows];
        return result;
      };

      const fencingCheckpointer: Checkpointer<TestEvent, TestMetadata> = {
        read: () => Promise.resolve({ lastCheckpoint: storedCheckpoint }),
        store: (options) => {
          if (options.processorInstanceId !== owner)
            return Promise.resolve({ success: false, reason: 'TAKEN_OVER' });
          storedCheckpoint = options.message.metadata.checkpoint;
          return Promise.resolve({
            success: true,
            newCheckpoint: storedCheckpoint,
          });
        },
        reset: () => Promise.resolve({ success: true, newCheckpoint: null }),
      };

      const processorA = reactor({
        processorId,
        processorInstanceId: instanceA,
        checkpoints: fencingCheckpointer,
        lock: {
          lock: {
            processorInstanceId: instanceA,
            tryAcquire: () => Promise.resolve(true),
            release: () => Promise.resolve(),
          },
        },
        processingScope,
        retry: { retries: 3, minTimeout: 0 },
        eachMessage: async (
          message: RecordedMessage<TestEvent, TestMetadata>,
        ) => {
          handlerCalls++;
          pendingRows.push(message.data.counter);
          handlerStarted.resolve();
          await finishHandler.wait;
        },
      });

      await processorA.start();
      const handling = processorA.handle([testMessage(1)], {});
      await handlerStarted.wait;

      owner = `${processorId}:b`;
      storedCheckpoint = bigIntProcessorCheckpoint(10n);
      finishHandler.resolve();

      assertDeepEqual(await handling, { type: 'STOP', reason: 'TAKEN_OVER' });
      assertEqual(1, handlerCalls);
      assertDeepEqual(committedRows, []);
      assertEqual(bigIntProcessorCheckpoint(10n), storedCheckpoint);
      assertFalse(processorA.isActive);
    });

    void it('retries a transient renewal error and stays active once renewal succeeds', async () => {
      vi.useFakeTimers();
      let attempts = 0;
      const lock = renewingLock(() =>
        ++attempts <= 2
          ? Promise.reject(new TransientError('db blip'))
          : Promise.resolve(true),
      );

      await givenObservability((config) =>
        reactor<TestEvent>({
          processorId: uuid(),
          eachMessage: () => {},
          lock: {
            lock,
            renewRetry: { retries: 3, minTimeout: 5, factor: 1, maxTimeout: 5 },
          },
          observability: config,
        }),
      )
        .when(async (processor) => {
          await processor.start();
          await vi.advanceTimersByTimeAsync(1_010);
          const isActive = processor.isActive;
          await processor.close();
          return isActive;
        })
        .then(({ result: isActive, spans }) => {
          assertTrue(isActive);
          assertEqual(3, lock.renewCalls);
          spans
            .hasSingleSpanNamed(EmmettSpans.processor.lock.renew.operation)
            .hasKind('internal')
            .logged('warn', 'emmett.processor.lock.renew.retry');
        });
    });

    void it('stays active and renews again after one interval when transient renewal retries are exhausted', async () => {
      vi.useFakeTimers();
      let attempts = 0;
      const lock = renewingLock(() =>
        ++attempts <= 2
          ? Promise.reject(new TransientError('db unreachable'))
          : Promise.resolve(true),
      );

      await givenObservability((config) =>
        reactor<TestEvent>({
          processorId: uuid(),
          eachMessage: () => {},
          lock: {
            lock,
            renewRetry: { retries: 1, minTimeout: 5, factor: 1, maxTimeout: 5 },
          },
          observability: config,
        }),
      )
        .when(async (processor) => {
          await processor.start();
          await vi.advanceTimersByTimeAsync(2_010);
          const isActive = processor.isActive;
          await processor.close();
          return isActive;
        })
        .then(({ result: isActive, spans }) => {
          assertTrue(isActive);
          assertEqual(3, lock.renewCalls);
          spans.logged('error', 'emmett.processor.lock.renew.exception');
        });
    });

    void it('does not retry a transient renewal error when renewRetry is NoRetries', async () => {
      vi.useFakeTimers();
      const lock = renewingLock(() =>
        Promise.reject(new TransientError('db blip')),
      );

      await givenObservability((config) =>
        reactor<TestEvent>({
          processorId: uuid(),
          eachMessage: () => {},
          lock: { lock, renewRetry: NoRetries },
          observability: config,
        }),
      )
        .when(async (processor) => {
          await processor.start();
          await vi.advanceTimersByTimeAsync(1_000);
          const isActive = processor.isActive;
          await processor.close();
          return isActive;
        })
        .then(({ result: isActive, spans }) => {
          assertTrue(isActive);
          assertEqual(1, lock.renewCalls);
          spans
            .hasSingleSpanNamed(EmmettSpans.processor.lock.renew.operation)
            .logged('error', 'emmett.processor.lock.renew.exception');
        });
    });

    void it('stops only the processor whose renewal fails with a non-transient error, without retrying it', async () => {
      vi.useFakeTimers();
      const failingProcessorId = uuid();
      const failingLock = renewingLock(() =>
        Promise.reject(new Error('permission denied')),
      );

      await givenObservability((config) => ({
        failing: reactor<TestEvent>({
          processorId: failingProcessorId,
          eachMessage: () => {},
          lock: {
            lock: failingLock,
            renewRetry: {
              retries: 3,
              minTimeout: 100,
              factor: 1,
              maxTimeout: 100,
            },
          },
          observability: config,
        }),
        sibling: reactor<TestEvent>({
          processorId: uuid(),
          eachMessage: () => {},
          lock: { lock: renewingLock() },
          observability: config,
        }),
      }))
        .when(async ({ failing, sibling }) => {
          await failing.start();
          await sibling.start();
          await vi.advanceTimersByTimeAsync(2_000);

          const states = {
            failingActive: failing.isActive,
            siblingActive: sibling.isActive,
          };
          await sibling.close();
          return states;
        })
        .then(({ result, spans }) => {
          assertDeepEqual(result, {
            failingActive: false,
            siblingActive: true,
          });
          assertEqual(1, failingLock.renewCalls);
          spans
            .hasSingleSpanNamed(EmmettSpans.processor.lock.renew.operation, {
              attributes: {
                [EmmettAttributes.processor.id]: failingProcessorId,
              },
            })
            .logged('error', 'emmett.processor.lock.renew.exception');
        });
    });

    void it('does not renew when the lock renewal interval is 0', async () => {
      vi.useFakeTimers();
      const lock = renewingLock(undefined, 0);
      const processor = reactor<TestEvent>({
        processorId: uuid(),
        lock: { lock },
        eachMessage: () => {},
      });

      await processor.start();
      await vi.advanceTimersByTimeAsync(500_000);
      await processor.close();

      assertEqual(0, lock.renewCalls);
    });

    void it('renews every 100_000 ms when the lock does not set a renewal interval', async () => {
      vi.useFakeTimers();
      let renewCalls = 0;
      const processor = reactor<TestEvent>({
        processorId: uuid(),
        lock: {
          lock: {
            tryAcquire: () => Promise.resolve(true),
            renew: () => {
              renewCalls++;
              return Promise.resolve(true);
            },
            release: () => Promise.resolve(),
          },
        },
        eachMessage: () => {},
      });

      await processor.start();
      await vi.advanceTimersByTimeAsync(99_999);
      assertEqual(0, renewCalls);

      await vi.advanceTimersByTimeAsync(1);
      assertEqual(1, renewCalls);
      await processor.close();
    });

    void it('postpones the next renewal by a full interval after a checkpoint is stored', async () => {
      vi.useFakeTimers();
      const lock = renewingLock();
      const processor = reactor<TestEvent, TestMetadata>({
        processorId: uuid(),
        checkpoints: inMemoryCheckpointer(),
        lock: { lock },
        eachMessage: () => {},
      });

      await processor.start();
      await vi.advanceTimersByTimeAsync(600);
      await processor.handle([testMessage(1)], {});
      await vi.advanceTimersByTimeAsync(600);
      assertEqual(0, lock.renewCalls);

      await vi.advanceTimersByTimeAsync(400);
      assertEqual(1, lock.renewCalls);
      await processor.close();
    });

    void it('does not renew while the onStart hook is pending or after it failed', async () => {
      vi.useFakeTimers();
      const lock = renewingLock();
      const finishOnStart = asyncAwaiter<void>();
      const processor = reactor<TestEvent>({
        processorId: uuid(),
        lock: { lock },
        hooks: {
          onStart: async () => {
            await finishOnStart.wait;
            throw new Error('onStart boom');
          },
        },
        eachMessage: () => {},
      });

      const starting = processor.start();
      await vi.advanceTimersByTimeAsync(2_000);
      assertEqual(0, lock.renewCalls);

      finishOnStart.resolve();
      await assertRejects(starting);
      await vi.advanceTimersByTimeAsync(2_000);

      assertEqual(0, lock.renewCalls);
    });

    void it('does not retry or schedule another renewal when the processor closes during a renewal', async () => {
      vi.useFakeTimers();
      const renewStarted = asyncAwaiter<void>();
      const finishRenew = asyncAwaiter<void>();
      const lock = renewingLock(async () => {
        renewStarted.resolve();
        await finishRenew.wait;
        throw new TransientError('in-flight blip');
      });
      const processor = reactor<TestEvent>({
        processorId: uuid(),
        lock: {
          lock,
          renewRetry: {
            retries: 3,
            minTimeout: 100,
            factor: 1,
            maxTimeout: 100,
          },
        },
        eachMessage: () => {},
      });

      await processor.start();
      await vi.advanceTimersByTimeAsync(1_000);
      await renewStarted.wait;

      await processor.close();
      finishRenew.resolve();
      await vi.advanceTimersByTimeAsync(5_000);

      assertEqual(1, lock.renewCalls);
    });

    void it('renews again after a stopped processor restarts from its stored checkpoint', async () => {
      vi.useFakeTimers();
      const lock = renewingLock();
      const processor = reactor<TestEvent, TestMetadata>({
        processorId: uuid(),
        checkpoints: inMemoryCheckpointer(),
        lock: { lock },
        eachMessage: (message) =>
          message.data.counter === 2 ? { type: 'STOP' } : undefined,
      });
      const lastMessage = testMessage(2);

      await processor.start();
      await processor.handle([testMessage(1), lastMessage], {});
      assertFalse(processor.isActive);

      const restarted = await processor.start();
      assertDeepEqual(restarted, {
        lastCheckpoint: lastMessage.metadata.checkpoint,
      });
      await vi.advanceTimersByTimeAsync(999);
      assertEqual(0, lock.renewCalls);

      await vi.advanceTimersByTimeAsync(1);
      assertEqual(1, lock.renewCalls);
      await processor.close();
    });

    void it('stops renewing after a handler returns STOP', async () => {
      vi.useFakeTimers();
      const lock = renewingLock();
      const processor = reactor<TestEvent, TestMetadata>({
        processorId: uuid(),
        lock: { lock },
        eachMessage: () => ({ type: 'STOP' }),
      });

      await processor.start();
      await processor.handle([testMessage(1)], {});
      await vi.advanceTimersByTimeAsync(5_000);

      assertFalse(processor.isActive);
      assertEqual(0, lock.renewCalls);
    });

    void it('stops renewing after a handler fails', async () => {
      vi.useFakeTimers();
      const lock = renewingLock();
      const processor = reactor<TestEvent, TestMetadata>({
        processorId: uuid(),
        retry: NoRetries,
        lock: { lock },
        eachMessage: () => {
          throw new Error('handler boom');
        },
      });

      await processor.start();
      const result = await processor.handle([testMessage(1)], {});
      await vi.advanceTimersByTimeAsync(5_000);

      assertEqual('STOP', result?.type);
      assertFalse(processor.isActive);
      assertEqual(0, lock.renewCalls);
    });

    void it('acquires a lock without renew again when the processor restarts after close', async () => {
      const lock = inMemoryProcessorLock();
      const processor = reactor<TestEvent, TestMetadata>({
        processorId: uuid(),
        lock: { lock },
        eachMessage: () => {},
      });

      await processor.start();
      await processor.handle([testMessage(1)], {});
      await processor.close();
      await processor.start();

      assertTrue(processor.isActive);
      assertEqual(2, lock.attempts);
      await processor.close();
    });

    void it('stores checkpoints without a processor instance id when the lock has none', async () => {
      const storedInstanceIds: (string | undefined)[] = [];
      const checkpointer = inMemoryCheckpointer<TestEvent, TestMetadata>();
      const processor = reactor<TestEvent, TestMetadata>({
        processorId: uuid(),
        checkpoints: {
          ...checkpointer,
          store: (options, context) => {
            storedInstanceIds.push(options.processorInstanceId);
            return checkpointer.store(options, context);
          },
        },
        lock: { lock: inMemoryProcessorLock() },
        eachMessage: () => {},
      });

      await processor.start();
      await processor.handle([testMessage(1)], {});
      await processor.close();

      assertDeepEqual(storedInstanceIds, [undefined]);
    });
  });
});
