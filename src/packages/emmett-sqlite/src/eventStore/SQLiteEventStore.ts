import {
  dedupeMigrations,
  dumbo,
  fromDatabaseDriverType,
  getFormatter,
  schemaComponentMigrator,
  type AnySchemaComponent,
  type DatabaseTransactionOptions,
  type MigrationStyle,
  type RunSQLMigrationsResult,
  type SchemaComponentMigrateOptions,
  type SQLMigration,
} from '@event-driven-io/dumbo';
import type { SQLiteTransaction } from '@event-driven-io/dumbo/sqlite';
import {
  assertExpectedVersionMatchesCurrent,
  bigIntProcessorCheckpoint,
  handleInlineProjections,
  EmmettSpans,
  eventStoreCollector,
  eventStoreObservability,
  ExpectedVersionConflictError,
  JSONSerializer,
  mergeObservability,
  NO_CONCURRENCY_CHECK,
  noopScope,
  closeable,
  type Closeable,
  prepareMessagesToAppend,
  systemClock,
  withOperationScope,
  type AggregateStreamOptions,
  type AggregateStreamResult,
  type AnyEvent,
  type AnyMessage,
  type AppendToStreamOptions,
  type AppendToStreamResultWithGlobalPosition,
  type BeforeEventStoreCommitHandler,
  type Clock,
  type EmmettObservabilityConfig,
  type Event,
  type EventStore,
  type EventStoreSession,
  type EventStoreSessionFactory,
  type JSONSerializationOptions,
  type Message,
  type ProjectionHandlingType,
  type ProjectionRegistration,
  type ReadEvent,
  type ReadEventMetadataWithGlobalPosition,
  type ReadStreamOptions,
  type ReadStreamResult,
  type StreamExistsResult,
} from '@event-driven-io/emmett';
import {
  sqliteEventStoreConsumer,
  type SQLiteEventStoreConsumer,
  type SQLiteEventStoreConsumerConfig,
} from './consumers';
import type {
  AnySQLiteEventStoreDriver,
  InferDumboConnectionFromEventStoreDriver,
  InferDumboOptionsFromEventStoreDriver,
  PoolOrConnectionOptions,
  InferPoolFromEventStoreDriver,
  InferTransactionFromEventStoreDriver,
} from './eventStoreDriver';
import {
  isSQLiteProjectionWithSchema,
  sqliteProjectionWithDatabaseSchemaName,
  transactionToSQLiteProjectionHandlerContext,
  type SQLiteProjectionDefinition,
  type SQLiteProjectionEnsureMigratedOptions,
  type SQLiteProjectionHandlerContext,
} from './projections';
import {
  appendToStream,
  createEventStoreSchema,
  eventStoreDatabaseSchema,
  eventStoreSchemaComponent,
  eventStoreSchemaSQL,
  readStream,
  defaultTag,
  qualifiedMessagesTableName,
  streamExists,
  unknownTag,
  type EventStoreDatabaseSchemaOptions,
  type SQLiteStreamExistsOptions,
} from './schema';
import { truncateTables } from './schema/truncateTables';

export type EventHandler<E extends Event = Event> = (
  eventEnvelope: ReadEvent<E>,
) => void;

export const SQLiteEventStoreDefaultStreamVersion = 0n;

/**
 * Runs a session on a connection or in a transaction. The session's store keeps
 * the inline projections, hooks and observability of the store it came from.
 *
 * - `connection`: each append runs in its own transaction on the caller's
 *   connection. The session does not create the event store schema.
 * - `transaction`: appends join the caller's transaction, so they commit or
 *   roll back with it. Its pool or connection has to allow nested transactions.
 *   The session does not create the event store schema.
 * - `transaction: true`: the session opens a transaction for its whole
 *   callback, commits it when the callback resolves and rolls it back when it
 *   throws, so appends to many streams commit together. Keep the callback
 *   short: other writers wait for it, and PostgreSQL consumers do not read
 *   events appended after it started until it ends.
 */
export type SQLiteEventStoreSessionOptions<
  EventStoreDriver extends AnySQLiteEventStoreDriver =
    AnySQLiteEventStoreDriver,
> =
  | { connection: InferDumboConnectionFromEventStoreDriver<EventStoreDriver> }
  | {
      transaction:
        | SQLiteTransaction<
            InferDumboConnectionFromEventStoreDriver<EventStoreDriver>
          >
        | true;
    };

/**
 * A SQLite event store. Close it with `close()` or `await using`: it closes the
 * pool it created. It also closes on SIGTERM or SIGINT in the `resources`
 * shutdown step.
 */
export interface SQLiteEventStore<
  EventStoreDriver extends AnySQLiteEventStoreDriver =
    AnySQLiteEventStoreDriver,
>
  extends
    EventStore<SQLiteReadEventMetadata>,
    EventStoreSessionFactory<
      SQLiteEventStore<EventStoreDriver>,
      SQLiteEventStoreSessionOptions<EventStoreDriver>
    >,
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
    options?: SQLiteEventStoreConsumerConfig<ConsumerMessageType> & {
      includeAsyncProjections?: boolean;
    },
  ): SQLiteEventStoreConsumer<ConsumerMessageType>;
  streamExists(
    streamName: string,
    options?: SQLiteStreamExistsOptions,
  ): Promise<StreamExistsResult>;
  close(): Promise<void>;
  schema: {
    readonly component: AnySchemaComponent;
    readonly migrations: ReadonlyArray<SQLMigration>;
    sql(): string;
    print(): void;
    ensureMigrated(
      options?: SQLiteProjectionEnsureMigratedOptions,
    ): Promise<void>;
    migrate(
      options?: Omit<SchemaComponentMigrateOptions, 'execute'>,
    ): Promise<RunSQLMigrationsResult>;
    dangerous: {
      truncate(options?: { truncateProjections?: boolean }): Promise<void>;
    };
  };
}

export type SQLiteReadEventMetadata = ReadEventMetadataWithGlobalPosition;

export type SQLiteReadEvent<EventType extends Event = Event> = ReadEvent<
  EventType,
  SQLiteReadEventMetadata
>;

/**
 * Hooks a SQLite event store calls around schema creation, commits and close.
 */
export type SQLiteEventStoreHooks<
  EventStoreDriver extends AnySQLiteEventStoreDriver =
    AnySQLiteEventStoreDriver,
> = {
  /**
   * This hook will be called **BEFORE** event store schema is created
   */
  onBeforeSchemaCreated?: (
    context: SQLiteProjectionHandlerContext<EventStoreDriver>,
  ) => Promise<void> | void;
  /**
   * This hook will be called **BEFORE** events were stored in the event store.
   * @type {BeforeEventStoreCommitHandler<SQLiteEventStore, HandlerContext>}
   */
  onBeforeCommit?: BeforeEventStoreCommitHandler<
    SQLiteEventStore,
    {
      connection: InferDumboConnectionFromEventStoreDriver<EventStoreDriver>;
      transaction: InferTransactionFromEventStoreDriver<EventStoreDriver>;
    }
  >;
  /**
   * This hook will be called **AFTER** event store schema was created
   */
  onAfterSchemaCreated?: (
    context: SQLiteProjectionHandlerContext<EventStoreDriver>,
  ) => Promise<void> | void;
  /**
   * This hook will be called **AFTER** the event store has closed its connection pool
   */
  onClose?: () => Promise<void> | void;
};

export type SQLiteEventStoreOptions<
  EventStoreDriver extends AnySQLiteEventStoreDriver =
    AnySQLiteEventStoreDriver,
> = {
  driver: EventStoreDriver;
  projections?: ProjectionRegistration<
    ProjectionHandlingType,
    SQLiteReadEventMetadata,
    SQLiteProjectionHandlerContext<EventStoreDriver>
  >[];
  observability?: EmmettObservabilityConfig;
  clock?: Clock;
  schema?: {
    autoMigration?: MigrationStyle;
    components?: ReadonlyArray<AnySchemaComponent>;
    migrations?: SQLMigration[];
  } & EventStoreDatabaseSchemaOptions;
  hooks?: SQLiteEventStoreHooks<EventStoreDriver>;
} & PoolOrConnectionOptions<EventStoreDriver> &
  JSONSerializationOptions;

/**
 * Creates a SQLite event store. It closes only the pool it created, not a pool
 * you pass in.
 */
export const getSQLiteEventStore = <
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
>(
  options: SQLiteEventStoreOptions<Driver>,
): SQLiteEventStore<Driver> => {
  let autoGenerateSchema = false;

  const serializer = JSONSerializer.from(options);

  const databaseSchema = eventStoreDatabaseSchema(options.schema);

  const dumboOptions = {
    serialization: options.serialization,
    ...options.driver.mapToDumboOptions(options),
  } as InferDumboOptionsFromEventStoreDriver<Driver>;

  const isOwnPool = !options.pool;
  const pool: InferPoolFromEventStoreDriver<Driver> =
    options.pool ?? dumbo<Driver['dumboDriver']>(dumboOptions);

  const session = {
    pool,
    driver: options.driver,
    connectionOptions: dumboOptions,
  };
  let migrateSchema: Promise<RunSQLMigrationsResult> | undefined = undefined;
  const projections = (options.projections ?? []).map((registration) => ({
    ...registration,
    projection: sqliteProjectionWithDatabaseSchemaName(
      registration.projection,
      databaseSchema.projectionsDatabaseSchemaName,
    ),
  }));
  const projectionSchemaComponents = (
    registrations: NonNullable<typeof options.projections>,
  ): AnySchemaComponent[] =>
    registrations
      .map(({ projection }) => projection)
      .filter(isSQLiteProjectionWithSchema)
      .map(({ schema }) => schema.component);
  const schemaMigrator = schemaComponentMigrator({
    pool,
    component: eventStoreSchemaComponent(
      options.schema,
      projectionSchemaComponents(projections),
    ),
    migrationTable: databaseSchema.migrationTable,
  });

  const inlineProjections = projections
    .filter(({ type }) => type === 'inline')
    .map(({ projection }) => projection);
  const asyncProjections = projections
    .filter(({ type }) => type === 'async')
    .map(({ projection }) => projection);
  const observability = eventStoreObservability(options);
  const generateMessageId = (input: { streamName: string; message: Message }) =>
    observability.contextGenerator.generateMessageId(input);
  const collector = eventStoreCollector(observability, {
    destination: {
      name: qualifiedMessagesTableName(databaseSchema.databaseSchemaName),
      partition: defaultTag,
    },
  });
  const clock = options.clock ?? systemClock;

  const consumers = new Set<Closeable>();

  const storeResource = closeable(
    () =>
      collector.instrumentClose(async (scope) => {
        try {
          await Promise.all([...consumers].map((consumer) => consumer.close()));
        } finally {
          if (isOwnPool) await pool.close();
        }

        const onClose = options.hooks?.onClose;
        if (onClose) {
          await scope.scope(EmmettSpans.eventStore.hooks.onClose, () =>
            Promise.resolve(onClose()),
          );
        }
      }),
    { stage: 'resources' },
  );

  const onBeforeCommitHook = options.hooks?.onBeforeCommit;

  if (options) {
    autoGenerateSchema =
      options.schema?.autoMigration === undefined ||
      options.schema?.autoMigration !== 'None';
  }

  const migrate = async (
    migrationOptions?: Omit<SchemaComponentMigrateOptions, 'execute'>,
  ): Promise<RunSQLMigrationsResult> => {
    if (!migrateSchema) {
      const schemaMigrationOptions = {
        ...options.schema,
        ...migrationOptions,
        ...databaseSchema,
      };

      const migration = createEventStoreSchema({
        ...session,
        hooks: {
          onBeforeSchemaCreated: async (context) => {
            for (const projection of inlineProjections) {
              if (projection.init) {
                await projection.init({
                  version: projection.version ?? 1,
                  registrationType: 'async',
                  status: 'active',
                  context,
                });
              }
            }
            if (options.hooks?.onBeforeSchemaCreated) {
              await options.hooks.onBeforeSchemaCreated(context);
            }
          },
          onAfterSchemaCreated: async (context) => {
            if (options.hooks?.onAfterSchemaCreated) {
              await options.hooks.onAfterSchemaCreated(context);
            }
          },
        },
        schema: schemaMigrationOptions,
        components: projectionSchemaComponents(projections),
      });

      if (migrationOptions?.dryRun) {
        return migration;
      }

      const memoised = migration.catch((error: unknown) => {
        if (migrateSchema === memoised) migrateSchema = undefined;
        throw error;
      });
      migrateSchema = memoised;
      return memoised;
    }
    const result = await migrateSchema;

    return { applied: [], skipped: result.applied.concat(result.skipped) };
  };

  const eventStoreSchemaDescription = (): string =>
    getFormatter(fromDatabaseDriverType(pool.driverType).databaseType).describe(
      [
        ...eventStoreSchemaSQL(options.schema),
        ...dedupeMigrations([
          ...projectionSchemaComponents(projections).flatMap((component) =>
            component.migrations(),
          ),
          ...(options.schema?.components ?? []).flatMap((component) =>
            component.migrations(),
          ),
          ...(options.schema?.migrations ?? []),
        ]).flatMap(({ sqls }) => sqls),
      ],
      { serializer },
    );

  const ensureSchemaExists = (): Promise<unknown> => {
    if (!autoGenerateSchema) return Promise.resolve();

    if (options.schema?.autoMigration === 'EnsureMigrated')
      return schemaMigrator.ensureMigrated();

    return migrate();
  };

  const readStreamFromSQLite = <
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
      async () => {
        await ensureSchemaExists();

        return readStream<EventType, EventPayloadType>(
          pool.execute,
          streamName,
          {
            ...readOptions,
            databaseSchemaName: databaseSchema.databaseSchemaName,
            serializer: options.serialization?.serializer ?? serializer,
          },
        );
      },
      readOptions?.observability,
    );

  const eventStore: SQLiteEventStore<Driver> = {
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
          await ensureSchemaExists();
          const { evolve, initialState, read } = options;

          const expectedStreamVersion = read?.expectedStreamVersion;

          let state = initialState();

          if (typeof streamName !== 'string') {
            throw new Error('Stream name is not string');
          }

          const result = await readStreamFromSQLite<
            EventType,
            EventPayloadType
          >(streamName, {
            ...(read ?? {}),
            observability: withOperationScope(scope, read?.observability),
          });

          const currentStreamVersion = result.currentStreamVersion;

          assertExpectedVersionMatchesCurrent(
            currentStreamVersion,
            expectedStreamVersion,
            SQLiteEventStoreDefaultStreamVersion,
          );

          for (const event of result.events) {
            if (!event) continue;
            state = evolve(state, event);
          }

          return {
            currentStreamVersion:
              result.events[result.events.length - 1]?.metadata
                .streamPosition ?? SQLiteEventStoreDefaultStreamVersion,
            state,
            streamExists: result.streamExists,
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
      readOptions?: ReadStreamOptions<EventType, EventPayloadType>,
    ): Promise<
      ReadStreamResult<EventType, ReadEventMetadataWithGlobalPosition>
    > => readStreamFromSQLite(streamName, readOptions),

    appendToStream: async <
      EventType extends Event,
      EventPayloadType extends Event = EventType,
    >(
      streamName: string,
      events: EventType[],
      appendOptions?: AppendToStreamOptions<EventType, EventPayloadType>,
    ): Promise<AppendToStreamResultWithGlobalPosition> =>
      collector.instrumentAppend(
        streamName,
        events,
        async (scope) => {
          await ensureSchemaExists();
          // TODO: This has to be smarter when we introduce urn-based resolution
          const [firstPart, ...rest] = streamName.split('-');

          const streamType =
            firstPart && rest.length > 0 ? firstPart : unknownTag;

          const prepared = prepareMessagesToAppend(streamName, events, {
            clock,
            generateMessageId,
            versioning: appendOptions?.schema?.versioning,
          });
          const traceContexts = await scope.recordMessages(prepared);
          const eventsToAppend: Event[] = prepared.map((message, index) => ({
            ...message,
            metadata: {
              ...message.metadata,
              ...traceContexts[index],
            },
          }));

          const appendResult = await pool.withConnection(
            (connection) =>
              appendToStream(
                connection,
                streamName,
                streamType,
                eventsToAppend,
                {
                  ...(appendOptions as AppendToStreamOptions),
                  databaseSchemaName: databaseSchema.databaseSchemaName,
                  context: scope.context,
                  onBeforeCommit: async (messages, context) => {
                    const projectionContext =
                      transactionToSQLiteProjectionHandlerContext(
                        session,
                        context.transaction,
                      );
                    await handleInlineProjections({
                      projections: inlineProjections,
                      events: messages,
                      streamName,
                      observabilityScope: scope,
                      handle: (
                        projection,
                        matchingEvents,
                        observabilityScope,
                      ) =>
                        projection.handle(matchingEvents, {
                          ...projectionContext,
                          migrationOptions: databaseSchema,
                          observabilityScope,
                        }),
                    });

                    if (onBeforeCommitHook)
                      await onBeforeCommitHook(messages, context);
                  },
                },
              ),
            { readonly: false },
          );

          if (!appendResult.success)
            throw new ExpectedVersionConflictError(
              -1n, //TODO: Return actual version in case of error
              appendOptions?.expectedStreamVersion ?? NO_CONCURRENCY_CHECK,
            );

          return {
            nextExpectedStreamVersion: appendResult.nextStreamPosition,
            lastEventGlobalPosition: bigIntProcessorCheckpoint(
              appendResult.lastGlobalPosition,
            ),
            createdNewStream:
              appendResult.nextStreamPosition === BigInt(events.length),
          };
        },
        appendOptions?.observability,
      ),

    async streamExists(
      streamName: string,
      options?: SQLiteStreamExistsOptions,
    ): Promise<StreamExistsResult> {
      await ensureSchemaExists();
      return streamExists(pool.execute, streamName, {
        ...options,
        databaseSchemaName: databaseSchema.databaseSchemaName,
      });
    },

    consumer: <ConsumerMessageType extends Message = AnyMessage>(
      consumerOptions?: SQLiteEventStoreConsumerConfig<ConsumerMessageType> & {
        includeAsyncProjections?: boolean;
      },
    ): SQLiteEventStoreConsumer<ConsumerMessageType> => {
      const storeMigrates =
        consumerOptions?.schema?.autoMigration === undefined;
      const consumer = sqliteEventStoreConsumer<ConsumerMessageType, Driver>({
        ...(options ?? {}),
        ...consumerOptions,
        clock: consumerOptions?.clock ?? options.clock,
        schema: {
          ...consumerOptions?.schema,
          components:
            consumerOptions?.schema?.components ?? options.schema?.components,
          migrations:
            consumerOptions?.schema?.migrations ?? options.schema?.migrations,
          autoMigration:
            consumerOptions?.schema?.autoMigration ??
            options.schema?.autoMigration,
          ...databaseSchema,
        },
        observability: mergeObservability(
          options.observability,
          consumerOptions?.observability,
        ),
        pool,
        messageStore: eventStore,
        hooks: {
          onInit: async () => {
            if (storeMigrates) await ensureSchemaExists();
            if (consumerOptions?.hooks?.onInit)
              await consumerOptions.hooks.onInit();
          },
          onStop: consumerOptions?.hooks?.onStop,
          onClose: consumerOptions?.hooks?.onClose,
        },
      });

      if (consumerOptions?.includeAsyncProjections)
        for (const projection of asyncProjections)
          consumer.projector({
            // TODO: Fix this cast when projection registrations are typed with the consumer message type
            projection: projection as unknown as SQLiteProjectionDefinition<
              ConsumerMessageType & AnyEvent
            >,
            migrationOptions: storeMigrates
              ? { ...options.schema, ...databaseSchema, autoMigration: 'None' }
              : undefined,
          });

      consumers.add(consumer);
      return consumer;
    },

    async withSession<T = unknown>(
      callback: (
        session: EventStoreSession<SQLiteEventStore<Driver>>,
      ) => Promise<T>,
      sessionOptions?: SQLiteEventStoreSessionOptions<Driver>,
    ): Promise<T> {
      const { transactionOptions } = dumboOptions as {
        transactionOptions?: DatabaseTransactionOptions;
      };

      const sessionStore = (
        connection: InferDumboConnectionFromEventStoreDriver<Driver>,
      ) =>
        getSQLiteEventStore({
          ...options,
          pool: dumbo<Driver['dumboDriver']>({
            driver: options.driver.dumboDriver,
            serialization: options.serialization,
            transactionOptions,
            connection,
          } as InferDumboOptionsFromEventStoreDriver<Driver>),
          schema: {
            ...options.schema,
            autoMigration: 'None',
          },
          serialization: options.serialization,
        });

      if (sessionOptions && 'connection' in sessionOptions)
        return callback({
          eventStore: sessionStore(sessionOptions.connection),
          close: () => Promise.resolve(),
        });

      if (sessionOptions && sessionOptions.transaction !== true)
        return callback({
          eventStore: sessionStore(sessionOptions.transaction.connection),
          close: () => Promise.resolve(),
        });

      await ensureSchemaExists();

      if (sessionOptions?.transaction === true)
        return pool.withConnection((connection) =>
          connection.withTransaction(() =>
            callback({
              eventStore: sessionStore(connection),
              close: () => Promise.resolve(),
            }),
          ),
        );

      return pool.withConnection((connection) =>
        callback({
          eventStore: sessionStore(connection),
          close: () => Promise.resolve(),
        }),
      );
    },

    ...storeResource,
    schema: {
      component: schemaMigrator.component,
      get migrations() {
        return schemaMigrator.component.migrations();
      },
      sql: eventStoreSchemaDescription,
      print: () => console.log(eventStoreSchemaDescription()),
      ensureMigrated: (ensureOptions) =>
        schemaMigrator.ensureMigrated(ensureOptions),
      migrate,
      dangerous: {
        truncate: (truncateOptions?: {
          truncateProjections?: boolean;
        }): Promise<void> =>
          pool.withTransaction(async (transaction) => {
            await ensureSchemaExists();
            await truncateTables(transaction.execute, {
              databaseSchemaName: databaseSchema.databaseSchemaName,
            });

            if (truncateOptions?.truncateProjections) {
              const projectionContext =
                transactionToSQLiteProjectionHandlerContext(
                  session,
                  transaction,
                );

              for (const projection of options?.projections ?? []) {
                if (projection.projection.truncate)
                  await projection.projection.truncate({
                    ...projectionContext,
                    migrationOptions: databaseSchema,
                    observabilityScope: noopScope,
                  });
              }
            }
          }),
      },
    },
  };

  return eventStore;
};
