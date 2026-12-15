import {
  assertExpectedVersionMatchesCurrent,
  Clock,
  EmmettSpans,
  handleInlineProjections,
  eventStoreCollector,
  eventStoreObservability,
  ExpectedVersionConflictError,
  filterProjections,
  isPlainObject,
  mergeObservability,
  asyncDisposable,
  closeable,
  prepareMessagesToAppend,
  resolveSchemaVersion,
  tryPublishMessagesAfterCommit,
  upcastRecordedMessages,
  withOperationScope,
  systemClock,
  withoutSchemaVersion,
  type AggregateStreamOptions,
  type AggregateStreamResult,
  type AnyMessage,
  type AppendToStreamOptions,
  type AppendToStreamResult,
  type Closeable,
  type DefaultEventStoreOptions,
  type Event,
  type EventStore,
  type EventStoreObservabilityConfig,
  type Message,
  type ProjectionRegistration,
  type ReadEvent,
  type ReadEventMetadataWithoutGlobalPosition,
  type ReadStreamOptions,
  type ReadStreamResult,
  type StreamExistsResult,
} from '@event-driven-io/emmett';
import type {
  Collection,
  Document,
  Filter,
  MongoClient,
  MongoClientOptions,
  Sort,
  UpdateFilter,
  WithId,
} from 'mongodb';
import { mongoDBClient } from './mongoDBClient';
import {
  mongoDBEventStoreConsumer,
  type MongoDBEventStoreConsumer,
  type MongoDBEventStoreConsumerConfig,
} from './consumers';
import {
  MongoDBDefaultInlineProjectionName,
  type MongoDBInlineProjectionDefinition,
  type MongoDBProjectionInlineHandlerContext,
} from './projections';
import {
  mongoDBEventStoreStorage,
  type MongoDBEventStoreStorageOptions,
} from './storage';

export const MongoDBEventStoreDefaultStreamVersion = 0n;

export type StreamType = string;
export type StreamName<T extends StreamType = StreamType> = `${T}:${string}`;

export type StreamNameParts<T extends StreamType = StreamType> = {
  streamType: T;
  streamId: string;
};

export type StreamCollectionName<T extends StreamType = StreamType> =
  `emt:${T}`;

export type StreamCollectionNameParts<T extends StreamType = StreamType> = {
  streamType: T;
};

export type MongoDBReadModelMetadata = {
  streamId: string;
  name: string;
  schemaVersion: number;
  streamPosition: bigint;
};

export type MongoDBReadModel<Doc extends Document = Document> = Doc & {
  _metadata: MongoDBReadModelMetadata;
};

export interface EventStream<
  EventType extends Event = Event,
  EventMetaDataType extends MongoDBReadEventMetadata = MongoDBReadEventMetadata,
> {
  streamName: string;
  messages: Array<ReadEvent<EventType, EventMetaDataType>>;
  metadata: {
    streamId: string;
    streamType: StreamType;
    streamPosition: bigint;
    createdAt: Date;
    updatedAt: Date;
  };
  projections: Record<string, MongoDBReadModel>;
}

export type MongoDBReadEventMetadata = ReadEventMetadataWithoutGlobalPosition;

export type MongoDBReadEvent<EventType extends Event = Event> = ReadEvent<
  EventType,
  MongoDBReadEventMetadata
>;

type SingleProjectionQueryStreamFilter<T extends StreamType> = {
  projectionName?: string;
} & ({ streamName: StreamName<T> } | { streamType: T; streamId?: string });

type MultiProjectionQueryStreamFilter<T extends StreamType> = {
  projectionName?: string;
} & (
  { streamNames: StreamName<T>[] } | { streamType: T; streamIds?: string[] }
);

type MultiProjectionQueryOptions = {
  skip?: number;
  limit?: number;
  sort?: [string, 1 | -1][] | Record<string, 1 | -1>;
};

/**
 * Helpers for querying inline projections on event streams.
 */
type InlineProjectionQueries<T extends StreamType> = {
  /**
   * Helper for querying for a single projection. Similar to `collection.findOne`.
   * @param streamFilter - A filter object for stream level fields. If `streamType` is required if `streamName` is not provided. If `projectionName` is not provided, the default projection will be used (`MongoDBDefaultInlineProjectionName`).
   * @param projectionQuery - A MongoDB filter query based on the projection schema. Internally, this function will prepend each object key with the necessary projection name.
   */
  findOne: <Doc extends Document>(
    streamFilter: SingleProjectionQueryStreamFilter<T>,
    projectionQuery?: Filter<MongoDBReadModel<Doc>>,
  ) => Promise<MongoDBReadModel<Doc> | null>;
  /**
   * Helper for querying for multiple projections. Similar to `collection.find`.
   *
   * ***NOTE***: If `streamFilter.streamNames` is an empty array, this function will return an empty array. If `streamFilter.streamIds` is an empty array, the `streamIds` filter will not be used.
   *
   * @param streamFilter - A filter object for stream level fields. If `streamType` is required if `streamNames` is not provided. If `projectionName` is not provided, the default projection will be used (`MongoDBDefaultInlineProjectionName`).
   * @param projectionQuery - A MongoDB filter query based on the projection schema. Internally, this function will prepend each object key with the necessary projection name.
   * @param queryOptions - Additional query options like `skip`, `limit`, and `sort`. `sort`, similar to `projectionQuery`, will prepend each object key with the necessary projection name.
   */
  find: <Doc extends Document>(
    streamFilter: MultiProjectionQueryStreamFilter<T>,
    projectionQuery?: Filter<MongoDBReadModel<Doc>>,
    queryOptions?: MultiProjectionQueryOptions,
  ) => Promise<MongoDBReadModel<Doc>[]>;
  /**
   * Returns the total number of documents matching the provided filter options. Similar to `collection.countDocuments`.
   *
   * ***NOTE***: If `streamFilter.streamNames` is an empty array, this function will return `0`. If `streamFilter.streamIds` is an empty array, the `streamIds` filter will not be used.
   *
   * @param streamFilter - A filter object for stream level fields. If `streamType` is required if `streamNames` is not provided. If `projectionName` is not provided, the default projection will be used (`MongoDBDefaultInlineProjectionName`).
   * @param projectionQuery - A MongoDB filter query based on the projection schema. Internally, this function will prepend each object key with the necessary projection name.
   */
  count: <Doc extends Document>(
    streamFilter: MultiProjectionQueryStreamFilter<T>,
    projectionQuery?: Filter<MongoDBReadModel<Doc>>,
  ) => Promise<number>;
};

/**
 * Helpers for querying projections on event streams.
 */
type ProjectionQueries<T extends StreamType> = {
  inline: InlineProjectionQueries<T>;
};

export type MongoDBEventStoreClientOptions = {
  client: MongoClient;
  connectionString?: never;
  clientOptions?: never;
};

export type MongoDBEventStoreConnectionStringOptions = {
  client?: never;
  connectionString: string;
  clientOptions?: MongoClientOptions;
};

export type MongoDBEventStoreConnectionOptions =
  MongoDBEventStoreClientOptions | MongoDBEventStoreConnectionStringOptions;

/**
 * Options of {@link getMongoDBEventStore}: the client or connection string,
 * inline projections, storage, observability, clock and hooks.
 */
export type MongoDBEventStoreOptions = {
  projections?: ProjectionRegistration<
    'inline',
    MongoDBReadEventMetadata,
    MongoDBProjectionInlineHandlerContext
  >[];
  storage?: MongoDBEventStoreStorageOptions;
  observability?: EventStoreObservabilityConfig;
  clock?: Clock;
  hooks?: {
    /**
     * This hook will be called **AFTER** the event store has closed the MongoDB client it created
     */
    onClose?: () => Promise<void> | void;
  };
} & MongoDBEventStoreConnectionOptions &
  DefaultEventStoreOptions<MongoDBEventStore>;

export interface MongoDBEventStore extends EventStore<MongoDBReadEventMetadata> {
  projections: ProjectionQueries<StreamType>;
  collectionFor: <EventType extends Event>(
    streamType: StreamType,
  ) => Promise<Collection<EventStream<EventType>>>;
  consumer<ConsumerMessageType extends Message = AnyMessage>(
    options?: MongoDBEventStoreConsumerConfig<ConsumerMessageType>,
  ): MongoDBEventStoreConsumer<ConsumerMessageType>;
}

function parseSingleProjectionQueryStreamFilter<
  T extends StreamType = StreamType,
>(streamFilter: SingleProjectionQueryStreamFilter<T>) {
  const projectionName =
    streamFilter.projectionName ?? MongoDBDefaultInlineProjectionName;

  if ('streamName' in streamFilter) {
    const { streamType } = fromStreamName(streamFilter.streamName);
    return {
      projectionName,
      streamName: streamFilter.streamName,
      streamType,
    };
  }

  if (streamFilter.streamId) {
    const streamName = toStreamName(
      streamFilter.streamType,
      streamFilter.streamId,
    );
    return {
      projectionName,
      streamName,
      streamType: streamFilter.streamType,
    };
  }

  return {
    projectionName,
    streamType: streamFilter.streamType,
  };
}

function parseMultiProjectionQueryStreamFilter<T extends StreamType>(
  streamFilter: MultiProjectionQueryStreamFilter<T>,
) {
  const projectionName =
    streamFilter.projectionName ?? MongoDBDefaultInlineProjectionName;

  if ('streamNames' in streamFilter) {
    if (streamFilter.streamNames.length == 0) return null;
    const { streamType } = fromStreamName(streamFilter.streamNames[0]!);
    return {
      projectionName,
      streamNames: streamFilter.streamNames,
      streamType,
    };
  }

  if (streamFilter.streamIds && streamFilter.streamIds.length > 0) {
    const streamNames = streamFilter.streamIds.map((id) =>
      toStreamName(streamFilter.streamType, id),
    );
    return {
      projectionName,
      streamNames,
      streamType: streamFilter.streamType,
    };
  }

  return {
    projectionName,
    streamType: streamFilter.streamType,
  };
}

/**
 * Prepends `prefix` to all object keys that don't start with a '$'
 */
export function prependMongoFilterWithProjectionPrefix<T, Result = T>(
  obj: T,
  prefix: string,
): Result {
  if (typeof obj !== 'object' || obj === null || obj === undefined) {
    return obj as unknown as Result;
  }

  if (Array.isArray(obj)) {
    return obj.map((value: unknown) =>
      prependMongoFilterWithProjectionPrefix(value, prefix),
    ) as unknown as Result;
  }

  if (!isPlainObject(obj)) {
    return obj as unknown as Result;
  }

  return Object.fromEntries(
    Object.entries(obj as Record<string, unknown>).map(([key, value]) => [
      addProjectionPrefixToMongoKey(key, prefix),
      prependMongoFilterWithProjectionPrefix(value, prefix),
    ]),
  ) as Result;
}

function addProjectionPrefixToMongoKey(key: string, prefix: string): string {
  // MongoDB operators
  if (key[0] === '$') {
    return key;
  }

  return `${prefix}${key.length > 0 ? '.' : ''}${key}`;
}

/**
 * Creates a MongoDB event store on a client you created. Close it with
 * `close()` or `await using`: it closes the consumers it created and leaves
 * your client open. It also closes on SIGTERM or SIGINT in the `resources`
 * shutdown step.
 */
export function getMongoDBEventStore(
  options: MongoDBEventStoreOptions & { client: MongoClient },
): MongoDBEventStore & Closeable & AsyncDisposable;

/**
 * Creates a MongoDB event store with its own client for the connection string.
 * Close it with `close()` or `await using`: it closes the consumers it created,
 * then its client. It also closes on SIGTERM or SIGINT in the `resources`
 * shutdown step.
 */
export function getMongoDBEventStore(
  options: MongoDBEventStoreOptions & { connectionString: string },
): MongoDBEventStore & Closeable & AsyncDisposable;

// Implementation signature covers both, using a union for `options`
export function getMongoDBEventStore(
  options: MongoDBEventStoreOptions,
): MongoDBEventStore & Closeable & AsyncDisposable {
  const observability = eventStoreObservability(options);
  const generateMessageId = (input: { streamName: string; message: Message }) =>
    observability.contextGenerator.generateMessageId(input);
  const collector = eventStoreCollector(observability);
  const clock = options.clock ?? systemClock;
  const { client, close: closeClient } = mongoDBClient(options);
  const { hooks } = options;
  let isClosed = false;
  const consumers = new Set<Closeable>();

  const getConnectedClient = async (): Promise<MongoClient> => {
    if (!isClosed) await client.connect();
    return client;
  };

  const storage = mongoDBEventStoreStorage({
    storage: options.storage,
    getConnectedClient,
  });
  const inlineProjections = filterProjections(
    'inline',
    options.projections ?? [],
  ) as MongoDBInlineProjectionDefinition[];

  const readStream = async <
    EventType extends Event,
    EventPayloadType extends Event = EventType,
  >(
    streamName: StreamName,
    options?: ReadStreamOptions<EventType, EventPayloadType>,
  ): Promise<
    Exclude<ReadStreamResult<EventType, MongoDBReadEventMetadata>, null>
  > => {
    return collector.instrumentRead(
      streamName,
      async () => {
        const { streamType } = fromStreamName(streamName);
        const expectedStreamVersion = options?.expectedStreamVersion;

        const collection = await storage.collectionFor(streamType);

        const filter = {
          streamName: { $eq: streamName },
        };

        const from = options?.from;
        const to =
          options?.to ??
          (options?.maxCount ? (from ?? 0n) + options.maxCount : undefined);

        const stream = await collection.findOne<
          WithId<Pick<EventStream<EventPayloadType>, 'metadata' | 'messages'>>
        >(filter, {
          useBigInt64: true,
          projection: {
            metadata: 1,
            messages: 1,
          },
        });

        if (!stream) {
          return {
            events: [],
            currentStreamVersion: MongoDBEventStoreDefaultStreamVersion,
            streamExists: false,
          };
        }

        assertExpectedVersionMatchesCurrent(
          stream.metadata.streamPosition,
          expectedStreamVersion,
          MongoDBEventStoreDefaultStreamVersion,
        );

        const messages = stream.messages.filter(
          ({ metadata: { streamPosition } }) =>
            (from === undefined || streamPosition >= from) &&
            (to === undefined || streamPosition <= to),
        );

        const events = upcastRecordedMessages(
          messages.map((message) => ({
            ...message,
            kind: message.kind ?? 'Event',
            schemaVersion: resolveSchemaVersion(message.schemaVersion),
            metadata: withoutSchemaVersion(message.metadata),
          })),
          options?.schema?.versioning,
        );

        return {
          events,
          currentStreamVersion: stream.metadata.streamPosition,
          streamExists: true,
        };
      },
      options?.observability,
    );
  };

  const aggregateStream = async <
    State,
    EventType extends Event,
    EventPayloadType extends Event = EventType,
  >(
    streamName: StreamName,
    options: AggregateStreamOptions<
      State,
      EventType,
      MongoDBReadEventMetadata,
      EventPayloadType
    >,
  ): Promise<AggregateStreamResult<State>> => {
    return collector.instrumentAggregate(
      streamName,
      async (scope) => {
        const stream = await readStream<EventType, EventPayloadType>(
          streamName,
          {
            ...(options?.read ?? {}),
            observability: withOperationScope(
              scope,
              options?.read?.observability,
            ),
          },
        );
        const { evolve, initialState } = options;

        const state = stream.events.reduce(evolve, initialState());
        return {
          state,
          currentStreamVersion:
            stream.events[stream.events.length - 1]?.metadata.streamPosition ??
            MongoDBEventStoreDefaultStreamVersion,
          streamExists: stream.streamExists,
        };
      },
      options.observability,
    );
  };

  const appendToStream = async <
    EventType extends Event,
    EventPayloadType extends Event = EventType,
  >(
    streamName: StreamName,
    events: EventType[],
    options?: AppendToStreamOptions<EventType, EventPayloadType>,
  ): Promise<AppendToStreamResult> => {
    const { streamId, streamType } = fromStreamName(streamName);
    const collection = await storage.collectionFor(streamType);

    return collector.instrumentAppend(
      streamName,
      events,
      async (scope) => {
        const expectedStreamVersion = options?.expectedStreamVersion;

        const stream = await collection.findOne<
          WithId<
            Pick<EventStream<EventPayloadType>, 'metadata' | 'projections'>
          >
        >(
          { streamName: { $eq: streamName } },
          {
            useBigInt64: true,
            projection: {
              'metadata.streamPosition': 1,
              projections: 1,
            },
          },
        );

        const currentStreamVersion =
          stream?.metadata.streamPosition ??
          MongoDBEventStoreDefaultStreamVersion;

        assertExpectedVersionMatchesCurrent(
          currentStreamVersion,
          expectedStreamVersion,
          MongoDBEventStoreDefaultStreamVersion,
        );

        const now = Clock.nowDate(clock);
        const prepared = prepareMessagesToAppend(streamName, events, {
          timestamp: now,
          generateMessageId,
          versioning: options?.schema?.versioning,
        });
        const traceContexts = await scope.recordMessages(prepared);
        const eventsToAppend: ReadEvent<
          EventPayloadType,
          MongoDBReadEventMetadata
        >[] = prepared.map(
          (message, index) =>
            ({
              ...message,
              metadata: {
                ...message.metadata,
                ...traceContexts[index],
                streamName,
                streamPosition: currentStreamVersion + BigInt(index + 1),
              },
            }) as ReadEvent<EventPayloadType, MongoDBReadEventMetadata>,
        );

        const updates: UpdateFilter<EventStream> = {
          $push: { messages: { $each: eventsToAppend } },
          $set: {
            'metadata.updatedAt': now,
            'metadata.streamPosition':
              currentStreamVersion + BigInt(events.length),
          },
          $setOnInsert: {
            streamName,
            'metadata.streamId': streamId,
            'metadata.streamType': streamType,
            'metadata.createdAt': now,
          },
        };

        await handleInlineProjections({
          events: eventsToAppend,
          projections: inlineProjections,
          streamName,
          observabilityScope: scope,
          handle: (projection, _matchingEvents, observabilityScope) =>
            projection.handle(eventsToAppend, {
              document: stream?.projections?.[projection.name] ?? null,
              streamId,
              collection,
              session: {},
              updates,
              observabilityScope,
            }),
        });

        const updatedStream = await collection.updateOne(
          {
            streamName: { $eq: streamName },
            'metadata.streamPosition': currentStreamVersion,
          },
          updates,
          { useBigInt64: true, upsert: true },
        );

        if (!updatedStream) {
          throw new ExpectedVersionConflictError(
            currentStreamVersion,
            options?.expectedStreamVersion ?? 0n,
          );
        }

        await tryPublishMessagesAfterCommit<MongoDBEventStore>(
          eventsToAppend,
          { ...hooks, observabilityScope: scope },
          // {
          // TODO: same context as InlineProjectionHandlerContext for mongodb?
          // },
        );

        return {
          nextExpectedStreamVersion:
            currentStreamVersion + BigInt(eventsToAppend.length),
          createdNewStream:
            currentStreamVersion === MongoDBEventStoreDefaultStreamVersion,
        };
      },
      {
        ...options?.observability,
        destination: { name: collection.collectionName },
      },
    );
  };

  const streamExists = async (
    streamName: StreamName,
  ): Promise<StreamExistsResult> => {
    const { streamType } = fromStreamName(streamName);

    const collection = await storage.collectionFor(streamType);

    const filter = {
      streamName: { $eq: streamName },
    };

    const count = await collection.countDocuments(filter, {
      useBigInt64: true,
      limit: 1,
    });

    return Boolean(count > 0);
  };

  const findOneInlineProjection = async <Doc extends Document>(
    streamFilter: SingleProjectionQueryStreamFilter<StreamType>,
    projectionQuery?: Filter<MongoDBReadModel<Doc>>,
  ) => {
    const { projectionName, streamName, streamType } =
      parseSingleProjectionQueryStreamFilter(streamFilter);
    const collection = await storage.collectionFor(streamType);
    const query = prependMongoFilterWithProjectionPrefix<
      Filter<MongoDBReadModel<Doc>> | undefined,
      Filter<EventStream> | undefined
    >(projectionQuery, `projections.${projectionName}`);

    const filters: Filter<EventStream>[] = [
      { [`projections.${projectionName}`]: { $exists: true } },
    ];

    if (query) {
      filters.push(query);
    }

    if (streamName) {
      filters.push({ streamName: { $eq: streamName } });
    }

    const result = await collection.findOne<{
      projections: Record<typeof projectionName, MongoDBReadModel<Doc>>;
    }>(
      { $and: filters },
      {
        useBigInt64: true,
        projection: { [`projections.${projectionName}`]: 1 },
      },
    );

    return result?.projections?.[projectionName] ?? null;
  };

  const findInlineProjection = async <Doc extends Document>(
    streamFilter: MultiProjectionQueryStreamFilter<StreamType>,
    projectionQuery?: Filter<MongoDBReadModel<Doc>>,
    queryOptions?: MultiProjectionQueryOptions,
  ) => {
    const parsedStreamFilter =
      parseMultiProjectionQueryStreamFilter(streamFilter);
    if (!parsedStreamFilter) return [];
    const { projectionName, streamNames, streamType } = parsedStreamFilter;

    const collection = await storage.collectionFor(streamType);
    const prefix = `projections.${projectionName}`;
    const projectionFilter = prependMongoFilterWithProjectionPrefix<
      Filter<MongoDBReadModel<Doc>> | undefined,
      Filter<EventStream> | undefined
    >(projectionQuery, prefix);

    const filters: Filter<EventStream>[] = [
      { [`projections.${projectionName}`]: { $ne: null } },
    ];

    if (projectionFilter) {
      filters.push(projectionFilter);
    }

    if (streamNames) {
      filters.push({ streamName: { $in: streamNames } });
    }

    let query = collection.find<
      EventStream & {
        projections: Record<typeof projectionName, MongoDBReadModel<Doc>>;
      }
    >(
      { $and: filters },
      {
        useBigInt64: true,
        projection: { [`projections.${projectionName}`]: 1 },
      },
    );

    if (queryOptions?.skip) {
      query = query.skip(queryOptions.skip);
    }

    if (queryOptions?.limit) {
      query = query.limit(queryOptions.limit);
    }

    if (queryOptions?.sort) {
      const sort = prependMongoFilterWithProjectionPrefix<Sort>(
        queryOptions.sort,
        prefix,
      );
      query = query.sort(sort);
    }

    const streams = await query.toArray();

    return streams
      .map((s) => s.projections[projectionName])
      .filter((p): p is MongoDBReadModel<Doc> => !!p);
  };

  const countInlineProjection = async <Doc extends Document>(
    streamFilter: MultiProjectionQueryStreamFilter<StreamType>,
    projectionQuery?: Filter<MongoDBReadModel<Doc>>,
  ) => {
    const parsedStreamFilter =
      parseMultiProjectionQueryStreamFilter(streamFilter);
    if (!parsedStreamFilter) return 0;
    const { projectionName, streamNames, streamType } = parsedStreamFilter;

    const collection = await storage.collectionFor(streamType);
    const prefix = `projections.${projectionName}`;
    const projectionFilter = prependMongoFilterWithProjectionPrefix<
      Filter<MongoDBReadModel<Doc>> | undefined,
      Filter<EventStream> | undefined
    >(projectionQuery, prefix);

    const filters: Filter<EventStream>[] = [
      { [`projections.${projectionName}`]: { $ne: null } },
    ];

    if (projectionFilter) {
      filters.push(projectionFilter);
    }

    if (streamNames) {
      filters.push({ streamName: { $in: streamNames } });
    }

    const total = await collection.countDocuments({ $and: filters });
    return total;
  };

  const eventStore: MongoDBEventStore = {
    projections: {
      inline: {
        findOne: findOneInlineProjection,
        find: findInlineProjection,
        count: countInlineProjection,
      },
    },
    readStream,
    aggregateStream,
    appendToStream,
    streamExists,
    consumer: <ConsumerMessageType extends Message = AnyMessage>(
      consumerOptions?: MongoDBEventStoreConsumerConfig<ConsumerMessageType>,
    ): MongoDBEventStoreConsumer<ConsumerMessageType> => {
      const consumer = mongoDBEventStoreConsumer<ConsumerMessageType>({
        ...consumerOptions,
        clock: consumerOptions?.clock ?? options.clock,
        observability: mergeObservability(
          options.observability,
          consumerOptions?.observability,
        ),
        client,
        storage: options.storage,
        messageStore: eventStore,
      });
      consumers.add(consumer);
      return consumer;
    },
    collectionFor: <EventType extends Event>(
      streamType: StreamType,
    ): Promise<Collection<EventStream<EventType>>> =>
      storage.collectionFor(streamType),
  };

  const { close } = closeable(
    () => {
      isClosed = true;
      return collector.instrumentClose(async (scope) => {
        try {
          await Promise.all([...consumers].map((consumer) => consumer.close()));
        } finally {
          await closeClient();
        }

        const onClose = hooks?.onClose;
        if (onClose) {
          await scope.scope(EmmettSpans.eventStore.hooks.onClose, () =>
            Promise.resolve(onClose()),
          );
        }
      });
    },
    { stage: 'resources' },
  );

  return asyncDisposable(
    Object.assign(eventStore, {
      /**
       * Gracefully cleans up managed resources by the MongoDBEventStore.
       * It closes the consumers it created, then the MongoDB client created
       * for the provided connection string through event store options.
       *
       * @memberof Closeable
       */
      close,
    }),
  );
}

/**
 * Accepts a `streamType` (the type/category of the event stream) and an `streamId`
 * (the individual entity/object or aggregate ID) and combines them to a singular
 * `streamName` which can be used in `EventStore`.
 */
export function toStreamName<T extends StreamType>(
  streamType: T,
  streamId: string,
): StreamName<T> {
  return `${streamType}:${streamId}`;
}

/**
 * Accepts a fully formatted `streamName` and returns the broken down
 * `streamType` and `streamId`.
 */
export function fromStreamName<T extends StreamType>(
  streamName: StreamName<T>,
): StreamNameParts<T> {
  const parts = streamName.split(':') as [T, string];
  return {
    streamType: parts[0],
    streamId: parts[1],
  };
}

/**
 * Accepts a `streamType` (the type/category of the event stream)
 * and combines them to a `collectionName` which can be used in `EventStore`.
 */
export function toStreamCollectionName<T extends StreamType>(
  streamType: T,
): StreamCollectionName<T> {
  return `emt:${streamType}`;
}

/**
 * Accepts a fully formatted `streamCollectionName` and returns the parsed `streamType`.
 */
export function fromStreamCollectionName<T extends StreamType>(
  streamCollectionName: StreamCollectionName<T>,
): StreamCollectionNameParts<T> {
  const parts = streamCollectionName.split(':') as [string, T];
  return {
    streamType: parts[1],
  };
}
