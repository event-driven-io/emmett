import { inMemoryMessageSource } from '../consumers/inMemoryMessageSource';
import type { MessageSource } from '../consumers/messageSources';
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
import { systemClock, type Clock } from '../utils/clock';
import { asyncDisposable, type Closeable } from '../utils/lifecycle/closeable';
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
import { prepareMessagesToAppend } from './prepareMessagesToAppend';
import { handleInlineProjections } from './projections/handleInlineProjections';
import { upcastRecordedMessages } from './versioning';

export const InMemoryEventStoreDefaultStreamVersion = 0n;

/**
 * An event store that keeps events in memory. Close it with `close()` or
 * `await using` to close the consumers it created.
 */
export interface InMemoryEventStore
  extends
    EventStore<ReadEventMetadataWithGlobalPosition>,
    Closeable,
    AsyncDisposable {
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
  const waiters = new Set<() => void>();

  const waitForAppend = (signal: AbortSignal, closed: AbortSignal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted || closed.aborted) return resolve();

      const wake = () => {
        waiters.delete(wake);
        signal.removeEventListener('abort', wake);
        closed.removeEventListener('abort', wake);
        resolve();
      };

      waiters.add(wake);
      signal.addEventListener('abort', wake, { once: true });
      closed.addEventListener('abort', wake, { once: true });
    });

  const subscribeToAllEvents = () => {
    const closed = new AbortController();

    const readAllEvents = async function* ({
      signal,
    }: {
      signal: AbortSignal;
    }) {
      let index = 0;

      while (!signal.aborted && !closed.signal.aborted) {
        const end = allEvents.length;
        yield allEvents.slice(index, end);
        index = end;

        if (allEvents.length === end) {
          await waitForAppend(signal, closed.signal);
        }
      }
    };

    return inMemoryMessageSource<Event, ReadEventMetadataWithGlobalPosition>({
      messages: readAllEvents,
      readLastMessageCheckpoint: () =>
        allEvents.length > 0
          ? getCheckpoint(allEvents[allEvents.length - 1]!)
          : null,
      close: () => {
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
  const generateMessageId = (input: { streamName: string; message: Message }) =>
    observability.contextGenerator.generateMessageId(input);
  const collector = eventStoreCollector(observability, {
    destination: inMemoryOrigin,
  });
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

  const consumers = new Set<Closeable>();

  const storeResource = asyncDisposable({
    close: async () => {
      await Promise.all([...consumers].map((consumer) => consumer.close()));
    },
  });

  // Create the event store object
  const eventStore: InMemoryEventStore = {
    ...storeResource,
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
          const prepared = prepareMessagesToAppend(streamName, events, {
            clock,
            generateMessageId,
            versioning: options?.schema?.versioning,
          });
          const traceContexts = await scope.recordMessages(prepared);

          const currentStreamVersion = BigInt(streamEvents(streamName).length);
          assertExpectedVersionMatchesCurrent(
            currentStreamVersion,
            options?.expectedStreamVersion,
            InMemoryEventStoreDefaultStreamVersion,
          );

          const allEventsCount = allEvents.length;
          const storedEvents: ReadEvent<
            EventPayloadType,
            ReadEventMetadataWithGlobalPosition
          >[] = prepared.map((message, index) => {
            const globalPosition = bigIntProcessorCheckpoint(
              BigInt(allEventsCount + index + 1),
            );
            return {
              ...message,
              metadata: {
                ...message.metadata,
                ...traceContexts[index],
                streamName,
                streamPosition: currentStreamVersion + BigInt(index + 1),
                globalPosition,
                checkpoint: globalPosition,
              } as CombinedReadEventMetadata<
                EventPayloadType,
                ReadEventMetadataWithGlobalPosition
              >,
            };
          });

          const positionOfLastEventInTheStream = BigInt(
            storedEvents.slice(-1)[0]!.metadata.streamPosition,
          );

          allEvents.push(...storedEvents);
          for (const wake of [...waiters]) wake();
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
        clock: consumerOptions?.clock ?? eventStoreOptions?.clock,
        observability: mergeObservability(
          eventStoreOptions?.observability,
          consumerOptions?.observability,
        ),
        source: source as MessageSource<
          ConsumerMessageType,
          ReadEventMetadataWithGlobalPosition
        >,
        messageStore: eventStore,
        hooks: {
          onInit: consumerOptions?.hooks?.onInit,
          onStop: consumerOptions?.hooks?.onStop,
          onClose: async () => {
            try {
              if (consumerOptions?.hooks?.onClose)
                await consumerOptions.hooks.onClose();
            } finally {
              await source.close();
            }
          },
        },
      });

      if (consumerOptions?.includeAsyncProjections)
        for (const projection of asyncProjections)
          consumer.projector({
            // TODO: Fix this cast when projection registrations are typed with the consumer message type
            projection: projection as unknown as InMemoryProjectorOptions<
              ConsumerMessageType & AnyEvent
            >['projection'],
          });

      consumers.add(consumer);
      return consumer;
    },
  };

  return eventStore;
};
