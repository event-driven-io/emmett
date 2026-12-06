import {
  LogEvent,
  MessagingAttributes,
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
  ConcurrencyError,
  IllegalStateError,
  NotFoundError,
  ValidationError,
} from '../../errors';
import {
  EmmettAttributes,
  EmmettMetrics,
  EmmettSpans,
  MessagingSystemName,
  ScopeTypes,
  type OperationStatus,
} from '../../observability/attributes';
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

const isExpectedFailure = (error: unknown): boolean =>
  error instanceof ConcurrencyError ||
  error instanceof ValidationError ||
  error instanceof IllegalStateError ||
  error instanceof NotFoundError;

export const commandHandlerCollector = (
  observability: ResolvedCommandObservability,
) => {
  const { startScope } = ObservabilityScope({
    ...observability,
    attributePrefix: 'emmett',
  });
  const A = EmmettAttributes;
  const M = MessagingAttributes;
  const commandHandlingDuration = observability.meter.duration(
    EmmettMetrics.command.handlingDuration,
  );

  return {
    startScope: <T>(
      context: CommandHandlerCollectorContext,
      fn: (scope: ObservabilityScope) => Promise<T>,
      options?: OperationObservabilityOptions,
    ): Promise<T> => {
      const timer = commandHandlingDuration.startTimer();
      return startScope(
        EmmettSpans.command.handle,
        async (scope) => {
          const { correlationId, causationId } = scope.context;
          scope.setAttributes({
            [A.scope.type]: ScopeTypes.command,
            [M.system]: MessagingSystemName,
            [M.destination.name]: context.streamName,
            ...(context.commandType
              ? { [A.command.type]: context.commandType }
              : {}),
            ...(correlationId
              ? { [M.message.correlationId]: correlationId }
              : {}),
            ...(causationId ? { [M.message.causationId]: causationId } : {}),
          });

          let status: OperationStatus = 'success';
          try {
            const result = await fn(scope);
            status = 'success';
            scope.setAttributes({ [A.command.status]: 'success' });
            return result;
          } catch (err) {
            status = 'failure';
            scope.setAttributes({ [A.command.status]: 'failure' });
            if (!options?.scope)
              scope.log(
                LogEvent(
                  `${EmmettSpans.command.handle.operation}.exception`,
                  {
                    body: 'Command handling failed',
                    error: err instanceof Error ? err : new Error(String(err)),
                    attributes: {
                      [A.stream.name]: context.streamName,
                      ...(context.commandType
                        ? { [A.command.type]: context.commandType }
                        : {}),
                    },
                  },
                  { level: isExpectedFailure(err) ? 'debug' : 'error' },
                ),
              );
            throw err;
          } finally {
            timer.stop({
              [A.command.status]: status,
              ...(typeof context.commandType === 'string'
                ? { [A.command.type]: context.commandType }
                : {}),
            });
          }
        },
        {
          ...withOperationAttributes(options, {
            [A.scope.type]: ScopeTypes.command,
            [A.stream.name]: context.streamName,
            ...(context.commandType
              ? { [A.command.type]: context.commandType }
              : {}),
          }),
          target:
            typeof context.commandType === 'string'
              ? context.commandType
              : undefined,
        },
      );
    },

    recordEvents: (
      scope: ObservabilityScope,
      events: Event[],
      status: string,
    ): void => {
      scope.setAttributes({
        [A.command.event.count]: events.length,
        [A.command.event.types]: [...new Set(events.map((e) => e.type))],
        [M.batch.messageCount]: events.length,
        [A.command.status]: status,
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
