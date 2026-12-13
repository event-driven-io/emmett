import { ObservabilitySpec, noopScope } from '@event-driven-io/almanac';
import { v7 as uuid } from 'uuid';
import { afterEach, describe, it, vi } from 'vitest';
import { consumer } from '../consumers';
import { pollingMessageSource } from '../consumers/messageSources';
import { EmmettError } from '../errors';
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
import { asyncAwaiter } from '../utils';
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

    void it('returns false, records taken_over with zero logs, and stops Replica A cleanly after takeover', async () => {
      let now = 0;
      const clock = { now: () => now };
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

      await givenObservability((config) =>
        reactor<TestEvent>({
          processorId,
          processorInstanceId: instanceA,
          eachMessage: () => Promise.resolve(),
          lock: { lock: lockA },
          clock,
          observability: config,
        }),
      )
        .when(async (processorA) => {
          await processorA.start();
          assertTrue(processorA.isActive);

          now = 30_001;
          const acquiredByB = await lockB.tryAcquire({
            session: {},
            observabilityScope: noopScope,
          });
          assertTrue(acquiredByB);

          const renewed = await processorA.renewLock?.();
          return { renewed, isActive: processorA.isActive };
        })
        .then(({ result, spans }) => {
          assertEqual(result.renewed, false);
          assertFalse(result.isActive);
          spans
            .hasSingleSpanNamed(EmmettSpans.processor.lock.renew.operation)
            .hasAttributes({
              [EmmettAttributes.processor.lock.renew.result]: 'taken_over',
            })
            .noLogs();
        });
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

    void it('renews lock during a long-running batch handler and stops renewing after completion', async () => {
      vi.useFakeTimers();
      let renewCalls = 0;
      const batchStarted = asyncAwaiter<void>();
      const releaseBatch = asyncAwaiter<void>();

      const lock: ProcessorLock = {
        renewIntervalInMs: 10_000,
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

      await vi.advanceTimersByTimeAsync(25_000);
      assertEqual(renewCalls, 2);

      releaseBatch.resolve();
      await handlePromise;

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
    });

    void it('emits emmett.processor.lock.renew.exception error log when renew throws and preserves 2-method locks', async () => {
      let now = 0;
      const clock = { now: () => now };

      const twoMethodLock: ProcessorLock = {
        tryAcquire: () => Promise.resolve(true),
        release: () => Promise.resolve(),
      };
      const twoMethodProcessor = reactor<TestEvent>({
        processorId: uuid(),
        lock: { lock: twoMethodLock },
        eachMessage: () => Promise.resolve(),
        clock,
      });
      await twoMethodProcessor.start();
      now = 200_000;
      assertEqual(await twoMethodProcessor.renewLock?.(), true);
      await twoMethodProcessor.close();

      now = 0;
      const throwingLock: ProcessorLock = {
        renewIntervalInMs: 10_000,
        tryAcquire: () => Promise.resolve(true),
        renew: () => Promise.reject(new EmmettError('renew failed')),
        release: () => Promise.resolve(),
      };

      await givenObservability((config) =>
        reactor<TestEvent>({
          processorId: uuid(),
          lock: { lock: throwingLock },
          eachMessage: () => Promise.resolve(),
          clock,
          observability: config,
        }),
      )
        .when(async (processor) => {
          await processor.start();
          now = 10_000;
          await assertRejects(
            processor.renewLock!(),
            (err: EmmettError) => err.message === 'renew failed',
          );
        })
        .then(({ spans }) => {
          spans
            .hasSingleSpanNamed(EmmettSpans.processor.lock.renew.operation)
            .logged(
              'error',
              `${EmmettSpans.processor.lock.renew.operation}.exception`,
            )
            .loggedCount(1);
        });
    });
  });
});
