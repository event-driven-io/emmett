import {
  type SpanDefinitionWithoutTarget,
  defaultObservabilityContextGenerator,
  LogEvent,
  noopLogger,
  noopMeter,
  noopTracer,
  ObservabilityScope,
  type AttributeTarget,
  type Logger,
  type Meter,
  type ObservabilityContextGenerator,
  type ObservableGauge,
  type SpanLink,
  type TelemetryName,
  type Tracer,
} from '@event-driven-io/almanac';
import {
  EmmettAttributes,
  EmmettMetrics,
  EmmettSpans,
  type EmmettObservabilityConfig,
  type PollTracing,
} from '../../observability';
import { mergeWithDefaultObservability } from '../../observability/defaultObservability';
import {
  failureAttributes,
  returnedFailure,
} from '../../observability/failures';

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

/**
 * Consumer identity and current processor count attached to lifecycle spans.
 */
export type ConsumerLifecycleContext = {
  consumerId: string;
  processorCount: number;
};

/**
 * Typed observability scope passed to `consumerCollector.lifecycle.start`.
 */
export type ConsumerStartScope = {
  scope: ObservabilityScope;
  link: SpanLink;
};

/**
 * Typed observability scope passed to `consumerCollector.lifecycle.close`.
 */
export type ConsumerCloseScope = {
  scope: ObservabilityScope;
  sourceClose: (fn: () => PromiseLike<void> | void) => Promise<void>;
  onClose: (fn: () => PromiseLike<void> | void) => Promise<void>;
};

export const consumerCollector = (
  observability: ResolvedConsumerObservability,
) => {
  const { startScope } = ObservabilityScope({
    ...observability,
    attributePrefix: 'emmett',
  });
  const A = EmmettAttributes;
  const deliverDuration = observability.meter.duration(
    EmmettMetrics.consumer.deliver.duration,
  );
  const isTracingDeliveries = observability.pollTracing !== 'off';

  const lifecycleScope = <T>(
    span: SpanDefinitionWithoutTarget,
    context: ConsumerLifecycleContext,
    fn: (scope: ObservabilityScope) => Promise<T>,
    options?: { links?: SpanLink[] },
  ): Promise<T> =>
    startScope(span, fn, {
      attributes: {
        [A.consumer.id]: context.consumerId,
        [A.consumer.processor.count]: context.processorCount,
      },
      ...(options?.links ? { links: options.links } : {}),
    });

  const runGuardedSpan = (
    parentScope: ObservabilityScope,
    span: SpanDefinitionWithoutTarget & { operation: TelemetryName },
    consumerId: string,
    body: string,
    fn: () => PromiseLike<void> | void,
  ): Promise<void> =>
    parentScope.scope(span, async (stepScope) => {
      try {
        await fn();
      } catch (error) {
        stepScope.log(
          LogEvent.error(`${span.operation}.exception`, {
            body,
            error,
            attributes: { [A.consumer.id]: consumerId },
          }),
        );
        throw error;
      }
    });

  return {
    observeLag: (lagOf: () => Promise<ProcessorLag[]>): ObservableGauge[] => {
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

    lifecycle: {
      start: <T>(
        context: ConsumerLifecycleContext,
        fn: (startScope: ConsumerStartScope) => Promise<T | undefined>,
        signal?: AbortSignal,
      ): Promise<T | undefined> =>
        lifecycleScope(EmmettSpans.consumer.start, context, async (scope) => {
          const consumerIds = { [A.consumer.id]: context.consumerId };
          const markCancelled = (): undefined => {
            scope.setAttributes(
              {
                ...consumerIds,
                [A.consumer.start.result]: 'cancelled',
              },
              { target: 'currentSpan' },
            );
            return undefined;
          };

          let result: T | undefined;
          try {
            result = await fn({
              scope,
              link: {
                traceId: scope.context.traceId,
                spanId: scope.context.spanId,
              },
            });
          } catch (error) {
            if (signal?.aborted && error === signal.reason) {
              return markCancelled();
            }
            throw error;
          }

          if (result === undefined || signal?.aborted) return markCancelled();

          scope.setAttributes(
            {
              ...consumerIds,
              [A.consumer.start.result]: 'started',
            },
            { target: 'currentSpan' },
          );
          scope.log(
            LogEvent.info(`${EmmettSpans.consumer.start.operation}.completed`, {
              body: 'Consumer started',
              attributes: consumerIds,
            }),
          );
          return result;
        }),

      recordAlreadyRunning: (context: ConsumerLifecycleContext): void => {
        void lifecycleScope(
          EmmettSpans.consumer.start,
          context,
          (startScope) => {
            startScope.setAttributes(
              {
                [A.consumer.id]: context.consumerId,
                [A.consumer.start.result]: 'already_running',
              },
              { target: 'currentSpan' },
            );
            return Promise.resolve();
          },
        );
      },

      stop: (
        context: ConsumerLifecycleContext,
        fn: (stopScope: ObservabilityScope) => Promise<void>,
        options?: {
          startLink?: SpanLink;
          failure?: unknown;
        },
      ): Promise<void> =>
        lifecycleScope(
          EmmettSpans.consumer.stop,
          context,
          async (stopScope) => {
            try {
              await fn(stopScope);
            } finally {
              stopScope.log(
                LogEvent(
                  `${EmmettSpans.consumer.stop.operation}.completed`,
                  {
                    body: 'Consumer stopped',
                    ...(options?.failure !== undefined
                      ? { error: options.failure }
                      : {}),
                    attributes: {
                      [A.consumer.id]: context.consumerId,
                    },
                  },
                  { level: options?.failure !== undefined ? 'error' : 'info' },
                ),
              );
            }
          },
          options?.startLink ? { links: [options.startLink] } : undefined,
        ),

      onStop: (
        context: ConsumerLifecycleContext,
        fn: () => Promise<void>,
      ): Promise<void> =>
        lifecycleScope(
          EmmettSpans.consumer.hooks.onStop,
          context,
          async (hookScope) => {
            try {
              await fn();
            } catch (error) {
              hookScope.log(
                LogEvent.error(
                  `${EmmettSpans.consumer.hooks.onStop.operation}.exception`,
                  {
                    body: 'Consumer onStop hook failed',
                    error,
                    attributes: { [A.consumer.id]: context.consumerId },
                  },
                ),
              );
              throw error;
            }
          },
        ),

      close: (
        context: ConsumerLifecycleContext,
        fn: (closeScope: ConsumerCloseScope) => Promise<void>,
      ): Promise<void> =>
        lifecycleScope(EmmettSpans.consumer.close, context, (scope) =>
          fn({
            scope,
            sourceClose: (closeSource) =>
              runGuardedSpan(
                scope,
                EmmettSpans.consumer.source.close,
                context.consumerId,
                'Consumer source close failed',
                closeSource,
              ),
            onClose: (runOnClose) =>
              runGuardedSpan(
                scope,
                EmmettSpans.consumer.hooks.onClose,
                context.consumerId,
                'Consumer onClose hook failed',
                runOnClose,
              ),
          }),
        ),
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
