import {
  LogEvent,
  defaultObservabilityContextGenerator,
  noopLogger,
  noopMeter,
  noopTracer,
  ObservabilityScope,
  type AttributeTarget,
  type Logger,
  type Meter,
  type ObservabilityContextGenerator,
  type Tracer,
} from '@event-driven-io/almanac';
import {
  EmmettAttributes,
  EmmettMetrics,
  EmmettSpans,
} from '../../observability/attributes';
import {
  asError,
  exceptionLogLevel,
  failureAttributes,
} from '../../observability/failures';
import { mergeWithDefaultObservability } from '../../observability/defaultObservability';
import type {
  EmmettObservabilityConfig,
  OperationObservabilityOptions,
} from '../../observability/options';
import { withOperationAttributes } from '../../observability/options';
import type { Event } from '../../typing';

export type CommandObservabilityConfig = Pick<
  EmmettObservabilityConfig,
  | 'tracer'
  | 'meter'
  | 'logger'
  | 'attributeTarget'
  | 'includeMessagePayloads'
  | 'contextGenerator'
>;

export type ResolvedCommandObservability = {
  tracer: Tracer;
  meter: Meter;
  logger: Logger;
  attributeTarget: AttributeTarget;
  includeMessagePayloads: boolean;
  contextGenerator: ObservabilityContextGenerator;
};

export const commandObservability = (
  options: { observability?: CommandObservabilityConfig } | undefined,
  parent?: EmmettObservabilityConfig,
): ResolvedCommandObservability => {
  const observability = mergeWithDefaultObservability(
    parent,
    options?.observability,
  );

  return {
    tracer: observability?.tracer ?? noopTracer(),
    meter: observability?.meter ?? noopMeter(),
    logger: observability?.logger ?? noopLogger,
    attributeTarget: observability?.attributeTarget ?? 'both',
    includeMessagePayloads: observability?.includeMessagePayloads ?? false,
    contextGenerator:
      observability?.contextGenerator ?? defaultObservabilityContextGenerator,
  };
};

export type CommandHandlerCollectorContext = {
  streamName: string;
  commandType?: string | string[];
};

export const commandHandlerCollector = (
  observability: ResolvedCommandObservability,
) => {
  const { startScope } = ObservabilityScope({
    ...observability,
    attributePrefix: 'emmett',
  });
  const A = EmmettAttributes;
  const commandHandlingDuration = observability.meter.duration(
    EmmettMetrics.command.handle.duration,
  );

  return {
    startScope: <T>(
      context: CommandHandlerCollectorContext,
      fn: (scope: ObservabilityScope) => Promise<T>,
      options?: OperationObservabilityOptions,
    ): Promise<T> => {
      const timer = commandHandlingDuration.startTimer();
      const commandType = context.commandType
        ? { [A.command.type]: context.commandType }
        : {};
      return startScope(
        EmmettSpans.command.handle,
        async (scope) => {
          let failure: { error: unknown } | undefined;
          try {
            return await fn(scope);
          } catch (error) {
            failure = { error };
            if (!options?.scope)
              scope.log(
                LogEvent(
                  `${EmmettSpans.command.handle.operation}.exception`,
                  {
                    body: 'Command handling failed',
                    error: asError(error),
                    attributes: {
                      [A.stream.name]: context.streamName,
                      ...commandType,
                    },
                  },
                  { level: exceptionLogLevel(error) },
                ),
              );
            throw error;
          } finally {
            timer.stop({
              ...failureAttributes(failure),
              ...(typeof context.commandType === 'string'
                ? { [A.command.type]: context.commandType }
                : {}),
            });
          }
        },
        {
          ...withOperationAttributes(options, {
            [A.stream.name]: context.streamName,
            ...commandType,
          }),
          target:
            typeof context.commandType === 'string'
              ? context.commandType
              : undefined,
        },
      );
    },

    recordEvents: (scope: ObservabilityScope, events: Event[]): void => {
      scope.setAttributes({
        [A.command.event.count]: events.length,
        [A.command.event.types]: [...new Set(events.map((e) => e.type))],
      });
    },

    recordVersions: (
      scope: ObservabilityScope,
      before: bigint,
      after: bigint,
    ): void => {
      scope.setAttributes({
        [A.stream.version.before]: Number(before),
        [A.stream.version.after]: Number(after),
      });
    },
  };
};
