import {
  type SpanDefinitionWithoutTarget,
  defaultObservabilityContextGenerator,
  MessagingAttributes,
  noopLogger,
  noopMeter,
  noopTracer,
  ObservabilityScope,
  rootContext,
  type AttributeTarget,
  type Logger,
  type Meter,
  type ObservabilityContextGenerator,
  type ObservableGauge,
  type SpanLink,
  type TelemetryAttributes,
  type Tracer,
} from '@event-driven-io/almanac';
import {
  EmmettAttributes,
  EmmettMetrics,
  EmmettSpans,
  MessagingSystemName,
  type EmmettObservabilityConfig,
  type PollTracing,
} from '../../observability';
import {
  failureAttributes,
  returnedFailure,
} from '../../observability/failures';
import { asyncAwaiter } from '../../utils';
import type { ConsumerReadEnd } from '../consumerReadRetry';
import type { MessageSource } from '../messageSources/messageSource';
import { messageSourceAttributes } from '../../observability/messageSourceAttributes';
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

export type ProcessorLag = {
  processorId: string;
  lag: number;
  lagDuration: number | undefined;
};

export type ConsumerReadTrace = {
  end: (read: {
    end: ConsumerReadEnd;
    messages: number;
    error?: unknown;
  }) => void;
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
    EmmettMetrics.consumer.poll.duration,
  );
  const deliverDuration = observability.meter.duration(
    EmmettMetrics.consumer.deliver.duration,
  );
  const isTracingDeliveries = observability.pollTracing !== 'off';

  const pollAttributes = (
    consumerId: string,
    messageSource: Pick<MessageSource, 'name' | 'partition'> | undefined,
  ) => ({
    [A.consumer.id]: consumerId,
    [M.system.name]: MessagingSystemName,
    [M.operation.name]: 'poll',
    [M.operation.type]: 'receive',
    [M.client.id]: consumerId,
    ...messageSourceAttributes(messageSource),
  });

  const recordPoll = (
    scope: ObservabilityScope,
    processorCount: number,
    messageCount: number,
  ) =>
    scope.setAttributes({
      [A.consumer.poll.message.count]: messageCount,
      [A.consumer.processor.count]: processorCount,
      [M.batch.messageCount]: messageCount,
      ...(messageCount === 0 ? { [A.consumer.poll.empty]: true } : {}),
    });

  return {
    tracePoll: async <Result extends { messages: readonly unknown[] }>(
      context: {
        consumerId: string;
        messageSource?: Pick<MessageSource, 'name' | 'partition'> | undefined;
        processorCount: () => number;
      },
      fetch: () => Promise<Result>,
    ): Promise<Result> => {
      const timer = pollDuration.startTimer();
      let failure: { error: unknown } | undefined;
      try {
        if (observability.pollTracing === 'off') return await fetch();

        const processorCount = context.processorCount();
        return await startScope(
          EmmettSpans.consumer.poll,
          async (scope) => {
            const result = await fetch();
            recordPoll(scope, processorCount, result.messages.length);
            return result;
          },
          {
            propagation: 'links',
            attributes: pollAttributes(
              context.consumerId,
              context.messageSource,
            ),
            recordIf:
              observability.pollTracing === 'active'
                ? (result) => result.messages.length > 0
                : undefined,
          },
        );
      } catch (error) {
        failure = { error };
        throw error;
      } finally {
        timer.stop(failureAttributes(failure));
      }
    },

    observeLag: (lagOf: () => Promise<ProcessorLag[]>): ObservableGauge[] => {
      // Meters call callbacks in registration order, so the duration gauge
      // reuses the lag read started by the gauge above in the same collection.
      let collected: Promise<ProcessorLag[]> = Promise.resolve([]);
      return [
        observability.meter.observableGauge(
          EmmettMetrics.processor.lag.count,
          async (result) => {
            collected = lagOf();
            for (const { processorId, lag } of await collected)
              result.observe(lag, { [A.processor.id]: processorId });
          },
        ),
        observability.meter.observableGauge(
          EmmettMetrics.processor.lag.duration,
          async (result) => {
            for (const { processorId, lag, lagDuration } of await collected) {
              const value = lag === 0 ? 0 : lagDuration;
              if (value !== undefined)
                result.observe(value, { [A.processor.id]: processorId });
            }
          },
        ),
      ];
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
          [A.consumer.processor.count]: context.processorCount,
        },
        ...(options?.links ? { links: options.links } : {}),
      }),

    traceRead: (
      context: { consumerId: string; processorCount: number },
      attributes: TelemetryAttributes,
    ): ConsumerReadTrace => {
      const ended = asyncAwaiter<Parameters<ConsumerReadTrace['end']>[0]>();
      void startScope(
        EmmettSpans.consumer.read,
        async (scope) => {
          const read = await ended.wait;
          scope.setAttributes({
            [A.consumer.read.end]: read.end,
            [A.consumer.read.message.count]: read.messages,
          });
          if (read.error !== undefined)
            scope.setStatus({ code: 'error', error: read.error });
        },
        {
          parent: rootContext,
          attributes: {
            [A.consumer.id]: context.consumerId,
            [A.consumer.processor.count]: context.processorCount,
            ...attributes,
          },
        },
      );
      return { end: ended.resolve };
    },

    traceDelivery: async <T>(
      context: { processorId: string; waitInSeconds: number },
      fn: () => Promise<T>,
    ): Promise<T> => {
      const timer = deliverDuration.startTimer();
      const attributes = { [A.processor.id]: context.processorId };
      let failure: { error: unknown } | undefined;
      try {
        if (!isTracingDeliveries) {
          const result = await fn();
          failure = returnedFailure(result);
          return result;
        }

        return await startScope(
          EmmettSpans.consumer.deliver,
          async (scope) => {
            const result = await fn();
            failure = returnedFailure(result);
            if (failure)
              scope.setStatus({ code: 'error', error: failure.error });
            return result;
          },
          {
            target: context.processorId,
            propagation: 'links',
            attributes: {
              ...attributes,
              [A.consumer.poll.wait.duration]: context.waitInSeconds,
            },
          },
        );
      } catch (error) {
        failure = { error };
        throw error;
      } finally {
        timer.stop({ ...attributes, ...failureAttributes(failure) });
      }
    },
  };
};
