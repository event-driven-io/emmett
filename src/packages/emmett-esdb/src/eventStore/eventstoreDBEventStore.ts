import {
  ExpectedVersionConflictError,
  NO_CONCURRENCY_CHECK,
  STREAM_DOES_NOT_EXIST,
  STREAM_EXISTS,
  assertExpectedVersionMatchesCurrent,
  asyncDisposable,
  bigIntProcessorCheckpoint,
  eventStoreCollector,
  eventStoreObservability,
  mergeObservability,
  prepareMessagesToAppend,
  resolveSchemaVersion,
  upcastRecordedMessage,
  systemClock,
  toTimestamp,
  withoutSchemaVersion,
  withOperationScope,
  type AggregateStreamOptions,
  type AggregateStreamResultWithGlobalPosition,
  type AnyMessage,
  type AppendToStreamOptions,
  type AppendToStreamResultWithGlobalPosition,
  type Clock,
  type Closeable,
  type Event,
  type EventStore,
  type EventStoreObservabilityConfig,
  type ExpectedStreamVersion,
  type Message,
  type ProcessorCheckpoint,
  type ReadEvent,
  type ReadEventMetadataWithGlobalPosition,
  type ReadStreamOptions,
  type ReadStreamResult,
  type RecordedMessage,
  type StreamExistsResult,
} from '@event-driven-io/emmett';
import type { EventStoreDBClient } from '@eventstore/db-client';
import {
  ANY,
  BACKWARDS,
  END,
  STREAM_EXISTS as ESDB_STREAM_EXISTS,
  NO_STREAM,
  StreamNotFoundError,
  WrongExpectedVersionError,
  jsonEvent,
  type AppendExpectedRevision,
  type ReadStreamOptions as ESDBReadStreamOptions,
  type ResolvedEvent,
} from '@eventstore/db-client';
import {
  $all,
  eventStoreDBEventStoreConsumer,
  type EventStoreDBEventStoreConsumer,
  type EventStoreDBEventStoreConsumerConfig,
  type EventStoreDBEventStoreConsumerType,
} from './consumers';

const toEventStoreDBReadOptions = <
  EventType extends Event,
  EventPayloadType extends Event = EventType,
>(
  options: ReadStreamOptions<EventType, EventPayloadType> | undefined,
): ESDBReadStreamOptions | undefined => {
  return options
    ? {
        fromRevision: 'from' in options ? options.from : undefined,
        maxCount:
          'maxCount' in options
            ? options.maxCount
            : 'to' in options
              ? options.to
              : undefined,
      }
    : undefined;
};

export const EventStoreDBEventStoreDefaultStreamVersion = -1n;

export type EventStoreDBReadEventMetadata = ReadEventMetadataWithGlobalPosition;

export type EventStoreDBReadEvent<EventType extends Event = Event> = ReadEvent<
  EventType,
  EventStoreDBReadEventMetadata
>;

/**
 * An event store on an EventStoreDB client you created. Close it with
 * `close()` or `await using` to close the consumers it created. It leaves
 * your client open.
 */
export interface EventStoreDBEventStore
  extends
    EventStore<EventStoreDBReadEventMetadata>,
    Closeable,
    AsyncDisposable {
  appendToStream<
    EventType extends Event,
    EventPayloadType extends Event = EventType,
  >(
    streamName: string,
    events: EventType[],
    options?: AppendToStreamOptions<EventType, EventPayloadType>,
  ): Promise<AppendToStreamResultWithGlobalPosition>;
  consumer<ConsumerMessageType extends Message = AnyMessage>(
    options?: EventStoreDBEventStoreConsumerConfig<ConsumerMessageType>,
  ): EventStoreDBEventStoreConsumer<ConsumerMessageType>;
}

export type EventStoreDBEventStoreOptions = {
  observability?: EventStoreObservabilityConfig;
  clock?: Clock;
};

const readStreamRevision = async (
  eventStore: EventStoreDBClient,
  streamName: string,
): Promise<bigint | null> => {
  let revision: bigint | null = null;

  try {
    for await (const { event } of eventStore.readStream(streamName, {
      direction: BACKWARDS,
      fromRevision: END,
      maxCount: 1,
    })) {
      if (event) revision = event.revision;
    }
  } catch (error) {
    if (!(error instanceof StreamNotFoundError)) throw error;
  }

  return revision;
};

export const getEventStoreDBEventStore = (
  eventStore: EventStoreDBClient,
  storeOptions?: EventStoreDBEventStoreOptions,
): EventStoreDBEventStore => {
  const observability = eventStoreObservability(storeOptions);
  const generateMessageId = (input: { streamName: string; message: Message }) =>
    observability.contextGenerator.generateMessageId(input);
  const collector = eventStoreCollector(observability, {
    destination: { name: $all },
  });
  const clock = storeOptions?.clock ?? systemClock;
  const consumers = new Set<Closeable>();

  const storeResource = asyncDisposable({
    close: async () => {
      await Promise.all([...consumers].map((consumer) => consumer.close()));
    },
  });

  const store: EventStoreDBEventStore = {
    ...storeResource,
    async aggregateStream<
      State,
      EventType extends Event,
      EventPayloadType extends Event = EventType,
    >(
      streamName: string,
      options: AggregateStreamOptions<
        State,
        EventType,
        EventStoreDBReadEventMetadata,
        EventPayloadType
      >,
    ): Promise<AggregateStreamResultWithGlobalPosition<State>> {
      return collector.instrumentAggregate(
        streamName,
        async (scope) => {
          const { evolve, initialState, read } = options;

          const expectedStreamVersion = read?.expectedStreamVersion;
          let state = initialState();

          const readResult = await collector.instrumentRead<
            EventType,
            EventStoreDBReadEventMetadata
          >(
            streamName,
            async () => {
              const events: ReadEvent<
                EventType,
                EventStoreDBReadEventMetadata
              >[] = [];
              let currentStreamVersion: bigint =
                EventStoreDBEventStoreDefaultStreamVersion;

              try {
                for await (const resolvedEvent of eventStore.readStream<EventPayloadType>(
                  streamName,
                  toEventStoreDBReadOptions(read),
                )) {
                  const { event } = resolvedEvent;
                  if (!event) continue;

                  const readEvent = upcastRecordedMessage(
                    mapFromESDBEvent<EventPayloadType>(resolvedEvent),
                    read?.schema?.versioning,
                  );

                  events.push(readEvent);
                  currentStreamVersion = event.revision;
                }
              } catch (error) {
                if (!(error instanceof StreamNotFoundError)) {
                  throw error;
                }
              }

              return {
                currentStreamVersion,
                events,
                streamExists: events.length > 0,
              };
            },
            withOperationScope(scope, read?.observability),
          );

          assertExpectedVersionMatchesCurrent(
            readResult.currentStreamVersion,
            expectedStreamVersion,
            EventStoreDBEventStoreDefaultStreamVersion,
          );

          for (const event of readResult.events) {
            state = evolve(state, event);
          }

          const lastEvent =
            readResult.events.length > 0
              ? readResult.events[readResult.events.length - 1]
              : undefined;
          const lastEventGlobalPosition: ProcessorCheckpoint | undefined =
            lastEvent?.metadata.checkpoint ?? undefined;

          return readResult.streamExists
            ? {
                currentStreamVersion: readResult.currentStreamVersion,
                lastEventGlobalPosition: lastEventGlobalPosition!,
                state,
                streamExists: true,
              }
            : {
                currentStreamVersion: readResult.currentStreamVersion,
                state,
                streamExists: false,
              };
        },
        options.observability,
      );
    },

    readStream: async <
      EventType extends Event,
      EventPayloadType extends Event = EventType,
    >(
      streamName: string,
      options?: ReadStreamOptions<EventType, EventPayloadType>,
    ): Promise<ReadStreamResult<EventType, EventStoreDBReadEventMetadata>> =>
      collector.instrumentRead(
        streamName,
        async () => {
          const events: ReadEvent<EventType, EventStoreDBReadEventMetadata>[] =
            [];

          let currentStreamVersion: bigint =
            EventStoreDBEventStoreDefaultStreamVersion;

          try {
            for await (const resolvedEvent of eventStore.readStream<EventPayloadType>(
              streamName,
              toEventStoreDBReadOptions(options),
            )) {
              const { event } = resolvedEvent;
              if (!event) continue;
              events.push(
                upcastRecordedMessage(
                  mapFromESDBEvent<EventPayloadType>(resolvedEvent),
                  options?.schema?.versioning,
                ),
              );

              currentStreamVersion = event.revision;
            }
          } catch (error) {
            if (!(error instanceof StreamNotFoundError)) throw error;

            return {
              currentStreamVersion,
              events: [],
              streamExists: false,
            };
          }

          const readsPart =
            options?.from !== undefined ||
            options?.to !== undefined ||
            options?.maxCount !== undefined;

          if (!readsPart)
            return { currentStreamVersion, events, streamExists: true };

          const streamRevision = await readStreamRevision(
            eventStore,
            streamName,
          );

          return streamRevision !== null
            ? {
                currentStreamVersion: streamRevision,
                events,
                streamExists: true,
              }
            : { currentStreamVersion, events: [], streamExists: false };
        },
        options?.observability,
      ),

    appendToStream: async <
      EventType extends Event,
      EventPayloadType extends Event = EventType,
    >(
      streamName: string,
      events: EventType[],
      options?: AppendToStreamOptions<EventType, EventPayloadType>,
    ): Promise<AppendToStreamResultWithGlobalPosition> =>
      collector.instrumentAppend(
        streamName,
        events,
        async (scope) => {
          try {
            const prepared = prepareMessagesToAppend(streamName, events, {
              clock,
              generateMessageId,
              versioning: options?.schema?.versioning,
            });
            const traceContexts = await scope.recordMessages(prepared);
            const serializedEvents = prepared.map((message, index) =>
              jsonEvent({
                type: message.type,
                data: message.data,
                id: message.metadata.messageId,
                metadata: {
                  ...message.metadata,
                  ...traceContexts[index],
                  kind: message.kind,
                  schemaVersion: message.schemaVersion,
                },
              }),
            );

            const expectedRevision = toExpectedRevision(
              options?.expectedStreamVersion,
            );

            const appendResult = await eventStore.appendToStream(
              streamName,
              serializedEvents,
              {
                expectedRevision,
              },
            );

            return {
              nextExpectedStreamVersion: appendResult.nextExpectedRevision,
              lastEventGlobalPosition: bigIntProcessorCheckpoint(
                appendResult.position!.commit,
              ),
              createdNewStream:
                appendResult.nextExpectedRevision ===
                BigInt(serializedEvents.length) - 1n,
            };
          } catch (error) {
            if (error instanceof WrongExpectedVersionError) {
              throw new ExpectedVersionConflictError(
                error.actualVersion === NO_STREAM
                  ? EventStoreDBEventStoreDefaultStreamVersion
                  : error.actualVersion,
                toExpectedVersion(error.expectedVersion),
              );
            }

            throw error;
          }
        },
        options?.observability,
      ),

    consumer: <ConsumerMessageType extends Message = AnyMessage>(
      consumerOptions?: EventStoreDBEventStoreConsumerConfig<ConsumerMessageType>,
    ): EventStoreDBEventStoreConsumer<ConsumerMessageType> => {
      const consumer = eventStoreDBEventStoreConsumer<ConsumerMessageType>({
        ...(consumerOptions ?? {}),
        clock: consumerOptions?.clock ?? storeOptions?.clock,
        observability: mergeObservability(
          storeOptions?.observability,
          consumerOptions?.observability,
        ),
        client: eventStore,
        messageStore: store,
      });
      consumers.add(consumer);
      return consumer;
    },

    streamExists: async (streamName: string): Promise<StreamExistsResult> => {
      try {
        let exists = false;

        for await (const { event } of eventStore.readStream(streamName, {
          maxCount: 1,
        })) {
          if (event) exists = true;
        }

        return exists;
      } catch (error) {
        if (error instanceof StreamNotFoundError) {
          return false;
        }

        throw error;
      }
    },

    //streamEvents: streamEvents(eventStore),
  };

  return store;
};

const getESDBCheckpoint = <MessageType extends AnyMessage = AnyMessage>(
  resolvedEvent: ResolvedEvent<MessageType>,
  from?: EventStoreDBEventStoreConsumerType,
): bigint => {
  return !from || from?.stream === $all
    ? (resolvedEvent.link?.position?.commit ??
        resolvedEvent.event?.position?.commit)!
    : (resolvedEvent.link?.revision ?? resolvedEvent.event!.revision);
};

export const mapFromESDBEvent = <MessageType extends AnyMessage = AnyMessage>(
  resolvedEvent: ResolvedEvent<MessageType>,
  from?: EventStoreDBEventStoreConsumerType,
): RecordedMessage<MessageType, EventStoreDBReadEventMetadata> => {
  const event = resolvedEvent.event!;
  const globalPosition =
    event.position?.commit ?? resolvedEvent.link?.position?.commit;
  const { kind, ...storedMetadata } = (event.metadata ?? {}) as Record<
    string,
    unknown
  >;

  return <RecordedMessage<MessageType, EventStoreDBReadEventMetadata>>{
    type: event.type,
    data: event.data,
    kind: kind ?? 'Event',
    schemaVersion: resolveSchemaVersion(storedMetadata.schemaVersion),
    metadata: {
      ...withoutSchemaVersion(storedMetadata),
      timestamp: toTimestamp(storedMetadata.timestamp) ?? event.created,
      eventId: event.id,
      streamName: event.streamId,
      streamPosition: event.revision,
      ...(globalPosition !== undefined
        ? { globalPosition: bigIntProcessorCheckpoint(globalPosition) }
        : {}),
      checkpoint: bigIntProcessorCheckpoint(
        getESDBCheckpoint(resolvedEvent, from),
      ),
    },
  };
};

const toExpectedRevision = (
  expected: ExpectedStreamVersion | undefined,
): AppendExpectedRevision => {
  if (expected === undefined) return ANY;

  if (expected === NO_CONCURRENCY_CHECK) return ANY;

  if (
    expected === STREAM_DOES_NOT_EXIST ||
    expected === EventStoreDBEventStoreDefaultStreamVersion
  )
    return NO_STREAM;

  if (expected == STREAM_EXISTS) return ESDB_STREAM_EXISTS;

  return expected as bigint;
};

const toExpectedVersion = (
  expected: AppendExpectedRevision | undefined,
): ExpectedStreamVersion => {
  if (expected === undefined) return NO_CONCURRENCY_CHECK;

  if (expected === ANY) return NO_CONCURRENCY_CHECK;

  if (expected == NO_STREAM) return STREAM_DOES_NOT_EXIST;

  if (expected == ESDB_STREAM_EXISTS) return STREAM_EXISTS;

  return expected;
};
