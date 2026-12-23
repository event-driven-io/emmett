import {
  LogEvent,
  ObservabilityScope,
  rootContext,
  startStopwatch,
} from '@event-driven-io/almanac';
import {
  consumer,
  DefaultConsumerReadRetryOptions,
  DefaultPollingFrequencyInMs,
  nextPollingWaitTime,
  type ConsumerDeliveryLoopContext,
  type MessageSource,
} from '../consumers';
import { EmmettError, isTransientError } from '../errors';
import { EmmettAttributes, EmmettSpans } from '../observability';
import {
  DefaultProcessorLockRenewRetryOptions,
  type MessageProcessingScope,
  type MessageProcessor,
  type ProjectorOptions,
  type ReactorOptions,
} from '../processors';
import {
  createMessageProcessor,
  createProjector,
} from '../processors/processors';
import { asyncRetryResult } from '../resiliency';
import type {
  AnyCommand,
  AnyEvent,
  AnyRecordedMessage,
  ClaimedQueueMessage,
  Message,
  QueueBatchMessageHandlerResult,
  QueueMessageMetadata,
  RecordedMessage,
} from '../typing';
import { systemClock } from '../utils/clock';
import { delayOrAbort } from '../utils/promises';
import { Scheduler, type ScheduledTask } from '../utils/scheduler';
import type { WorkflowProcessorContext } from '../workflows';
import { createWorkflowProcessor } from '../workflows/workflowProcessor';
import type { InMemoryMessageQueue } from './inMemoryMessageQueue';
import { calculateNackBackoff } from './nackBackoff';
import { observeQueueStats } from './observability';
import type {
  MessageQueue,
  QueueConsumer,
  QueueConsumerHandlerContext,
  QueueConsumerOptions,
  QueueProjectorOptions,
  QueueReactorOptions,
  QueueType,
  QueueWorkflowProcessorOptions,
} from './types';

const DefaultQueueBatchSize = 100;
const DefaultQueueLeaseTimeoutInMs = 30_000;

const positionOfMessage = (message: AnyRecordedMessage): string | undefined => {
  const metadata =
    'metadata' in message && message.metadata
      ? (message.metadata as Record<string, unknown>)
      : undefined;
  const channel = metadata?.channel as Record<string, unknown> | undefined;
  return typeof channel?.position === 'string' ? channel.position : undefined;
};

const messageIdOf = (message: AnyRecordedMessage): string | undefined => {
  const metadata =
    'metadata' in message && message.metadata
      ? (message.metadata as Record<string, unknown>)
      : undefined;
  return typeof metadata?.messageId === 'string'
    ? metadata.messageId
    : undefined;
};

const matchClaimedIndex = (
  claimed: readonly ClaimedQueueMessage[],
  target: AnyRecordedMessage,
): number => {
  const targetPosition = positionOfMessage(target);
  if (targetPosition !== undefined) {
    const byPosition = claimed.findIndex(
      (c) => c.message.metadata.channel.position === targetPosition,
    );
    if (byPosition !== -1) return byPosition;
  }

  const byIdentity = claimed.findIndex((c) => c.message === target);
  if (byIdentity !== -1) return byIdentity;

  const targetId = messageIdOf(target);
  if (targetId !== undefined) {
    return claimed.findIndex((c) => c.message.metadata.messageId === targetId);
  }

  return -1;
};

type BatchLeaseRenewal = {
  stop: () => void;
};

const noopBatchLeaseRenewal: BatchLeaseRenewal = {
  stop: () => {},
};

type QueuePartialResult =
  | QueueBatchMessageHandlerResult
  | {
      type: 'PARTIAL';
      failedMessages: Array<{ message: AnyRecordedMessage; error: unknown }>;
      lastSuccessfulMessage?: AnyRecordedMessage;
    };

/**
 * Extra internal wiring passed by driver-specific queue consumer factories
 * (such as PostgreSQL or SQLite) to {@link queueConsumer}.
 */
export type QueueConsumerSetupOptions<
  Queue extends MessageQueue = MessageQueue,
  Type extends QueueType = 'queue',
  HandlerContext extends QueueConsumerHandlerContext<Queue> =
    QueueConsumerHandlerContext<Queue>,
> = QueueConsumerOptions<Queue, Type> & {
  /** Overrides `messaging.destination.name` (e.g. schema-prefixed on PostgreSQL). */
  destinationName?: string;
  /** Optional processing scope for `reactor` processors on `type: 'queue'`. */
  reactorProcessingScope?: MessageProcessingScope<HandlerContext>;
  /** Optional processing scope for `projector` processors on `type: 'queue'`. */
  projectorProcessingScope?: MessageProcessingScope<HandlerContext>;
};

/**
 * Creates a {@link QueueConsumer} backed by Emmett's core consumer lifecycle
 * and a competing-consumer claim, deliver, settle, and lease-renewal loop.
 *
 * @param options Queue instance, queue name, delivery options, and lifecycle hooks.
 * @returns A {@link QueueConsumer} that is not started yet.
 */
export const queueConsumer = <
  Queue extends MessageQueue = MessageQueue,
  Type extends QueueType = 'queue',
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ConsumerMessageType extends Message = any,
  HandlerContext extends QueueConsumerHandlerContext<Queue> =
    QueueConsumerHandlerContext<Queue>,
>(
  options: QueueConsumerSetupOptions<Queue, Type, HandlerContext>,
): QueueConsumer<Type, Queue, ConsumerMessageType, HandlerContext> => {
  const {
    queue,
    queueName,
    ordering = 'standard',
    stopWhen,
    signal: callerSignal,
    batchSize = DefaultQueueBatchSize,
    leaseTimeoutInMs = DefaultQueueLeaseTimeoutInMs,
    autoRenewLease = false,
    maxLeaseDurationInMs,
    nackBackoff,
    pullingFrequencyInMs = DefaultPollingFrequencyInMs,
    messageStore,
    resilience,
    renewRetry,
    clock = systemClock,
    scheduler = Scheduler.system,
  } = options;

  const destinationName = options.destinationName ?? queueName;
  const A = EmmettAttributes;

  const defaultProcessingScope: MessageProcessingScope<HandlerContext> = (
    handler,
    partialContext,
  ) =>
    handler({
      ...partialContext,
      session: {
        ...partialContext.session,
        queue,
        ...(messageStore !== undefined ? { messageStore } : {}),
      },
    } as HandlerContext);

  const reactorScope = options.reactorProcessingScope ?? defaultProcessingScope;
  const projectorScope =
    options.projectorProcessingScope ?? defaultProcessingScope;

  const queueMessageSource: MessageSource<
    ConsumerMessageType,
    QueueMessageMetadata
  > = {
    name: destinationName,
    read: async function* () {},
    readLastMessageCheckpoint: () => Promise.resolve(null),
    close: () => Promise.resolve(),
  };

  const retryOptions =
    resilience?.retryOptions ?? DefaultConsumerReadRetryOptions;

  const startBatchLeaseRenewal = (
    claimed: ClaimedQueueMessage[],
    consumerId: string,
    readScope: ObservabilityScope,
  ): BatchLeaseRenewal => {
    if (!autoRenewLease || claimed.length === 0) return noopBatchLeaseRenewal;

    const renewIntervalInMs = Math.floor(leaseTimeoutInMs / 3);
    if (renewIntervalInMs <= 0) return noopBatchLeaseRenewal;

    const batchStartedAt = clock.now();
    const renewAbort = new AbortController();
    let timer: ScheduledTask | null = null;
    let stopped = false;

    const cancelTimer = () => {
      if (timer !== null) {
        timer.cancel();
        timer = null;
      }
    };

    const stop = () => {
      if (stopped) return;
      stopped = true;
      cancelTimer();
      renewAbort.abort();
    };

    const items = claimed.map((c) => ({
      position: c.message.metadata.channel.position,
      leaseToken: c.leaseToken,
      leaseTimeoutInMs,
    }));

    const effectiveRenewRetry =
      renewRetry ?? DefaultProcessorLockRenewRetryOptions;
    const shouldRetryRenew =
      effectiveRenewRetry.shouldRetryError ?? isTransientError;

    const canRenewAt = (timestampMs: number): boolean =>
      maxLeaseDurationInMs === undefined ||
      timestampMs - batchStartedAt < maxLeaseDurationInMs;

    const scheduleNext = () => {
      if (stopped || renewAbort.signal.aborted) return;
      if (!canRenewAt(clock.now() + renewIntervalInMs)) return;

      timer = scheduler.schedule(
        () => {
          timer = null;
          return runRenewal();
        },
        renewIntervalInMs,
        { unref: true },
      );
    };

    const runRenewal = async (): Promise<void> => {
      if (stopped || renewAbort.signal.aborted) return;
      if (!canRenewAt(clock.now())) return;

      const outcome = await asyncRetryResult(
        () =>
          queue.renewLease(queueName, items, {
            observability: { parent: readScope.context },
          }),
        {
          ...effectiveRenewRetry,
          shouldRetryError: (error) => shouldRetryRenew(error),
          onRetry: (error, attempt) => {
            readScope.log(
              LogEvent.warn(
                `${EmmettSpans.queue.lease.renew.operation}.retry`,
                {
                  body: 'Queue lease renewal failed, retrying',
                  error,
                  attributes: {
                    [A.consumer.id]: consumerId,
                    [A.queue.name]: queueName,
                    [A.consumer.retry.attempt]: attempt,
                  },
                },
              ),
            );
            effectiveRenewRetry.onRetry?.(error, attempt);
          },
        },
        { clock, scheduler, signal: renewAbort.signal },
      );

      if (stopped || renewAbort.signal.aborted) return;

      if (!outcome.ok) {
        if (outcome.stopReason === 'aborted') return;

        readScope.log(
          LogEvent.error(
            `${EmmettSpans.queue.lease.renew.operation}.exception`,
            {
              body: 'Queue lease renewal failed',
              error: outcome.error,
              attributes: {
                [A.consumer.id]: consumerId,
                [A.queue.name]: queueName,
              },
            },
          ),
        );
        if (!shouldRetryRenew(outcome.error)) {
          stop();
          return;
        }

        scheduleNext();
        return;
      }

      if (outcome.result === 0) {
        stop();
        return;
      }

      scheduleNext();
    };

    scheduleNext();

    return { stop };
  };

  const settleWithRetry = async (
    operation: 'ack' | 'nack',
    consumerId: string,
    signal: AbortSignal,
    readScope: ObservabilityScope,
    fn: () => Promise<number>,
  ): Promise<boolean> => {
    const span =
      operation === 'ack' ? EmmettSpans.queue.ack : EmmettSpans.queue.nack;

    const outcome = await asyncRetryResult(
      fn,
      {
        ...retryOptions,
        onRetry: (error, attempt) => {
          readScope.log(
            LogEvent.warn(`${span.operation}.retry`, {
              body: `Queue ${operation} failed, retrying`,
              error,
              attributes: {
                [A.consumer.id]: consumerId,
                [A.queue.name]: queueName,
                [A.consumer.retry.attempt]: attempt,
              },
            }),
          );
          retryOptions.onRetry?.(error, attempt);
        },
      },
      { clock, scheduler, signal },
    );

    if (outcome.ok) return true;
    if (signal.aborted || outcome.stopReason === 'aborted') return false;

    readScope.log(
      LogEvent.error(`${span.operation}.exception`, {
        body: `Queue ${operation} failed`,
        error: outcome.error,
        attributes: {
          [A.consumer.id]: consumerId,
          [A.queue.name]: queueName,
        },
      }),
    );
    throw outcome.error;
  };

  const deliveryLoop = async (
    context: ConsumerDeliveryLoopContext<ConsumerMessageType, HandlerContext>,
  ): Promise<void> => {
    const {
      signal,
      processors,
      collector,
      sourceCollector,
      observability,
      scope,
      messageSource,
      onBatchClaimed,
      onCaughtUp,
    } = context;
    const consumerId = baseConsumer.consumerId;
    const { startScope } = ObservabilityScope({
      ...observability,
      attributePrefix: 'emmett',
    });

    await startScope(
      EmmettSpans.consumer.read,
      async (readScope) => {
        let totalMessages = 0;
        let end: 'completed' | 'failed' | 'stopped' = 'stopped';
        let failure: unknown;

        let consecutiveEmptyClaims = 0;
        let waitingForBatch = startStopwatch(clock);

        try {
          while (!signal.aborted) {
            if (!processors.some((p) => p.isActive)) break;

            const claimOutcome = await asyncRetryResult(
              () =>
                queue.claim(queueName, {
                  batchSize,
                  leaseTimeoutInMs,
                  ordering,
                  consumerId,
                  observability: { parent: readScope.context },
                }),
              {
                ...retryOptions,
                onRetry: (error, attempt) => {
                  sourceCollector.logReadRetry(error, attempt);
                  retryOptions.onRetry?.(error, attempt);
                },
              },
              { clock, scheduler, signal },
            );

            if (!claimOutcome.ok) {
              if (signal.aborted || claimOutcome.stopReason === 'aborted')
                return;

              readScope.log(
                LogEvent.error(
                  `${EmmettSpans.queue.claim.operation}.exception`,
                  {
                    body: 'Queue claim failed',
                    error: claimOutcome.error,
                    attributes: {
                      [A.consumer.id]: consumerId,
                      [A.queue.name]: queueName,
                    },
                  },
                ),
              );
              throw claimOutcome.error;
            }

            const claimed = claimOutcome.result;
            if (claimed.length === 0) {
              onCaughtUp();
              if (stopWhen?.noMessagesLeft) {
                end = 'completed';
                return;
              }

              consecutiveEmptyClaims++;
              await delayOrAbort(
                nextPollingWaitTime(
                  consecutiveEmptyClaims,
                  pullingFrequencyInMs,
                ),
                signal,
                { scheduler },
              );
              continue;
            }

            onBatchClaimed();
            totalMessages += claimed.length;
            consecutiveEmptyClaims = 0;
            const waitInSeconds = waitingForBatch.elapsedSeconds();
            const batchRenewal = startBatchLeaseRenewal(
              claimed,
              consumerId,
              readScope,
            );

            try {
              const activeProcessors = processors.filter((p) => p.isActive);
              if (activeProcessors.length === 0) break;

              const messages = claimed.map((c) => c.message) as RecordedMessage<
                ConsumerMessageType,
                QueueMessageMetadata
              >[];

              const processorResults = await scope(async (scopedContext) => {
                const handlerContext = messageSource
                  ? { ...scopedContext, signal, messageSource }
                  : { ...scopedContext, signal };

                return Promise.all(
                  activeProcessors.map(async (p) => {
                    try {
                      const result = (await collector.traceDelivery(
                        { processorId: p.id, waitInSeconds },
                        async () => await p.handle(messages, handlerContext),
                      )) as QueuePartialResult;
                      return { processorId: p.id, result };
                    } catch (error) {
                      return {
                        processorId: p.id,
                        result: {
                          type: 'STOP',
                          error: error as EmmettError,
                        } as QueuePartialResult,
                      };
                    }
                  }),
                );
              });

              const toAck: Array<{ position: string; leaseToken: string }> = [];
              const toNack: Array<{
                position: string;
                leaseToken: string;
                delayInMs: number;
              }> = [];

              for (let idx = 0; idx < claimed.length; idx++) {
                const item = claimed[idx]!;
                let aborted = false;
                let failed = false;
                let handledByAny = false;

                for (const { result } of processorResults) {
                  if (result?.type === 'PARTIAL') {
                    const isFailed = result.failedMessages.some(
                      (entry) =>
                        matchClaimedIndex(claimed, entry.message) === idx,
                    );
                    if (isFailed) {
                      failed = true;
                    } else if (
                      'lastSuccessfulMessage' in result &&
                      result.lastSuccessfulMessage !== undefined
                    ) {
                      const lastOkIdx = matchClaimedIndex(
                        claimed,
                        result.lastSuccessfulMessage,
                      );
                      if (idx <= lastOkIdx) handledByAny = true;
                    } else {
                      handledByAny = true;
                    }
                    continue;
                  }

                  if (result?.type === 'STOP') {
                    if (result.reason === 'Aborted') {
                      aborted = true;
                      continue;
                    }

                    if (result.error !== undefined) {
                      const lastOkIdx =
                        result.lastSuccessfulMessage !== undefined
                          ? matchClaimedIndex(
                              claimed,
                              result.lastSuccessfulMessage,
                            )
                          : -1;
                      if (idx <= lastOkIdx) {
                        handledByAny = true;
                      } else {
                        failed = true;
                      }
                      continue;
                    }

                    const lastOkIdx =
                      result.lastSuccessfulMessage !== undefined
                        ? matchClaimedIndex(
                            claimed,
                            result.lastSuccessfulMessage,
                          )
                        : claimed.length - 1;
                    if (idx <= lastOkIdx) {
                      handledByAny = true;
                    }
                    continue;
                  }

                  handledByAny = true;
                }

                if (aborted) continue;

                if (failed) {
                  toNack.push({
                    position: item.message.metadata.channel.position,
                    leaseToken: item.leaseToken,
                    delayInMs: calculateNackBackoff(
                      item.message.metadata.channel.attempt ?? 1,
                      nackBackoff,
                    ),
                  });
                } else if (handledByAny) {
                  toAck.push({
                    position: item.message.metadata.channel.position,
                    leaseToken: item.leaseToken,
                  });
                } else {
                  toNack.push({
                    position: item.message.metadata.channel.position,
                    leaseToken: item.leaseToken,
                    delayInMs: 0,
                  });
                }
              }

              if (toAck.length > 0) {
                const settled = await settleWithRetry(
                  'ack',
                  consumerId,
                  signal,
                  readScope,
                  () =>
                    queue.ack(queueName, toAck, {
                      consumerId,
                      observability: { parent: readScope.context },
                    }),
                );
                if (!settled) return;
              }

              if (toNack.length > 0) {
                const settled = await settleWithRetry(
                  'nack',
                  consumerId,
                  signal,
                  readScope,
                  () =>
                    queue.nack(queueName, toNack, {
                      consumerId,
                      observability: { parent: readScope.context },
                    }),
                );
                if (!settled) return;
              }
            } finally {
              batchRenewal.stop();
            }

            if (!processors.some((p) => p.isActive)) break;
            waitingForBatch = startStopwatch(clock);
          }
        } catch (error) {
          end = 'failed';
          failure = error;
          throw error;
        } finally {
          readScope.setAttributes({
            [A.consumer.read.end]: end,
            [A.consumer.read.message.count]: totalMessages,
          });
          if (failure !== undefined) {
            readScope.setStatus({ code: 'error', error: failure });
          }
        }
      },
      {
        parent: rootContext,
        attributes: {
          [A.consumer.id]: consumerId,
          [A.consumer.processor.count]: processors.filter((p) => p.isActive)
            .length,
          [A.consumer.read.from]: queueName,
        },
      },
    );
  };

  const reactorFactory = <
    MessageType extends ConsumerMessageType = ConsumerMessageType,
  >(
    processorOptions: QueueReactorOptions<
      MessageType,
      Queue,
      Type,
      HandlerContext
    >,
  ) =>
    createMessageProcessor<MessageType, QueueMessageMetadata, HandlerContext>(
      {
        ...processorOptions,
        processingScope: processorOptions.processingScope ?? reactorScope,
      } as unknown as ReactorOptions<
        MessageType,
        QueueMessageMetadata,
        HandlerContext
      >,
      'queue',
    );

  const projectorFactory = <
    EventType extends ConsumerMessageType & AnyEvent = ConsumerMessageType &
      AnyEvent,
  >(
    processorOptions: QueueProjectorOptions<
      EventType,
      Queue,
      Type,
      HandlerContext
    >,
  ) =>
    createProjector<EventType, QueueMessageMetadata, HandlerContext>(
      {
        ...processorOptions,
        processingScope: processorOptions.processingScope ?? projectorScope,
      } as unknown as ProjectorOptions<
        EventType,
        QueueMessageMetadata,
        HandlerContext
      >,
      'queue',
    );

  const workflowProcessorFactory = <
    Input extends ConsumerMessageType,
    State,
    Output extends ConsumerMessageType,
    StoredMessage extends AnyEvent | AnyCommand = Output,
    HandledOutput extends Output = Output,
  >(
    processorOptions: QueueWorkflowProcessorOptions<
      Input,
      State,
      Output,
      Queue,
      HandlerContext & WorkflowProcessorContext,
      StoredMessage,
      HandledOutput
    >,
  ): MessageProcessor<
    Input,
    QueueMessageMetadata,
    HandlerContext & WorkflowProcessorContext
  > => {
    if (!messageStore) {
      throw new EmmettError(
        `Cannot register workflowProcessor on QueueConsumer for queue '${queueName}': workflowProcessor requires 'messageStore' to be configured on QueueConsumerOptions.`,
      );
    }

    return createWorkflowProcessor<
      Input,
      State,
      Output,
      QueueMessageMetadata,
      HandlerContext & WorkflowProcessorContext,
      StoredMessage,
      HandledOutput
    >(
      {
        ...processorOptions,
        processingScope:
          processorOptions.processingScope ??
          (defaultProcessingScope as unknown as MessageProcessingScope<
            HandlerContext & WorkflowProcessorContext
          >),
      },
      'queue',
    );
  };

  const baseConsumer = consumer<
    ConsumerMessageType,
    QueueMessageMetadata,
    HandlerContext,
    typeof reactorFactory,
    typeof projectorFactory,
    typeof workflowProcessorFactory
  >({
    consumerId: options.consumerId,
    observability: options.observability,
    processorDefaults: options.processorDefaults,
    resilience: options.resilience,
    clock,
    scheduler,
    hooks: options.hooks,
    signal: callerSignal,
    until:
      stopWhen?.noMessagesLeft === true ? { noMessagesLeft: true } : undefined,
    source: queueMessageSource,
    scope: (handler) =>
      handler({
        session: {
          queue,
          ...(messageStore !== undefined ? { messageStore } : {}),
        },
      } as Parameters<typeof handler>[0]),
    observeStats: (obs) =>
      observeQueueStats(obs.meter, queueName, () => queue.getStats(queueName)),
    deliveryLoop,
    reactorFactory,
    projectorFactory,
    workflowProcessorFactory,
  });

  return baseConsumer;
};

/**
 * Creates a {@link QueueConsumer} consuming from an {@link InMemoryMessageQueue}
 * (or any custom {@link MessageQueue}).
 *
 * @param options Queue consumer options.
 * @returns A {@link QueueConsumer} that is not started yet.
 */
export const inMemoryQueueConsumer = <
  Queue extends MessageQueue = InMemoryMessageQueue,
  Type extends QueueType = 'queue',
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ConsumerMessageType extends Message = any,
>(
  options: QueueConsumerOptions<Queue, Type>,
): QueueConsumer<Type, Queue, ConsumerMessageType> =>
  queueConsumer<Queue, Type, ConsumerMessageType>(options);
