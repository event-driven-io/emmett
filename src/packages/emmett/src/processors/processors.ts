import { noopScope, type ObservabilityScope } from '@event-driven-io/almanac';
import type { EmmettError } from '../errors';
import { upcastRecordedMessage } from '../eventStore';
import { withCheckpointBehaviours } from '../eventStore/eventStoreBehaviour';
import {
  EmmettAttributes,
  EmmettSpans,
  type WithObservabilityScope,
} from '../observability';
import { asyncRetry, asyncRetryResult } from '../resiliency';
import { stateMachine } from '../taskProcessing/stateMachine';
import {
  DefaultMessageHandlerRetryOptions,
  type AnyMessage,
  type AnyMessageHandlerContext,
  type AnyRecordedMessage,
  type AnyRecordedMessageMetadata,
  type BatchMessageHandlerResult,
  type CanHandle,
  type Event,
  type Message,
  type PartialHandlerContext,
  type QueueBatchMessageHandlerResult,
  type RecordedMessage,
  type SingleMessageHandlerResult,
} from '../typing';
import { systemClock } from '../utils/clock';
import { asyncDisposable, runSteps } from '../utils/lifecycle/closeable';
import { Scheduler } from '../utils/scheduler';
import { checkpointProgress } from './checkpointProgress';
import {
  cachedCheckpointer,
  getCheckpoint,
  isCheckpointConflict,
  noopCheckpointer,
  wasMessageHandled,
  type ProcessorCheckpoint,
  type StoreProcessorCheckpointResult,
} from './checkpoints';
import { inMemoryCheckpointer } from './inMemoryProcessors';
import {
  processorCollector,
  processorObservability,
  tracedCheckpointer,
  type ProcessorBatchScope,
  type ProcessorFailure,
} from './observability';
import { processorLockLease } from './processorLockLease';
import {
  defaultProcessingMessageProcessingScope,
  withScopedMessageStore,
  withSessionStoreBehaviours,
} from './sessionScope';
import {
  defaultProcessorPartition,
  defaultProcessorVersion,
  getProcessorInstanceId,
  getProjectorId,
  MessageProcessor,
  MessageProcessorType,
  type CurrentMessageProcessorPosition,
  type MessageProcessingScope,
  type MessageProcessorStartFrom,
  type ProjectorOptions,
  type ReactorOptions,
} from './types';

export * from './types';
export { wasMessageHandled } from './checkpoints';
export { defaultProcessingMessageProcessingScope } from './sessionScope';

const defaultProcessorRetries = 10;

/**
 * Internal processor execution mode: `'offset'` stops the processor on errors
 * and stores checkpoints; `'queue'` handles competing-consumer batches without
 * stopping the processor on message failures and supports `PARTIAL` results.
 */
export type MessageProcessorMode = 'offset' | 'queue';

/**
 * Internal core processor builder shared by {@link reactor} and
 * {@link QueueConsumer} processors.
 */
export const createMessageProcessor = <
  MessageType extends Message = AnyMessage,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
  HandlerContext extends AnyMessageHandlerContext = AnyMessageHandlerContext,
  MessagePayloadType extends Message = MessageType,
>(
  options: ReactorOptions<
    MessageType,
    MessageMetadataType,
    HandlerContext,
    MessagePayloadType
  >,
  mode: MessageProcessorMode = 'offset',
): MessageProcessor<MessageType, MessageMetadataType, HandlerContext> => {
  const {
    processorId,
    processorInstanceId,
    type = MessageProcessorType.REACTOR,
    canHandle,
    version = defaultProcessorVersion,
    partition = defaultProcessorPartition,
    startFrom,
    stopAfter,
    checkpoints: checkpointsOption,
    hooks = {},
    lock: lockOptions = {},
    retry,
    behaviours,
    clock = systemClock,
    scheduler = Scheduler.system,
  } = options;

  const processingScope: MessageProcessingScope<HandlerContext> =
    options.processingScope ?? defaultProcessingMessageProcessingScope;

  const instanceId = processorInstanceId ?? getProcessorInstanceId(processorId);
  const retryOptions = retry ?? DefaultMessageHandlerRetryOptions;
  const retries = retryOptions.retries ?? defaultProcessorRetries;
  const upcast = options.messageOptions?.schema?.versioning?.upcast;

  const explicitStartCheckpoint =
    startFrom !== undefined && typeof startFrom !== 'string'
      ? startFrom.lastCheckpoint
      : null;

  const collector = processorCollector(processorObservability(options), {
    processorId,
    instanceId,
    type,
  });

  const checkpointer = cachedCheckpointer(
    checkpointsOption === undefined
      ? noopCheckpointer<MessageType, MessageMetadataType, HandlerContext>()
      : tracedCheckpointer(
          withCheckpointBehaviours(
            checkpointsOption === 'DISABLED'
              ? inMemoryCheckpointer<
                  MessageType,
                  MessageMetadataType,
                  HandlerContext
                >()
              : checkpointsOption,
            behaviours,
          ),
        ),
  );

  let lastHandledCheckpoint: ProcessorCheckpoint | null = null;
  let lastHandledAt: Date | undefined = undefined;

  const currentCheckpoint = (): ProcessorCheckpoint | null =>
    (mode === 'queue' && checkpointsOption === undefined
      ? lastHandledCheckpoint
      : checkpointer.current) ??
    lifecycle.inRunning(() => explicitStartCheckpoint) ??
    null;

  const progress = checkpointProgress({
    processorId,
    instanceId,
    scheduler,
    current: currentCheckpoint,
    isClosed: () => lifecycle.isClosed(),
  });

  const resetCheckpoints = () => {
    progress.reset();
    checkpointer.invalidate();
  };

  const recordHandled = (
    message: RecordedMessage<MessageType, MessageMetadataType>,
  ) => {
    lastHandledCheckpoint = getCheckpoint(message) ?? lastHandledCheckpoint;
    lastHandledAt = message.metadata.timestamp;
  };

  const readCheckpoint = async (
    scope: ObservabilityScope,
    context: HandlerContext,
    partialContext: PartialHandlerContext<HandlerContext>,
  ): Promise<ProcessorCheckpoint | null> => {
    const { lastCheckpoint } = await checkpointer.read(
      { processorId, partition, version },
      { ...partialContext, ...context, observabilityScope: scope },
    );
    return lastCheckpoint;
  };

  const storeCheckpoint = (
    message: RecordedMessage<MessageType, MessageMetadataType>,
    stored: ProcessorCheckpoint | null,
    context: HandlerContext,
    scope: ObservabilityScope,
  ): Promise<StoreProcessorCheckpointResult> =>
    checkpointer.store(
      {
        processorId,
        version,
        message,
        lastCheckpoint: stored,
        partition,
        processorInstanceId: lockOptions.lock?.processorInstanceId,
      },
      { ...context, observabilityScope: scope },
    );

  const lockLease = processorLockLease({
    processorId,
    instanceId,
    lockOptions,
    hooks: {
      onLockRenewed: hooks.onLockRenewed,
      onLockTakenOver: hooks.onLockTakenOver,
    },
    collector,
    processingScope,
    clock,
    scheduler,
    onLockLost: () => {
      void lifecycle.stop().catch(() => {});
    },
  });

  const initProcessor = async (
    callerOptions: PartialHandlerContext<HandlerContext>,
  ): Promise<void> => {
    if (hooks.onInit) {
      await processingScope((context) => hooks.onInit!(context), {
        ...callerOptions,
        observabilityScope: callerOptions.observabilityScope ?? noopScope,
      });
    }
  };

  const readStartCheckpoint = (
    startOptions: WithObservabilityScope<PartialHandlerContext<HandlerContext>>,
    signal: AbortSignal,
  ): Promise<ProcessorCheckpoint | null> => {
    signal.throwIfAborted();
    return asyncRetry(
      () =>
        processingScope(
          (context) =>
            readCheckpoint(context.observabilityScope, context, startOptions),
          startOptions,
        ),
      DefaultMessageHandlerRetryOptions,
      { clock, scheduler, signal },
    );
  };

  const startProcessor = (
    callerOptions: PartialHandlerContext<HandlerContext>,
    signal: AbortSignal,
  ): Promise<CurrentMessageProcessorPosition | undefined> =>
    collector.lifecycle.start(
      async (startScope) => {
        const startOptions = {
          ...callerOptions,
          signal,
          observabilityScope: startScope,
        };

        const lockResult = await lockLease.acquire(startScope, startOptions);
        if (lockResult.type === 'CANCELLED') return undefined;
        if (lockResult.type === 'FAILED') throw lockResult.error;

        if (hooks.onStart) {
          await processingScope(
            (context) =>
              collector.hook(
                context.observabilityScope,
                'onStart',
                (hookScope) =>
                  hooks.onStart!({
                    ...context,
                    signal,
                    observabilityScope: hookScope,
                  }),
              ),
            startOptions,
          );
        }

        const persisted = await readStartCheckpoint(startOptions, signal);

        const position = resolveStartPosition(persisted, startFrom);
        lastHandledCheckpoint =
          typeof position === 'string' ? null : position.lastCheckpoint;
        lastHandledAt = undefined;

        return position;
      },
      callerOptions.observabilityScope,
      signal,
    );

  const stopProcessor = (stopOptions: PartialHandlerContext<HandlerContext>) =>
    collector.lifecycle.stop(async (stopScope) => {
      resetCheckpoints();
      await lockLease.release(stopScope, stopOptions);
    }, stopOptions.observabilityScope);

  const closeProcessor = (
    callerOptions: PartialHandlerContext<HandlerContext>,
  ): Promise<void> => {
    resetCheckpoints();

    return collector.lifecycle.close(async (closeScope) => {
      await runSteps(
        [
          () =>
            hooks.onClose
              ? processingScope((context) => hooks.onClose!(context), {
                  ...callerOptions,
                  observabilityScope: closeScope,
                })
              : undefined,
          () => processingScope.close?.(),
        ],
        `Failed to close processor '${processorId}'`,
      );
    }, callerOptions.observabilityScope);
  };

  const lifecycle = processorLifecycle({
    init: initProcessor,
    start: startProcessor,
    stop: stopProcessor,
    close: closeProcessor,
    onRunning: (signal) => lockLease.startRenewal(signal),
  });

  const handleBatch = async (
    eachBatch: (
      messages: RecordedMessage<MessageType, MessageMetadataType>[],
      context: HandlerContext,
    ) =>
      | BatchMessageHandlerResult
      | QueueBatchMessageHandlerResult
      | Promise<BatchMessageHandlerResult | QueueBatchMessageHandlerResult>,
    toHandle: RecordedMessage<MessageType, MessageMetadataType>[],
    reachedStop: boolean,
    context: HandlerContext,
  ): Promise<BatchMessageHandlerResult | QueueBatchMessageHandlerResult> => {
    const result = await eachBatch(toHandle, context);

    if (result?.type === 'STOP' || result?.type === 'PARTIAL') return result;
    return reachedStop
      ? {
          type: 'STOP',
          reason: 'Stop condition reached',
          lastSuccessfulMessage: toHandle[toHandle.length - 1],
        }
      : result;
  };

  const handleEachMessage = async (
    eachMessage: (
      message: RecordedMessage<MessageType, MessageMetadataType>,
      context: HandlerContext,
    ) => SingleMessageHandlerResult | Promise<SingleMessageHandlerResult>,
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    context: HandlerContext,
    batch: ProcessorBatchScope,
    checkpoint: ProcessorCheckpoint | null,
    attempt: number,
  ): Promise<{
    result: BatchMessageHandlerResult;
    failure?: ProcessorFailure<MessageType, MessageMetadataType>;
  }> => {
    let result: BatchMessageHandlerResult = undefined;

    for (let i = 0; i < messages.length; i++) {
      const message = messages[i]!;
      let failedScope: ObservabilityScope | undefined;
      let outcome: SingleMessageHandlerResult;
      try {
        outcome = await batch.handleMessage(
          message,
          async (messageScope) => {
            failedScope = messageScope;
            return await eachMessage(
              message,
              withScopedMessageStore(
                { ...context, observabilityScope: messageScope },
                messageScope,
              ),
            );
          },
          { retryAttempt: retries > 0 ? attempt : undefined },
        );
      } catch (err) {
        return {
          result: {
            type: 'STOP',
            error: err as EmmettError,
            reason: 'Error during message processing',
            lastSuccessfulMessage: messages[i - 1],
          },
          failure: failedScope
            ? {
                kind: 'message',
                message,
                scope: failedScope,
                checkpoint,
              }
            : undefined,
        };
      }

      if (outcome?.type === 'STOP') {
        return {
          result: {
            ...outcome,
            lastSuccessfulMessage: outcome.error ? messages[i - 1] : message,
          },
        };
      }

      if (stopAfter?.(message)) {
        return {
          result: {
            type: 'STOP',
            reason: 'Stop condition reached',
            lastSuccessfulMessage: message,
          },
        };
      }

      if (outcome?.type === 'SKIP') {
        result = { ...outcome, lastSuccessfulMessage: message };
      }
    }

    return { result };
  };

  const buildHandlerContext = (
    context: HandlerContext,
    partialContext: PartialHandlerContext<HandlerContext>,
    scope: ObservabilityScope,
  ): HandlerContext => ({
    ...withSessionStoreBehaviours(context, behaviours),
    ...(partialContext.messageSource
      ? { messageSource: partialContext.messageSource }
      : {}),
    ...(partialContext.signal ? { signal: partialContext.signal } : {}),
    observabilityScope: scope,
  });

  const processQueueEachMessage = async (
    eachMessage: (
      message: RecordedMessage<MessageType, MessageMetadataType>,
      context: HandlerContext,
    ) => SingleMessageHandlerResult | Promise<SingleMessageHandlerResult>,
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    partialContext: PartialHandlerContext<HandlerContext>,
    batch: ProcessorBatchScope,
    retrySignal: AbortSignal,
    onStopRequested: () => void,
  ): Promise<
    | QueueBatchMessageHandlerResult
    | {
        type: 'PARTIAL';
        failedMessages: Array<{ message: AnyRecordedMessage; error: unknown }>;
        lastSuccessfulMessage: AnyRecordedMessage;
      }
  > => {
    const { unhandled, lastMessage } = filterMessages(messages, {
      checkpoint: null,
      upcast,
      canHandle,
    });

    const failedMessages: Array<{
      message: AnyRecordedMessage;
      error: unknown;
    }> = [];
    let result: QueueBatchMessageHandlerResult = undefined;

    for (const message of unhandled) {
      const retryOutcome = await asyncRetryResult(
        (attempt) =>
          processingScope(
            async (context) => {
              const handlerContext = buildHandlerContext(
                context,
                partialContext,
                batch.scope,
              );
              return await handleEachMessage(
                eachMessage,
                [message],
                handlerContext,
                batch,
                null,
                attempt,
              );
            },
            { ...partialContext, observabilityScope: batch.scope },
          ),
        {
          ...retryOptions,
          retries,
          shouldRetryResult: ({ result: stepResult }) =>
            MessageProcessor.result.isError(stepResult) &&
            (retryOptions.shouldRetryError?.(stepResult.error) ?? true),
          onRetry: (_error, attempt, attemptOutcome) => {
            const error = MessageProcessor.result.isError(
              attemptOutcome?.result,
            )
              ? attemptOutcome.result.error
              : _error;
            if (attemptOutcome?.failure)
              batch.logFailure(attemptOutcome.failure, error, attempt);
            retryOptions.onRetry?.(error, attempt);
          },
        },
        { clock, scheduler, signal: retrySignal },
      );

      if (retryOutcome.stopReason === 'aborted') {
        const error = retryOutcome.ok
          ? MessageProcessor.result.isError(retryOutcome.result.result)
            ? retryOutcome.result.result.error
            : undefined
          : (retryOutcome.error as EmmettError);
        if (retries > 0) {
          batch.recordRetryStop({
            attempt: retryOutcome.attempts,
            reason: 'aborted',
          });
        }
        return { type: 'STOP', reason: 'Aborted', error };
      }

      const { result: stepResult, failure } = retryOutcome.ok
        ? retryOutcome.result
        : {
            result: {
              type: 'STOP' as const,
              error: retryOutcome.error as EmmettError,
              reason: 'Error during message processing',
            },
            failure: undefined,
          };

      if (MessageProcessor.result.isError(stepResult)) {
        if (failure) batch.logFailure(failure, stepResult.error);
        if (retries > 0) {
          batch.recordRetryStop({
            attempt: retryOutcome.attempts,
            reason: retryOutcome.stopReason ?? 'not_retryable',
          });
        }
        failedMessages.push({ message, error: stepResult.error });
        continue;
      }

      if (stepResult?.type === 'STOP') {
        onStopRequested();
        recordHandled(message);
        progress.notify();
        if (failedMessages.length > 0) {
          return {
            type: 'PARTIAL',
            failedMessages,
            lastSuccessfulMessage: message,
          };
        }
        return stepResult;
      }

      if (stepResult?.type === 'SKIP') {
        result = stepResult;
      }
    }

    if (failedMessages.length > 0) {
      return { type: 'PARTIAL', failedMessages };
    }

    if (lastMessage) {
      recordHandled(lastMessage);
      progress.notify();
    }

    return result;
  };

  const processBatch = async (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    partialContext: PartialHandlerContext<HandlerContext>,
    batch: ProcessorBatchScope,
    attempt: number,
  ): Promise<{
    result: BatchMessageHandlerResult | QueueBatchMessageHandlerResult;
    failure?: ProcessorFailure<MessageType, MessageMetadataType>;
  }> => {
    let checkpointStored = false;
    let failure: ProcessorFailure<MessageType, MessageMetadataType> | undefined;

    let result: BatchMessageHandlerResult | QueueBatchMessageHandlerResult;
    try {
      result = await processingScope(
        async (
          context,
        ): Promise<
          BatchMessageHandlerResult | QueueBatchMessageHandlerResult
        > => {
          const stored = await readCheckpoint(
            batch.scope,
            context,
            partialContext,
          );
          const checkpoint = stored ?? explicitStartCheckpoint;

          const { unhandled, lastMessage } = filterMessages(messages, {
            checkpoint,
            upcast,
            canHandle,
          });

          const handlerContext = buildHandlerContext(
            context,
            partialContext,
            batch.scope,
          );

          let batchResult:
            BatchMessageHandlerResult | QueueBatchMessageHandlerResult;
          if ('eachBatch' in options && options.eachBatch) {
            const stopIndex = stopAfter ? unhandled.findIndex(stopAfter) : -1;
            const toHandle =
              stopIndex !== -1 ? unhandled.slice(0, stopIndex + 1) : unhandled;
            failure = { kind: 'batch', messages: toHandle, checkpoint };
            batchResult = await handleBatch(
              options.eachBatch,
              toHandle,
              stopIndex !== -1,
              handlerContext,
            );
            failure = undefined;
          } else {
            const handled = await handleEachMessage(
              options.eachMessage,
              unhandled,
              handlerContext,
              batch,
              checkpoint,
              attempt,
            );
            batchResult = handled.result;
            failure = handled.failure;
          }

          if (batchResult?.type === 'PARTIAL') {
            return batchResult;
          }

          const checkpointMessage = (
            batchResult?.type === 'STOP'
              ? batchResult.lastSuccessfulMessage
              : lastMessage
          ) as RecordedMessage<MessageType, MessageMetadataType> | undefined;

          if (checkpointMessage) {
            const handlerFailure = failure;
            failure = { kind: 'checkpoint', checkpoint };
            const storeResult = await storeCheckpoint(
              checkpointMessage,
              stored,
              context,
              batch.scope,
            );
            failure = handlerFailure;

            if (isCheckpointConflict(storeResult)) {
              return { type: 'STOP', reason: storeResult.reason };
            }

            checkpointStored = storeResult.success;
            recordHandled(checkpointMessage);
          }

          return batchResult;
        },
        { ...partialContext, observabilityScope: batch.scope },
      );
    } catch (error) {
      return {
        result: {
          type: 'STOP',
          error: error as EmmettError,
          reason: 'Error during message processing',
        },
        failure,
      };
    }

    if (MessageProcessor.result.isConflict(result)) {
      if (result.reason === 'TAKEN_OVER') {
        lockLease.markLost();
        await lockLease.notifyTakenOver(batch.scope);
      } else {
        lockLease.clearRenewal();
      }
      return { result };
    }

    if (MessageProcessor.result.isSuccess(result)) {
      if (checkpointStored && lockLease.isAcquired) lockLease.scheduleRenewal();
      progress.notify();
    }

    return { result, failure };
  };

  const handleBatchWithRetries = async (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    partialContext: PartialHandlerContext<HandlerContext>,
    batch: ProcessorBatchScope,
    runSignal: AbortSignal,
    onStopRequested: () => void,
  ): Promise<BatchMessageHandlerResult | QueueBatchMessageHandlerResult> => {
    const retrySignal = partialContext.signal
      ? AbortSignal.any([runSignal, partialContext.signal])
      : runSignal;

    if (
      mode === 'queue' &&
      !('eachBatch' in options && options.eachBatch) &&
      'eachMessage' in options &&
      options.eachMessage
    ) {
      return processQueueEachMessage(
        options.eachMessage,
        messages,
        partialContext,
        batch,
        retrySignal,
        onStopRequested,
      );
    }

    const outcome = await asyncRetryResult(
      (attempt) => processBatch(messages, partialContext, batch, attempt),
      {
        ...retryOptions,
        retries,
        shouldRetryResult: ({ result }) => {
          if (!MessageProcessor.result.isError(result)) return false;
          checkpointer.invalidate();
          return retryOptions.shouldRetryError?.(result.error) ?? true;
        },
        onRetry: (_error, attempt, attemptOutcome) => {
          const error = MessageProcessor.result.isError(attemptOutcome?.result)
            ? attemptOutcome.result.error
            : _error;
          if (attemptOutcome?.failure)
            batch.logFailure(attemptOutcome.failure, error, attempt);
          retryOptions.onRetry?.(error, attempt);
        },
      },
      { clock, scheduler, signal: retrySignal },
    );

    if (!outcome.ok) {
      return {
        type: 'STOP',
        error: outcome.error as EmmettError,
        reason:
          outcome.stopReason === 'aborted'
            ? 'Aborted'
            : 'Error during message processing',
      };
    }

    const { result, failure } = outcome.result;
    if (MessageProcessor.result.isError(result)) {
      if (failure) batch.logFailure(failure, result.error);
      if (retries > 0) {
        batch.recordRetryStop({
          attempt: outcome.attempts,
          reason: outcome.stopReason ?? 'not_retryable',
        });
      }
      if (mode === 'queue' && outcome.stopReason === 'aborted') {
        return {
          ...result,
          reason: 'Aborted',
        };
      }
    }

    return result;
  };

  return asyncDisposable({
    id: processorId,
    instanceId,
    type,
    canHandle,
    init: lifecycle.init,
    start: lifecycle.start,
    stop: lifecycle.stop,
    close: lifecycle.close,
    get isActive() {
      return lifecycle.isActive();
    },
    get lastHandledCheckpoint() {
      return lastHandledCheckpoint;
    },
    lastHandledMessageAge: () =>
      lastHandledAt !== undefined
        ? (clock.now() - lastHandledAt.getTime()) / 1000
        : undefined,
    whenProcessed: progress.whenProcessed,
    handle: async (
      messages: RecordedMessage<MessageType, MessageMetadataType>[],
      partialContext: PartialHandlerContext<HandlerContext>,
    ): Promise<BatchMessageHandlerResult> =>
      await lifecycle.inRunning(async (runSignal) => {
        let stopRequested = false;
        const result = await collector.handleBatch(
          {
            checkpoint: currentCheckpoint(),
            messageSource: partialContext.messageSource,
          },
          messages,
          (batch) =>
            handleBatchWithRetries(
              messages,
              partialContext,
              batch,
              runSignal,
              () => {
                stopRequested = true;
              },
            ),
        );

        const shouldStopProcessor =
          !runSignal.aborted &&
          (stopRequested ||
            (result?.type === 'STOP' &&
              (mode === 'offset' ||
                (result.error === undefined && result.reason !== 'Aborted'))));

        if (shouldStopProcessor) {
          await lifecycle.stop(partialContext).catch(() => {});
        }

        return result as BatchMessageHandlerResult;
      }),
  });
};

/**
 * Builds a processor that calls `eachMessage` or `eachBatch` for the messages
 * it handles.
 *
 * @param options The processor id, the handler, and optional checkpoints,
 * hooks, retry and lock options.
 * @returns A processor to pass to a consumer.
 */
export const reactor = <
  MessageType extends Message = AnyMessage,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
  HandlerContext extends AnyMessageHandlerContext = AnyMessageHandlerContext,
  MessagePayloadType extends Message = MessageType,
>(
  options: ReactorOptions<
    MessageType,
    MessageMetadataType,
    HandlerContext,
    MessagePayloadType
  >,
): MessageProcessor<MessageType, MessageMetadataType, HandlerContext> =>
  createMessageProcessor(options, 'offset');

export const createProjector = <
  EventType extends Event = Event,
  EventMetaDataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
  HandlerContext extends AnyMessageHandlerContext = AnyMessageHandlerContext,
  EventPayloadType extends Event = EventType,
>(
  options: ProjectorOptions<
    EventType,
    EventMetaDataType,
    HandlerContext,
    EventPayloadType
  >,
  mode: MessageProcessorMode = 'offset',
): MessageProcessor<EventType, EventMetaDataType, HandlerContext> => {
  const {
    projection,
    processorId = getProjectorId({
      projectionName: projection.name ?? 'unknown',
    }),
    ...rest
  } = options;

  return createMessageProcessor<
    EventType,
    EventMetaDataType,
    HandlerContext,
    EventPayloadType
  >(
    {
      ...rest,
      type: MessageProcessorType.PROJECTOR,
      canHandle: projection.canHandle,
      processorId,
      messageOptions: options.projection.eventsOptions,
      hooks: {
        onInit: options.hooks?.onInit,
        onStart:
          (options.truncateOnStart && options.projection.truncate) ||
          options.hooks?.onStart
            ? async (context) => {
                if (options.truncateOnStart && options.projection.truncate)
                  await options.projection.truncate(context);

                if (options.hooks?.onStart)
                  await options.hooks?.onStart(context);
              }
            : undefined,
        onClose: options.hooks?.onClose,
        onLockRenewed: options.hooks?.onLockRenewed,
        onLockTakenOver: options.hooks?.onLockTakenOver,
      },
      eachBatch: (events, context) =>
        context.observabilityScope.scope(
          EmmettSpans.projection.handle,
          async (observabilityScope) =>
            projection.handle(events, { ...context, observabilityScope }),
          {
            target: projection.name ?? 'unnamed',
            attributes: {
              [EmmettAttributes.projection.name]: projection.name,
              [EmmettAttributes.projection.version]: projection.version ?? 1,
              [EmmettAttributes.projection.handlingType]: 'async',
              [EmmettAttributes.projection.event.count]: events.length,
            },
          },
        ),
    },
    mode,
  );
};

/**
 * Builds a projector processor wrapping a projection definition.
 *
 * @param options Projection definition and processor options.
 * @returns A processor to pass to a consumer.
 */
export const projector = <
  EventType extends Event = Event,
  EventMetaDataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
  HandlerContext extends AnyMessageHandlerContext = AnyMessageHandlerContext,
  EventPayloadType extends Event = EventType,
>(
  options: ProjectorOptions<
    EventType,
    EventMetaDataType,
    HandlerContext,
    EventPayloadType
  >,
): MessageProcessor<EventType, EventMetaDataType, HandlerContext> =>
  createProjector(options, 'offset');

type ProcessorStatus =
  | 'uninitialized'
  | 'initializing'
  | 'stopped'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'closing'
  | 'closed';

type ProcessorEvent = 'init' | 'start' | 'stop' | 'close';

const processorLifecycle = <
  HandlerContext extends AnyMessageHandlerContext,
>(options: {
  init: (payload: PartialHandlerContext<HandlerContext>) => Promise<void>;
  start: (
    payload: PartialHandlerContext<HandlerContext>,
    signal: AbortSignal,
  ) => Promise<CurrentMessageProcessorPosition | undefined>;
  stop: (payload: PartialHandlerContext<HandlerContext>) => Promise<void>;
  close: (payload: PartialHandlerContext<HandlerContext>) => Promise<void>;
  onRunning: (signal: AbortSignal) => void | (() => void);
}) => {
  const machine = stateMachine<
    ProcessorStatus,
    ProcessorEvent,
    PartialHandlerContext<HandlerContext>
  >({
    initial: 'uninitialized',
    states: {
      uninitialized: {
        on: {
          init: 'initializing',
          start: ['initializing', 'starting'],
          stop: 'uninitialized',
          close: 'closing',
        },
      },
      initializing: {
        run: options.init,
        then: 'stopped',
        catch: 'uninitialized',
      },
      stopped: {
        on: {
          init: 'stopped',
          start: 'starting',
          stop: 'stopped',
          close: 'closing',
        },
      },
      starting: {
        run: options.start,
        then: 'running',
        catch: 'stopping',
        on: { stop: 'stopping', close: ['stopping', 'closing'] },
      },
      running: {
        onEnter: options.onRunning,
        on: {
          init: 'running',
          start: 'running',
          stop: 'stopping',
          close: ['stopping', 'closing'],
        },
      },
      stopping: {
        run: options.stop,
        then: 'stopped',
        catch: 'stopped',
      },
      closing: {
        run: options.close,
        then: 'closed',
        catch: 'closed',
      },
      closed: {
        on: { stop: 'closed', close: 'closed' },
      },
    },
  });

  return {
    isActive: (): boolean => machine.status === 'running',
    isClosed: (): boolean =>
      machine.status === 'closing' || machine.status === 'closed',
    inRunning: <Result>(
      operation: (signal: AbortSignal) => Result,
    ): Result | undefined => machine.inState('running', operation),
    init: (partialOptions?: PartialHandlerContext<HandlerContext>) =>
      machine.send('init', partialOptions ?? {}),
    start: (partialOptions?: PartialHandlerContext<HandlerContext>) =>
      machine.send<CurrentMessageProcessorPosition | undefined>(
        'start',
        partialOptions ?? {},
        partialOptions,
      ),
    stop: (partialOptions?: PartialHandlerContext<HandlerContext>) =>
      machine.send('stop', partialOptions ?? {}),
    close: (partialOptions?: PartialHandlerContext<HandlerContext>) =>
      machine.send('close', partialOptions ?? {}),
  };
};

const filterMessages = <
  MessageType extends Message,
  MessageMetadataType extends AnyRecordedMessageMetadata,
  MessagePayloadType extends Message,
>(
  messages: RecordedMessage<MessageType, MessageMetadataType>[],
  options: {
    checkpoint: ProcessorCheckpoint | null;
    upcast?: (event: MessagePayloadType) => MessageType;
    canHandle?: CanHandle<MessageType>;
  },
) => {
  let cursor = options.checkpoint;
  let lastMessage:
    RecordedMessage<MessageType, MessageMetadataType> | undefined;
  const unhandled: RecordedMessage<MessageType, MessageMetadataType>[] = [];

  for (const message of messages) {
    if (wasMessageHandled(message, cursor)) continue;
    cursor = getCheckpoint(message) ?? cursor;

    lastMessage = message;
    const upcasted = upcastRecordedMessage(
      message as unknown as RecordedMessage<
        MessagePayloadType,
        MessageMetadataType
      >,
      options.upcast ? { upcast: options.upcast } : undefined,
    );
    if (!options.canHandle || options.canHandle.includes(upcasted.type)) {
      unhandled.push(upcasted);
    }
  }

  return { unhandled, lastMessage };
};

const resolveStartPosition = (
  persisted: ProcessorCheckpoint | null,
  startFrom: MessageProcessorStartFrom | undefined,
): CurrentMessageProcessorPosition => {
  if (persisted !== null) return { lastCheckpoint: persisted };
  if (startFrom !== undefined && startFrom !== 'CURRENT') return startFrom;
  return 'BEGINNING';
};
