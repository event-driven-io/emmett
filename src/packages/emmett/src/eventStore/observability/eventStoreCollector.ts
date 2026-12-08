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
  type SpanDefinitionWithoutTarget,
  type TelemetryName,
  type Tracer,
} from '@event-driven-io/almanac';
import type {
  AggregateStreamResult,
  AppendToStreamResult,
  ReadStreamResult,
} from '..';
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
import type { AnyReadEventMetadata, Event, ReadEvent } from '../../typing';

export type EventStoreObservabilityConfig = Pick<
  EmmettObservabilityConfig,
  'tracer' | 'meter' | 'logger' | 'contextGenerator' | 'attributeTarget'
>;

export type ResolvedEventStoreObservability = {
  tracer: Tracer;
  meter: Meter;
  logger: Logger;
  contextGenerator: ObservabilityContextGenerator;
  attributeTarget: AttributeTarget;
  attributePrefix?: 'emmett';
};

export const eventStoreObservability = (
  options: { observability?: EventStoreObservabilityConfig } | undefined,
  parent?: EmmettObservabilityConfig,
): ResolvedEventStoreObservability => {
  const observability = mergeWithDefaultObservability(
    parent,
    options?.observability,
  );

  return {
    tracer: observability?.tracer ?? noopTracer(),
    meter: observability?.meter ?? noopMeter(),
    logger: observability?.logger ?? noopLogger,
    contextGenerator:
      observability?.contextGenerator ?? defaultObservabilityContextGenerator,
    attributeTarget: observability?.attributeTarget ?? 'both',
    attributePrefix: 'emmett',
  };
};

export const eventStoreCollector = (
  observability: ResolvedEventStoreObservability,
) => {
  const { startScope } = ObservabilityScope({
    ...observability,
    attributePrefix: 'emmett',
  });
  const A = EmmettAttributes;
  const M = EmmettMetrics.stream;
  const readDuration = observability.meter.duration(M.read.duration);
  const readMessageCount = observability.meter.histogram(M.read.messageCount);
  const readMessages = observability.meter.counter(M.read.messages);
  const appendDuration = observability.meter.duration(M.append.duration);
  const appendMessageCount = observability.meter.histogram(
    M.append.messageCount,
  );
  const appendMessages = observability.meter.counter(M.append.messages);
  const aggregateDuration = observability.meter.duration(M.aggregate.duration);

  const logFailure = (
    scope: ObservabilityScope,
    span: SpanDefinitionWithoutTarget<TelemetryName>,
    streamName: string,
    error: unknown,
    options: OperationObservabilityOptions | undefined,
  ) => {
    if (options?.scope) return;
    scope.log(
      LogEvent(
        `${span.operation}.exception`,
        {
          body: 'Stream operation failed',
          error: asError(error),
          attributes: { [A.stream.name]: streamName },
        },
        { level: exceptionLogLevel(error) },
      ),
    );
  };

  return {
    instrumentRead: async <
      EventType extends Event,
      ReadEventMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
    >(
      streamName: string,
      fn: (
        scope: ObservabilityScope,
      ) => Promise<ReadStreamResult<EventType, ReadEventMetadataType>>,
      options?: OperationObservabilityOptions,
    ): Promise<ReadStreamResult<EventType, ReadEventMetadataType>> => {
      const timer = readDuration.startTimer();
      let failure: { error: unknown } | undefined;
      try {
        return await startScope(
          EmmettSpans.stream.read,
          async (scope) => {
            try {
              const result = await fn(scope);
              const events: ReadEvent<EventType, ReadEventMetadataType>[] =
                result.events;
              scope.setAttributes({
                [A.stream.read.message.count]: events.length,
                [A.stream.read.message.types]: [
                  ...new Set(events.map((e) => e.type)),
                ],
              });
              readMessageCount.record(events.length);
              for (const event of events) {
                readMessages.add(1, { [A.message.type]: event.type });
              }
              return result;
            } catch (error) {
              failure = { error };
              logFailure(
                scope,
                EmmettSpans.stream.read,
                streamName,
                error,
                options,
              );
              throw error;
            }
          },
          withOperationAttributes(options, {
            [A.stream.name]: streamName,
            [A.stream.operation]: 'read',
          }),
        );
      } finally {
        timer.stop(failureAttributes(failure));
      }
    },

    instrumentAppend: async <
      Result extends AppendToStreamResult,
      EventType extends Event = Event,
    >(
      streamName: string,
      events: EventType[],
      fn: (scope: ObservabilityScope) => Promise<Result>,
      options?: OperationObservabilityOptions,
    ): Promise<Result> => {
      const timer = appendDuration.startTimer();
      let failure: { error: unknown } | undefined;
      try {
        return await startScope(
          EmmettSpans.stream.append,
          async (scope) => {
            try {
              const result = await fn(scope);
              scope.setAttributes({
                [A.stream.version.after]: Number(
                  result.nextExpectedStreamVersion,
                ),
              });
              appendMessageCount.record(events.length);
              for (const event of events) {
                appendMessages.add(1, { [A.message.type]: event.type });
              }
              return result;
            } catch (error) {
              failure = { error };
              logFailure(
                scope,
                EmmettSpans.stream.append,
                streamName,
                error,
                options,
              );
              throw error;
            }
          },
          withOperationAttributes(options, {
            [A.stream.name]: streamName,
            [A.stream.operation]: 'append',
            [A.stream.append.message.count]: events.length,
          }),
        );
      } finally {
        timer.stop(failureAttributes(failure));
      }
    },

    instrumentAggregate: async <Result extends AggregateStreamResult<unknown>>(
      streamName: string,
      fn: (scope: ObservabilityScope) => Promise<Result>,
      options?: OperationObservabilityOptions,
    ): Promise<Result> => {
      const timer = aggregateDuration.startTimer();
      let failure: { error: unknown } | undefined;
      try {
        return await startScope(
          EmmettSpans.stream.aggregate,
          async (scope) => {
            try {
              const result = await fn(scope);
              scope.setAttributes({
                [A.stream.version.after]: Number(result.currentStreamVersion),
              });
              return result;
            } catch (error) {
              failure = { error };
              logFailure(
                scope,
                EmmettSpans.stream.aggregate,
                streamName,
                error,
                options,
              );
              throw error;
            }
          },
          withOperationAttributes(options, {
            [A.stream.name]: streamName,
            [A.stream.operation]: 'aggregate',
          }),
        );
      } finally {
        timer.stop(failureAttributes(failure));
      }
    },
  };
};
