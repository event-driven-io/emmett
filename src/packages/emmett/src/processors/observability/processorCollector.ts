import {
  type SpanDefinitionWithoutTarget,
  defaultObservabilityContextGenerator,
  MessagingAttributes,
  noopLogger,
  noopMeter,
  noopScope,
  noopTracer,
  ObservabilityScope,
  type AttributeTarget,
  type Logger,
  type Meter,
  type SpanLink,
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
  asError,
  failureAttributes,
  returnedFailure,
} from '../../observability/failures';
import { mergeWithDefaultObservability } from '../../observability/defaultObservability';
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
>;

export type ResolvedProcessorObservability = {
  tracer: Tracer;
  meter: Meter;
  logger: Logger;
  propagation: TracePropagation;
  contextGenerator: ObservabilityContextGenerator;
  attributeTarget: AttributeTarget;
  includeMessagePayloads: boolean;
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
    includeMessagePayloads: observability?.includeMessagePayloads ?? false,
  };
};

export type ProcessorCollectorContext = {
  processorId: string;
  type: string;
  checkpoint: ProcessorCheckpoint | null;
};

export type ProcessorLifecycleContext = {
  processorId: string;
  instanceId: string;
  type: string;
};

const markReturnedFailure = (scope: ObservabilityScope, result: unknown) => {
  const failure = returnedFailure(result);
  if (failure)
    scope.setStatus(
      { code: 'error', error: asError(failure.error) },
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
  const lagEvents = observability.meter.gauge(EmmettMetrics.processor.lag);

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
      const sourceLinks: SpanLink[] = messages
        .filter(
          (m) =>
            (m.metadata as Record<string, unknown>)?.traceId &&
            (m.metadata as Record<string, unknown>)?.spanId,
        )
        .reduce<SpanLink[]>((acc, m) => {
          const meta = m.metadata as Record<string, unknown>;
          const link = {
            traceId: meta.traceId as string,
            spanId: meta.spanId as string,
          };
          return acc.some(
            (l) => l.traceId === link.traceId && l.spanId === link.spanId,
          )
            ? acc
            : [...acc, link];
        }, []);

      const timer = processingDuration.startTimer();
      return startScope(
        EmmettSpans.processor.handle,
        async (scope) => {
          scope.setAttributes({
            [A.processor.id]: context.processorId,
            [A.processor.type]: context.type,
            [A.processor.batch.message.count]: messages.length,
            [A.processor.batch.message.types]: [
              ...new Set(messages.map((m) => m.type)),
            ],
            [M.system.name]: MessagingSystemName,
            [M.batch.messageCount]: messages.length,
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
        { links: sourceLinks, target: context.processorId },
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
      const parent =
        meta?.traceId && meta?.spanId
          ? { traceId: meta.traceId as string, spanId: meta.spanId as string }
          : undefined;
      const batchContext = batchScope.context;
      const links: SpanLink[] = batchContext.traceId
        ? [{ traceId: batchContext.traceId, spanId: batchContext.spanId }]
        : [];

      return startScope(
        EmmettSpans.processor.message.handle,
        async (scope) => {
          scope.setAttributes({
            [A.processor.id]: context.processorId,
            [A.processor.type]: context.type,
            [M.operation.type]: 'process',
            ...(meta?.messageId
              ? { [M.message.id]: meta.messageId as string }
              : {}),
          });
          const result = await fn(scope);
          markReturnedFailure(scope, result);
          return result;
        },
        {
          parent,
          target: message.type,
          links,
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

    recordLag: (processorId: string, lag: number): void => {
      lagEvents.record(lag, { [A.processor.id]: processorId });
    },
  };
};
