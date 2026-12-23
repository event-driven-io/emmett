import {
  defaultObservabilityContextGenerator,
  isNoopTracer,
  LogEvent,
  MessagingAttributes,
  noopLogger,
  noopMeter,
  noopScope,
  noopTracer,
  ObservabilityScope,
  rootContext,
  type AttributeTarget,
  type Logger,
  type Meter,
  type ObservabilityContextGenerator,
  type SpanDefinitionWithoutTarget,
  type TelemetryName,
  type TracePropagation,
  type Tracer,
} from '@event-driven-io/almanac';
import type { MessageSource } from '../../consumers/messageSources/messageSource';
import {
  EmmettAttributes,
  EmmettMetrics,
  EmmettSpans,
  MessagingSystemName,
} from '../../observability/attributes';
import { mergeWithDefaultObservability } from '../../observability/defaultObservability';
import {
  failureAttributes,
  returnedFailure,
} from '../../observability/failures';
import {
  messageSpanAttributes,
  messageSpanObservability,
  type ResolvedMessageSpanObservability,
} from '../../observability/messagePayloads';
import { messageSourceAttributes } from '../../observability/messageSourceAttributes';
import { traceContextOf } from '../../observability/messageTraceContext';
import type { EmmettObservabilityConfig } from '../../observability/options';
import type { AsyncRetryStopReason } from '../../resiliency';
import type {
  AnyRecordedMessageMetadata,
  BatchMessageHandlerResult,
  DefaultRecord,
  Message,
  QueueBatchMessageHandlerResult,
  RecordedMessage,
} from '../../typing';
import {
  getCheckpoint,
  type Checkpointer,
  type ProcessorCheckpoint,
} from '../checkpoints';
import type { CurrentMessageProcessorPosition } from '../types';

export type ProcessorObservabilityConfig = Pick<
  EmmettObservabilityConfig,
  | 'tracer'
  | 'meter'
  | 'logger'
  | 'propagation'
  | 'contextGenerator'
  | 'attributeTarget'
  | 'includeMessagePayloads'
  | 'messageAttributes'
>;

export type ResolvedProcessorObservability =
  ResolvedMessageSpanObservability & {
    tracer: Tracer;
    meter: Meter;
    logger: Logger;
    propagation: TracePropagation;
    contextGenerator: ObservabilityContextGenerator;
    attributeTarget: AttributeTarget;
  };

/**
 * Resolves processor observability by merging global defaults, parent observability, and processor options.
 *
 * @param options Processor options containing optional observability overrides.
 * @param parent Optional parent observability configuration, such as from a consumer or event store.
 * @returns Fully resolved observability configuration with noop fallbacks.
 */
export const processorObservability = (
  options: { observability?: ProcessorObservabilityConfig } | undefined,
  parent?: EmmettObservabilityConfig,
): ResolvedProcessorObservability => {
  const observability = mergeWithDefaultObservability(
    parent,
    options?.observability,
  );

  return {
    tracer: observability?.tracer ?? noopTracer(),
    meter: observability?.meter ?? noopMeter(),
    logger: observability?.logger ?? noopLogger,
    propagation: observability?.propagation ?? 'links',
    contextGenerator:
      observability?.contextGenerator ?? defaultObservabilityContextGenerator,
    attributeTarget: observability?.attributeTarget ?? 'both',
    ...messageSpanObservability(observability),
  };
};

/**
 * Stable identity attributes for a processor instance.
 */
export type ProcessorIdentity = {
  processorId: string;
  instanceId: string;
  type: string;
};

/**
 * Per-batch context passed to `processorCollector.handleBatch`.
 */
export type ProcessorBatchContext = {
  checkpoint: ProcessorCheckpoint | null;
  messageSource?: Pick<MessageSource, 'name' | 'partition'> | undefined;
};

/**
 * Processor hook name traced under a parent observability scope.
 */
export type ProcessorHookName = keyof typeof EmmettSpans.processor.hooks;

/**
 * Step that threw during batch handling, passed to `ProcessorBatchScope.logFailure`.
 */
export type ProcessorFailure<
  MessageType extends Message = Message,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
> =
  | {
      kind: 'message';
      message: RecordedMessage<MessageType, MessageMetadataType>;
      scope: ObservabilityScope;
      checkpoint: ProcessorCheckpoint | null;
    }
  | {
      kind: 'batch';
      messages: RecordedMessage<MessageType, MessageMetadataType>[];
      checkpoint: ProcessorCheckpoint | null;
    }
  | {
      kind: 'checkpoint';
      checkpoint: ProcessorCheckpoint | null;
    };

/**
 * Why batch retry stopped on a processor.
 */
export type ProcessorRetryStopReason = AsyncRetryStopReason | 'closed';

/**
 * Typed observability scope for a processor lock acquisition operation.
 */
export type ProcessorLockAcquireScope = {
  scope: ObservabilityScope;
  logRetry: (error: unknown, attempt: number) => void;
};

/**
 * Typed observability scope for a processor lock renewal operation.
 */
export type ProcessorLockRenewScope = {
  scope: ObservabilityScope;
  logRetry: (error: unknown, attempt: number) => void;
};

/**
 * Typed observability scope for handling a single batch of messages.
 */
export type ProcessorBatchScope = {
  scope: ObservabilityScope;
  handleMessage: <
    MessageType extends Message = Message,
    MessageMetadataType extends AnyRecordedMessageMetadata =
      AnyRecordedMessageMetadata,
    T = void,
  >(
    message: RecordedMessage<MessageType, MessageMetadataType>,
    fn: (scope: ObservabilityScope) => Promise<T>,
    options?: { retryAttempt?: number | undefined },
  ) => Promise<T>;
  logFailure: <
    MessageType extends Message = Message,
    MessageMetadataType extends AnyRecordedMessageMetadata =
      AnyRecordedMessageMetadata,
  >(
    failure: ProcessorFailure<MessageType, MessageMetadataType>,
    error: unknown,
    retryAttempt?: number,
  ) => void;
  recordRetryStop: (info: {
    attempt: number;
    reason: ProcessorRetryStopReason;
  }) => void;
};

const logOperationFailure = (
  scope: ObservabilityScope,
  operation: TelemetryName,
  body: string,
  error: unknown,
  attributes: Record<string, unknown>,
  retryAttempt?: number,
): void => {
  const retrying = retryAttempt !== undefined;

  scope.log(
    LogEvent(
      retrying ? `${operation}.retry` : `${operation}.exception`,
      {
        body,
        ...(error !== undefined ? { error } : {}),
        attributes: retrying
          ? {
              ...attributes,
              [EmmettAttributes.processor.retry.attempt]: retryAttempt,
            }
          : attributes,
      },
      { level: retrying ? 'warn' : 'error' },
    ),
  );
};

const batchFailureAttributes = <
  MessageType extends Message,
  MessageMetadataType extends AnyRecordedMessageMetadata,
>(
  processorIds: Record<string, string>,
  checkpoint: ProcessorCheckpoint | null,
  messages: RecordedMessage<MessageType, MessageMetadataType>[],
): Record<string, unknown> => {
  const first = messages[0] ? getCheckpoint(messages[0]) : null;
  const last = messages[messages.length - 1]
    ? getCheckpoint(messages[messages.length - 1]!)
    : null;

  return {
    ...processorIds,
    [EmmettAttributes.processor.batch.message.count]: messages.length,
    ...(first !== null
      ? { [EmmettAttributes.processor.batch.checkpoint.first]: first }
      : {}),
    ...(last !== null
      ? { [EmmettAttributes.processor.batch.checkpoint.last]: last }
      : {}),
    ...(checkpoint !== null
      ? { [EmmettAttributes.processor.checkpoint.before]: checkpoint }
      : {}),
  };
};

const messageFailureAttributes = <
  MessageType extends Message,
  MessageMetadataType extends AnyRecordedMessageMetadata,
>(
  processorIds: Record<string, string>,
  checkpoint: ProcessorCheckpoint | null,
  message: RecordedMessage<MessageType, MessageMetadataType>,
): Record<string, unknown> => {
  const meta = message.metadata as Record<string, unknown>;
  return {
    ...processorIds,
    [EmmettAttributes.message.type]: message.type,
    ...(meta.messageId !== undefined
      ? { [EmmettAttributes.message.id]: meta.messageId }
      : {}),
    ...(meta.streamName !== undefined
      ? { [EmmettAttributes.stream.name]: meta.streamName }
      : {}),
    ...(meta.streamPosition !== undefined
      ? { [EmmettAttributes.stream.position]: Number(meta.streamPosition) }
      : {}),
    ...(checkpoint !== null
      ? { [EmmettAttributes.processor.checkpoint.before]: checkpoint }
      : {}),
  };
};

const sourceLinksOf = <
  MessageType extends Message,
  MessageMetadataType extends AnyRecordedMessageMetadata,
>(
  tracer: Tracer,
  messages: RecordedMessage<MessageType, MessageMetadataType>[],
): { traceId: string; spanId: string }[] => {
  if (isNoopTracer(tracer)) return [];
  const seen = new Set<string>();
  const links: { traceId: string; spanId: string }[] = [];
  for (const message of messages) {
    const link = traceContextOf(message);
    if (!link) continue;
    const key = `${link.traceId}:${link.spanId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push(link);
  }
  return links;
};

const markReturnedFailure = (scope: ObservabilityScope, result: unknown) => {
  const failure = returnedFailure(result);
  if (failure)
    scope.setStatus(
      { code: 'error', error: failure.error },
      { target: 'currentSpan' },
    );
  return failure;
};

/**
 * Wraps a checkpointer so reads open a checkpoint read span and stores annotate the active scope with the stored checkpoint.
 *
 * @param inner Checkpointer to decorate with telemetry.
 * @returns Decorated checkpointer preserving the inner checkpointer's behavior.
 */
export const tracedCheckpointer = <
  MessageType extends Message,
  MessageMetadataType extends AnyRecordedMessageMetadata,
  HandlerContext extends DefaultRecord,
>(
  inner: Checkpointer<MessageType, MessageMetadataType, HandlerContext>,
): Checkpointer<MessageType, MessageMetadataType, HandlerContext> => ({
  ...inner,
  read: (options, context) => {
    const scope = (context as { observabilityScope?: ObservabilityScope })
      .observabilityScope;
    if (!scope) return inner.read(options, context);

    return scope.scope(
      EmmettSpans.processor.checkpoint.read,
      async (readScope) => {
        const result = await inner.read(options, {
          ...context,
          observabilityScope: readScope,
        });
        if (result.lastCheckpoint !== null) {
          readScope.setAttributes(
            {
              [EmmettAttributes.processor.checkpoint.last]:
                result.lastCheckpoint,
            },
            { target: 'currentSpan' },
          );
        }
        return result;
      },
    );
  },
  store: async (options, context) => {
    const result = await inner.store(options, context);
    const scope = (context as { observabilityScope?: ObservabilityScope })
      .observabilityScope;
    if (scope && result.success && result.newCheckpoint !== null) {
      scope.setAttributes({
        [EmmettAttributes.processor.checkpoint.after]: result.newCheckpoint,
      });
    }
    return result;
  },
});

/**
 * Creates a telemetry collector bound to one processor instance.
 *
 * @param observability Resolved observability dependencies for the processor.
 * @param identity Processor id, instance id, and processor type.
 * @returns Collector methods for processor lifecycle, locks, hooks, and batch handling.
 */
export const processorCollector = (
  observability: ResolvedProcessorObservability,
  identity: ProcessorIdentity,
) => {
  const A = EmmettAttributes;
  const M = MessagingAttributes;
  const { startScope } = ObservabilityScope(
    { ...observability, attributePrefix: 'emmett' },
    {
      defaultAttributes: {
        [A.processor.id]: identity.processorId,
        [A.processor.type]: identity.type,
      },
    },
  );
  const processingDuration = observability.meter.duration(
    EmmettMetrics.processor.handle.duration,
  );

  const processorIds = {
    [A.processor.id]: identity.processorId,
    [A.processor.instanceId]: identity.instanceId,
    [A.processor.type]: identity.type,
  };

  const consumerAttributes = (
    messageSource: Pick<MessageSource, 'name' | 'partition'> | undefined,
  ) => ({
    [M.system.name]: MessagingSystemName,
    [M.operation.name]: 'handle',
    [M.operation.type]: 'process',
    [M.consumer.group.name]: identity.processorId,
    ...messageSourceAttributes(messageSource),
  });

  const lifecycleScope = <T>(
    span: SpanDefinitionWithoutTarget,
    fn: (scope: ObservabilityScope) => Promise<T>,
    callerScope?: ObservabilityScope,
  ): Promise<T> =>
    startScope(span, fn, {
      scope: callerScope && callerScope !== noopScope ? callerScope : undefined,
      attributes: { [A.processor.instanceId]: identity.instanceId },
    });

  const handleMessage = <
    MessageType extends Message = Message,
    MessageMetadataType extends AnyRecordedMessageMetadata =
      AnyRecordedMessageMetadata,
    T = void,
  >(
    batchScope: ObservabilityScope,
    messageSource: Pick<MessageSource, 'name' | 'partition'> | undefined,
    message: RecordedMessage<MessageType, MessageMetadataType>,
    runMessage: (scope: ObservabilityScope) => Promise<T>,
    options?: { retryAttempt?: number | undefined },
  ): Promise<T> => {
    const meta = message.metadata as Record<string, unknown>;
    const tracingEnabled = !isNoopTracer(observability.tracer);
    const batch = tracingEnabled
      ? {
          traceId: batchScope.context.traceId,
          spanId: batchScope.context.spanId,
        }
      : undefined;
    const span = EmmettSpans.processor.message.handle;
    const { attributes, logFailure } = messageSpanAttributes(
      observability,
      message,
    );

    return startScope(
      span,
      async (messageScope) => {
        logFailure(messageScope, span);
        if (tracingEnabled) {
          messageScope.setAttributes(
            { [M.message.conversationId]: messageScope.context.correlationId },
            { target: 'currentSpan' },
          );
        }
        const result = await runMessage(messageScope);
        markReturnedFailure(messageScope, result);
        return result;
      },
      {
        parent: traceContextOf(message) ?? rootContext,
        links: batch ? [batch] : undefined,
        target: message.type,
        attributes: {
          ...attributes,
          [A.message.type]: message.type,
          ...(options?.retryAttempt !== undefined
            ? { [A.processor.retry.attempt]: options.retryAttempt }
            : {}),
          ...(meta?.messageId !== undefined
            ? {
                [A.message.id]: meta.messageId as string,
                [M.message.id]: meta.messageId as string,
              }
            : {}),
          ...(meta?.streamName !== undefined
            ? { [A.stream.name]: meta.streamName as string }
            : {}),
          ...(meta?.streamPosition !== undefined
            ? { [A.stream.position]: Number(meta.streamPosition) }
            : {}),
          ...consumerAttributes(messageSource),
        },
        context: {
          correlationId: meta?.correlationId as string | undefined,
          causationId: meta?.messageId as string | undefined,
        },
      },
    );
  };

  const logBatchFailure = <
    MessageType extends Message = Message,
    MessageMetadataType extends AnyRecordedMessageMetadata =
      AnyRecordedMessageMetadata,
  >(
    batchScope: ObservabilityScope,
    failure: ProcessorFailure<MessageType, MessageMetadataType>,
    error: unknown,
    retryAttempt?: number,
  ): void => {
    const verb = retryAttempt !== undefined ? 'retrying' : 'stopped';

    if (failure.kind === 'message') {
      logOperationFailure(
        failure.scope,
        EmmettSpans.processor.message.handle.operation,
        `Processor ${verb}: message handling failed`,
        error,
        messageFailureAttributes(
          processorIds,
          failure.checkpoint,
          failure.message,
        ),
        retryAttempt,
      );
      return;
    }

    if (failure.kind === 'batch') {
      logOperationFailure(
        batchScope,
        EmmettSpans.processor.handle.operation,
        `Processor ${verb}: batch handling failed`,
        error,
        batchFailureAttributes(
          processorIds,
          failure.checkpoint,
          failure.messages,
        ),
        retryAttempt,
      );
      return;
    }

    logOperationFailure(
      batchScope,
      EmmettSpans.processor.handle.operation,
      `Processor ${verb}: checkpoint storing failed`,
      error,
      {
        ...processorIds,
        ...(failure.checkpoint !== null
          ? { [A.processor.checkpoint.before]: failure.checkpoint }
          : {}),
      },
      retryAttempt,
    );
  };

  return {
    lifecycle: {
      start: (
        fn: (
          scope: ObservabilityScope,
        ) => Promise<CurrentMessageProcessorPosition | undefined>,
        callerScope?: ObservabilityScope,
        signal?: AbortSignal,
      ): Promise<CurrentMessageProcessorPosition | undefined> =>
        lifecycleScope(
          EmmettSpans.processor.start,
          async (startScope) => {
            const markCancelled = (): undefined => {
              startScope.setAttributes(
                { [A.processor.start.result]: 'cancelled' },
                { target: 'currentSpan' },
              );
              return undefined;
            };

            let position: CurrentMessageProcessorPosition | undefined;
            try {
              position = await fn(startScope);
            } catch (error) {
              if (signal?.aborted && error === signal.reason) {
                return markCancelled();
              }
              throw error;
            }

            if (position === undefined) return markCancelled();

            const startFrom =
              typeof position === 'string' ? position : 'checkpoint';
            const lastCheckpoint =
              typeof position === 'string' ? null : position.lastCheckpoint;
            const startPositionAttributes = {
              [A.processor.start.from]: startFrom,
              ...(lastCheckpoint !== null
                ? { [A.processor.checkpoint.last]: lastCheckpoint }
                : {}),
            };
            startScope.setAttributes(
              {
                ...startPositionAttributes,
                [A.processor.start.result]: 'started',
              },
              { target: 'currentSpan' },
            );
            startScope.log(
              LogEvent.info(
                `${EmmettSpans.processor.start.operation}.completed`,
                {
                  body: 'Processor started',
                  attributes: {
                    ...processorIds,
                    ...startPositionAttributes,
                  },
                },
              ),
            );
            return position;
          },
          callerScope,
        ),

      stop: <T>(
        fn: (scope: ObservabilityScope) => Promise<T>,
        callerScope?: ObservabilityScope,
      ): Promise<T> =>
        lifecycleScope(EmmettSpans.processor.stop, fn, callerScope),

      close: (
        fn: (scope: ObservabilityScope) => Promise<void>,
        callerScope?: ObservabilityScope,
      ): Promise<void> =>
        lifecycleScope(
          EmmettSpans.processor.close,
          async (closeScope) => {
            try {
              await fn(closeScope);
            } catch (error) {
              logOperationFailure(
                closeScope,
                EmmettSpans.processor.close.operation,
                `Processor '${identity.processorId}' failed in onClose hook`,
                error,
                { ...processorIds },
              );
              throw error;
            }

            closeScope.log(
              LogEvent.info(
                `${EmmettSpans.processor.close.operation}.completed`,
                {
                  body: 'Processor stopped',
                  attributes: { ...processorIds },
                },
              ),
            );
          },
          callerScope,
        ),
    },

    lock: {
      acquire: <T>(
        parentScope: ObservabilityScope,
        fn: (scope: ProcessorLockAcquireScope) => Promise<T>,
      ): Promise<T> =>
        parentScope.scope(
          EmmettSpans.processor.lock.acquire,
          async (acquireScope) => {
            const result = await fn({
              scope: acquireScope,
              logRetry: (error, attempt) =>
                logOperationFailure(
                  acquireScope,
                  EmmettSpans.processor.lock.acquire.operation,
                  error !== undefined
                    ? 'Processor lock acquisition failed, retrying'
                    : 'Processor lock is held, retrying',
                  error,
                  { ...processorIds },
                  attempt,
                ),
            });
            if (
              typeof result === 'object' &&
              result !== null &&
              'type' in result &&
              result.type === 'FAILED' &&
              'error' in result &&
              result.error instanceof Error
            ) {
              acquireScope.setStatus(
                { code: 'error', error: result.error },
                { target: 'currentSpan' },
              );
            }
            return result;
          },
        ),

      release: (
        parentScope: ObservabilityScope,
        fn: (scope: ObservabilityScope) => Promise<void>,
      ): Promise<void> =>
        parentScope.scope(
          EmmettSpans.processor.lock.release,
          async (lockScope) => {
            try {
              await fn(lockScope);
            } catch (error) {
              logOperationFailure(
                lockScope,
                EmmettSpans.processor.lock.release.operation,
                `Processor '${identity.processorId}' failed to release its lock; the lock stays held until it expires`,
                error,
                { ...processorIds },
              );
              throw error;
            }
          },
        ),

      renew: <T>(
        fn: (scope: ProcessorLockRenewScope) => Promise<T>,
      ): Promise<T> =>
        lifecycleScope(EmmettSpans.processor.lock.renew, async (renewScope) => {
          try {
            return await fn({
              scope: renewScope,
              logRetry: (error, attempt) =>
                logOperationFailure(
                  renewScope,
                  EmmettSpans.processor.lock.renew.operation,
                  'Processor lock renewal failed, retrying',
                  error,
                  { ...processorIds },
                  attempt,
                ),
            });
          } catch (error) {
            logOperationFailure(
              renewScope,
              EmmettSpans.processor.lock.renew.operation,
              'Processor lock renewal failed',
              error,
              { ...processorIds },
            );
            throw error;
          }
        }),
    },

    hook: <T>(
      parentScope: ObservabilityScope,
      name: ProcessorHookName,
      fn: (scope: ObservabilityScope) => Promise<T>,
    ): Promise<T> => parentScope.scope(EmmettSpans.processor.hooks[name], fn),

    logHookFailure: (
      scope: ObservabilityScope,
      name: ProcessorHookName,
      error: unknown,
    ): void =>
      logOperationFailure(
        scope,
        EmmettSpans.processor.hooks[name].operation,
        `Processor '${identity.processorId}' failed in ${name} hook`,
        error,
        { ...processorIds },
      ),

    handleBatch: <
      MessageType extends Message = Message,
      MessageMetadataType extends AnyRecordedMessageMetadata =
        AnyRecordedMessageMetadata,
      T extends BatchMessageHandlerResult | QueueBatchMessageHandlerResult =
        BatchMessageHandlerResult,
    >(
      context: ProcessorBatchContext,
      messages: RecordedMessage<MessageType, MessageMetadataType>[],
      fn: (scope: ProcessorBatchScope) => Promise<T>,
    ): Promise<T> => {
      const timer = processingDuration.startTimer();
      return startScope(
        EmmettSpans.processor.handle,
        async (scope) => {
          const batchScope: ProcessorBatchScope = {
            scope,
            handleMessage: (message, runMessage, options) =>
              handleMessage(
                scope,
                context.messageSource,
                message,
                runMessage,
                options,
              ),
            logFailure: (failure, error, retryAttempt) =>
              logBatchFailure(scope, failure, error, retryAttempt),
            recordRetryStop: ({ attempt, reason }) => {
              scope.setAttributes(
                {
                  [A.processor.retry.attempt]: attempt,
                  [A.processor.retry.decision]:
                    reason === 'aborted' ? 'closed' : reason,
                },
                { target: 'currentSpan' },
              );
            },
          };

          let failure: { error: unknown } | undefined;
          try {
            const result = await fn(batchScope);
            scope.setAttributes({
              [A.processor.result]: result?.type.toLowerCase() ?? 'ack',
            });
            failure = markReturnedFailure(scope, result);
            return result;
          } catch (error) {
            failure = { error };
            throw error;
          } finally {
            timer.stop({
              [A.processor.id]: identity.processorId,
              [A.processor.type]: identity.type,
              ...failureAttributes(failure),
            });
          }
        },
        {
          parent: rootContext,
          links: sourceLinksOf(observability.tracer, messages),
          target: identity.processorId,
          attributes: {
            [A.processor.batch.message.count]: messages.length,
            [A.processor.batch.message.types]: [
              ...new Set(messages.map((m) => m.type)),
            ],
            ...(context.checkpoint !== null
              ? { [A.processor.checkpoint.before]: context.checkpoint }
              : {}),
            ...consumerAttributes(context.messageSource),
            [M.batch.messageCount]: messages.length,
          },
        },
      );
    },
  };
};
