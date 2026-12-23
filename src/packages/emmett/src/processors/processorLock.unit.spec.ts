import {
  ObservabilitySpec,
  type ObservabilityTestConfig,
} from '@event-driven-io/almanac';
import { v7 as uuid } from 'uuid';
import { describe, expectTypeOf, it } from 'vitest';
import { consumer } from '../consumers';
import { pollingMessageSource } from '../consumers/messageSources';
import { EmmettError, isTransientError, TransientError } from '../errors';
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
import { asyncAwaiter, Clock, Scheduler } from '../utils';
import { NoRetries } from '../resiliency';
import {
  bigIntProcessorCheckpoint,
  type Checkpointer,
  type ProcessorCheckpoint,
} from './checkpoints';
import { inMemoryCheckpointer } from './inMemoryProcessors';
import type {
  LockAcquisitionPolicy,
  ProcessorLock,
  ProcessorLockOwner,
} from './processorLock';
import {
  defaultProcessingMessageProcessingScope,
  MessageProcessor,
  reactor,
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
  const givenObservability = ObservabilitySpec.for({
    naming: {
      ...EmmettTelemetryNaming,
      externalNames: ['almanac.scope.main'],
    },
  });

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
    assertEqual(1, lock.attempts);
  });

  void describe('retry policy', () => {
    void it('retries until acquired', async () => {
      const scheduler = Scheduler.fixed();
      const lock = inMemoryProcessorLock({ acquiresAfterAttempts: 2 });

      const processor = reactor<TestEvent>({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        scheduler,
        lock: {
          lock,
          acquisitionPolicy: {
            type: 'retry',
            retries: 5,
            minTimeout: 0,
          },
        },
      });

      const started = processor.start();
      await scheduler.advanceBy(10);
      await started;

      assertEqual(3, lock.attempts);
      assertTrue(lock.isHeld);
    });

    void it('retries when trying to acquire the lock throws', async () => {
      const scheduler = Scheduler.fixed();
      const lock = inMemoryProcessorLock();
      const acquire = lock.tryAcquire;
      let failures = 1;
      lock.tryAcquire = (context) =>
        failures-- > 0
          ? Promise.reject(new TransientError('Connection lost'))
          : acquire(context);

      const processor = reactor<TestEvent>({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        scheduler,
        lock: {
          lock,
          acquisitionPolicy: {
            type: 'retry',
            retries: 3,
            minTimeout: 0,
          },
        },
      });

      const started = processor.start();
      await scheduler.advanceBy(10);
      await started;

      assertEqual(1, lock.attempts);
      assertTrue(lock.isHeld);
    });

    void it('tries the lock each time in its own processing scope', async () => {
      const scheduler = Scheduler.fixed();
      const scopesOfTries: (number | undefined)[] = [];
      let scopes = 0;
      const lock: ProcessorLock = {
        tryAcquire: (context) => {
          scopesOfTries.push((context as { scope?: number }).scope);
          return Promise.resolve(scopesOfTries.length === 3);
        },
        release: () => Promise.resolve(),
      };

      const processor = reactor<TestEvent>({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        scheduler,
        processingScope: (handler, partialContext) => {
          const scope = ++scopes;
          return defaultProcessingMessageProcessingScope(
            (context) => handler(Object.assign(context, { scope })),
            partialContext,
          );
        },
        lock: {
          lock,
          acquisitionPolicy: { type: 'retry', retries: 5, minTimeout: 0 },
        },
      });

      const started = processor.start();
      await scheduler.advanceBy(10);
      await started;

      assertEqual(3, scopesOfTries.length);
      assertEqual(
        3,
        new Set(scopesOfTries.filter((scope) => scope !== undefined)).size,
      );
    });

    void it('waits a random time between minTimeout and twice minTimeout before the next attempt', async () => {
      const waits: number[] = [];

      for (let i = 0; i < 10; i++) {
        const clock = Clock.fixed(0);
        const scheduler = Scheduler.fixed(clock);
        const attemptedAt: number[] = [];
        const lock: ProcessorLock = {
          tryAcquire: () => {
            attemptedAt.push(clock.now());
            return Promise.resolve(attemptedAt.length === 2);
          },
          release: () => Promise.resolve(),
        };

        const processor = reactor<TestEvent>({
          processorId: uuid(),
          eachMessage: () => Promise.resolve(),
          clock,
          scheduler,
          lock: {
            lock,
            acquisitionPolicy: { type: 'retry', retries: 2, minTimeout: 1_000 },
          },
        });

        const started = processor.start();
        await scheduler.advanceBy(2_000);
        await started;

        waits.push(attemptedAt[1]! - attemptedAt[0]!);
      }

      assertTrue(waits.every((wait) => wait >= 1_000 && wait <= 2_000));
      assertTrue(new Set(waits).size > 1);
    });

    void it('waits on the processor scheduler between attempts', async () => {
      const scheduler = Scheduler.fixed();
      const lock = inMemoryProcessorLock({ acquiresAfterAttempts: 1 });

      const processor = reactor<TestEvent>({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        scheduler,
        lock: {
          lock,
          acquisitionPolicy: {
            type: 'retry',
            retries: 3,
            minTimeout: 60_000,
          },
        },
      });

      const started = processor.start();
      await scheduler.advanceBy(59_999);

      assertEqual(1, lock.attempts);
      assertEqual(1, scheduler.countPending());

      await scheduler.advanceBy(60_001);
      await started;

      assertEqual(2, lock.attempts);
      assertTrue(lock.isHeld);
    });

    void it('waits at least twice as long before each next attempt', async () => {
      const scheduler = Scheduler.fixed();
      const lock = inMemoryProcessorLock({ acquiresAfterAttempts: 2 });

      const processor = reactor<TestEvent>({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        scheduler,
        lock: {
          lock,
          acquisitionPolicy: {
            type: 'retry',
            retries: 3,
            minTimeout: 1_000,
          },
        },
      });

      const started = processor.start();
      await scheduler.advanceBy(2_999);

      assertEqual(2, lock.attempts);

      await scheduler.advanceBy(3_001);
      await started;

      assertEqual(3, lock.attempts);
      assertTrue(lock.isHeld);
    });

    void it('waits no longer than maxTimeout between attempts', async () => {
      const scheduler = Scheduler.fixed();
      const lock = inMemoryProcessorLock({ acquiresAfterAttempts: 3 });

      const processor = reactor<TestEvent>({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        scheduler,
        lock: {
          lock,
          acquisitionPolicy: {
            type: 'retry',
            retries: 4,
            minTimeout: 1_000,
            maxTimeout: 1_000,
          },
        },
      });

      const started = processor.start();
      await scheduler.advanceBy(1_000);
      assertEqual(2, lock.attempts);

      await scheduler.advanceBy(1_000);
      assertEqual(3, lock.attempts);

      await scheduler.advanceBy(1_000);
      await started;

      assertEqual(4, lock.attempts);
      assertTrue(lock.isHeld);
    });

    void it('throws once the retries are exhausted', async () => {
      const processorId = uuid();
      const scheduler = Scheduler.fixed();
      const lock = inMemoryProcessorLock({ acquires: false });

      const processor = reactor<TestEvent>({
        processorId,
        eachMessage: () => Promise.resolve(),
        scheduler,
        lock: {
          lock,
          acquisitionPolicy: {
            type: 'retry',
            retries: 3,
            minTimeout: 0,
          },
        },
      });

      const failed = assertRejects(
        processor.start(),
        (error: EmmettError) =>
          error instanceof EmmettError &&
          error.message ===
            `Failed to acquire lock for processor '${processorId}'`,
      );
      await scheduler.advanceBy(10);
      await failed;

      assertEqual(3, lock.attempts);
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

      assertEqual(1, lock.attempts);
    });

    void it.each([
      {
        label: 'deprecated flat retries: 3',
        policy: { type: 'retry' as const, retries: 3, minTimeout: 0 },
        expectedAttempts: 3,
      },
      {
        label: 'nested retry.retries: 3',
        policy: {
          type: 'retry' as const,
          retry: { retries: 3, minTimeout: 0 },
        },
        expectedAttempts: 4,
      },
      {
        label: 'nested retry.retries: 3 overriding flat retries: 10',
        policy: {
          type: 'retry' as const,
          retry: { retries: 3, minTimeout: 0 },
          retries: 10,
        },
        expectedAttempts: 4,
      },
    ])(
      'tries the expected number of times for $label',
      async ({ policy, expectedAttempts }) => {
        const processorId = uuid();
        const scheduler = Scheduler.fixed();
        const lock = inMemoryProcessorLock({ acquires: false });

        await using processor = reactor<TestEvent>({
          processorId,
          eachMessage: () => Promise.resolve(),
          scheduler,
          lock: { lock, acquisitionPolicy: policy },
        });

        const failed = assertRejects(
          processor.start(),
          (error: unknown) =>
            error instanceof EmmettError && error.message.includes(processorId),
        );
        await scheduler.advanceBy(100);
        await failed;

        assertEqual(expectedAttempts, lock.attempts);
      },
    );

    void it('retries a held lock even when shouldRetryError returns false', async () => {
      const scheduler = Scheduler.fixed();
      const lock = inMemoryProcessorLock({ acquiresAfterAttempts: 2 });

      await using processor = reactor<TestEvent>({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        scheduler,
        lock: {
          lock,
          acquisitionPolicy: {
            type: 'retry',
            retry: {
              retries: 5,
              minTimeout: 10,
              randomize: false,
              shouldRetryError: () => false,
            },
          },
        },
      });

      const started = processor.start();
      await scheduler.advanceBy(1_000);
      await started;

      assertEqual(3, lock.attempts);
      assertTrue(lock.isHeld);
    });

    void it('supports nested AsyncRetryOptions and deprecated flat fields in LockAcquisitionPolicy types', () => {
      expectTypeOf<{
        type: 'retry';
        retry: { retries: number; maxRetryTime?: number };
      }>().toExtend<LockAcquisitionPolicy>();
      expectTypeOf<{
        type: 'retry';
        retries: number;
        minTimeout?: number;
        maxTimeout?: number;
      }>().toExtend<LockAcquisitionPolicy>();
      expectTypeOf<{
        type: 'retry';
        retry: { retries: number };
        retries: number;
      }>().toExtend<LockAcquisitionPolicy>();
      expectTypeOf<ProcessorLock['timeoutInMs']>().toEqualTypeOf<
        number | undefined
      >();
    });
  });

  void describe('default lock acquisition wait', () => {
    void it('retries a held lock with timeoutInMs past timeoutInMs and acquires before timeoutInMs + renewIntervalInMs', async () => {
      const clock = Clock.fixed(0);
      const scheduler = Scheduler.fixed(clock);
      let held = true;
      let attempts = 0;

      await using processor = reactor<TestEvent>({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        clock,
        scheduler,
        lock: {
          lock: {
            timeoutInMs: 30_000,
            renewIntervalInMs: 10_000,
            tryAcquire: () => {
              attempts++;
              return Promise.resolve(!held);
            },
            release: () => Promise.resolve(),
          },
        },
      });

      const starting = processor.start();
      await scheduler.advanceBy(32_000);
      assertFalse(processor.isActive);
      assertEqual(1, scheduler.countPending());
      assertTrue(attempts > 1);

      held = false;
      await scheduler.advanceBy(8_000);
      await starting;

      assertTrue(processor.isActive);
    });

    void it('uses DefaultProcessorLockRenewIntervalInMs when timeoutInMs is set without renewIntervalInMs', async () => {
      const clock = Clock.fixed(0);
      const scheduler = Scheduler.fixed(clock);
      let held = true;
      let attempts = 0;

      await using processor = reactor<TestEvent>({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        clock,
        scheduler,
        lock: {
          lock: {
            timeoutInMs: 30_000,
            tryAcquire: () => {
              attempts++;
              return Promise.resolve(!held);
            },
            release: () => Promise.resolve(),
          },
        },
      });

      const starting = processor.start();
      await scheduler.advanceBy(60_000);
      assertFalse(processor.isActive);
      assertEqual(1, scheduler.countPending());
      assertTrue(attempts > 1);

      held = false;
      await scheduler.advanceBy(10_000);
      await starting;

      assertTrue(processor.isActive);
    });

    void it.each([
      {
        label: 'default lock wait timeout',
        policy: undefined,
        beforeEndMs: 35_000,
        finishMs: 15_000,
        expectRetries: true,
      },
      {
        label: 'explicit fail policy',
        policy: { type: 'fail' as const },
        beforeEndMs: 0,
        finishMs: 0,
        expectRetries: false,
      },
      {
        label: 'exhausted retries',
        policy: {
          type: 'retry' as const,
          retry: { retries: 2, minTimeout: 10, randomize: false },
        },
        beforeEndMs: 10,
        finishMs: 1_000,
        expectRetries: true,
      },
    ])(
      'rejects with EmmettError naming the processor and records error on the start span for $label',
      async ({ policy, beforeEndMs, finishMs, expectRetries }) => {
        const clock = Clock.fixed(0);
        const scheduler = Scheduler.fixed(clock);
        const processorId = 'orders-lock-give-up';
        let attempts = 0;
        let pendingBeforeEnd = 0;

        await givenObservability((config) => ({
          processor: reactor<TestEvent>({
            processorId,
            eachMessage: () => Promise.resolve(),
            clock,
            scheduler,
            observability: config,
            lock: {
              acquisitionPolicy: policy,
              lock: {
                timeoutInMs: 30_000,
                renewIntervalInMs: 10_000,
                tryAcquire: () => {
                  attempts++;
                  return Promise.resolve(false);
                },
                release: () => Promise.resolve(),
              },
            },
          }),
        }))
          .when(async ({ processor }) => {
            const starting = processor.start();
            const settled = starting.then(
              () => undefined,
              (error: unknown) => ({ error }),
            );
            if (beforeEndMs > 0) {
              await scheduler.advanceBy(beforeEndMs);
              pendingBeforeEnd = scheduler.countPending();
            }
            if (finishMs > 0) {
              await scheduler.advanceBy(finishMs);
            }
            const outcome = await settled;
            if (outcome) throw outcome.error;
          })
          .thenThrows(({ error, spans }) => {
            assertTrue(error instanceof EmmettError);
            assertTrue((error as EmmettError).message.includes(processorId));
            if (expectRetries) {
              assertEqual(1, pendingBeforeEnd);
              assertTrue(attempts > 1);
            } else {
              assertEqual(1, attempts);
            }
            spans
              .hasSingleSpanNamed(EmmettSpans.processor.start.operation)
              .hasError(error);
          });
      },
    );

    void it('logs warn emmett.processor.lock.acquire.retry for each held-lock retry before succeeding', async () => {
      const clock = Clock.fixed(0);
      const scheduler = Scheduler.fixed(clock);
      let attempts = 0;

      await givenObservability((config) => ({
        processor: reactor<TestEvent>({
          processorId: 'orders-held-retry-log',
          eachMessage: () => Promise.resolve(),
          clock,
          scheduler,
          observability: config,
          lock: {
            lock: {
              timeoutInMs: 30_000,
              renewIntervalInMs: 10_000,
              tryAcquire: () => {
                attempts++;
                return Promise.resolve(attempts === 3);
              },
              release: () => Promise.resolve(),
            },
          },
        }),
      }))
        .when(async ({ processor }) => {
          const starting = processor.start();
          await scheduler.advanceBy(5_000);
          await starting;
          await processor.close();
        })
        .then(({ spans }) => {
          assertEqual(3, attempts);
          spans
            .hasSingleSpanNamed(EmmettSpans.processor.lock.acquire.operation)
            .logged('warn', 'emmett.processor.lock.acquire.retry', {
              attributes: { [EmmettAttributes.processor.retry.attempt]: 1 },
            })
            .logged('warn', 'emmett.processor.lock.acquire.retry', {
              attributes: { [EmmettAttributes.processor.retry.attempt]: 2 },
            })
            .loggedCount(2);
        });
    });

    void it('retries transient lock errors within the default wait and logs warn retries', async () => {
      const clock = Clock.fixed(0);
      const scheduler = Scheduler.fixed(clock);
      let attempts = 0;

      await givenObservability((config) => ({
        processor: reactor<TestEvent>({
          processorId: 'orders-transient-acquire',
          eachMessage: () => Promise.resolve(),
          clock,
          scheduler,
          observability: config,
          lock: {
            lock: {
              timeoutInMs: 30_000,
              renewIntervalInMs: 10_000,
              tryAcquire: () => {
                attempts++;
                if (attempts <= 2) {
                  return Promise.reject(
                    new TransientError('database restarting'),
                  );
                }
                return Promise.resolve(true);
              },
              release: () => Promise.resolve(),
            },
          },
        }),
      }))
        .when(async ({ processor }) => {
          const starting = processor.start();
          await scheduler.advanceBy(5_000);
          await starting;
          await processor.close();
        })
        .then(({ spans }) => {
          assertEqual(3, attempts);
          spans
            .hasSingleSpanNamed(EmmettSpans.processor.lock.acquire.operation)
            .logged('warn', 'emmett.processor.lock.acquire.retry', {
              attributes: { [EmmettAttributes.processor.retry.attempt]: 1 },
            })
            .logged('warn', 'emmett.processor.lock.acquire.retry', {
              attributes: { [EmmettAttributes.processor.retry.attempt]: 2 },
            })
            .loggedCount(2);
        });
    });

    void it('ends the default wait immediately on a non-transient error and wraps it with EmmettError.mapFrom', async () => {
      const clock = Clock.fixed(0);
      const scheduler = Scheduler.fixed(clock);
      let attempts = 0;

      await using processor = reactor<TestEvent>({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        clock,
        scheduler,
        lock: {
          lock: {
            timeoutInMs: 30_000,
            renewIntervalInMs: 10_000,
            tryAcquire: () => {
              attempts++;
              return Promise.reject(new Error('permission denied'));
            },
            release: () => Promise.resolve(),
          },
        },
      });

      await assertRejects(
        processor.start(),
        (error: unknown) =>
          error instanceof EmmettError &&
          error.message === 'permission denied' &&
          !isTransientError(error),
      );
      assertEqual(1, attempts);
      assertEqual(0, scheduler.countPending());
    });

    void it('retries and preserves ServiceUnavailable when a Dumbo-shaped transient error outlasts the 40-second default wait', async () => {
      const clock = Clock.fixed(0);
      const scheduler = Scheduler.fixed(clock);
      const connectionError = Object.assign(new Error('connection refused'), {
        errorCode: EmmettError.Codes.ServiceUnavailable,
      });
      let attempts = 0;

      await using processor = reactor<TestEvent>({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        clock,
        scheduler,
        lock: {
          lock: {
            timeoutInMs: 30_000,
            renewIntervalInMs: 10_000,
            tryAcquire: () => {
              attempts++;
              return Promise.reject(connectionError);
            },
            release: () => Promise.resolve(),
          },
        },
      });

      const failed = assertRejects(
        processor.start(),
        (error: unknown) =>
          error instanceof EmmettError &&
          error.status === EmmettError.Codes.ServiceUnavailable &&
          isTransientError(error) &&
          error.message === 'connection refused',
      );
      await scheduler.advanceBy(35_000);
      assertEqual(1, scheduler.countPending());
      assertTrue(attempts > 1);

      await scheduler.advanceBy(15_000);
      await failed;
    });

    void it.each([
      {
        label: 'default lock wait',
        policy: undefined,
      },
      {
        label: 'explicit retry policy',
        policy: {
          type: 'retry' as const,
          retry: { retries: 99, minTimeout: 5_000 },
        },
      },
    ])(
      'ends the lock wait immediately on stop under $label, resolves start to undefined, and records cancelled on the start span',
      async ({ policy }) => {
        const clock = Clock.fixed(0);
        const scheduler = Scheduler.fixed(clock);
        const processorId = 'orders-cancelled-start';
        let acquireCalls = 0;
        let releaseCalls = 0;

        await givenObservability((config) => ({
          processor: reactor<TestEvent>({
            processorId,
            eachMessage: () => Promise.resolve(),
            clock,
            scheduler,
            observability: config,
            lock: {
              acquisitionPolicy: policy,
              lock: {
                timeoutInMs: 30_000,
                renewIntervalInMs: 10_000,
                tryAcquire: () => {
                  acquireCalls++;
                  return Promise.resolve(false);
                },
                release: () => {
                  releaseCalls++;
                  return Promise.resolve();
                },
              },
            },
          }),
        }))
          .when(async ({ processor }) => {
            const order: string[] = [];
            const starting = processor.start().then((position) => {
              order.push('start-settled');
              return position;
            });
            await scheduler.whenPending();
            const pendingBeforeStop = scheduler.countPending();

            const stopping = processor.stop().then(() => {
              order.push('stop-settled');
            });
            const position = await starting;
            await stopping;
            return {
              position,
              order,
              pendingBeforeStop,
              isActive: processor.isActive,
            };
          })
          .then(
            ({
              result: { position, order, pendingBeforeStop, isActive },
              spans,
            }) => {
              assertEqual(1, pendingBeforeStop);
              assertEqual(undefined, position);
              assertDeepEqual(['start-settled', 'stop-settled'], order);
              assertFalse(isActive);
              assertEqual(1, acquireCalls);
              assertEqual(0, releaseCalls);
              assertEqual(0, scheduler.countPending());
              spans
                .hasSingleSpanNamed(EmmettSpans.processor.start.operation)
                .hasAttributes({
                  [EmmettAttributes.processor.start.result]: 'cancelled',
                })
                .hasNoError();
            },
          );
      },
    );

    void it('ends a transient-error lock retry wait immediately on stop and records cancelled without error', async () => {
      const clock = Clock.fixed(0);
      const scheduler = Scheduler.fixed(clock);
      let acquireCalls = 0;

      await givenObservability((config) => ({
        processor: reactor<TestEvent>({
          processorId: 'orders-cancelled-transient-wait',
          eachMessage: () => Promise.resolve(),
          clock,
          scheduler,
          observability: config,
          lock: {
            lock: {
              timeoutInMs: 30_000,
              renewIntervalInMs: 10_000,
              tryAcquire: () => {
                acquireCalls++;
                return Promise.reject(
                  new TransientError('database temporarily unavailable'),
                );
              },
              release: () => Promise.resolve(),
            },
          },
        }),
      }))
        .when(async ({ processor }) => {
          const starting = processor.start();
          await scheduler.whenPending();
          const pendingBeforeStop = scheduler.countPending();

          await processor.stop();
          const position = await starting;
          return { position, pendingBeforeStop, isActive: processor.isActive };
        })
        .then(
          ({ result: { position, pendingBeforeStop, isActive }, spans }) => {
            assertEqual(1, pendingBeforeStop);
            assertEqual(undefined, position);
            assertFalse(isActive);
            assertEqual(1, acquireCalls);
            assertEqual(0, scheduler.countPending());
            spans
              .hasSingleSpanNamed(EmmettSpans.processor.start.operation)
              .hasAttributes({
                [EmmettAttributes.processor.start.result]: 'cancelled',
              })
              .hasNoError();
          },
        );
    });

    void it.each(['stop', 'signal'] as const)(
      'releases the lock and records cancelled when tryAcquire resolves true after %s cancels start',
      async (cancelBy) => {
        const acquireEntered = asyncAwaiter<void>();
        const finishAcquire = asyncAwaiter<void>();
        let lockHeld = false;
        let releaseCalls = 0;

        await givenObservability((config) => ({
          processor: reactor<TestEvent>({
            processorId: `orders-abort-after-acquire-${cancelBy}`,
            eachMessage: () => Promise.resolve(),
            observability: config,
            lock: {
              lock: {
                timeoutInMs: 30_000,
                renewIntervalInMs: 10_000,
                tryAcquire: async () => {
                  acquireEntered.resolve();
                  await finishAcquire.wait;
                  lockHeld = true;
                  return true;
                },
                release: () => {
                  releaseCalls++;
                  lockHeld = false;
                  return Promise.resolve();
                },
              },
            },
          }),
        }))
          .when(async ({ processor }) => {
            const controller = new AbortController();
            const order: string[] = [];
            const starting = processor
              .start(cancelBy === 'signal' ? { signal: controller.signal } : {})
              .then((position) => {
                order.push('start-settled');
                return position;
              });
            await acquireEntered.wait;

            let stopPromise: Promise<void> | undefined;
            if (cancelBy === 'signal') {
              controller.abort();
            } else {
              stopPromise = processor.stop().then(() => {
                order.push('stop-settled');
              });
            }

            finishAcquire.resolve();
            const position = await starting;
            await stopPromise;
            return { position, order, isActive: processor.isActive };
          })
          .then(({ result: { position, order, isActive }, spans }) => {
            assertEqual(undefined, position);
            assertFalse(isActive);
            assertFalse(lockHeld);
            assertEqual(1, releaseCalls);
            if (cancelBy === 'stop') {
              assertDeepEqual(['start-settled', 'stop-settled'], order);
            }
            spans
              .hasSingleSpanNamed(EmmettSpans.processor.start.operation)
              .hasAttributes({
                [EmmettAttributes.processor.start.result]: 'cancelled',
              })
              .hasNoError();
          });
      },
    );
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

    assertDeepEqual(['acquire', 'onStart', 'checkpoint'], order);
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

    assertDeepEqual([], order);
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
      assertDeepEqual(['release', 'onClose'], order);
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
    type TestMetadata = {
      streamName: string;
      messageId: string;
      checkpoint: ProcessorCheckpoint;
      globalPosition: ProcessorCheckpoint;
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
        globalPosition: bigIntProcessorCheckpoint(BigInt(counter)),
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

    const emptySource = (readBatch?: () => void, scheduler?: Scheduler) =>
      pollingMessageSource<TestEvent, TestMetadata>({
        scheduler,
        pullingFrequencyInMs: 1,
        backoff: { initialInMs: 1, maxInMs: 1 },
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
      scheduler?: Scheduler,
    ) =>
      consumer({
        source,
        processors,
        reactorFactory: reactor,
        projectorFactory: reactor,
        workflowProcessorFactory: reactor,
        observability,
        scheduler,
      });

    void it('renews an idle lock once per renewal interval, not on every poll', async () => {
      const scheduler = Scheduler.fixed();
      const processorId = uuid();
      const lock = renewingLock();
      const polledAfterRenewals = asyncAwaiter<void>();
      let pollCount = 0;

      await givenObservability((config) =>
        consumerOf(
          emptySource(() => {
            pollCount++;
            if (lock.renewCalls === 2 && pollCount > 2)
              polledAfterRenewals.resolve();
          }, scheduler),
          [
            reactor<TestEvent, TestMetadata>({
              processorId,
              scheduler,
              eachMessage: () => {},
              lock: { lock },
              observability: config,
            }),
          ],
          config,
          scheduler,
        ),
      )
        .when(async (idleConsumer) => {
          void idleConsumer.start();
          await idleConsumer.whenStarted();
          await scheduler.advanceBy(2_000);
          await scheduler.advanceUntil(polledAfterRenewals.wait);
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
      const scheduler = Scheduler.fixed();
      const lock = renewingLock();
      const finishBatch = asyncAwaiter<void>();

      const processor = reactor<TestEvent, TestMetadata>({
        processorId: uuid(),
        scheduler,
        lock: { lock },
        eachMessage: () => finishBatch.wait,
      });

      await processor.start();
      const handling = processor.handle([testMessage(1)], {});
      await scheduler.advanceBy(1_000);
      assertEqual(1, lock.renewCalls);

      finishBatch.resolve();
      await handling;
      await processor.close();
      await scheduler.advanceBy(5_000);

      assertEqual(1, lock.renewCalls);
    });

    void it('does not notify onLockRenewed or schedule another renewal when closed while renewal is in flight', async () => {
      const scheduler = Scheduler.fixed();
      const renewStarted = asyncAwaiter<void>();
      const finishRenew = asyncAwaiter<boolean>();
      let notified = false;
      const lock = renewingLock(() => {
        renewStarted.resolve();
        return finishRenew.wait;
      });

      const processor = reactor<TestEvent, TestMetadata>({
        processorId: uuid(),
        scheduler,
        lock: { lock },
        hooks: {
          onLockRenewed: () => {
            notified = true;
            return Promise.resolve();
          },
        },
        eachMessage: () => {},
      });

      await processor.start();
      await scheduler.advanceBy(1_000);
      await renewStarted.wait;

      await processor.close();
      finishRenew.resolve(true);
      await scheduler.advanceBy(5_000);

      assertFalse(notified);
      assertEqual(1, lock.renewCalls);
      assertEqual(0, scheduler.countPending());
    });

    void it('resets the lock renewal timer when storing a checkpoint', async () => {
      const scheduler = Scheduler.fixed();
      const lock = renewingLock();

      await using processor = reactor<TestEvent, TestMetadata>({
        processorId: uuid(),
        scheduler,
        checkpoints: inMemoryCheckpointer<TestEvent, TestMetadata>(),
        lock: { lock },
        eachMessage: () => {},
      });

      await processor.start();
      await scheduler.advanceBy(999);
      assertEqual(0, lock.renewCalls);

      await processor.handle([testMessage(1)], {});

      await scheduler.advanceBy(999);
      assertEqual(0, lock.renewCalls);

      await scheduler.advanceBy(1);
      assertEqual(1, lock.renewCalls);
    });

    void it('stops only the processor whose lock another instance took over, while its sibling keeps receiving messages', async () => {
      const scheduler = Scheduler.fixed();
      const takenOverProcessorId = uuid();
      const handledByTakenOver: number[] = [];
      const handledBySibling: number[] = [];
      const siblingHandled = asyncAwaiter<void>();
      let delivered = false;

      await givenObservability((config) => {
        const takenOver = reactor<TestEvent, TestMetadata>({
          processorId: takenOverProcessorId,
          scheduler,
          lock: { lock: renewingLock(() => Promise.resolve(false)) },
          eachMessage: (message) => {
            handledByTakenOver.push(message.data.counter);
          },
          observability: config,
        });
        const sibling = reactor<TestEvent, TestMetadata>({
          processorId: uuid(),
          scheduler,
          lock: { lock: renewingLock() },
          eachMessage: (message) => {
            handledBySibling.push(message.data.counter);
            siblingHandled.resolve();
          },
          observability: config,
        });
        const source = pollingMessageSource<TestEvent, TestMetadata>({
          scheduler,
          pullingFrequencyInMs: 1,
          backoff: { initialInMs: 1, maxInMs: 1 },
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
          runningConsumer: consumerOf(
            source,
            [takenOver, sibling],
            config,
            scheduler,
          ),
          takenOver,
          sibling,
        };
      })
        .when(async ({ runningConsumer, takenOver, sibling }) => {
          void runningConsumer.start();
          await runningConsumer.whenStarted();
          await scheduler.advanceBy(1_000);
          await scheduler.advanceUntil(siblingHandled.wait);

          const states = {
            takenOverActive: takenOver.isActive,
            siblingActive: sibling.isActive,
            consumerRunning: runningConsumer.isRunning,
          };
          await runningConsumer.stop();
          return states;
        })
        .then(({ result, spans }) => {
          assertDeepEqual(
            {
              takenOverActive: false,
              siblingActive: true,
              consumerRunning: true,
            },
            result,
          );
          assertDeepEqual([], handledByTakenOver);
          assertDeepEqual([1], handledBySibling);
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
      const scheduler = Scheduler.fixed();
      const processor = reactor<TestEvent, TestMetadata>({
        processorId: uuid(),
        scheduler,
        eachMessage: () => {},
        lock: { lock: renewingLock(() => Promise.resolve(false)) },
      });
      const runningConsumer = consumerOf(
        emptySource(undefined, scheduler),
        [processor],
        undefined,
        scheduler,
      );

      const run = runningConsumer.start();
      await runningConsumer.whenStarted();
      await scheduler.advanceBy(1_000);
      assertFalse(processor.isActive);

      await scheduler.advanceUntil(run);

      assertFalse(runningConsumer.isRunning);
    });

    void it('notifies Replica A through onLockRenewed each time it renews its processor lock', async () => {
      const scheduler = Scheduler.fixed();
      const processorId = uuid();
      const renewals: ProcessorLockOwner[] = [];
      const processor = reactor<TestEvent>({
        processorId,
        processorInstanceId: 'instance-a',
        scheduler,
        lock: { lock: renewingLock() },
        hooks: {
          onLockRenewed: (owner) => {
            renewals.push(owner);
            return Promise.resolve();
          },
        },
        eachMessage: () => {},
      });

      await processor.start();
      await scheduler.advanceBy(2_000);
      await processor.close();

      assertDeepEqual(
        [
          { processorId, processorInstanceId: 'instance-a' },
          { processorId, processorInstanceId: 'instance-a' },
        ],
        renewals,
      );
    });

    void it('notifies Replica A through onLockTakenOver after it stopped because Replica B took over its lock', async () => {
      const scheduler = Scheduler.fixed();
      const processorId = uuid();
      const takeovers: (ProcessorLockOwner & { isActive: boolean })[] = [];
      const processor: MessageProcessor<TestEvent> = reactor<TestEvent>({
        processorId,
        processorInstanceId: 'instance-a',
        scheduler,
        lock: { lock: renewingLock(() => Promise.resolve(false)) },
        hooks: {
          onLockTakenOver: (owner) => {
            takeovers.push({ ...owner, isActive: processor.isActive });
            return Promise.resolve();
          },
        },
        eachMessage: () => {},
      });

      await processor.start();
      await scheduler.advanceBy(1_000);

      assertDeepEqual(
        [{ processorId, processorInstanceId: 'instance-a', isActive: false }],
        takeovers,
      );
    });

    void it('keeps Replica A renewing its lock when its onLockRenewed hook fails, recording the error on the hook span', async () => {
      const scheduler = Scheduler.fixed();
      const failure = new Error('hook failed');
      const lock = renewingLock();

      await givenObservability((config) =>
        reactor<TestEvent>({
          processorId: uuid(),
          scheduler,
          lock: { lock },
          hooks: { onLockRenewed: () => Promise.reject(failure) },
          eachMessage: () => {},
          observability: config,
        }),
      )
        .when(async (processor) => {
          await processor.start();
          await scheduler.advanceBy(2_000);
          const isActive = processor.isActive;
          await processor.close();
          return isActive;
        })
        .then(({ result: isActive, spans }) => {
          assertTrue(isActive);
          assertEqual(2, lock.renewCalls);
          spans
            .haveSpansNamed(EmmettSpans.processor.hooks.onLockRenewed.operation)
            .hasCount(2);
          spans
            .haveSpansNamed(EmmettSpans.processor.lock.renew.operation)
            .hasCount(2);
        });
    });

    void it('keeps Replica A stopped when its onLockTakenOver hook fails after Replica B took over, recording and logging the hook error', async () => {
      const scheduler = Scheduler.fixed();
      const failure = new Error('hook failed');

      await givenObservability((config) =>
        reactor<TestEvent>({
          processorId: uuid(),
          scheduler,
          lock: { lock: renewingLock(() => Promise.resolve(false)) },
          hooks: { onLockTakenOver: () => Promise.reject(failure) },
          eachMessage: () => {},
          observability: config,
        }),
      )
        .when(async (processor) => {
          await processor.start();
          await scheduler.advanceBy(1_000);
          return processor.isActive;
        })
        .then(({ result: isActive, spans }) => {
          assertFalse(isActive);
          spans
            .hasSingleSpanNamed(
              EmmettSpans.processor.hooks.onLockTakenOver.operation,
            )
            .hasParentSpanNamed(EmmettSpans.processor.lock.renew.operation)
            .hasError(failure)
            .noLogs();
          spans
            .hasSingleSpanNamed(EmmettSpans.processor.lock.renew.operation)
            .logged(
              'error',
              `${EmmettSpans.processor.hooks.onLockTakenOver.operation}.exception`,
              { error: failure },
            )
            .loggedCount(1);
        });
    });

    void it('rolls back the batch of Replica A, stops it without retrying and notifies onLockTakenOver when storing its checkpoint reports that Replica B took over', async () => {
      let handlerCalls = 0;
      let rolledBack = false;
      const processorId = uuid();
      const takeovers: ProcessorLockOwner[] = [];
      const processor = reactor<TestEvent, TestMetadata>({
        processorId,
        processorInstanceId: 'instance-a',
        hooks: {
          onLockTakenOver: (owner) => {
            takeovers.push(owner);
            return Promise.resolve();
          },
        },
        checkpoints: {
          read: () => Promise.resolve({ lastCheckpoint: null }),
          store: () =>
            Promise.resolve({ success: false, reason: 'TAKEN_OVER' }),
          reset: () => Promise.resolve({ success: true, newCheckpoint: null }),
        },
        processingScope: async (handler, partialContext) => {
          const result = await defaultProcessingMessageProcessingScope(
            handler,
            partialContext,
          );
          rolledBack = !MessageProcessor.result.isSuccess(result);
          return result;
        },
        retry: { retries: 3, minTimeout: 0 },
        eachMessage: () => {
          handlerCalls++;
        },
      });

      await processor.start();
      const result = await processor.handle([testMessage(1)], {});

      assertDeepEqual({ type: 'STOP', reason: 'TAKEN_OVER' }, result);
      assertTrue(rolledBack);
      assertEqual(1, handlerCalls);
      assertFalse(processor.isActive);
      assertDeepEqual(
        [{ processorId, processorInstanceId: 'instance-a' }],
        takeovers,
      );
    });

    void it('retries a transient renewal error and stays active once renewal succeeds', async () => {
      const scheduler = Scheduler.fixed();
      let attempts = 0;
      const lock = renewingLock(() =>
        ++attempts <= 2
          ? Promise.reject(new TransientError('db blip'))
          : Promise.resolve(true),
      );

      await givenObservability((config) =>
        reactor<TestEvent>({
          processorId: uuid(),
          scheduler,
          eachMessage: () => {},
          lock: {
            lock,
            renewRetry: { retries: 3, minTimeout: 100, randomize: false },
          },
          observability: config,
        }),
      )
        .when(async (processor) => {
          await processor.start();
          await scheduler.advanceBy(1_300);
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

    void it('waits between renewal retries on the processor scheduler', async () => {
      const clock = Clock.fixed(0);
      const scheduler = Scheduler.fixed(clock);
      const renewedAt: number[] = [];
      const lock = renewingLock(() => {
        renewedAt.push(clock.now());
        return renewedAt.length < 3
          ? Promise.reject(new TransientError('db blip'))
          : Promise.resolve(true);
      });

      const processor = reactor<TestEvent>({
        processorId: uuid(),
        clock,
        scheduler,
        eachMessage: () => {},
        lock: {
          lock,
          renewRetry: { retries: 3, minTimeout: 100, randomize: false },
        },
      });

      await processor.start();
      await scheduler.advanceBy(1_300);
      await processor.close();

      assertDeepEqual([1_000, 1_100, 1_300], renewedAt);
    });

    void it('stays active and renews again after one interval when transient renewal retries are exhausted', async () => {
      const scheduler = Scheduler.fixed();
      let attempts = 0;
      const lock = renewingLock(() =>
        ++attempts <= 2
          ? Promise.reject(new TransientError('db unreachable'))
          : Promise.resolve(true),
      );

      await givenObservability((config) =>
        reactor<TestEvent>({
          processorId: uuid(),
          scheduler,
          eachMessage: () => {},
          lock: {
            lock,
            renewRetry: { retries: 1, minTimeout: 100, randomize: false },
          },
          observability: config,
        }),
      )
        .when(async (processor) => {
          await processor.start();
          await scheduler.advanceBy(2_100);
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
      const scheduler = Scheduler.fixed();
      const lock = renewingLock(() =>
        Promise.reject(new TransientError('db blip')),
      );

      await givenObservability((config) =>
        reactor<TestEvent>({
          processorId: uuid(),
          scheduler,
          eachMessage: () => {},
          lock: { lock, renewRetry: NoRetries },
          observability: config,
        }),
      )
        .when(async (processor) => {
          await processor.start();
          await scheduler.advanceBy(1_000);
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
      const scheduler = Scheduler.fixed();
      const failingProcessorId = uuid();
      const failingLock = renewingLock(() =>
        Promise.reject(new Error('permission denied')),
      );

      await givenObservability((config) => ({
        failing: reactor<TestEvent>({
          processorId: failingProcessorId,
          scheduler,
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
          scheduler,
          eachMessage: () => {},
          lock: { lock: renewingLock() },
          observability: config,
        }),
      }))
        .when(async ({ failing, sibling }) => {
          await failing.start();
          await sibling.start();
          await scheduler.advanceBy(2_000);

          const states = {
            failingActive: failing.isActive,
            siblingActive: sibling.isActive,
          };
          await sibling.close();
          return states;
        })
        .then(({ result, spans }) => {
          assertDeepEqual(
            {
              failingActive: false,
              siblingActive: true,
            },
            result,
          );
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
      const scheduler = Scheduler.fixed();
      const lock = renewingLock(undefined, 0);
      const processor = reactor<TestEvent>({
        processorId: uuid(),
        scheduler,
        lock: { lock },
        eachMessage: () => {},
      });

      await processor.start();
      await scheduler.advanceBy(500_000);
      await processor.close();

      assertEqual(0, lock.renewCalls);
    });

    void it('renews every 100_000 ms when the lock does not set a renewal interval', async () => {
      const scheduler = Scheduler.fixed();
      let renewCalls = 0;
      const processor = reactor<TestEvent>({
        processorId: uuid(),
        scheduler,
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
      await scheduler.advanceBy(99_999);
      assertEqual(0, renewCalls);

      await scheduler.advanceBy(1);
      assertEqual(1, renewCalls);
      await processor.close();
    });

    void it('postpones the next renewal by a full interval after a checkpoint is stored', async () => {
      const scheduler = Scheduler.fixed();
      const lock = renewingLock();
      const processor = reactor<TestEvent, TestMetadata>({
        processorId: uuid(),
        scheduler,
        checkpoints: inMemoryCheckpointer(),
        lock: { lock },
        eachMessage: () => {},
      });

      await processor.start();
      await scheduler.advanceBy(600);
      await processor.handle([testMessage(1)], {});
      await scheduler.advanceBy(600);
      assertEqual(0, lock.renewCalls);

      await scheduler.advanceBy(400);
      assertEqual(1, lock.renewCalls);
      await processor.close();
    });

    void it('does not renew while the onStart hook is pending or after it failed', async () => {
      const scheduler = Scheduler.fixed();
      const lock = renewingLock();
      const finishOnStart = asyncAwaiter<void>();
      const processor = reactor<TestEvent>({
        processorId: uuid(),
        scheduler,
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
      await scheduler.advanceBy(2_000);
      assertEqual(0, lock.renewCalls);

      finishOnStart.resolve();
      await assertRejects(starting);
      await scheduler.advanceBy(2_000);

      assertEqual(0, lock.renewCalls);
    });

    void it('does not retry or schedule another renewal when the processor closes during a renewal', async () => {
      const scheduler = Scheduler.fixed();
      const renewStarted = asyncAwaiter<void>();
      const finishRenew = asyncAwaiter<void>();
      const lock = renewingLock(async () => {
        renewStarted.resolve();
        await finishRenew.wait;
        throw new TransientError('in-flight blip');
      });
      const processor = reactor<TestEvent>({
        processorId: uuid(),
        scheduler,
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
      const renewing = scheduler.advanceBy(1_000);
      await renewStarted.wait;

      await processor.close();
      finishRenew.resolve();
      await renewing;
      await scheduler.advanceBy(5_000);

      assertEqual(1, lock.renewCalls);
    });

    void it('renews again after a stopped processor restarts from its stored checkpoint', async () => {
      const scheduler = Scheduler.fixed();
      const lock = renewingLock();
      const processor = reactor<TestEvent, TestMetadata>({
        processorId: uuid(),
        scheduler,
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
      assertDeepEqual(
        {
          lastCheckpoint: lastMessage.metadata.checkpoint,
        },
        restarted,
      );
      await scheduler.advanceBy(999);
      assertEqual(0, lock.renewCalls);

      await scheduler.advanceBy(1);
      assertEqual(1, lock.renewCalls);
      await processor.close();
    });

    void it('stops renewing after a handler returns STOP', async () => {
      const scheduler = Scheduler.fixed();
      const lock = renewingLock();
      const processor = reactor<TestEvent, TestMetadata>({
        processorId: uuid(),
        scheduler,
        lock: { lock },
        eachMessage: () => ({ type: 'STOP' }),
      });

      await processor.start();
      await processor.handle([testMessage(1)], {});
      await scheduler.advanceBy(5_000);

      assertFalse(processor.isActive);
      assertEqual(0, lock.renewCalls);
    });

    void it('stops renewing after a handler fails', async () => {
      const scheduler = Scheduler.fixed();
      const lock = renewingLock();
      const processor = reactor<TestEvent, TestMetadata>({
        processorId: uuid(),
        scheduler,
        retry: NoRetries,
        lock: { lock },
        eachMessage: () => {
          throw new Error('handler boom');
        },
      });

      await processor.start();
      const result = await processor.handle([testMessage(1)], {});
      await scheduler.advanceBy(5_000);

      assertEqual('STOP', result?.type);
      assertFalse(processor.isActive);
      assertEqual(0, lock.renewCalls);
    });

    void it('acquires a lock that has no renew again when the processor restarts after stop', async () => {
      const lock = inMemoryProcessorLock();
      const processor = reactor<TestEvent, TestMetadata>({
        processorId: uuid(),
        lock: { lock },
        eachMessage: () => {},
      });

      await processor.start();
      await processor.handle([testMessage(1)], {});
      await processor.stop();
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

      assertDeepEqual([undefined], storedInstanceIds);
    });

    void it('cancels a pending lock renewal retry wait immediately on stop without advancing time', async () => {
      const scheduler = Scheduler.fixed();
      const renewStarted = asyncAwaiter<void>();
      let renewCalls = 0;

      await using processor = reactor<TestEvent, TestMetadata>({
        processorId: uuid(),
        scheduler,
        eachMessage: () => {},
        lock: {
          lock: {
            renewIntervalInMs: 1_000,
            tryAcquire: () => Promise.resolve(true),
            release: () => Promise.resolve(),
            renew: () => {
              renewCalls++;
              renewStarted.resolve();
              return Promise.reject(new TransientError('db temporarily away'));
            },
          },
          renewRetry: {
            retries: 3,
            minTimeout: 5_000,
            randomize: false,
          },
        },
      });

      await processor.start();
      await scheduler.advanceBy(1_000);
      await renewStarted.wait;
      await scheduler.whenPending();
      assertEqual(1, scheduler.countPending());

      await processor.stop();

      assertEqual(0, scheduler.countPending());
      assertEqual(1, renewCalls);
    });

    void it('ignores a stale in-flight renewal takeover from an earlier run after the processor restarts', async () => {
      const scheduler = Scheduler.fixed();
      const renewEntered = asyncAwaiter<void>();
      const finishRenew = asyncAwaiter<void>();
      let renewCalls = 0;
      let takenOverCalls = 0;

      await using processor = reactor<TestEvent, TestMetadata>({
        processorId: uuid(),
        scheduler,
        eachMessage: () => {},
        hooks: {
          onLockTakenOver: () => {
            takenOverCalls++;
            return Promise.resolve();
          },
        },
        lock: {
          lock: {
            renewIntervalInMs: 1_000,
            tryAcquire: () => Promise.resolve(true),
            release: () => Promise.resolve(),
            renew: async () => {
              renewCalls++;
              if (renewCalls === 1) {
                renewEntered.resolve();
                await finishRenew.wait;
                return false;
              }
              return true;
            },
          },
        },
      });

      await processor.start();
      await scheduler.advanceBy(1_000);
      await renewEntered.wait;

      await processor.stop();
      await processor.start();
      assertTrue(processor.isActive);

      finishRenew.resolve();
      await Promise.resolve();
      await Promise.resolve();

      assertTrue(processor.isActive);
      assertEqual(0, takenOverCalls);
    });
  });

  void describe('failed lock release during stop and close', () => {
    void it('logs emmett.processor.lock.release.exception without retrying and rejects stop with the release error', async () => {
      const releaseError = new Error('database restarted');
      let releaseCalls = 0;
      const processorId = 'orders-lock-release';
      const instanceId = 'orders-lock-release-1';

      await givenObservability((config) => ({
        processor: reactor<TestEvent>({
          processorId,
          processorInstanceId: instanceId,
          eachMessage: () => {},
          lock: {
            lock: {
              tryAcquire: () => Promise.resolve(true),
              release: () => {
                releaseCalls++;
                return Promise.reject(releaseError);
              },
            },
          },
          observability: config,
        }),
      }))
        .when(async ({ processor }) => {
          await processor.start();
          await processor.stop();
        })
        .thenThrows(({ error, spans }) => {
          assertEqual(releaseError, error);
          assertEqual(1, releaseCalls);
          spans
            .hasSingleSpanNamed(EmmettSpans.processor.lock.release.operation)
            .hasParentSpanNamed(EmmettSpans.processor.stop.operation)
            .hasError(releaseError)
            .logged('error', 'emmett.processor.lock.release.exception', {
              attributes: {
                [EmmettAttributes.processor.id]: processorId,
                [EmmettAttributes.processor.instanceId]: instanceId,
                [EmmettAttributes.processor.type]: 'reactor',
              },
              error: releaseError,
            })
            .loggedCount(1);
        });
    });

    void it('counts the lock as no longer held after a failed release so a second stop does not retry and a later start acquires again', async () => {
      const releaseError = new Error('database restarted');
      let failRelease = true;
      let releaseCalls = 0;
      let acquireCalls = 0;

      await using processor = reactor<TestEvent>({
        processorId: uuid(),
        eachMessage: () => {},
        lock: {
          lock: {
            tryAcquire: () => {
              acquireCalls++;
              return Promise.resolve(true);
            },
            release: () => {
              releaseCalls++;
              return failRelease
                ? Promise.reject(releaseError)
                : Promise.resolve();
            },
          },
        },
      });

      await processor.start();
      await assertRejects(processor.stop(), releaseError);

      await processor.stop();
      assertEqual(1, releaseCalls);

      await processor.start();
      assertTrue(processor.isActive);
      assertEqual(2, acquireCalls);

      failRelease = false;
    });

    void it('still runs hooks.onClose on close when lock.release fails and rejects close with the release error', async () => {
      const releaseError = new Error('connection dropped');
      let onCloseCalls = 0;
      let releaseCalls = 0;
      const processorId = 'orders-close-after-release-fail';
      const instanceId = 'orders-close-after-release-fail-1';

      await givenObservability((config) => ({
        processor: reactor<TestEvent>({
          processorId,
          processorInstanceId: instanceId,
          eachMessage: () => {},
          lock: {
            lock: {
              tryAcquire: () => Promise.resolve(true),
              release: () => {
                releaseCalls++;
                return Promise.reject(releaseError);
              },
            },
          },
          hooks: {
            onClose: () => {
              onCloseCalls++;
              return Promise.resolve();
            },
          },
          observability: config,
        }),
      }))
        .when(async ({ processor }) => {
          await processor.start();
          await processor.close();
        })
        .thenThrows(({ error, spans }) => {
          assertEqual(1, releaseCalls);
          assertEqual(1, onCloseCalls);
          assertEqual(releaseError, error);
          spans
            .hasSingleSpanNamed(EmmettSpans.processor.lock.release.operation)
            .hasParentSpanNamed(EmmettSpans.processor.stop.operation)
            .hasError(releaseError)
            .logged('error', 'emmett.processor.lock.release.exception', {
              attributes: {
                [EmmettAttributes.processor.id]: processorId,
                [EmmettAttributes.processor.instanceId]: instanceId,
                [EmmettAttributes.processor.type]: 'reactor',
              },
              error: releaseError,
            });
          spans
            .hasSingleSpanNamed(EmmettSpans.processor.stop.operation)
            .hasError(releaseError);
          spans.hasSingleSpanNamed(EmmettSpans.processor.close.operation);
        });
    });

    void it('rejects start after close even when lock.release failed during close', async () => {
      const releaseError = new Error('connection dropped');
      const processor = reactor<TestEvent>({
        processorId: uuid(),
        eachMessage: () => {},
        lock: {
          lock: {
            tryAcquire: () => Promise.resolve(true),
            release: () => Promise.reject(releaseError),
          },
        },
      });

      await processor.start();
      await assertRejects(processor.close(), releaseError);

      await assertRejects(
        processor.start(),
        (error: unknown) => error instanceof EmmettError,
      );
    });

    void it('rejects close with AggregateError when both lock.release and hooks.onClose throw', async () => {
      const releaseError = new Error('lock release failed');
      const onCloseError = new Error('pool close failed');
      let onCloseCalls = 0;
      const processorId = 'orders-aggregate-close';
      const instanceId = 'orders-aggregate-close-1';

      await givenObservability((config) => ({
        processor: reactor<TestEvent>({
          processorId,
          processorInstanceId: instanceId,
          eachMessage: () => {},
          lock: {
            lock: {
              tryAcquire: () => Promise.resolve(true),
              release: () => Promise.reject(releaseError),
            },
          },
          hooks: {
            onClose: () => {
              onCloseCalls++;
              return Promise.reject(onCloseError);
            },
          },
          observability: config,
        }),
      }))
        .when(async ({ processor }) => {
          await processor.start();
          await processor.close();
        })
        .thenThrows(({ error, spans }) => {
          assertEqual(1, onCloseCalls);
          assertTrue(error instanceof AggregateError);
          assertDeepEqual(
            [releaseError, onCloseError],
            (error as AggregateError).errors,
          );
          spans
            .hasSingleSpanNamed(EmmettSpans.processor.lock.release.operation)
            .hasError(releaseError)
            .logged('error', 'emmett.processor.lock.release.exception', {
              error: releaseError,
            });
          spans
            .hasSingleSpanNamed(EmmettSpans.processor.stop.operation)
            .hasError(releaseError);
          spans
            .hasSingleSpanNamed(EmmettSpans.processor.close.operation)
            .hasError(onCloseError)
            .logged('error', 'emmett.processor.close.exception', {
              attributes: {
                [EmmettAttributes.processor.id]: processorId,
                [EmmettAttributes.processor.instanceId]: instanceId,
                [EmmettAttributes.processor.type]: 'reactor',
              },
              error: onCloseError,
            });
        });
    });
  });
});
