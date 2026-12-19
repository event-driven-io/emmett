import {
  type SpanDefinitionWithoutTarget,
  defaultObservabilityContextGenerator,
  isNoopTracer,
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
  type TracePropagation,
  type Tracer,
} from '@event-driven-io/almanac';
import type { ProcessorCheckpoint } from '..';
import {
  EmmettAttributes,
  EmmettMetrics,
  EmmettSpans,
  MessagingSystemName,
} from '../../observability/attributes';
import {
  failureAttributes,
  returnedFailure,
} from '../../observability/failures';
import { mergeWithDefaultObservability } from '../../observability/defaultObservability';
import {
  messageSpanAttributes,
  messageSpanObservability,
  type ResolvedMessageSpanObservability,
} from '../../observability/messagePayloads';
import { traceContextOf } from '../../observability/messageTraceContext';
import { messageSourceAttributes } from '../../observability/messageSourceAttributes';
import type { MessageSource } from '../../consumers/messageSources/messageSource';
import type { EmmettObservabilityConfig } from '../../observability/options';
import type {
  AnyReadEventMetadata,
  Message,
  RecordedMessage,
} from '../../typing';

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

export type ProcessorCollectorContext = {
  processorId: string;
  type: string;
  checkpoint: ProcessorCheckpoint | null;
  messageSource?: Pick<MessageSource, 'name' | 'partition'> | undefined;
  retryAttempt?: number | undefined;
};

export type ProcessorLifecycleContext = {
  processorId: string;
  instanceId: string;
  type: string;
};

const consumerAttributes = (context: ProcessorCollectorContext) => ({
  [MessagingAttributes.system.name]: MessagingSystemName,
  [MessagingAttributes.operation.name]: 'handle',
  [MessagingAttributes.operation.type]: 'process',
  [MessagingAttributes.consumer.group.name]: context.processorId,
  ...messageSourceAttributes(context.messageSource),
});

const markReturnedFailure = (scope: ObservabilityScope, result: unknown) => {
  const failure = returnedFailure(result);
  if (failure)
    scope.setStatus(
      { code: 'error', error: failure.error },
      { target: 'currentSpan' },
    );
  return failure;
};

export const processorCollector = (
  observability: ResolvedProcessorObservability,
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

  return {
    startScope: <
      MessageType extends Message = Message,
      MessageMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
      T = void,
    >(
      context: ProcessorCollectorContext,
      messages: RecordedMessage<MessageType, MessageMetadataType>[],
      fn: (scope: ObservabilityScope) => Promise<T>,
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

          let failure: { error: unknown } | undefined;
          try {
            const result = await fn(scope);
            failure = markReturnedFailure(scope, result);
            return result;
          } catch (error) {
            failure = { error };
            throw error;
          } finally {
            timer.stop({
              [A.processor.id]: context.processorId,
              [A.processor.type]: context.type,
              ...failureAttributes(failure),
            });
          }
        },
        {
          parent: rootContext,
          links: sourceLinks,
          target: context.processorId,
          attributes: {
            [A.processor.id]: context.processorId,
            [A.processor.type]: context.type,
            [A.processor.batch.message.count]: messages.length,
            ...consumerAttributes(context),
            [M.batch.messageCount]: messages.length,
          },
        },
      );
    },

    startMessageScope: <
      MessageType extends Message = Message,
      MessageMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
      T = void,
    >(
      context: ProcessorCollectorContext,
      message: RecordedMessage<MessageType, MessageMetadataType>,
      batchScope: ObservabilityScope,
      fn: (scope: ObservabilityScope) => Promise<T>,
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
        async (scope) => {
          logFailure(scope, span);
          if (tracingEnabled) {
            // TODO: use Emmett's own conversation id once it exists
            scope.setAttributes(
              { [M.message.conversationId]: scope.context.correlationId },
              { target: 'currentSpan' },
            );
          }
          const result = await fn(scope);
          markReturnedFailure(scope, result);
          return result;
        },
        {
          parent: traceContextOf(message) ?? rootContext,
          links: batch ? [batch] : undefined,
          target: message.type,
          attributes: {
            ...attributes,
            [A.processor.id]: context.processorId,
            [A.processor.type]: context.type,
            [A.message.type]: message.type,
            ...(context.retryAttempt !== undefined
              ? { [A.processor.retry.attempt]: context.retryAttempt }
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
            ...consumerAttributes(context),
          },
          // whatever the handler appends is caused by the message it handles
          context: {
            correlationId: meta?.correlationId as string | undefined,
            causationId: meta?.messageId as string | undefined,
          },
        },
      );
    },

    lifecycleScope: <T>(
      span: SpanDefinitionWithoutTarget,
      context: ProcessorLifecycleContext,
      fn: (scope: ObservabilityScope) => Promise<T>,
      callerScope?: ObservabilityScope,
    ): Promise<T> => {
      const attributes = {
        [A.processor.id]: context.processorId,
        [A.processor.instanceId]: context.instanceId,
        [A.processor.type]: context.type,
      };

      return callerScope && callerScope !== noopScope
        ? callerScope.scope(span, fn, { attributes, attributePrefix: 'emmett' })
        : startScope(span, fn, { attributes });
    },
  };
};
