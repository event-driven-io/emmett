import {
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
  type TracePropagation,
  type Tracer,
} from '@event-driven-io/almanac';
import {
  EmmettAttributes,
  EmmettMetrics,
  EmmettSpans,
  type EmmettObservabilityConfig,
  type OperationObservabilityOptions,
  withOperationAttributes,
} from '../../observability';
import {
  asError,
  exceptionLogLevel,
  failureAttributes,
} from '../../observability/failures';
import { mergeWithDefaultObservability } from '../../observability/defaultObservability';
import {
  messageSpanAttributes,
  messageSpanObservability,
  type ResolvedMessageSpanObservability,
} from '../../observability/messagePayloads';
import type { Message } from '../../typing';

export type WorkflowObservabilityConfig = Pick<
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

export type ResolvedWorkflowObservability = ResolvedMessageSpanObservability & {
  tracer: Tracer;
  meter: Meter;
  logger: Logger;
  propagation: TracePropagation | undefined;
  contextGenerator: ObservabilityContextGenerator;
  attributeTarget: AttributeTarget;
};

export const workflowObservability = (
  options: { observability?: WorkflowObservabilityConfig } | undefined,
  parent?: EmmettObservabilityConfig,
): ResolvedWorkflowObservability => {
  const observability = mergeWithDefaultObservability(
    parent,
    options?.observability,
  );

  return {
    tracer: observability?.tracer ?? noopTracer(),
    meter: observability?.meter ?? noopMeter(),
    logger: observability?.logger ?? noopLogger,
    propagation: observability?.propagation,
    contextGenerator:
      observability?.contextGenerator ?? defaultObservabilityContextGenerator,
    attributeTarget: observability?.attributeTarget ?? 'both',
    ...messageSpanObservability(observability),
  };
};

export type WorkflowCollectorContext = {
  workflowId: string;
  workflowType: string;
  inputType: string;
  streamName: string;
  input?: Message;
};

export const workflowCollector = (
  observability: ResolvedWorkflowObservability,
) => {
  const { startScope } = ObservabilityScope({
    ...observability,
    attributePrefix: 'emmett',
  });
  const A = EmmettAttributes;
  const handleDuration = observability.meter.duration(
    EmmettMetrics.workflow.handle.duration,
  );

  return {
    startScope: <T>(
      context: WorkflowCollectorContext,
      fn: (scope: ObservabilityScope) => Promise<T>,
      options?: OperationObservabilityOptions,
    ): Promise<T> => {
      const timer = handleDuration.startTimer();
      const workflowIds = {
        [A.workflow.id]: context.workflowId,
        [A.workflow.type]: context.workflowType,
        [A.stream.name]: context.streamName,
      };
      const span = EmmettSpans.workflow.handle;
      const { attributes, logFailure } = context.input
        ? messageSpanAttributes(observability, context.input)
        : { attributes: {}, logFailure: undefined };
      return startScope(
        span,
        async (scope) => {
          logFailure?.(scope, span);
          let failure: { error: unknown } | undefined;
          try {
            return await fn(scope);
          } catch (error) {
            failure = { error };
            if (!options?.scope)
              scope.log(
                LogEvent(
                  `${EmmettSpans.workflow.handle.operation}.exception`,
                  {
                    body: 'Workflow handling failed',
                    error: asError(error),
                    attributes: workflowIds,
                  },
                  { level: exceptionLogLevel(error) },
                ),
              );
            throw error;
          } finally {
            timer.stop({
              [A.workflow.type]: context.workflowType,
              ...failureAttributes(failure),
            });
          }
        },
        {
          ...withOperationAttributes(options, {
            ...attributes,
            ...workflowIds,
            [A.workflow.input.type]: context.inputType,
          }),
          target: context.inputType,
        },
      );
    },

    recordOutputs: (
      scope: ObservabilityScope,
      outputs: { type: string }[],
    ): void => {
      scope.setAttributes({
        [A.workflow.output.types]: outputs.map((o) => o.type),
        [A.workflow.output.count]: outputs.length,
      });
    },

    recordVersionBefore: (scope: ObservabilityScope, version: bigint): void => {
      scope.setAttributes({ [A.stream.version.before]: Number(version) });
    },

    recordVersionAfter: (scope: ObservabilityScope, version: bigint): void => {
      scope.setAttributes({ [A.stream.version.after]: Number(version) });
    },
  };
};
