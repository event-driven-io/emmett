import {
  defaultObservabilityContextGenerator,
  isNoopTracer,
  LogEvent,
  noopLogger,
  noopMeter,
  noopTracer,
  ObservabilityScope,
  type AttributeTarget,
  type Logger,
  type Meter,
  type ObservabilityContext,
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
  MessagingAttributes,
  MessagingSystemName,
  type EmmettObservabilityConfig,
  type OperationObservabilityOptions,
  withOperationAttributes,
} from '../../observability';
import {
  exceptionLogLevel,
  failureAttributes,
} from '../../observability/failures';
import { mergeWithDefaultObservability } from '../../observability/defaultObservability';
import {
  messageSpanAttributes,
  messageSpanObservability,
  type ResolvedMessageSpanObservability,
} from '../../observability/messagePayloads';
import { traceContextOf } from '../../observability/messageTraceContext';
import { messageSourceAttributes } from '../../observability/messageSourceAttributes';
import type { MessageSource } from '../../consumers/messageSources/messageSource';
import type {
  AnyReadEventMetadata,
  Event,
  Message,
  ReadEvent,
} from '../../typing';

export type EventStoreObservabilityConfig = Pick<
  EmmettObservabilityConfig,
  | 'tracer'
  | 'meter'
  | 'logger'
  | 'contextGenerator'
  | 'attributeTarget'
  | 'includeMessagePayloads'
  | 'messageAttributes'
  | 'spanPerAppendedMessage'
>;

export type ResolvedEventStoreObservability =
  ResolvedMessageSpanObservability & {
    tracer: Tracer;
    meter: Meter;
    logger: Logger;
    contextGenerator: ObservabilityContextGenerator;
    attributeTarget: AttributeTarget;
    attributePrefix?: 'emmett';
    spanPerAppendedMessage?: boolean;
  };

export type EventStoreDestination = Pick<MessageSource, 'name' | 'partition'>;

export type AppendObservabilityOptions = OperationObservabilityOptions & {
  destination?: EventStoreDestination;
};

export type AppendObservabilityScope = ObservabilityScope & {
  recordMessages: (
    messages: ReadonlyArray<Message & { metadata?: unknown }>,
  ) => Promise<ObservabilityContext[]>;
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
    spanPerAppendedMessage: observability?.spanPerAppendedMessage ?? true,
    ...messageSpanObservability(observability),
  };
};

/**
 * Records the spans and metrics of event store operations, such as reads,
 * appends and close.
 */
export const eventStoreCollector = (
  observability: ResolvedEventStoreObservability,
  collectorOptions?: { destination?: EventStoreDestination },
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
          error,
          attributes: { [A.stream.name]: streamName },
        },
        { level: exceptionLogLevel(error) },
      ),
    );
  };

  const recordMessage = (
    scope: ObservabilityScope,
    streamName: string,
    message: Message & { metadata?: unknown },
    destination: EventStoreDestination | undefined,
    hasCallerScope: boolean,
  ): Promise<ObservabilityContext> => {
    const meta = message.metadata as Record<string, unknown> | undefined;
    const baseContext = () => {
      const ctx = scope.context;
      return {
        correlationId:
          typeof meta?.correlationId === 'string'
            ? meta.correlationId
            : ctx.correlationId,
        causationId:
          typeof meta?.causationId === 'string'
            ? meta.causationId
            : ctx.causationId,
      };
    };

    const existing = traceContextOf(message);
    if (existing) return Promise.resolve({ ...baseContext(), ...existing });

    if (observability.spanPerAppendedMessage === false) {
      const { traceId, spanId } = scope.context;
      return Promise.resolve({ ...baseContext(), traceId, spanId });
    }

    if (
      !hasCallerScope &&
      isNoopTracer(observability.tracer) &&
      !observability.includeMessagePayloads &&
      observability.messageAttributes === undefined
    ) {
      return Promise.resolve({
        ...baseContext(),
        traceId: scope.context.traceId,
        spanId: observability.contextGenerator.generateSpanId(),
      });
    }

    const span = EmmettSpans.stream.message.append;
    const { attributes, logFailure } = messageSpanAttributes(
      observability,
      message,
    );
    const messageId =
      typeof meta?.messageId === 'string' ? meta.messageId : undefined;
    return scope.scope(
      span,
      (createScope) => {
        logFailure(createScope, span);
        const { traceId, spanId } = createScope.context;
        return Promise.resolve({ ...baseContext(), traceId, spanId });
      },
      {
        target: message.type,
        attributes: {
          ...attributes,
          ...(messageId !== undefined
            ? {
                [A.message.id]: messageId,
                [MessagingAttributes.message.id]: messageId,
              }
            : {}),
          [A.message.type]: message.type,
          [A.stream.name]: streamName,
          [MessagingAttributes.system.name]: MessagingSystemName,
          [MessagingAttributes.operation.name]: 'append',
          [MessagingAttributes.operation.type]: 'create',
          ...messageSourceAttributes(destination),
        },
      },
    );
  };

  const makeAppendScope = (
    scope: ObservabilityScope,
    streamName: string,
    destination: EventStoreDestination | undefined,
    hasCallerScope: boolean,
  ): AppendObservabilityScope => ({
    meter: scope.meter,
    setAttributes: (attrs, opts) => scope.setAttributes(attrs, opts),
    setStatus: (status, opts) => scope.setStatus(status, opts),
    scope: ((...args: Parameters<ObservabilityScope['scope']>) =>
      (
        scope.scope as (
          ...scopeArgs: Parameters<ObservabilityScope['scope']>
        ) => Promise<unknown>
      )(...args)) as ObservabilityScope['scope'],
    log: scope.log,
    addLink: (link) => scope.addLink(link),
    get context() {
      return scope.context;
    },
    recordMessages: async (messages) => {
      if (messages.length === 0) return [];
      const contexts: ObservabilityContext[] = [];
      for (const message of messages) {
        contexts.push(
          await recordMessage(
            scope,
            streamName,
            message,
            destination,
            hasCallerScope,
          ),
        );
      }
      return contexts;
    },
  });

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
      fn: (scope: AppendObservabilityScope) => Promise<Result>,
      options?: AppendObservabilityOptions,
    ): Promise<Result> => {
      const { destination, ...operationOptions } = options ?? {};
      const resolvedDestination = destination ?? collectorOptions?.destination;
      const timer = appendDuration.startTimer();
      let failure: { error: unknown } | undefined;
      try {
        return await startScope(
          EmmettSpans.stream.append,
          async (scope) => {
            try {
              const result = await fn(
                makeAppendScope(
                  scope,
                  streamName,
                  resolvedDestination,
                  operationOptions.scope !== undefined,
                ),
              );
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
                options ? operationOptions : undefined,
              );
              throw error;
            }
          },
          withOperationAttributes(options ? operationOptions : undefined, {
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

    /**
     * Runs the close of an event store in an `emmett.event_store.close` span.
     */
    instrumentClose: (
      fn: (scope: ObservabilityScope) => Promise<void>,
    ): Promise<void> => startScope(EmmettSpans.eventStore.close, fn),
  };
};
