import {
  defaultObservabilityContextGenerator,
  MessagingAttributes,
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
import type {
  AggregateStreamResult,
  AppendToStreamResult,
  ReadStreamResult,
} from '..';
import {
  EmmettAttributes,
  EmmettMetrics,
  EmmettSpans,
  MessagingSystemName,
  type EmmettObservabilityConfig,
  type OperationObservabilityOptions,
  withOperationAttributes,
} from '../../observability';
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
  const M = MessagingAttributes;
  const streamReadingDuration = observability.meter.histogram(
    EmmettMetrics.stream.readingDuration,
    { unit: 'ms' },
  );
  const streamReadingSize = observability.meter.histogram(
    EmmettMetrics.stream.readingSize,
    { unit: '{event}' },
  );
  const eventReadingCount = observability.meter.counter(
    EmmettMetrics.event.read,
    { unit: '{event}' },
  );
  const streamAppendingDuration = observability.meter.histogram(
    EmmettMetrics.stream.appendingDuration,
    { unit: 'ms' },
  );
  const streamAppendingSize = observability.meter.histogram(
    EmmettMetrics.stream.appendingSize,
    { unit: '{event}' },
  );
  const eventAppendingCount = observability.meter.counter(
    EmmettMetrics.event.appended,
    { unit: '{event}' },
  );
  const streamAggregatingDuration = observability.meter.histogram(
    EmmettMetrics.stream.aggregatingDuration,
    { unit: 'ms' },
  );
  const readAttributes = (streamName: string): Record<string, unknown> => ({
    [A.stream.operation]: 'read',
    [A.stream.name]: streamName,
    [M.operation.type]: 'receive',
    [M.destination.name]: streamName,
    [M.system]: MessagingSystemName,
  });

  const readStream = <
    EventType extends Event,
    ReadEventMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
  >(
    fn: (
      scope: ObservabilityScope,
    ) => Promise<ReadStreamResult<EventType, ReadEventMetadataType>>,
  ) => {
    const start = Date.now();
    return async (
      scope: ObservabilityScope,
    ): Promise<ReadStreamResult<EventType, ReadEventMetadataType>> => {
      let status = 'success';
      try {
        const result = await fn(scope);
        const events: ReadEvent<EventType, ReadEventMetadataType>[] =
          result.events;
        scope.setAttributes({
          [A.stream.read.status]: status,
          [A.stream.read.eventCount]: events.length,
          [A.stream.read.eventTypes]: [...new Set(events.map((e) => e.type))],
        });
        streamReadingSize.record(events.length, {
          [A.stream.read.status]: status,
        });
        for (const event of events) {
          eventReadingCount.add(1, { [A.event.type]: event.type });
        }
        return result;
      } catch (err) {
        status = 'failure';
        scope.setAttributes({ [A.stream.read.status]: status });
        throw err;
      } finally {
        streamReadingDuration.record(Date.now() - start, {
          [A.stream.read.status]: status,
        });
      }
    };
  };

  return {
    instrumentRead: <
      EventType extends Event,
      ReadEventMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
    >(
      streamName: string,
      fn: (
        scope: ObservabilityScope,
      ) => Promise<ReadStreamResult<EventType, ReadEventMetadataType>>,
      options?: OperationObservabilityOptions,
    ): Promise<ReadStreamResult<EventType, ReadEventMetadataType>> => {
      return startScope(
        EmmettSpans.stream.read,
        readStream(fn),
        withOperationAttributes(options, readAttributes(streamName)),
      );
    },

    instrumentAppend: <
      Result extends AppendToStreamResult,
      EventType extends Event = Event,
    >(
      streamName: string,
      events: EventType[],
      fn: (scope: ObservabilityScope) => Promise<Result>,
      options?: OperationObservabilityOptions,
    ): Promise<Result> => {
      const start = Date.now();
      return startScope(
        EmmettSpans.stream.append,
        async (scope) => {
          const { correlationId, causationId } = scope.context;
          scope.setAttributes({
            [M.message.correlationId]: correlationId,
            ...(causationId ? { [M.message.causationId]: causationId } : {}),
          });
          let status = 'success';
          try {
            const result = await fn(scope);
            scope.setAttributes({
              [A.stream.append.status]: status,
              [A.stream.versionAfter]: Number(result.nextExpectedStreamVersion),
            });
            streamAppendingSize.record(events.length, {
              [A.stream.append.status]: status,
            });
            for (const event of events) {
              eventAppendingCount.add(1, { [A.event.type]: event.type });
            }
            return result;
          } catch (err) {
            status = 'failure';
            scope.setAttributes({ [A.stream.append.status]: status });
            throw err;
          } finally {
            streamAppendingDuration.record(Date.now() - start, {
              [A.stream.append.status]: status,
            });
          }
        },
        withOperationAttributes(options, {
          [A.stream.operation]: 'append',
          [A.stream.name]: streamName,
          [A.stream.append.batchSize]: events.length,
          [M.operation.type]: 'send',
          [M.batch.messageCount]: events.length,
          [M.destination.name]: streamName,
          [M.system]: MessagingSystemName,
        }),
      );
    },

    instrumentAggregate: <Result extends AggregateStreamResult<unknown>>(
      streamName: string,
      fn: (scope: ObservabilityScope) => Promise<Result>,
      options?: OperationObservabilityOptions,
    ): Promise<Result> => {
      const start = Date.now();
      return startScope(
        EmmettSpans.stream.aggregate,
        async (scope) => {
          let status = 'success';
          try {
            const result = await fn(scope);
            scope.setAttributes({
              [A.stream.aggregate.status]: status,
              [A.stream.versionAfter]: Number(result.currentStreamVersion),
            });
            return result;
          } catch (err) {
            status = 'failure';
            scope.setAttributes({ [A.stream.aggregate.status]: status });
            throw err;
          } finally {
            streamAggregatingDuration.record(Date.now() - start, {
              [A.stream.aggregate.status]: status,
            });
          }
        },
        withOperationAttributes(options, {
          [A.stream.operation]: 'aggregate',
          [A.stream.name]: streamName,
          [M.operation.type]: 'process',
          [M.destination.name]: streamName,
          [M.system]: MessagingSystemName,
        }),
      );
    },
  };
};
