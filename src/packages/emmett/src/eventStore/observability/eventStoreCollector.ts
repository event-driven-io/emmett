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
  AnyRecordedMessageMetadata,
  Event,
  Message,
  ReadEvent,
  RecordedMessage,
} from '../../typing';
import { toTimestamp } from '../../validation';
import {
  downcastRecordedMessage,
  type MessageDowncast,
} from '../versioning/downcasting';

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

export type MessageCreationContext = {
  traceId: string;
  spanId: string;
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
          error,
          attributes: { [A.stream.name]: streamName },
        },
        { level: exceptionLogLevel(error) },
      ),
    );
  };

  const messageCreationContext = (
    scope: ObservabilityScope,
    streamName: string,
    messageId: string,
    message: Message & { metadata?: unknown },
    writtenTo?: Pick<MessageSource, 'name' | 'partition'>,
  ): Promise<MessageCreationContext> => {
    const existing = traceContextOf(message);
    if (existing) return Promise.resolve(existing);

    if (observability.spanPerAppendedMessage === false) {
      const { traceId, spanId } = scope.context;
      return Promise.resolve({ traceId, spanId });
    }

    if (
      isNoopTracer(observability.tracer) &&
      !observability.includeMessagePayloads &&
      observability.messageAttributes === undefined
    ) {
      return Promise.resolve({
        traceId: scope.context.traceId,
        spanId: observability.contextGenerator.generateSpanId(),
      });
    }

    const span = EmmettSpans.stream.message.append;
    const { attributes, logFailure } = messageSpanAttributes(
      observability,
      message,
    );
    return scope.scope(
      span,
      (createScope) => {
        logFailure(createScope, span);
        const { traceId, spanId } = createScope.context;
        return Promise.resolve({ traceId, spanId });
      },
      {
        target: message.type,
        attributes: {
          ...attributes,
          [A.message.id]: messageId,
          [A.message.type]: message.type,
          [A.stream.name]: streamName,
          [MessagingAttributes.system.name]: MessagingSystemName,
          [MessagingAttributes.operation.name]: 'append',
          [MessagingAttributes.operation.type]: 'create',
          [MessagingAttributes.message.id]: messageId,
          ...messageSourceAttributes(writtenTo),
        },
      },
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

    messageCreationContext,

    prepareMessagesToAppend: async <
      MessageType extends Message,
      MessagePayloadType extends Message = MessageType,
      RecordedMessageMetadataType extends AnyRecordedMessageMetadata =
        AnyRecordedMessageMetadata,
    >(
      scope: ObservabilityScope,
      streamName: string,
      events: MessageType[],
      options: {
        writtenTo?: Pick<MessageSource, 'name' | 'partition'>;
        timestamp: Date;
        versioning?: {
          downcast?: MessageDowncast<
            MessageType,
            MessagePayloadType,
            RecordedMessageMetadataType
          >;
        };
      },
    ): Promise<
      {
        storedEvent: RecordedMessage<
          MessagePayloadType,
          RecordedMessageMetadataType
        >;
        messageId: string;
        traceId: string;
        spanId: string;
        timestamp: Date;
      }[]
    > => {
      const prepared: {
        storedEvent: RecordedMessage<
          MessagePayloadType,
          RecordedMessageMetadataType
        >;
        messageId: string;
        traceId: string;
        spanId: string;
        timestamp: Date;
      }[] = [];

      for (const event of events) {
        const storedEvent = downcastRecordedMessage(event, options.versioning);
        const storedMetadata = storedEvent.metadata as
          { messageId?: string; timestamp?: unknown } | undefined;
        const messageId =
          storedMetadata?.messageId ??
          observability.contextGenerator.generateMessageId({
            streamName,
            message: event,
          });
        const { traceId, spanId } = await messageCreationContext(
          scope,
          streamName,
          messageId,
          storedEvent,
          options.writtenTo,
        );
        prepared.push({
          storedEvent,
          messageId,
          traceId,
          spanId,
          timestamp:
            toTimestamp(storedMetadata?.timestamp) ?? options.timestamp,
        });
      }

      return prepared;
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
