import { ObservabilitySpec } from '@event-driven-io/almanac';
import { v7 as uuid } from 'uuid';
import { describe, it } from 'vitest';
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
import { asyncAwaiter, delay, NoRetries } from '../utils';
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

    void it('renews an idle lock on the processor timer rather than on every poll', async () => {
      const processorId = uuid();
      const instanceA = `${processorId}:a`;
      const lockKey = `emt:default:${processorId}:1`;
      let pollCount = 0;
      let renewCalls = 0;
      const twoRenewals = asyncAwaiter<void>();

      const lock: ProcessorLock<AnyMessageHandlerContext> = {
        renewIntervalInMs: 40,
        tryAcquire: () => Promise.resolve(true),
        renew: (context) => {
          renewCalls++;
          context.observabilityScope?.setAttributes(
            {
              [EmmettAttributes.processor.id]: processorId,
              [EmmettAttributes.processor.instanceId]: instanceA,
              [EmmettAttributes.processor.lock.key]: lockKey,
              [EmmettAttributes.processor.lock.renew.result]: 'renewed',
            },
            { target: 'currentSpan' },
          );
          if (renewCalls === 2) twoRenewals.resolve();
          return Promise.resolve(true);
        },
        release: () => Promise.resolve(),
      };

      await givenObservability((config) => {
        const processorA = reactor<TestEvent>({
          processorId,
          processorInstanceId: instanceA,
          eachMessage: () => Promise.resolve(),
          lock: { lock },
          observability: config,
        });

        const source = pollingMessageSource<TestEvent>({
          pullingFrequencyInMs: 5,
          backoff: { initialInMs: 5, maxInMs: 5 },
          readBatch: () => {
            pollCount++;
            return {
              messages: [],
              currentCheckpoint: null,
              areMessagesLeft: false,
            };
          },
          readLastMessageCheckpoint: () => null,
        });

        return consumer({
          source,
          processors: [processorA],
          reactorFactory: reactor,
          projectorFactory: reactor,
          workflowProcessorFactory: reactor,
          observability: config,
        });
      })
        .when(async (msgConsumer) => {
          const runPromise = msgConsumer.start();
          await msgConsumer.whenStarted();
          await twoRenewals.wait;
          await msgConsumer.stop();
          await runPromise;
        })
        .then(({ spans }) => {
          assertTrue(pollCount > renewCalls);
          spans
            .haveSpansNamed(EmmettSpans.processor.lock.renew.operation)
            .hasCount(renewCalls)
            .haveAttributes({
              [EmmettAttributes.processor.id]: processorId,
              [EmmettAttributes.processor.instanceId]: instanceA,
              [EmmettAttributes.processor.lock.key]: lockKey,
              [EmmettAttributes.processor.lock.renew.result]: 'renewed',
            });
        });
    });

    void it('renews during a slow batch handler and stops renewing after close', async () => {
      let renewCalls = 0;
      const renewedDuringBatch = asyncAwaiter<void>();
      const releaseBatch = asyncAwaiter<void>();

      const lock: ProcessorLock = {
        renewIntervalInMs: 20,
        tryAcquire: () => Promise.resolve(true),
        renew: () => {
          renewCalls++;
          if (renewCalls >= 1) renewedDuringBatch.resolve();
          return Promise.resolve(true);
        },
        release: () => Promise.resolve(),
      };

      const processor = reactor<TestEvent, TestMetadata>({
        processorId: uuid(),
        lock: { lock },
        eachMessage: async () => {
          await releaseBatch.wait;
        },
      });

      await processor.start();
      const batchPromise = processor.handle([testMessage(1)], {});
      await renewedDuringBatch.wait;
      releaseBatch.resolve();
      await batchPromise;
      await processor.close();

      const callsAtClose = renewCalls;
      await delay(60);

      assertTrue(callsAtClose >= 1);
      assertEqual(renewCalls, callsAtClose);
    });

    void it('stops only the taken-over processor with taken_over span attribute and zero logs', async () => {
      const processorId = uuid();
      const takenOver = asyncAwaiter<void>();

      const lockA: ProcessorLock<AnyMessageHandlerContext> = {
        renewIntervalInMs: 15,
        tryAcquire: () => Promise.resolve(true),
        renew: (context) => {
          context.observabilityScope?.setAttributes(
            {
              [EmmettAttributes.processor.lock.renew.result]: 'taken_over',
            },
            { target: 'currentSpan' },
          );
          takenOver.resolve();
          return Promise.resolve(false);
        },
        release: () => Promise.resolve(),
      };

      const lockB: ProcessorLock = {
        renewIntervalInMs: 15,
        tryAcquire: () => Promise.resolve(true),
        renew: () => Promise.resolve(true),
        release: () => Promise.resolve(),
      };

      await givenObservability((config) => {
        const processorA = reactor<TestEvent>({
          processorId,
          eachMessage: () => Promise.resolve(),
          lock: { lock: lockA },
          observability: config,
        });
        const processorB = reactor<TestEvent>({
          processorId: `${processorId}-sibling`,
          eachMessage: () => Promise.resolve(),
          lock: { lock: lockB },
          observability: config,
        });

        return { processorA, processorB };
      })
        .when(async ({ processorA, processorB }) => {
          await processorA.start();
          await processorB.start();
          await takenOver.wait;
          await delay(20);

          const states = {
            aActive: processorA.isActive,
            bActive: processorB.isActive,
          };

          await processorB.close();
          return states;
        })
        .then(({ result, spans }) => {
          assertFalse(result.aActive);
          assertTrue(result.bActive);
          spans
            .hasSingleSpanNamed(EmmettSpans.processor.lock.renew.operation, {
              attributes: {
                [EmmettAttributes.processor.id]: processorId,
              },
            })
            .hasKind('internal')
            .hasAttributes({
              [EmmettAttributes.processor.lock.renew.result]: 'taken_over',
            })
            .hasNoAttributeStartingWith('messaging.')
            .noLogs();
        });
    });

    void it('stops a running consumer when its only processor is taken over', async () => {
      const lock: ProcessorLock = {
        renewIntervalInMs: 15,
        tryAcquire: () => Promise.resolve(true),
        renew: () => Promise.resolve(false),
        release: () => Promise.resolve(),
      };

      const processorA = reactor<TestEvent>({
        processorId: uuid(),
        eachMessage: () => Promise.resolve(),
        lock: { lock },
      });

      const source = pollingMessageSource<TestEvent>({
        pullingFrequencyInMs: 10,
        backoff: { initialInMs: 10, maxInMs: 10 },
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
      });

      await msgConsumer.start();

      assertFalse(processorA.isActive);
      assertFalse(msgConsumer.isRunning);
    });

    void it('rolls back projection writes, skips retries, and stops on TAKEN_OVER during checkpoint store', async () => {
      const processorId = uuid();
      const instanceA = `${processorId}:a`;
      const instanceB = `${processorId}:b`;
      let owner = instanceA;
      let storedCheckpoint: ProcessorCheckpoint | null = null;
      let committedRows: number[] = [];
      let pendingRows: number[] = [];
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

      const checkpointer: Checkpointer<TestEvent, TestMetadata> = {
        read: () => Promise.resolve({ lastCheckpoint: storedCheckpoint }),
        store: (options) => {
          if (options.processorInstanceId !== owner) {
            return Promise.resolve({ success: false, reason: 'TAKEN_OVER' });
          }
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

    void it('retries transient lock renewal errors and recovers', async () => {
      const processorId = uuid();
      let attempts = 0;
      const recovered = asyncAwaiter<void>();

      const lock: ProcessorLock = {
        renewIntervalInMs: 15,
        tryAcquire: () => Promise.resolve(true),
        renew: () => {
          attempts++;
          if (attempts <= 2) {
            return Promise.reject(new TransientError('db blip'));
          }
          recovered.resolve();
          return Promise.resolve(true);
        },
        release: () => Promise.resolve(),
      };

      await givenObservability((config) =>
        reactor<TestEvent>({
          processorId,
          eachMessage: () => Promise.resolve(),
          lock: {
            lock,
            renewRetry: { retries: 3, minTimeout: 5, factor: 1, maxTimeout: 5 },
          },
          observability: config,
        }),
      )
        .when(async (processor) => {
          await processor.start();
          await recovered.wait;
          const active = processor.isActive;
          await processor.close();
          return { active };
        })
        .then(({ result, spans }) => {
          assertTrue(result.active);
          assertEqual(attempts, 3);
          spans
            .hasSingleSpanNamed(EmmettSpans.processor.lock.renew.operation)
            .hasKind('internal')
            .logged('warn', 'emmett.processor.lock.renew.retry');
        });
    });

    void it('stays active and retries on the next interval when transient renewal retries exhaust', async () => {
      const processorId = uuid();
      let attempts = 0;
      const recoveredOnSecondCycle = asyncAwaiter<void>();

      const lock: ProcessorLock = {
        renewIntervalInMs: 25,
        tryAcquire: () => Promise.resolve(true),
        renew: () => {
          attempts++;
          if (attempts <= 2) {
            return Promise.reject(new TransientError('db unreachable'));
          }
          recoveredOnSecondCycle.resolve();
          return Promise.resolve(true);
        },
        release: () => Promise.resolve(),
      };

      await givenObservability((config) =>
        reactor<TestEvent>({
          processorId,
          eachMessage: () => Promise.resolve(),
          lock: {
            lock,
            renewRetry: { retries: 1, minTimeout: 5, factor: 1, maxTimeout: 5 },
          },
          observability: config,
        }),
      )
        .when(async (processor) => {
          await processor.start();
          await recoveredOnSecondCycle.wait;
          const active = processor.isActive;
          await processor.close();
          return { active };
        })
        .then(({ result, spans }) => {
          assertTrue(result.active);
          assertEqual(attempts, 3);
          spans.logged('error', 'emmett.processor.lock.renew.exception');
        });
    });

    void it('honors renewRetry: NoRetries for transient renewal errors', async () => {
      const processorId = uuid();
      let attempts = 0;
      const failedOnce = asyncAwaiter<void>();

      const lock: ProcessorLock = {
        renewIntervalInMs: 25,
        tryAcquire: () => Promise.resolve(true),
        renew: () => {
          attempts++;
          if (attempts === 1) {
            failedOnce.resolve();
            return Promise.reject(new TransientError('db blip'));
          }
          return Promise.resolve(true);
        },
        release: () => Promise.resolve(),
      };

      await givenObservability((config) =>
        reactor<TestEvent>({
          processorId,
          eachMessage: () => Promise.resolve(),
          lock: { lock, renewRetry: NoRetries },
          observability: config,
        }),
      )
        .when(async (processor) => {
          await processor.start();
          await failedOnce.wait;
          await delay(10);
          const callsAfterFirstCycle = attempts;
          const active = processor.isActive;
          await processor.close();
          return { callsAfterFirstCycle, active };
        })
        .then(({ result, spans }) => {
          assertEqual(result.callsAfterFirstCycle, 1);
          assertTrue(result.active);
          spans
            .hasSingleSpanNamed(EmmettSpans.processor.lock.renew.operation)
            .logged('error', 'emmett.processor.lock.renew.exception');
        });
    });

    void it('stops only the affected processor without retrying on non-transient renewal errors', async () => {
      const processorId = uuid();
      let attempts = 0;
      const failed = asyncAwaiter<void>();

      const failingLock: ProcessorLock = {
        renewIntervalInMs: 15,
        tryAcquire: () => Promise.resolve(true),
        renew: () => {
          attempts++;
          failed.resolve();
          return Promise.reject(new Error('permission denied'));
        },
        release: () => Promise.resolve(),
      };

      const healthyLock: ProcessorLock = {
        renewIntervalInMs: 15,
        tryAcquire: () => Promise.resolve(true),
        renew: () => Promise.resolve(true),
        release: () => Promise.resolve(),
      };

      await givenObservability((config) => {
        const processorA = reactor<TestEvent>({
          processorId,
          eachMessage: () => Promise.resolve(),
          lock: {
            lock: failingLock,
            renewRetry: { retries: 3, minTimeout: 5, factor: 1, maxTimeout: 5 },
          },
          observability: config,
        });
        const processorB = reactor<TestEvent>({
          processorId: `${processorId}-sibling`,
          eachMessage: () => Promise.resolve(),
          lock: { lock: healthyLock },
          observability: config,
        });

        return { processorA, processorB };
      })
        .when(async ({ processorA, processorB }) => {
          await processorA.start();
          await processorB.start();
          await failed.wait;
          await delay(20);

          const states = {
            aActive: processorA.isActive,
            bActive: processorB.isActive,
          };

          await processorB.close();
          return states;
        })
        .then(({ result, spans }) => {
          assertEqual(attempts, 1);
          assertFalse(result.aActive);
          assertTrue(result.bActive);
          spans
            .hasSingleSpanNamed(EmmettSpans.processor.lock.renew.operation, {
              attributes: {
                [EmmettAttributes.processor.id]: processorId,
              },
            })
            .logged('error', 'emmett.processor.lock.renew.exception');
        });
    });

    void it('supports 2-method locks without renew and re-acquires when restarted after close', async () => {
      let acquireCalls = 0;
      const twoMethodLock: ProcessorLock = {
        tryAcquire: () => {
          acquireCalls++;
          return Promise.resolve(true);
        },
        release: () => Promise.resolve(),
      };

      const processor = reactor<TestEvent, TestMetadata>({
        processorId: uuid(),
        lock: { lock: twoMethodLock },
        eachMessage: () => Promise.resolve(),
      });

      await processor.start();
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
