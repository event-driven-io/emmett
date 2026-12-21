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
import type {
  AnyReadEventMetadata,
  BatchMessageHandlerResult,
  DefaultRecord,
  Message,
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
 * Per-batch context passed to `processorCollector.traceBatch`.
 */
export type ProcessorBatchContext = {
  checkpoint: ProcessorCheckpoint | null;
  messageSource?: Pick<MessageSource, 'name' | 'partition'> | undefined;
};

/**
 * Typed observability scope for a processor start operation.
 */
export type ProcessorStartScope = {
  scope: ObservabilityScope;
  onStartHook: <T>(
    parentScope: ObservabilityScope,
    fn: (scope: ObservabilityScope) => Promise<T>,
  ) => Promise<T>;
  logStarted: (position: CurrentMessageProcessorPosition) => void;
};

/**
 * Typed observability scope for handling a single batch of messages.
 */
export type ProcessorBatchScope = {
  scope: ObservabilityScope;
  traceMessage: <
    MessageType extends Message = Message,
    MessageMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
    T = void,
  >(
    message: RecordedMessage<MessageType, MessageMetadataType>,
    fn: (scope: ObservabilityScope) => Promise<T>,
    options?: { retryAttempt?: number | undefined },
  ) => Promise<T>;
  logMessageFailure: <
    MessageType extends Message = Message,
    MessageMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
  >(
    messageScope: ObservabilityScope,
    message: RecordedMessage<MessageType, MessageMetadataType>,
    checkpoint: ProcessorCheckpoint | null,
    error: unknown,
    retryAttempt?: number,
  ) => void;
  logBatchFailure: <
    MessageType extends Message = Message,
    MessageMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
  >(
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
    checkpoint: ProcessorCheckpoint | null,
    error: unknown,
    retryAttempt?: number,
  ) => void;
  logCheckpointFailure: (
    checkpoint: ProcessorCheckpoint | null,
    error: unknown,
    retryAttempt?: number,
  ) => void;
  setRetryStop: (attempt: number, decision: string) => void;
};

const processorFailureLog = (
  operation: TelemetryName,
  failure: string,
  err: unknown,
  attributes: Record<string, unknown>,
  retryAttempt?: number,
): LogEvent => {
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

const batchFailureAttributes = <
  MessageType extends Message,
  MessageMetadataType extends AnyReadEventMetadata,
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
  MessageMetadataType extends AnyReadEventMetadata,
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
 * Creates a telemetry collector bound to one processor instance.
 *
 * @param observability Resolved observability dependencies for the processor.
 * @param identity Processor id, instance id, and processor type.
 * @returns Collector methods for processor lifecycle, checkpointing, and batch handling.
 */
export const processorCollector = (
  observability: ResolvedProcessorObservability,
  identity: ProcessorIdentity,
) => {
  const { startScope } = ObservabilityScope({
    ...observability,
    attributePrefix: 'emmett',
  });
  const A = EmmettAttributes;
  const M = MessagingAttributes;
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
    callerScope && callerScope !== noopScope
      ? callerScope.scope(span, fn, {
          attributes: processorIds,
          attributePrefix: 'emmett',
        })
      : startScope(span, fn, { attributes: processorIds });

  return {
    lifecycleScope,

    traceStart: <T>(
      callerScope: ObservabilityScope | undefined,
      fn: (scope: ProcessorStartScope) => Promise<T>,
    ): Promise<T> =>
      lifecycleScope(
        EmmettSpans.processor.start,
        (startScope) =>
          fn({
            scope: startScope,
            onStartHook: (parentScope, runHook) =>
              parentScope.scope(EmmettSpans.processor.hooks.onStart, runHook),
            logStarted: (position) => {
              const startFrom =
                typeof position === 'string' ? position : 'checkpoint';
              const lastCheckpoint =
                typeof position === 'string' ? null : position.lastCheckpoint;
              const startedAttributes = {
                ...processorIds,
                [A.processor.start.from]: startFrom,
                ...(lastCheckpoint !== null
                  ? { [A.processor.checkpoint.last]: lastCheckpoint }
                  : {}),
              };
              startScope.setAttributes(
                {
                  ...startedAttributes,
                  [A.processor.start.result]: 'started',
                },
                { target: 'currentSpan' },
              );
              startScope.log(
                LogEvent.info(
                  `${EmmettSpans.processor.start.operation}.completed`,
                  {
                    body: 'Processor started',
                    attributes: { ...startedAttributes },
                  },
                ),
              );
            },
          }),
        callerScope,
      ),

    traceStop: <T>(
      callerScope: ObservabilityScope | undefined,
      fn: (scope: ObservabilityScope) => Promise<T>,
    ): Promise<T> =>
      lifecycleScope(EmmettSpans.processor.stop, fn, callerScope),

    traceClose: (
      callerScope: ObservabilityScope | undefined,
      fn: (scope: ObservabilityScope) => Promise<void>,
    ): Promise<void> =>
      lifecycleScope(
        EmmettSpans.processor.close,
        async (closeScope) => {
          try {
            await fn(closeScope);
          } catch (error) {
            closeScope.log(
              LogEvent.error(
                `${EmmettSpans.processor.close.operation}.exception`,
                {
                  body: `Processor '${identity.processorId}' failed in onClose hook`,
                  error,
                  attributes: { ...processorIds },
                },
              ),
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

    wrapCheckpointer: <
      MessageType extends Message,
      MessageMetadataType extends AnyReadEventMetadata,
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
                { [A.processor.checkpoint.last]: result.lastCheckpoint },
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
            [A.processor.checkpoint.after]: result.newCheckpoint,
          });
        }
        return result;
      },
    }),

    traceBatch: <
      MessageType extends Message = Message,
      MessageMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
      T extends BatchMessageHandlerResult = BatchMessageHandlerResult,
    >(
      context: ProcessorBatchContext,
      messages: RecordedMessage<MessageType, MessageMetadataType>[],
      fn: (scope: ProcessorBatchScope) => Promise<T>,
    ): Promise<T> => {
      const sourceLinks = (() => {
        if (isNoopTracer(observability.tracer)) return [];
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
      })();

      const timer = processingDuration.startTimer();
      return startScope(
        EmmettSpans.processor.handle,
        async (scope) => {
          scope.setAttributes({
            [A.processor.batch.message.types]: [
              ...new Set(messages.map((m) => m.type)),
            ],
            ...(context.checkpoint
              ? { [A.processor.checkpoint.before]: context.checkpoint }
              : {}),
          });

          const batchScope: ProcessorBatchScope = {
            scope,
            traceMessage: (message, runMessage, options) => {
              const meta = message.metadata as Record<string, unknown>;
              const tracingEnabled = !isNoopTracer(observability.tracer);
              const batch = tracingEnabled
                ? {
                    traceId: scope.context.traceId,
                    spanId: scope.context.spanId,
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
                      {
                        [M.message.conversationId]:
                          messageScope.context.correlationId,
                      },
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
                    [A.processor.id]: identity.processorId,
                    [A.processor.type]: identity.type,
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
                      ? {
                          [A.stream.position]: Number(meta.streamPosition),
                        }
                      : {}),
                    ...consumerAttributes(context.messageSource),
                  },
                  context: {
                    correlationId: meta?.correlationId as string | undefined,
                    causationId: meta?.messageId as string | undefined,
                  },
                },
              );
            },
            logMessageFailure: (
              messageScope,
              message,
              checkpoint,
              error,
              retryAttempt,
            ) => {
              messageScope.log(
                processorFailureLog(
                  EmmettSpans.processor.message.handle.operation,
                  'message handling failed',
                  error,
                  messageFailureAttributes(processorIds, checkpoint, message),
                  retryAttempt,
                ),
              );
            },
            logBatchFailure: (
              failedMessages,
              checkpoint,
              error,
              retryAttempt,
            ) => {
              scope.log(
                processorFailureLog(
                  EmmettSpans.processor.handle.operation,
                  'batch handling failed',
                  error,
                  batchFailureAttributes(
                    processorIds,
                    checkpoint,
                    failedMessages,
                  ),
                  retryAttempt,
                ),
              );
            },
            logCheckpointFailure: (checkpoint, error, retryAttempt) => {
              scope.log(
                processorFailureLog(
                  EmmettSpans.processor.handle.operation,
                  'checkpoint storing failed',
                  error,
                  {
                    ...processorIds,
                    ...(checkpoint !== null
                      ? { [A.processor.checkpoint.before]: checkpoint }
                      : {}),
                  },
                  retryAttempt,
                ),
              );
            },
            setRetryStop: (attempt, decision) => {
              scope.setAttributes(
                {
                  [A.processor.retry.attempt]: attempt,
                  [A.processor.retry.decision]: decision,
                },
                { target: 'currentSpan' },
              );
            },
          };

          let failure: { error: unknown } | undefined;
          try {
            const result = await fn(batchScope);
            const spanResult =
              result && typeof result === 'object' && 'type' in result
                ? result.type.toLowerCase()
                : 'ack';
            scope.setAttributes({ [A.processor.result]: spanResult });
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
          links: sourceLinks,
          target: identity.processorId,
          attributes: {
            [A.processor.id]: identity.processorId,
            [A.processor.type]: identity.type,
            [A.processor.batch.message.count]: messages.length,
            ...consumerAttributes(context.messageSource),
            [M.batch.messageCount]: messages.length,
          },
        },
      );
    },
  };
};
