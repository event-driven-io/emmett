import {
  type SpanDefinitionWithoutTarget,
  defaultObservabilityContextGenerator,
  LogEvent,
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
  type TelemetryName,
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
import type { ConsumerReadEnd, ConsumerReadEnded } from '../consumerReadRetry';
import type { CurrentMessageProcessorPosition } from '../../processors';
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
  const M = MessagingAttributes;
  const pollDuration = observability.meter.duration(
    EmmettMetrics.consumer.poll.duration,
  );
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

  const retryLog = (
    consumerId: string,
    event: TelemetryName,
    body: string,
    error: unknown,
    attempt: number,
  ) =>
    LogEvent.warn(event, {
      body,
      error,
      attributes: {
        [A.consumer.id]: consumerId,
        [A.consumer.retry.attempt]: attempt,
      },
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

  const tracePoll = async <Result extends { messages: readonly unknown[] }>(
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
          attributes: pollAttributes(context.consumerId, context.messageSource),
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
  };

  const traceRead = (
    context: ConsumerLifecycleContext,
    from: string,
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
          [A.consumer.read.from]: from,
        },
      },
    );
    return { end: ended.resolve };
  };

  const logReadRetry = (
    context: ConsumerLifecycleContext,
    error: unknown,
    attempt: number,
  ): void => {
    void lifecycleScope(
      EmmettSpans.consumer.readRetry,
      context,
      (retryScope) => {
        retryScope.log(
          retryLog(
            context.consumerId,
            `${EmmettSpans.consumer.read.operation}.retry`,
            'Consumer retrying: read failed',
            error,
            attempt,
          ),
        );
        return Promise.resolve();
      },
    );
  };

  return {
    tracePoll,

    readCallbacks: (context: {
      lifecycle: () => ConsumerLifecycleContext;
      messageSource?: Pick<MessageSource, 'name' | 'partition'> | undefined;
      processorCount: () => number;
    }) => {
      let readTrace: ConsumerReadTrace | undefined;

      return {
        tracePoll: <Result extends { messages: readonly unknown[] }>(
          fetch: () => Promise<Result>,
        ) =>
          tracePoll(
            {
              consumerId: context.lifecycle().consumerId,
              messageSource: context.messageSource,
              processorCount: context.processorCount,
            },
            fetch,
          ),
        onReadStarted: ({
          from,
        }: {
          from: CurrentMessageProcessorPosition;
        }) => {
          readTrace = traceRead(
            context.lifecycle(),
            typeof from === 'string' ? from : from.lastCheckpoint,
          );
        },
        onReadEnded: (read: ConsumerReadEnded) => readTrace?.end(read),
        onRetry: (error: unknown, attempt: number) =>
          logReadRetry(context.lifecycle(), error, attempt),
      };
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

    lifecycle: {
      start: <T>(
        context: ConsumerLifecycleContext,
        signal: AbortSignal,
        fn: (startScope: ConsumerStartScope) => Promise<T | undefined>,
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
            if (signal.aborted && error === signal.reason) {
              return markCancelled();
            }
            throw error;
          }

          if (signal.aborted || result === undefined) return markCancelled();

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

      recordStartOutcome: (
        context: ConsumerLifecycleContext,
        result: 'already_running' | 'cancelled',
      ): void => {
        void lifecycleScope(
          EmmettSpans.consumer.start,
          context,
          (startScope) => {
            startScope.setAttributes(
              {
                [A.consumer.id]: context.consumerId,
                [A.consumer.start.result]: result,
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
          failedProcessorId?: string;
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
                      ...(options?.failure !== undefined &&
                      options.failedProcessorId !== undefined
                        ? { [A.processor.id]: options.failedProcessorId }
                        : {}),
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
