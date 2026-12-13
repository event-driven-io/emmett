import { ObservabilitySpec, noopScope } from '@event-driven-io/almanac';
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
import type {
  AnyMessageHandlerContext,
  Event,
  RecordedMessage,
} from '../typing';
import { asyncAwaiter, NoRetries } from '../utils';
import {
  bigIntProcessorCheckpoint,
  type Checkpointer,
  type ProcessorCheckpoint,
} from './checkpoints';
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
  reset: () => Promise.resolve({ lastCheckpoint: null }),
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
            minTimeout: 1,
            maxTimeout: 5,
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
            minTimeout: 1,
            maxTimeout: 5,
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
    const naming = {
      ...EmmettTelemetryNaming,
      externalNames: ['almanac.scope.main'],
    };
    const givenObservability = ObservabilitySpec.for({ naming });

    afterEach(() => {
      vi.useRealTimers();
    });

    const testMessage = (
      counter: number,
    ): RecordedMessage<
      TestEvent,
      {
        streamName: string;
        messageId: string;
        checkpoint: ProcessorCheckpoint;
        globalPosition: bigint;
        streamPosition: bigint;
      }
    > => ({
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

    void it('throttles idle lock renewal to at most 4 calls across 45_000 ms of 250 ms polls and blocks takeover', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(0);
      const clock = { now: () => Date.now() };
      const lockTimeoutMs = 30_000;
      const renewIntervalInMs = Math.floor(lockTimeoutMs / 3);
      let owner: string | null = null;
      let lastUpdated = 0;
      let renewCalls = 0;
      const processorId = uuid();
      const instanceA = `${processorId}:a`;
      const instanceB = `${processorId}:b`;
      const lockKey = `public:emt:default:${processorId}:1`;

      const createSharedLock = (
        instanceId: string,
      ): ProcessorLock<AnyMessageHandlerContext> => ({
        renewIntervalInMs,
        tryAcquire: () => {
          const now = clock.now();
          if (
            owner === null ||
            owner === instanceId ||
            now - lastUpdated >= lockTimeoutMs
          ) {
            owner = instanceId;
            lastUpdated = now;
            return Promise.resolve(true);
          }
          return Promise.resolve(false);
        },
        renew: (context) => {
          renewCalls++;
          const renewed = owner === instanceId;
          if (renewed) lastUpdated = clock.now();
          context.observabilityScope?.setAttributes(
            {
              [EmmettAttributes.processor.id]: processorId,
              [EmmettAttributes.processor.instanceId]: instanceId,
              [EmmettAttributes.processor.lock.key]: lockKey,
              [EmmettAttributes.processor.lock.renew.result]: renewed
                ? 'renewed'
                : 'taken_over',
            },
            { target: 'currentSpan' },
          );
          return Promise.resolve(renewed);
        },
        release: () => {
          if (owner === instanceId) owner = null;
          return Promise.resolve();
        },
      });

      const lockA = createSharedLock(instanceA);
      const lockB = createSharedLock(instanceB);

      await givenObservability((config) => {
        const processorA = reactor<TestEvent>({
          processorId,
          processorInstanceId: instanceA,
          eachMessage: () => Promise.resolve(),
          lock: { lock: lockA },
          clock,
          observability: config,
        });

        const source = pollingMessageSource<TestEvent>({
          pullingFrequencyInMs: 250,
          backoff: { initialInMs: 250, maxInMs: 250 },
          readBatch: () => ({
            messages: [],
            currentCheckpoint: null,
            areMessagesLeft: false,
          }),
          readLastMessageCheckpoint: () => null,
        });

        const msgConsumer = consumer({
          source,
          processors: [processorA],
          reactorFactory: reactor,
          projectorFactory: reactor,
          workflowProcessorFactory: reactor,
          clock,
          observability: config,
        });

        return { msgConsumer, tracer: config.tracer };
      })
        .when(async ({ msgConsumer }) => {
          const runPromise = msgConsumer.start();
          await msgConsumer.whenStarted();

          let replicaBAcquiredAt40s: boolean | undefined;
          for (let elapsed = 250; elapsed <= 45_000; elapsed += 250) {
            await vi.advanceTimersByTimeAsync(250);
            if (elapsed === 40_000) {
              replicaBAcquiredAt40s = await lockB.tryAcquire({
                session: {},
                observabilityScope: noopScope,
              });
            }
          }

          await msgConsumer.stop();
          await runPromise;
          return { replicaBAcquiredAt40s };
        })
        .then(({ sut, result, spans }) => {
          assertEqual(renewCalls, 4);
          assertTrue(lastUpdated >= 40_000);
          assertEqual(result.replicaBAcquiredAt40s, false);

          spans
            .haveSpansNamed(EmmettSpans.processor.lock.renew.operation)
            .hasCount(4)
            .haveAttributes({
              [EmmettAttributes.processor.id]: processorId,
              [EmmettAttributes.processor.instanceId]: instanceA,
              [EmmettAttributes.processor.lock.key]: lockKey,
              [EmmettAttributes.processor.lock.renew.result]: 'renewed',
            });

          const renewSpans = sut.tracer.spans.filter(
            (s) => s.name === EmmettSpans.processor.lock.renew.operation,
          );
          assertEqual(renewSpans.length, 4);
          for (const span of renewSpans) {
            assertEqual(span.startOptions.kind ?? 'internal', 'internal');
            assertDeepEqual(
              Object.keys(span.attributes ?? {}).filter((k) =>
                k.startsWith('messaging.'),
              ),
              [],
            );
            assertEqual(span.logs?.length ?? 0, 0);
          }
        });
    });

    void it('records taken_over with zero logs, stops the taken-over processor, and stops a running consumer while leaving sibling processors active', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(0);
      const clock = { now: () => Date.now() };
      const processorId = uuid();
      const instanceA = `${processorId}:a`;
      const instanceB = `${processorId}:b`;
      let owner: string | null = null;
      let lastUpdated = 0;

      const makeLock = (
        instanceId: string,
      ): ProcessorLock<AnyMessageHandlerContext> => ({
        renewIntervalInMs: 10_000,
        tryAcquire: () => {
          const now = clock.now();
          if (
            owner === null ||
            owner === instanceId ||
            now - lastUpdated >= 30_000
          ) {
            owner = instanceId;
            lastUpdated = now;
            return Promise.resolve(true);
          }
          return Promise.resolve(false);
        },
        renew: (context) => {
          const renewed = owner === instanceId;
          if (renewed) lastUpdated = clock.now();
          context.observabilityScope?.setAttributes(
            {
              [EmmettAttributes.processor.id]: processorId,
              [EmmettAttributes.processor.instanceId]: instanceId,
              [EmmettAttributes.processor.lock.renew.result]: renewed
                ? 'renewed'
                : 'taken_over',
            },
            { target: 'currentSpan' },
          );
          return Promise.resolve(renewed);
        },
        release: () => {
          if (owner === instanceId) owner = null;
          return Promise.resolve();
        },
      });

      const lockA = makeLock(instanceA);
      const lockB = makeLock(instanceB);

      await givenObservability((config) => {
        const processorA = reactor<TestEvent>({
          processorId,
          processorInstanceId: instanceA,
          eachMessage: () => Promise.resolve(),
          lock: { lock: lockA },
          clock,
          observability: config,
        });

        const source = pollingMessageSource<TestEvent>({
          pullingFrequencyInMs: 250,
          backoff: { initialInMs: 250, maxInMs: 250 },
          readBatch: () => ({
            messages: [],
            currentCheckpoint: null,
            areMessagesLeft: false,
          }),
          readLastMessageCheckpoint: () => null,
        });

        const msgConsumer = consumer({
          source,
          processors: [processorA],
          reactorFactory: reactor,
          projectorFactory: reactor,
          workflowProcessorFactory: reactor,
          clock,
          observability: config,
        });

        return { msgConsumer, processorA };
      })
        .when(async ({ msgConsumer, processorA }) => {
          const runPromise = msgConsumer.start();
          await msgConsumer.whenStarted();
          assertTrue(processorA.isActive);

          lastUpdated = -35_000;
          const acquiredByB = await lockB.tryAcquire({
            session: {},
            observabilityScope: noopScope,
          });
          assertTrue(acquiredByB);

          await vi.advanceTimersByTimeAsync(10_500);
          await runPromise;

          return { isActive: processorA.isActive };
        })
        .then(({ result, spans }) => {
          assertFalse(result.isActive);
          spans
            .hasSingleSpanNamed(EmmettSpans.processor.lock.renew.operation)
            .hasAttributes({
              [EmmettAttributes.processor.lock.renew.result]: 'taken_over',
            })
            .noLogs();
        });

      owner = null;
      lastUpdated = 0;
      const siblingHandled: number[] = [];
      const takenOverHandled: number[] = [];
      const pendingMessages: ReturnType<typeof testMessage>[] = [];

      const siblingSource = pollingMessageSource<TestEvent>({
        pullingFrequencyInMs: 250,
        backoff: { initialInMs: 250, maxInMs: 250 },
        readBatch: () => {
          const messages = pendingMessages.splice(0, pendingMessages.length);
          return {
            messages,
            currentCheckpoint:
              messages[messages.length - 1]?.metadata.checkpoint ?? null,
            areMessagesLeft: false,
          };
        },
        readLastMessageCheckpoint: () => null,
      });

      const lockA2 = makeLock(instanceA);
      const lockB2 = makeLock(instanceB);

      const takenOverProcessor = reactor<TestEvent>({
        processorId,
        processorInstanceId: instanceA,
        eachMessage: (msg) => {
          takenOverHandled.push(msg.data.counter);
          return Promise.resolve();
        },
        lock: { lock: lockA2 },
        clock,
      });

      const siblingProcessor = reactor<TestEvent>({
        processorId: `${processorId}:sibling`,
        eachMessage: (msg) => {
          siblingHandled.push(msg.data.counter);
          return Promise.resolve();
        },
        clock,
      });

      const multiConsumer = consumer({
        source: siblingSource,
        processors: [takenOverProcessor, siblingProcessor],
        reactorFactory: reactor,
        projectorFactory: reactor,
        workflowProcessorFactory: reactor,
        clock,
      });

      const multiRun = multiConsumer.start();
      await multiConsumer.whenStarted();

      lastUpdated = clock.now() - 35_000;
      assertTrue(
        await lockB2.tryAcquire({
          session: {},
          observabilityScope: noopScope,
        }),
      );

      await vi.advanceTimersByTimeAsync(10_500);
      assertFalse(takenOverProcessor.isActive);
      assertTrue(siblingProcessor.isActive);

      pendingMessages.push(testMessage(42));
      await vi.advanceTimersByTimeAsync(500);

      assertDeepEqual(takenOverHandled, []);
      assertDeepEqual(siblingHandled, [42]);

      await multiConsumer.stop();
      await multiRun;
    });

    void it('rolls back projection writes, skips retries, and stops without advancing checkpoint on TAKEN_OVER', async () => {
      const processorId = uuid();
      const instanceA = `${processorId}:a`;
      const instanceB = `${processorId}:b`;
      let owner = instanceA;
      let committedRows: number[] = [];
      let pendingRows: number[] = [];
      let storedCheckpoint: ProcessorCheckpoint | null = null;
      let handlerCalls = 0;

      const handlerStarted = asyncAwaiter<void>();
      const allowHandlerFinish = asyncAwaiter<void>();

      const processingScope: MessageProcessingScope = async (
        handler,
        partialContext,
      ) => {
        pendingRows = [...committedRows];
        const result = await defaultProcessingMessageProcessingScope(
          handler,
          partialContext,
        );
        if (!MessageProcessor.result.isError(result)) {
          committedRows = [...pendingRows];
        }
        return result;
      };

      const checkpointer: Checkpointer<
        TestEvent,
        {
          streamName: string;
          messageId: string;
          checkpoint: ProcessorCheckpoint;
          globalPosition: bigint;
          streamPosition: bigint;
        }
      > = {
        read: () => Promise.resolve({ lastCheckpoint: storedCheckpoint }),
        store: (options) => {
          if (
            options.processorInstanceId &&
            options.processorInstanceId !== owner
          ) {
            return Promise.resolve({
              success: false,
              reason: 'TAKEN_OVER',
            });
          }
          storedCheckpoint = options.message.metadata.checkpoint;
          return Promise.resolve({
            success: true,
            newCheckpoint: storedCheckpoint,
          });
        },
        reset: (options) => {
          storedCheckpoint =
            options.toPosition === undefined ||
            options.toPosition === 'BEGINNING'
              ? null
              : options.toPosition;
          return Promise.resolve({ lastCheckpoint: storedCheckpoint });
        },
      };

      const processorA = reactor({
        processorId,
        processorInstanceId: instanceA,
        checkpoints: checkpointer,
        processingScope,
        retry: { retries: 3, minTimeout: 1, maxTimeout: 5 },
        eachMessage: async (message) => {
          handlerCalls++;
          pendingRows.push(message.data.counter);
          handlerStarted.resolve();
          await allowHandlerFinish.wait;
        },
      });

      await processorA.start();

      const handlePromise = processorA.handle([testMessage(1)], {});
      await handlerStarted.wait;

      owner = instanceB;
      storedCheckpoint = bigIntProcessorCheckpoint(10n);
      allowHandlerFinish.resolve();

      const result = await handlePromise;

      assertDeepEqual(result, { type: 'STOP', reason: 'TAKEN_OVER' });
      assertEqual(handlerCalls, 1);
      assertDeepEqual(committedRows, []);
      assertEqual(storedCheckpoint, bigIntProcessorCheckpoint(10n));
      assertFalse(processorA.isActive);
    });

    void it('renews lock during a long-running batch handler, resets timer on checkpoint writes, and stops renewing after close', async () => {
      vi.useFakeTimers();
      let renewCalls = 0;
      let storedCheckpoint: ProcessorCheckpoint | null = null;
      const batchStarted = asyncAwaiter<void>();
      const releaseBatch = asyncAwaiter<void>();
      let pauseBatch = true;

      const lock: ProcessorLock = {
        renewIntervalInMs: 10_000,
        tryAcquire: () => Promise.resolve(true),
        renew: () => {
          renewCalls++;
          return Promise.resolve(true);
        },
        release: () => Promise.resolve(),
      };

      const checkpointer: Checkpointer<
        TestEvent,
        {
          streamName: string;
          messageId: string;
          checkpoint: ProcessorCheckpoint;
          globalPosition: bigint;
          streamPosition: bigint;
        }
      > = {
        read: () => Promise.resolve({ lastCheckpoint: storedCheckpoint }),
        store: (options) => {
          storedCheckpoint = options.message.metadata.checkpoint;
          return Promise.resolve({
            success: true,
            newCheckpoint: storedCheckpoint,
          });
        },
        reset: (options) => {
          storedCheckpoint =
            options.toPosition === undefined ||
            options.toPosition === 'BEGINNING'
              ? null
              : options.toPosition;
          return Promise.resolve({ lastCheckpoint: storedCheckpoint });
        },
      };

      const processor = reactor({
        processorId: uuid(),
        checkpoints: checkpointer,
        lock: { lock },
        clock: { now: () => Date.now() },
        eachMessage: async () => {
          if (pauseBatch) {
            batchStarted.resolve();
            await releaseBatch.wait;
          }
        },
      });

      await processor.start();

      const handlePromise = processor.handle([testMessage(1)], {});
      await batchStarted.wait;

      await vi.advanceTimersByTimeAsync(25_000);
      assertEqual(renewCalls, 2);

      pauseBatch = false;
      releaseBatch.resolve();
      await handlePromise;

      await vi.advanceTimersByTimeAsync(5_000);
      await processor.handle([testMessage(2)], {});
      await vi.advanceTimersByTimeAsync(5_000);
      await processor.handle([testMessage(3)], {});
      assertEqual(renewCalls, 2);

      await processor.close();

      await vi.advanceTimersByTimeAsync(30_000);
      assertEqual(renewCalls, 2);
    });

    void it('falls back to 100_000 ms renewal interval when custom lock omits renewIntervalInMs', async () => {
      vi.useFakeTimers();
      let renewCalls = 0;
      const batchStarted = asyncAwaiter<void>();
      const releaseBatch = asyncAwaiter<void>();

      const lock: ProcessorLock = {
        tryAcquire: () => Promise.resolve(true),
        renew: () => {
          renewCalls++;
          return Promise.resolve(true);
        },
        release: () => Promise.resolve(),
      };

      const processor = reactor<TestEvent>({
        processorId: uuid(),
        lock: { lock },
        clock: { now: () => Date.now() },
        eachMessage: async () => {
          batchStarted.resolve();
          await releaseBatch.wait;
        },
      });

      await processor.start();

      const handlePromise = processor.handle([testMessage(1)], {});
      await batchStarted.wait;

      await vi.advanceTimersByTimeAsync(99_999);
      assertEqual(renewCalls, 0);

      await vi.advanceTimersByTimeAsync(1);
      assertEqual(renewCalls, 1);

      releaseBatch.resolve();
      await handlePromise;
      await processor.close();
    });

    void it('retries transient lock renewal errors with DefaultProcessorLockRenewRetryOptions and recovers', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(0);
      let renewCalls = 0;

      const lock: ProcessorLock = {
        renewIntervalInMs: 10_000,
        tryAcquire: () => Promise.resolve(true),
        renew: () => {
          renewCalls++;
          if (renewCalls < 3) {
            return Promise.reject(new TransientError('temporary outage'));
          }
          return Promise.resolve(true);
        },
        release: () => Promise.resolve(),
      };

      await givenObservability((config) =>
        reactor<TestEvent>({
          processorId: uuid(),
          lock: { lock },
          eachMessage: () => Promise.resolve(),
          clock: { now: () => Date.now() },
          observability: config,
        }),
      )
        .when(async (processor) => {
          await processor.start();
          await vi.advanceTimersByTimeAsync(15_000);
          const activeAfterRecovery = processor.isActive;
          const callsAfterRecovery = renewCalls;

          await vi.advanceTimersByTimeAsync(10_000);
          const callsAfterNextInterval = renewCalls;
          await processor.close();

          return {
            activeAfterRecovery,
            callsAfterRecovery,
            callsAfterNextInterval,
          };
        })
        .then(({ result, spans }) => {
          assertTrue(result.activeAfterRecovery);
          assertEqual(result.callsAfterRecovery, 3);
          assertEqual(result.callsAfterNextInterval, 4);

          spans
            .haveSpansNamed(EmmettSpans.processor.lock.renew.operation)
            .hasCount(2);
          spans
            .logged(
              'warn',
              `${EmmettSpans.processor.lock.renew.operation}.retry`,
            )
            .loggedCount(2, 'warn')
            .loggedCount(0, 'error');
        });
    });

    void it('logs exception once, stays active, and waits renewIntervalInMs when transient renewal retries exhaust, and honors renewRetry: NoRetries', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(0);
      let renewCalls = 0;

      const lock: ProcessorLock = {
        renewIntervalInMs: 10_000,
        tryAcquire: () => Promise.resolve(true),
        renew: () => {
          renewCalls++;
          return Promise.reject(new TransientError('db unreachable'));
        },
        release: () => Promise.resolve(),
      };

      await givenObservability((config) =>
        reactor<TestEvent>({
          processorId: uuid(),
          lock: {
            lock,
            renewRetry: {
              retries: 2,
              minTimeout: 50,
              maxTimeout: 50,
              randomize: false,
            },
          },
          eachMessage: () => Promise.resolve(),
          clock: { now: () => Date.now() },
          observability: config,
        }),
      )
        .when(async (processor) => {
          await processor.start();
          await vi.advanceTimersByTimeAsync(10_200);
          const activeAfterExhaustion = processor.isActive;
          const callsAfterFirstCycle = renewCalls;

          await vi.advanceTimersByTimeAsync(9_500);
          const callsBeforeNextInterval = renewCalls;

          await vi.advanceTimersByTimeAsync(1_000);
          const callsAfterSecondCycle = renewCalls;

          await processor.close();
          return {
            activeAfterExhaustion,
            callsAfterFirstCycle,
            callsBeforeNextInterval,
            callsAfterSecondCycle,
          };
        })
        .then(({ result, spans }) => {
          assertTrue(result.activeAfterExhaustion);
          assertEqual(result.callsAfterFirstCycle, 3);
          assertEqual(result.callsBeforeNextInterval, 3);
          assertEqual(result.callsAfterSecondCycle, 6);

          spans
            .haveSpansNamed(EmmettSpans.processor.lock.renew.operation)
            .hasCount(2);
          spans
            .logged(
              'warn',
              `${EmmettSpans.processor.lock.renew.operation}.retry`,
            )
            .logged(
              'error',
              `${EmmettSpans.processor.lock.renew.operation}.exception`,
            )
            .loggedCount(4, 'warn')
            .loggedCount(2, 'error');
        });

      let noRetryCalls = 0;
      const noRetryLock: ProcessorLock = {
        renewIntervalInMs: 10_000,
        tryAcquire: () => Promise.resolve(true),
        renew: () => {
          noRetryCalls++;
          return Promise.reject(new TransientError('no retries transient'));
        },
        release: () => Promise.resolve(),
      };

      await givenObservability((config) =>
        reactor<TestEvent>({
          processorId: uuid(),
          lock: { lock: noRetryLock, renewRetry: NoRetries },
          eachMessage: () => Promise.resolve(),
          clock: { now: () => Date.now() },
          observability: config,
        }),
      )
        .when(async (processor) => {
          await processor.start();
          await vi.advanceTimersByTimeAsync(10_000);
          const activeAfterNoRetry = processor.isActive;
          const callsAfterFirst = noRetryCalls;
          await processor.close();
          return { activeAfterNoRetry, callsAfterFirst };
        })
        .then(({ result, spans }) => {
          assertTrue(result.activeAfterNoRetry);
          assertEqual(result.callsAfterFirst, 1);
          spans
            .hasSingleSpanNamed(EmmettSpans.processor.lock.renew.operation)
            .logged(
              'error',
              `${EmmettSpans.processor.lock.renew.operation}.exception`,
            )
            .loggedCount(1);
        });
    });

    void it('does not retry non-transient renewal errors, logs exception, and stops only that processor while sibling processors keep running', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(0);
      const clock = { now: () => Date.now() };
      let renewCalls = 0;
      const failingHandled: number[] = [];
      const siblingHandled: number[] = [];
      const pendingMessages: ReturnType<typeof testMessage>[] = [];

      const throwingLock: ProcessorLock = {
        renewIntervalInMs: 10_000,
        tryAcquire: () => Promise.resolve(true),
        renew: () => {
          renewCalls++;
          return Promise.reject(new EmmettError('fatal non-transient failure'));
        },
        release: () => Promise.resolve(),
      };

      await givenObservability((config) => {
        const failingProcessor = reactor<TestEvent>({
          processorId: uuid(),
          lock: { lock: throwingLock },
          eachMessage: (msg) => {
            failingHandled.push(msg.data.counter);
            return Promise.resolve();
          },
          clock,
          observability: config,
        });

        const siblingProcessor = reactor<TestEvent>({
          processorId: uuid(),
          eachMessage: (msg) => {
            siblingHandled.push(msg.data.counter);
            return Promise.resolve();
          },
          clock,
          observability: config,
        });

        const source = pollingMessageSource<TestEvent>({
          pullingFrequencyInMs: 250,
          backoff: { initialInMs: 250, maxInMs: 250 },
          readBatch: () => {
            const messages = pendingMessages.splice(0, pendingMessages.length);
            return {
              messages,
              currentCheckpoint:
                messages[messages.length - 1]?.metadata.checkpoint ?? null,
              areMessagesLeft: false,
            };
          },
          readLastMessageCheckpoint: () => null,
        });

        const msgConsumer = consumer({
          source,
          processors: [failingProcessor, siblingProcessor],
          reactorFactory: reactor,
          projectorFactory: reactor,
          workflowProcessorFactory: reactor,
          clock,
          observability: config,
        });

        return { msgConsumer, failingProcessor, siblingProcessor };
      })
        .when(async ({ msgConsumer, failingProcessor, siblingProcessor }) => {
          const runPromise = msgConsumer.start();
          await msgConsumer.whenStarted();

          await vi.advanceTimersByTimeAsync(10_500);
          const failingActive = failingProcessor.isActive;
          const siblingActive = siblingProcessor.isActive;

          pendingMessages.push(testMessage(7));
          await vi.advanceTimersByTimeAsync(500);

          await msgConsumer.stop();
          await runPromise;

          return { failingActive, siblingActive };
        })
        .then(({ result, spans }) => {
          assertEqual(renewCalls, 1);
          assertFalse(result.failingActive);
          assertTrue(result.siblingActive);
          assertDeepEqual(failingHandled, []);
          assertDeepEqual(siblingHandled, [7]);

          spans
            .hasSingleSpanNamed(EmmettSpans.processor.lock.renew.operation)
            .logged(
              'error',
              `${EmmettSpans.processor.lock.renew.operation}.exception`,
            )
            .loggedCount(1);
        });
    });

    void it('preserves 2-method locks without renew and re-acquires lock when restarted after close', async () => {
      vi.useFakeTimers();
      let acquireCalls = 0;
      let storedCheckpoint: ProcessorCheckpoint | null = null;

      const twoMethodLock: ProcessorLock = {
        tryAcquire: () => {
          acquireCalls++;
          return Promise.resolve(true);
        },
        release: () => Promise.resolve(),
      };

      const checkpointer: Checkpointer<
        TestEvent,
        {
          streamName: string;
          messageId: string;
          checkpoint: ProcessorCheckpoint;
          globalPosition: bigint;
          streamPosition: bigint;
        }
      > = {
        read: () => Promise.resolve({ lastCheckpoint: storedCheckpoint }),
        store: (options) => {
          storedCheckpoint = options.message.metadata.checkpoint;
          return Promise.resolve({
            success: true,
            newCheckpoint: storedCheckpoint,
          });
        },
        reset: (options) => {
          storedCheckpoint =
            options.toPosition === undefined ||
            options.toPosition === 'BEGINNING'
              ? null
              : options.toPosition;
          return Promise.resolve({ lastCheckpoint: storedCheckpoint });
        },
      };

      const processor = reactor({
        processorId: uuid(),
        checkpoints: checkpointer,
        lock: { lock: twoMethodLock },
        eachMessage: () => Promise.resolve(),
        clock: { now: () => Date.now() },
      });

      await processor.start();
      await vi.advanceTimersByTimeAsync(200_000);
      assertTrue(processor.isActive);
      await processor.handle([testMessage(1)], {});
      await processor.close();

      await processor.start();
      assertEqual(acquireCalls, 2);
      assertTrue(processor.isActive);
      await processor.close();
    });
  });
});
