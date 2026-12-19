import {
  LogEvent,
  type ObservabilityScope,
  type TelemetryName,
} from '@event-driven-io/almanac';
import { EmmettError } from '../errors';
import { upcastRecordedMessage } from '../eventStore';
import type { EventStoreBehaviour } from '../eventStore/eventStoreBehaviour';
import { EmmettAttributes, EmmettSpans } from '../observability';
import { asyncRetry, type AsyncRetryOptions } from '../resiliency';
import type {
  AnyMessageHandlerContext,
  AnyReadEventMetadata,
  BatchMessageHandlerResult,
  BatchRecordedMessageHandlerWithContext,
  CanHandle,
  Message,
  PartialHandlerContext,
  RecordedMessage,
  SingleMessageHandlerResult,
} from '../typing';
import type { Clock } from '../utils/clock';
import type { Scheduler } from '../utils/scheduler';
import { getCheckpoint } from './checkpoints';
import type { processorCollector } from './observability';
import type { ProcessorCheckpoints } from './processorCheckpoints';
import type { ProcessorLockLease } from './processorLockLease';
import {
  withScopedMessageStore,
  withSessionStoreBehaviours,
} from './sessionScope';
import {
  MessageProcessor,
  type HandlerOptions,
  type MessageProcessingScope,
} from './types';

const defaultProcessorRetries = 10;

const retriesOf = (retryOptions: AsyncRetryOptions): number =>
  retryOptions.retries ?? defaultProcessorRetries;

type RetryDecision =
  'retry' | 'closed' | 'not_retryable' | 'attempts_exhausted';

type BatchAttempt = {
  number: number;
  willRetry: (error: unknown) => boolean;
  decision: (error: unknown) => RetryDecision;
};

const stoppedBy = (error: unknown): BatchMessageHandlerResult => ({
  type: 'STOP',
  error: error as EmmettError,
  reason: 'Error during message processing',
});

export type ProcessorBatchHandlerOptions<
  MessageType extends Message,
  MessageMetadataType extends AnyReadEventMetadata,
  HandlerContext extends AnyMessageHandlerContext,
  MessagePayloadType extends Message,
> = {
  processorId: string;
  type: string;
  processorIds: Record<string, string>;
  handler: HandlerOptions<MessageType, MessageMetadataType, HandlerContext>;
  canHandle?: CanHandle<MessageType>;
  stopAfter?: (
    message: RecordedMessage<MessageType, MessageMetadataType>,
  ) => boolean;
  upcast?: (event: MessagePayloadType) => MessageType;
  behaviours?: EventStoreBehaviour[];
  retryOptions: AsyncRetryOptions;
  clock: Clock;
  scheduler: Scheduler;
  collector: ReturnType<typeof processorCollector>;
  processingScope: MessageProcessingScope<HandlerContext>;
  checkpoints: ProcessorCheckpoints<
    MessageType,
    MessageMetadataType,
    HandlerContext
  >;
  lockLease: ProcessorLockLease<HandlerContext>;
  lockOwnerInstanceId: string | undefined;
  isStoppedOrClosing: () => boolean;
  onReactivateForRetry: () => void;
  onDeactivate: () => void;
};

export const processorBatchHandler = <
  MessageType extends Message,
  MessageMetadataType extends AnyReadEventMetadata,
  HandlerContext extends AnyMessageHandlerContext,
  MessagePayloadType extends Message = MessageType,
>(
  options: ProcessorBatchHandlerOptions<
    MessageType,
    MessageMetadataType,
    HandlerContext,
    MessagePayloadType
  >,
) => {
  const {
    processorId,
    type,
    processorIds,
    handler,
    canHandle,
    stopAfter,
    upcast,
    behaviours,
    retryOptions,
    clock,
    scheduler,
    collector,
    processingScope,
    checkpoints,
    lockLease,
    lockOwnerInstanceId,
    isStoppedOrClosing,
    onReactivateForRetry,
    onDeactivate,
  } = options;

  const retries = retriesOf(retryOptions);
  const isCustomBatch = 'eachBatch' in handler && !!handler.eachBatch;
  let currentAttempt: BatchAttempt | undefined;

  const checkpointBefore = () =>
    checkpoints.current !== null
      ? { [EmmettAttributes.processor.checkpoint.before]: checkpoints.current }
      : {};

  const createBatchAttempt = (
    number: number,
    signal?: AbortSignal,
  ): BatchAttempt => {
    let decided: RetryDecision | undefined;

    const decision = (error: unknown): RetryDecision =>
      (decided ??=
        isStoppedOrClosing() || signal?.aborted
          ? 'closed'
          : !(retryOptions.shouldRetryError?.(error) ?? true)
            ? 'not_retryable'
            : number > retries
              ? 'attempts_exhausted'
              : 'retry');

    return {
      number,
      decision,
      willRetry: (error) => decision(error) === 'retry',
    };
  };

  const failureLog = (
    operation: TelemetryName,
    failure: string,
    err: unknown,
    attributes: Record<string, unknown>,
  ): LogEvent => {
    const retryAttempt = currentAttempt?.willRetry(err)
      ? currentAttempt.number
      : undefined;
    const retrying = retryAttempt !== undefined;

    return LogEvent(
      retrying ? `${operation}.retry` : `${operation}.exception`,
      {
        body: `Processor ${retrying ? 'retrying' : 'stopped'}: ${failure}`,
        error: err,
        attributes: retrying
          ? {
              ...attributes,
              [EmmettAttributes.processor.retry.attempt]: retryAttempt,
            }
          : attributes,
      },
      { level: retrying ? 'warn' : 'error' },
    );
  };

  const batchHandlingFailed = (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    err: unknown,
  ): LogEvent => {
    const first = messages[0] ? getCheckpoint(messages[0]) : null;
    const last = messages[messages.length - 1]
      ? getCheckpoint(messages[messages.length - 1]!)
      : null;

    return failureLog(
      EmmettSpans.processor.handle.operation,
      'batch handling failed',
      err,
      {
        ...processorIds,
        [EmmettAttributes.processor.batch.message.count]: messages.length,
        ...(first !== null
          ? { [EmmettAttributes.processor.batch.checkpoint.first]: first }
          : {}),
        ...(last !== null
          ? { [EmmettAttributes.processor.batch.checkpoint.last]: last }
          : {}),
        ...checkpointBefore(),
      },
    );
  };

  const messageHandlingFailed = (
    message: RecordedMessage<MessageType, MessageMetadataType>,
    err: unknown,
  ): LogEvent => {
    const meta = message.metadata as Record<string, unknown>;
    return failureLog(
      EmmettSpans.processor.message.handle.operation,
      'message handling failed',
      err,
      {
        ...processorIds,
        [EmmettAttributes.message.type]: message.type,
        ...(meta.messageId !== undefined
          ? { [EmmettAttributes.message.id]: meta.messageId }
          : {}),
        ...(meta.streamName !== undefined
          ? { [EmmettAttributes.stream.name]: meta.streamName }
          : {}),
        ...(meta.streamPosition !== undefined
          ? {
              [EmmettAttributes.stream.position]: Number(meta.streamPosition),
            }
          : {}),
        ...checkpointBefore(),
      },
    );
  };

  const eachBatch: BatchRecordedMessageHandlerWithContext<
    MessageType,
    MessageMetadataType,
    HandlerContext
  > = isCustomBatch
    ? handler.eachBatch
    : async (messages, context): Promise<BatchMessageHandlerResult> => {
        let result: BatchMessageHandlerResult = undefined;

        for (let i = 0; i < messages.length; i++) {
          const message = messages[i]!;
          const messageResult = await collector
            .startMessageScope(
              {
                processorId,
                type,
                checkpoint: checkpoints.current,
                messageSource: context.messageSource,
              },
              message,
              context.observabilityScope,
              async (messageScope) => {
                if (currentAttempt) {
                  messageScope.setAttributes(
                    {
                      [EmmettAttributes.processor.retry.attempt]:
                        currentAttempt.number,
                    },
                    { target: 'currentSpan' },
                  );
                }
                try {
                  return await handler.eachMessage(
                    message,
                    withScopedMessageStore(
                      { ...context, observabilityScope: messageScope },
                      messageScope,
                    ),
                  );
                } catch (err) {
                  messageScope.log(messageHandlingFailed(message, err));
                  throw err;
                }
              },
            )
            .catch((err): SingleMessageHandlerResult => ({
              type: 'STOP',
              error: err as EmmettError,
              reason: 'Error during message processing',
            }));

          if (messageResult && messageResult.type === 'STOP') {
            result = {
              ...messageResult,
              lastSuccessfulMessage: messageResult.error
                ? messages[i - 1]
                : message,
            };
            break;
          }

          if (stopAfter && stopAfter(message)) {
            result = {
              type: 'STOP',
              reason: 'Stop condition reached',
              lastSuccessfulMessage: message,
            };
            break;
          }

          if (messageResult && messageResult.type === 'SKIP') {
            result = {
              ...messageResult,
              lastSuccessfulMessage: message,
            };
          }
        }

        return result;
      };

  const prepareMessages = (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
  ) => {
    const messagesAboveCheckpoint = checkpoints.filterUnhandled(messages);
    const upcastedMessages = messagesAboveCheckpoint
      .map((message) =>
        upcastRecordedMessage(
          message as unknown as RecordedMessage<
            MessagePayloadType,
            MessageMetadataType
          >,
          upcast ? { upcast } : undefined,
        ),
      )
      .filter((upcasted) => !canHandle || canHandle.includes(upcasted.type));

    const stopMessageIndex =
      isCustomBatch && stopAfter ? upcastedMessages.findIndex(stopAfter) : -1;

    const unhandledMessages =
      stopMessageIndex !== -1
        ? upcastedMessages.slice(0, stopMessageIndex + 1)
        : upcastedMessages;

    return {
      messagesAboveCheckpoint,
      unhandledMessages,
      stopMessageIndex,
    };
  };

  const attemptBatch = async (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    partialContext: PartialHandlerContext<HandlerContext>,
    scope: ObservabilityScope,
  ): Promise<BatchMessageHandlerResult> => {
    let failedBatch:
      RecordedMessage<MessageType, MessageMetadataType>[] | undefined;
    let checkpointStopReason: 'TAKEN_OVER' | 'MISMATCH' | null = null;

    try {
      const result = await processingScope(
        async (context) => {
          const {
            messagesAboveCheckpoint,
            unhandledMessages,
            stopMessageIndex,
          } = prepareMessages(messages);

          let batchResult: BatchMessageHandlerResult;
          try {
            batchResult = await eachBatch(unhandledMessages, {
              ...withSessionStoreBehaviours(context, behaviours),
              ...(partialContext.messageSource
                ? { messageSource: partialContext.messageSource }
                : {}),
              ...(partialContext.signal
                ? { signal: partialContext.signal }
                : {}),
              observabilityScope: scope,
            });
          } catch (err) {
            if (isCustomBatch) failedBatch = unhandledMessages;
            throw err;
          }

          const messageProcessingResult: BatchMessageHandlerResult =
            batchResult?.type === 'STOP'
              ? batchResult
              : stopMessageIndex !== -1
                ? {
                    type: 'STOP',
                    reason: 'Stop condition reached',
                    lastSuccessfulMessage: unhandledMessages[stopMessageIndex],
                  }
                : batchResult;

          const isStop = messageProcessingResult?.type === 'STOP';
          const checkpointMessage = (
            isStop
              ? messageProcessingResult.lastSuccessfulMessage
              : messagesAboveCheckpoint[messagesAboveCheckpoint.length - 1]
          ) as RecordedMessage<MessageType, MessageMetadataType> | undefined;

          const storeOutcome = await checkpoints.recordAndStore(
            checkpointMessage,
            context,
            lockOwnerInstanceId,
            scope,
          );

          if (storeOutcome.status === 'stored' && lockLease.isAcquired) {
            lockLease.scheduleRenewal();
          }

          if (storeOutcome.status === 'stopped') {
            checkpointStopReason = storeOutcome.reason;
            onDeactivate();
            if (storeOutcome.reason === 'TAKEN_OVER') {
              lockLease.markLost();
            } else {
              lockLease.clearRenewal();
            }
            scope.setAttributes({
              [EmmettAttributes.processor.result]: 'stop',
            });
            return {
              type: 'STOP' as const,
              reason: storeOutcome.reason,
              error: new EmmettError(
                storeOutcome.reason === 'TAKEN_OVER'
                  ? `Processor '${processorId}' lock was taken over by another instance`
                  : `Processor '${processorId}' checkpoint did not match stored checkpoint`,
              ),
            };
          }

          scope.setAttributes({
            [EmmettAttributes.processor.result]:
              messageProcessingResult?.type.toLowerCase() ?? 'ack',
          });

          if (isStop) {
            onDeactivate();
            lockLease.clearRenewal();
            return messageProcessingResult;
          }

          return undefined;
        },
        { ...partialContext, observabilityScope: scope },
      );

      if (checkpointStopReason !== null) {
        checkpoints.invalidateStored();
        if (checkpointStopReason === 'TAKEN_OVER') {
          await lockLease.notifyTakenOver(scope);
        }
        return { type: 'STOP', reason: checkpointStopReason };
      }

      if (MessageProcessor.result.isError(result)) {
        checkpoints.invalidate();
      }

      checkpoints.notifyWaiters();
      return result;
    } catch (err) {
      scope.log(
        failedBatch
          ? batchHandlingFailed(failedBatch, err)
          : failureLog(
              EmmettSpans.processor.handle.operation,
              'processing failed',
              err,
              {
                ...processorIds,
                ...checkpointBefore(),
              },
            ),
      );
      throw err;
    }
  };

  const attemptBatchWithRetries = async (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    partialContext: PartialHandlerContext<HandlerContext>,
    scope: ObservabilityScope,
  ): Promise<BatchMessageHandlerResult> => {
    let attemptNumber = 0;
    let lastAttempt: Promise<BatchMessageHandlerResult> =
      Promise.resolve(undefined);

    await asyncRetry(
      async () => {
        if (isStoppedOrClosing()) return;

        onReactivateForRetry();
        currentAttempt = createBatchAttempt(
          ++attemptNumber,
          partialContext.signal,
        );
        lastAttempt = attemptBatch(messages, partialContext, scope);

        const result = await lastAttempt.catch(stoppedBy);
        if (!MessageProcessor.result.isError(result)) return;

        const decision = currentAttempt.decision(result.error);

        if (decision === 'retry') {
          await checkpoints.reload(partialContext, scope);
        } else {
          scope.setAttributes(
            {
              [EmmettAttributes.processor.retry.attempt]: currentAttempt.number,
              [EmmettAttributes.processor.retry.decision]: decision,
            },
            { target: 'currentSpan' },
          );
        }
        throw result.error;
      },
      {
        ...retryOptions,
        retries,
        shouldRetryError: (error) => currentAttempt?.willRetry(error) ?? false,
      },
      { clock, scheduler, signal: partialContext.signal },
    )
      .catch(() => undefined)
      .finally(() => {
        currentAttempt = undefined;
      });

    return lastAttempt;
  };

  return {
    handle: (
      messages: RecordedMessage<MessageType, MessageMetadataType>[],
      partialContext: PartialHandlerContext<HandlerContext>,
    ): Promise<BatchMessageHandlerResult> =>
      collector
        .startScope(
          {
            processorId,
            type,
            checkpoint: checkpoints.current,
            messageSource: partialContext.messageSource,
          },
          messages,
          (scope) =>
            retries > 0
              ? attemptBatchWithRetries(messages, partialContext, scope)
              : attemptBatch(messages, partialContext, scope),
        )
        .catch((err): BatchMessageHandlerResult => {
          onDeactivate();
          lockLease.clearRenewal();
          return stoppedBy(err);
        }),
  };
};
