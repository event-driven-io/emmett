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
  type ObservabilityContextGenerator,
  type SpanLink,
  type Tracer,
} from '@event-driven-io/almanac';
import {
  EmmettAttributes,
  EmmettMetrics,
  EmmettSpans,
  MessagingSystemName,
  ScopeTypes,
  type EmmettObservabilityConfig,
  type PollTracing,
} from '../../observability';
import { mergeWithDefaultObservability } from '../../observability/defaultObservability';

export type ConsumerObservabilityConfig = Pick<
  EmmettObservabilityConfig,
  | 'tracer'
  | 'meter'
  | 'logger'
  | 'pollTracing'
  | 'contextGenerator'
  | 'attributeTarget'
>;

export type ResolvedConsumerObservability = {
  tracer: Tracer;
  meter: Meter;
  logger: Logger;
  pollTracing: PollTracing;
  contextGenerator: ObservabilityContextGenerator;
  attributeTarget: AttributeTarget;
};

export const consumerObservability = (
  options: { observability?: ConsumerObservabilityConfig } | undefined,
  parent?: EmmettObservabilityConfig,
): ResolvedConsumerObservability => {
  const observability = mergeWithDefaultObservability(
    parent,
    options?.observability,
  );

  return {
    tracer: observability?.tracer ?? noopTracer(),
    meter: observability?.meter ?? noopMeter(),
    logger: observability?.logger ?? noopLogger,
    pollTracing: observability?.pollTracing ?? 'off',
    contextGenerator:
      observability?.contextGenerator ?? defaultObservabilityContextGenerator,
    attributeTarget: observability?.attributeTarget ?? 'both',
  };
};

export const consumerCollector = (
  observability: ResolvedConsumerObservability,
) => {
  const { startScope } = ObservabilityScope({
    ...observability,
    attributePrefix: 'emmett',
  });
  const A = EmmettAttributes;
  const M = MessagingAttributes;
  const pollDuration = observability.meter.duration(
    EmmettMetrics.consumer.pollDuration,
  );
  const deliveryDuration = observability.meter.duration(
    EmmettMetrics.consumer.deliveryDuration,
  );

  return {
    tracePoll: async <T>(
      context: {
        processorCount: number;
        batchSize: number;
        empty: boolean;
        waitInSeconds?: number;
      },
      fn: (scope: ObservabilityScope) => Promise<T>,
    ): Promise<T> => {
      const timer = pollDuration.startTimer();
      try {
        const skip =
          observability.pollTracing === 'off' ||
          (observability.pollTracing === 'active' && context.batchSize === 0);

        if (skip) return await fn(noopScope);

        return await startScope(EmmettSpans.consumer.poll, async (scope) => {
          scope.setAttributes({
            [A.scope.type]: ScopeTypes.consumer,
            [A.consumer.batchSize]: context.batchSize,
            [A.consumer.processorCount]: context.processorCount,
            [M.system.name]: MessagingSystemName,
            [M.operation.type]: 'receive',
            ...(context.empty ? { [A.consumer.poll.empty]: true } : {}),
            ...(context.waitInSeconds != null
              ? { [A.consumer.poll.wait.duration]: context.waitInSeconds }
              : {}),
          });
          return fn(scope);
        });
      } finally {
        timer.stop();
      }
    },

    lifecycleScope: <T>(
      span: SpanDefinitionWithoutTarget,
      context: { consumerId: string; processorCount: number },
      fn: (scope: ObservabilityScope) => Promise<T>,
      options?: { links?: SpanLink[] },
    ): Promise<T> =>
      startScope(span, fn, {
        attributes: {
          [A.consumer.id]: context.consumerId,
          [A.consumer.processorCount]: context.processorCount,
        },
        ...(options?.links ? { links: options.links } : {}),
      }),

    traceDelivery: <T>(
      scope: ObservabilityScope,
      processorId: string,
      fn: () => Promise<T>,
    ): Promise<T> => {
      const timer = deliveryDuration.startTimer();
      return scope.scope(
        EmmettSpans.consumer.deliver,
        async () => {
          try {
            const result = await fn();
            return result;
          } finally {
            timer.stop({
              [A.consumer.delivery.processorId]: processorId,
            });
          }
        },
        {
          target: processorId,
          attributes: {
            [A.consumer.delivery.processorId]: processorId,
          },
        },
      );
    },
  };
};
