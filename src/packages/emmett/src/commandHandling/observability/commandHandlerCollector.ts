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
  type MetricAttributes,
  type ObservabilityContextGenerator,
  type TelemetryAttributes,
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
import {
  messageSpanAttributes,
  messageSpanObservability,
  type ResolvedMessageSpanObservability,
} from '../../observability/messagePayloads';
import type { Event, Message } from '../../typing';
import type { DecisionHandlingResult } from '../middleware';

export type CommandObservabilityConfig = Pick<
  EmmettObservabilityConfig,
  | 'tracer'
  | 'meter'
  | 'logger'
  | 'attributeTarget'
  | 'includeMessagePayloads'
  | 'messageAttributes'
  | 'contextGenerator'
>;

export type ResolvedCommandObservability = ResolvedMessageSpanObservability & {
  tracer: Tracer;
  meter: Meter;
  logger: Logger;
  attributeTarget: AttributeTarget;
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
    contextGenerator:
      observability?.contextGenerator ?? defaultObservabilityContextGenerator,
    ...messageSpanObservability(observability),
  };
};

export type CommandHandlerCollectorContext = {
  streamName: string;
  commandType?: string | string[];
};

export type CommandDecisionContext = {
  setAttributes: (attributes: TelemetryAttributes) => void;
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
  const commandDecideDuration = observability.meter.duration(
    EmmettMetrics.command.decide.duration,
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

    decide: async <Output extends Event>(
      scope: ObservabilityScope,
      commandType: string,
      decision: (
        context: CommandDecisionContext,
      ) => Promise<DecisionHandlingResult<Output>>,
      command?: Message,
    ): Promise<DecisionHandlingResult<Output>> => {
      const timer = commandDecideDuration.startTimer();
      let outcome: MetricAttributes = {};
      const { attributes, logFailure } = command
        ? messageSpanAttributes(observability, command)
        : { attributes: {}, logFailure: undefined };
      try {
        return await scope.scope(
          EmmettSpans.command.decide,
          async (decideScope) => {
            logFailure?.(decideScope, EmmettSpans.command.decide);
            const result = await decision({
              setAttributes: (attributes) =>
                decideScope.setAttributes(attributes, {
                  target: 'currentSpan',
                }),
            });
            const commandResult = result.type.toLowerCase();
            outcome = { [A.command.result]: commandResult };
            decideScope.setAttributes(
              {
                [A.command.result]: commandResult,
                [A.command.event.count]: result.outputs.length,
                [A.command.event.types]: [
                  ...new Set(result.outputs.map((e) => e.type)),
                ],
              },
              { target: 'currentSpan' },
            );
            return result;
          },
          {
            target: commandType,
            attributes: { ...attributes, [A.command.type]: commandType },
          },
        );
      } catch (error) {
        outcome = failureAttributes({ error });
        throw error;
      } finally {
        timer.stop({ [A.command.type]: commandType, ...outcome });
      }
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
