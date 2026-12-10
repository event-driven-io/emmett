import { inMemoryMessageSource } from '../consumers/inMemoryMessageSource';
import {
  boundedMessageQueue,
  type BoundedMessageQueue,
  type MessageSource,
} from '../consumers/messageSources';
import {
  getInMemoryDatabase,
  type InMemoryDatabase,
} from '../database/inMemoryDatabase';
import { mergeObservability, withOperationScope } from '../observability';
import {
  bigIntProcessorCheckpoint,
  getCheckpoint,
  type InMemoryProjectorOptions,
} from '../processors';
import type {
  ProjectionHandlingType,
  ProjectionRegistration,
} from '../projections';
import {
  defaultTag,
  emmettPrefix,
  type AnyEvent,
  type AnyMessage,
  type CombinedReadEventMetadata,
  type Event,
  type Message,
  type MessageHandlerContext,
  type ReadEvent,
  type ReadEventMetadataWithGlobalPosition,
} from '../typing';
import { systemClock, type Clock } from '../taskProcessing/clock';
import { toTimestamp } from '../validation';
import { tryPublishMessagesAfterCommit } from './afterCommit';
import {
  inMemoryEventStoreConsumer,
  type InMemoryEventStoreConsumer,
  type InMemoryEventStoreConsumerConfig,
} from './consumers';
import type {
  AggregateStreamOptions,
  AggregateStreamResult,
  AppendToStreamOptions,
  AppendToStreamResultWithGlobalPosition,
  DefaultEventStoreOptions,
  EventStore,
  ReadStreamOptions,
  ReadStreamResult,
  StreamExistsResult,
} from './eventStore';
import { assertExpectedVersionMatchesCurrent } from './expectedVersion';
import {
  eventStoreCollector,
  eventStoreObservability,
  type EventStoreObservabilityConfig,
} from './observability';
import { handleInlineProjections } from './projections/handleInlineProjections';
import {
  downcastRecordedMessage,
  resolveSchemaVersion,
  upcastRecordedMessages,
  schemaVersionToAppend,
  withoutSchemaVersion,
} from './versioning';

export const InMemoryEventStoreDefaultStreamVersion = 0n;

export interface InMemoryEventStore extends EventStore<ReadEventMetadataWithGlobalPosition> {
  database: InMemoryDatabase;
  appendToStream<
    EventType extends Event,
    EventPayloadType extends Event = EventType,
  >(
    streamName: string,
    events: EventType[],
    options?: AppendToStreamOptions<EventType, EventPayloadType>,
  ): Promise<AppendToStreamResultWithGlobalPosition>;
  consumer<ConsumerMessageType extends Message = AnyMessage>(
    options?: InMemoryEventStoreConsumerConfig<ConsumerMessageType> & {
      includeAsyncProjections?: boolean;
    },
  ): InMemoryEventStoreConsumer<ConsumerMessageType>;
}

export type InMemoryReadEventMetadata = ReadEventMetadataWithGlobalPosition;

export type InMemoryProjectionHandlerContext = MessageHandlerContext<{
  database?: InMemoryDatabase;
}>;

const passedInTimestamp = (event: Event): Date | undefined =>
  'metadata' in event
    ? toTimestamp(
        (event.metadata as { timestamp?: unknown } | undefined)?.timestamp,
      )
    : undefined;

const inMemoryOrigin = {
  name: `${emmettPrefix}:in_memory`,
  partition: defaultTag,
};

export type InMemoryEventStoreOptions =
  DefaultEventStoreOptions<InMemoryEventStore> & {
    projections?: ProjectionRegistration<
      ProjectionHandlingType,
      InMemoryReadEventMetadata,
      InMemoryProjectionHandlerContext
    >[];
    database?: InMemoryDatabase;
    observability?: EventStoreObservabilityConfig;
    clock?: Clock;
  };

export type InMemoryReadEvent<EventType extends Event = Event> = ReadEvent<
  EventType,
  ReadEventMetadataWithGlobalPosition
>;

export const getInMemoryEventStore = (
  eventStoreOptions?: InMemoryEventStoreOptions,
): InMemoryEventStore => {
  const allEvents: InMemoryReadEvent[] = [];
  const subscriptions = new Set<BoundedMessageQueue<InMemoryReadEvent[]>>();

  const subscribeToAllEvents = () => {
    const appended = boundedMessageQueue<InMemoryReadEvent[]>();
    const closed = new AbortController();
    subscriptions.add(appended);

    return inMemoryMessageSource<Event, ReadEventMetadataWithGlobalPosition>({
      messages: (async function* () {
        yield allEvents;
        yield* appended.iterate(closed.signal);
      })(),
      readLastMessageCheckpoint: () =>
        allEvents.length > 0
          ? getCheckpoint(allEvents[allEvents.length - 1]!)
          : null,
      close: () => {
        subscriptions.delete(appended);
        closed.abort();
        return Promise.resolve();
      },
    });
  };

  const streamEvents = (streamName: string) =>
    allEvents.filter((event) => event.metadata.streamName === streamName);

  // Get the database instance to be used for projections
  const database = eventStoreOptions?.database || getInMemoryDatabase();

  // Extract inline projections from options
  const inlineProjections = (eventStoreOptions?.projections ?? [])
    .filter(({ type }) => type === 'inline')
    .map(({ projection }) => projection);
  const asyncProjections = (eventStoreOptions?.projections ?? [])
    .filter(({ type }) => type === 'async')
    .map(({ projection }) => projection);

  const observability = eventStoreObservability(eventStoreOptions);
  const clock = eventStoreOptions?.clock ?? systemClock;
  const collector = eventStoreCollector(observability);
  const readStreamFromMemory = <
    EventType extends Event,
    EventPayloadType extends Event = EventType,
  >(
    streamName: string,
    readOptions?: ReadStreamOptions<EventType, EventPayloadType>,
  ): Promise<
    ReadStreamResult<EventType, ReadEventMetadataWithGlobalPosition>
  > =>
    collector.instrumentRead(
      streamName,
      () => {
        const events = streamEvents(streamName);
        const currentStreamVersion = BigInt(events.length);

        assertExpectedVersionMatchesCurrent(
          currentStreamVersion,
          readOptions?.expectedStreamVersion,
          InMemoryEventStoreDefaultStreamVersion,
        );

        const from = Math.max(Number(readOptions?.from ?? 0n) - 1, 0);
        const to = Number(
          readOptions?.to ??
            (readOptions?.maxCount
              ? (readOptions.from ?? 0n) + readOptions.maxCount
              : events.length),
        );

        const resultEvents = upcastRecordedMessages<
          EventType,
          EventPayloadType,
          ReadEventMetadataWithGlobalPosition
        >(
          events.slice(from, to).map((recorded) => ({
            ...recorded,
            metadata: { ...recorded.metadata },
          })) as ReadEvent<
            EventPayloadType,
            ReadEventMetadataWithGlobalPosition
          >[],
          readOptions?.schema?.versioning,
        );

        return Promise.resolve({
          currentStreamVersion,
          events: resultEvents,
          streamExists: events.length > 0,
        });
      },
      readOptions?.observability,
    );

  // Create the event store object
  const eventStore: InMemoryEventStore = {
    database,
    async aggregateStream<
      State,
      EventType extends Event,
      EventPayloadType extends Event = EventType,
    >(
      streamName: string,
      options: AggregateStreamOptions<
        State,
        EventType,
        ReadEventMetadataWithGlobalPosition,
        EventPayloadType
      >,
    ): Promise<AggregateStreamResult<State>> {
      return collector.instrumentAggregate(
        streamName,
        async (scope) => {
          const { evolve, initialState, read } = options;

          const result = await readStreamFromMemory<
            EventType,
            EventPayloadType
          >(streamName, {
            ...(read ?? {}),
            observability: withOperationScope(scope, read?.observability),
          });

          const events = result?.events ?? [];

          const state = events.reduce((s, e) => evolve(s, e), initialState());

          return {
            currentStreamVersion:
              events[events.length - 1]?.metadata.streamPosition ??
              InMemoryEventStoreDefaultStreamVersion,
            state,
            streamExists: result.streamExists,
          };
        },
        options.observability,
      );
    },

    readStream: <
      EventType extends Event,
      EventPayloadType extends Event = EventType,
    >(
      streamName: string,
      readOptions?: ReadStreamOptions<EventType, EventPayloadType>,
    ): Promise<
      ReadStreamResult<EventType, ReadEventMetadataWithGlobalPosition>
    > => readStreamFromMemory(streamName, readOptions),

    appendToStream: <
      EventType extends Event,
      EventPayloadType extends Event = EventType,
    >(
      streamName: string,
      events: EventType[],
      options?: AppendToStreamOptions<EventType, EventPayloadType>,
    ): Promise<AppendToStreamResultWithGlobalPosition> => {
      return collector.instrumentAppend(
        streamName,
        events,
        async (scope) => {
          const context = scope.context;
          const appendedMessages: {
            storedEvent: EventPayloadType;
            messageId: string;
            traceId: string;
            spanId: string;
          }[] = [];
          for (const event of events) {
            const generatedMessageId =
              observability.contextGenerator.generateMessageId({
                streamName,
                message: event,
              });
            const storedEvent = downcastRecordedMessage(
              event,
              options?.schema?.versioning,
            );
            const storedMetadata = storedEvent.metadata as
              { messageId?: string } | undefined;
            const messageId = storedMetadata?.messageId ?? generatedMessageId;
            appendedMessages.push({
              storedEvent,
              messageId,
              ...(await collector.messageCreationContext(
                scope,
                streamName,
                messageId,
                storedEvent,
                inMemoryOrigin,
              )),
            });
          }

          const currentStreamVersion = BigInt(streamEvents(streamName).length);
          assertExpectedVersionMatchesCurrent(
            currentStreamVersion,
            options?.expectedStreamVersion,
            InMemoryEventStoreDefaultStreamVersion,
          );

          const allEventsCount = allEvents.length;
          const timestamp = new Date(clock.now());
          const storedEvents: ReadEvent<
            EventPayloadType,
            ReadEventMetadataWithGlobalPosition
          >[] = appendedMessages.map(
            ({ storedEvent, messageId, traceId, spanId }, index) => {
              const globalPosition = BigInt(allEventsCount + index + 1);
              const metadata: ReadEventMetadataWithGlobalPosition = {
                streamName,
                messageId,
                streamPosition: currentStreamVersion + BigInt(index + 1),
                globalPosition: bigIntProcessorCheckpoint(globalPosition),
                checkpoint: bigIntProcessorCheckpoint(globalPosition),
                correlationId: context.correlationId,
                causationId: context.causationId,
                traceId,
                spanId,
                timestamp: passedInTimestamp(storedEvent) ?? timestamp,
              };
              return {
                ...storedEvent,
                kind: storedEvent.kind ?? 'Event',
                schemaVersion: resolveSchemaVersion(
                  schemaVersionToAppend(
                    storedEvent.schemaVersion,
                    'metadata' in storedEvent
                      ? storedEvent.metadata
                      : undefined,
                  ),
                ),
                metadata: {
                  ...('metadata' in storedEvent
                    ? withoutSchemaVersion(storedEvent.metadata ?? {})
                    : {}),
                  ...metadata,
                } as CombinedReadEventMetadata<
                  EventPayloadType,
                  ReadEventMetadataWithGlobalPosition
                >,
              };
            },
          );

          const positionOfLastEventInTheStream = BigInt(
            storedEvents.slice(-1)[0]!.metadata.streamPosition,
          );

          allEvents.push(...storedEvents);
          for (const subscription of subscriptions)
            void subscription.push(storedEvents);
          const lastEventGlobalPosition = bigIntProcessorCheckpoint(
            BigInt(allEvents.length),
          );

          await handleInlineProjections({
            projections: inlineProjections,
            events: storedEvents,
            streamName,
            observabilityScope: scope,
            handle: (projection, matchingEvents, observabilityScope) =>
              projection.handle(matchingEvents, {
                database: eventStore.database,
                session: {},
                observabilityScope,
              }),
          });

          const result: AppendToStreamResultWithGlobalPosition = {
            nextExpectedStreamVersion: positionOfLastEventInTheStream,
            lastEventGlobalPosition,
            createdNewStream:
              currentStreamVersion === InMemoryEventStoreDefaultStreamVersion,
          };

          await tryPublishMessagesAfterCommit<InMemoryEventStore>(
            storedEvents,
            {
              ...eventStoreOptions?.hooks,
              observabilityScope: scope,
            },
          );

          return result;
        },
        options?.observability,
      );
    },

    streamExists: (streamName): Promise<StreamExistsResult> => {
      return Promise.resolve(
        allEvents.some((event) => event.metadata.streamName === streamName),
      );
    },

    consumer: <ConsumerMessageType extends Message = AnyMessage>(
      consumerOptions?: InMemoryEventStoreConsumerConfig<ConsumerMessageType> & {
        includeAsyncProjections?: boolean;
      },
    ): InMemoryEventStoreConsumer<ConsumerMessageType> => {
      const source = subscribeToAllEvents();
      const consumer = inMemoryEventStoreConsumer<ConsumerMessageType>({
        ...consumerOptions,
        observability: mergeObservability(
          eventStoreOptions?.observability,
          consumerOptions?.observability,
        ),
        source: source as MessageSource<
          ConsumerMessageType,
          ReadEventMetadataWithGlobalPosition
        >,
        messageStore: eventStore,
        hooks: { onClose: () => Promise.resolve(source.close()) },
      });

      if (consumerOptions?.includeAsyncProjections)
        for (const projection of asyncProjections)
          consumer.projector({
            // TODO: Fix this cast when projection registrations are typed with the consumer message type
            projection: projection as unknown as InMemoryProjectorOptions<
              ConsumerMessageType & AnyEvent
            >['projection'],
          });

      return consumer;
    },
  };

  return eventStore;
};
