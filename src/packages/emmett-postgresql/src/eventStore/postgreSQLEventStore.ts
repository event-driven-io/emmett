import {
  dedupeMigrations,
  dumbo,
  fromDatabaseDriverType,
  getFormatter,
  JSONSerializer,
  schemaComponentMigrator,
  type AnySchemaComponent,
  type MigrationStyle,
  type RunSQLMigrationsResult,
  type SchemaComponentMigrateOptions,
  type SQLMigration,
} from '@event-driven-io/dumbo';
import type {
  PgClientConnection,
  PgConnection,
  PgDriverType,
  PgPool,
  PgPoolClientConnection,
  PgPoolOptions,
  PgTransaction,
} from '@event-driven-io/dumbo/pg';
import { pgEventStoreDriver, type PgEventStoreDriver } from '../pg';
import {
  assertExpectedVersionMatchesCurrent,
  defaultTag,
  EmmettSpans,
  eventStoreCollector,
  eventStoreObservability,
  ExpectedVersionConflictError,
  mergeObservability,
  NO_CONCURRENCY_CHECK,
  noopScope,
  closeable,
  type Closeable,
  prepareMessagesToAppend,
  unknownTag,
  withOperationScope,
  type AggregateStreamOptions,
  type AggregateStreamResult,
  type AnyEvent,
  type AnyMessage,
  type AppendToStreamOptions,
  type AppendToStreamResultWithGlobalPosition,
  type EmmettObservabilityConfig,
  type Event,
  type EventStore,
  type EventStoreSession,
  type EventStoreSessionFactory,
  type JSONSerializationOptions,
  systemClock,
  type Clock,
  type Message,
  type ObservabilityScope,
  type ProjectionHandlingType,
  type ProjectionRegistration,
  type BeforeEventStoreCommitHandler,
  type ReadEvent,
  type ReadEventMetadataWithGlobalPosition,
  type ReadStreamOptions,
  type ReadStreamResult,
  type StreamExistsResult,
} from '@event-driven-io/emmett';
import type pg from 'pg';
import {
  postgreSQLEventStoreConsumer,
  type PostgreSQLEventStoreConsumer,
  type PostgreSQLEventStoreConsumerConfig,
} from './consumers';
import {
  handleProjections,
  isPostgreSQLProjectionWithSchema,
  postgreSQLProjectionWithDatabaseSchemaName,
  transactionToPostgreSQLProjectionHandlerContext,
  type PostgreSQLProjectionEnsureMigratedOptions,
  type PostgreSQLProjectionDefinition,
  type PostgreSQLProjectionHandlerContext,
} from './projections';
import {
  appendToStream,
  createEventStoreSchema,
  eventStoreDatabaseSchema,
  eventStoreSchemaComponent,
  eventStoreSchemaSQL,
  PostgreSQLEventStoreCheckpoint,
  readStream,
  streamExists,
  type AppendToStreamBeforeCommitHook,
  type EventStoreDatabaseSchemaOptions,
  type PostgresStreamExistsOptions,
} from './schema';
import { truncateTables } from './schema/truncateTables';
import { qualifiedMessagesTableName } from './schema/typing';
import type {
  AnyPostgreSQLEventStoreDriver,
  PoolOrConnectionOptions,
} from './eventStoreDriver';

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
export type PostgreSQLEventStoreSessionOptions =
  { connection: PgConnection } | { transaction: PgTransaction | true };

/**
 * A PostgreSQL event store. Close it with `close()` or `await using`: it closes
 * the pool it created. It also closes on SIGTERM or SIGINT in the `resources`
 * shutdown step.
 */
export interface PostgresEventStore
  extends
    EventStore<PostgresReadEventMetadata>,
    EventStoreSessionFactory<
      PostgresEventStore,
      PostgreSQLEventStoreSessionOptions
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
    options?: PostgreSQLEventStoreConsumerConfig<ConsumerMessageType> & {
      includeAsyncProjections?: boolean;
    },
  ): PostgreSQLEventStoreConsumer<ConsumerMessageType>;
  close(): Promise<void>;
  streamExists(
    streamName: string,
    options?: PostgresStreamExistsOptions,
  ): Promise<StreamExistsResult>;
  schema: {
    readonly component: AnySchemaComponent;
    readonly migrations: ReadonlyArray<SQLMigration>;
    sql(): string;
    print(): void;
    ensureMigrated(
      options?: PostgreSQLProjectionEnsureMigratedOptions,
    ): Promise<void>;
    migrate(
      options?: Omit<SchemaComponentMigrateOptions, 'execute'>,
    ): Promise<RunSQLMigrationsResult>;
    dangerous: {
      truncate(options?: {
        resetSequences?: boolean;
        truncateProjections?: boolean;
      }): Promise<void>;
    };
  };
}

export type PostgresReadEventMetadata = ReadEventMetadataWithGlobalPosition;

export type PostgresReadEvent<EventType extends Event = Event> = ReadEvent<
  EventType,
  PostgresReadEventMetadata
>;

type PostgresEventStorePooledOptions =
  | {
      connector?: PgDriverType;
      connectionString?: string;
      database?: string;
      pooled: true;
      pool: pg.Pool;
    }
  | {
      connector?: PgDriverType;
      connectionString?: string;
      database?: string;
      pool: pg.Pool;
    }
  | {
      connector?: PgDriverType;
      connectionString?: string;
      database?: string;
      pooled: true;
    }
  | {
      connector?: PgDriverType;
      connectionString?: string;
      database?: string;
    };

type PostgresEventStoreNotPooledOptions =
  | {
      connector?: PgDriverType;
      connectionString?: string;
      database?: string;
      pooled: false;
      client: pg.Client;
    }
  | {
      connector?: PgDriverType;
      connectionString?: string;
      database?: string;
      client: pg.Client;
    }
  | {
      connector?: PgDriverType;
      connectionString?: string;
      database?: string;
      pooled: false;
    }
  | {
      connector?: PgDriverType;
      connectionString?: string;
      database?: string;
      connection: PgPoolClientConnection | PgClientConnection;
      pooled?: false;
    }
  | {
      connector?: PgDriverType;
      connectionString?: string;
      database?: string;
      dumbo: PgPool;
      pooled?: false;
    };

export type PostgresEventStoreConnectionOptions =
  PostgresEventStorePooledOptions | PostgresEventStoreNotPooledOptions;

export type PostgreSQLProjectionsOptions<
  Driver extends AnyPostgreSQLEventStoreDriver = AnyPostgreSQLEventStoreDriver,
> =
  | ProjectionRegistration<
      ProjectionHandlingType,
      PostgresReadEventMetadata,
      PostgreSQLProjectionHandlerContext<Driver>
    >[]
  | {
      register: ProjectionRegistration<
        ProjectionHandlingType,
        PostgresReadEventMetadata,
        PostgreSQLProjectionHandlerContext<Driver>
      >[];
      onInlineProjectionRefused?: 'fail' | 'skip';
    };

/**
 * Options of {@link getPostgreSQLEventStore}: the driver with connection
 * options or a pool, projections, observability, clock, schema and hooks.
 */
export type PostgresEventStoreOptions<
  Driver extends AnyPostgreSQLEventStoreDriver = AnyPostgreSQLEventStoreDriver,
> = {
  driver: Driver;
  projections?: PostgreSQLProjectionsOptions<Driver>;
  observability?: EmmettObservabilityConfig;
  clock?: Clock;
  schema?: {
    autoMigration?: MigrationStyle;
    components?: ReadonlyArray<AnySchemaComponent>;
    migrations?: SQLMigration[];
  } & EventStoreDatabaseSchemaOptions;
  hooks?: {
    /**
     * This hook will be called **BEFORE** event store schema is created
     */
    onBeforeSchemaCreated?: (
      context: PostgreSQLProjectionHandlerContext<Driver>,
    ) => Promise<void> | void;
    /**
     * This hook will be called **BEFORE** events were stored in the event store.
     * @type {BeforeEventStoreCommitHandler<PostgresEventStore, HandlerContext>}
     */
    onBeforeCommit?: BeforeEventStoreCommitHandler<
      PostgresEventStore,
      {
        connection: PgConnection;
        transaction: PgTransaction;
      }
    >;
    /**
     * This hook will be called **AFTER** event store schema was created but before transaction commits
     */
    onAfterSchemaCreated?: (
      context: PostgreSQLProjectionHandlerContext<Driver>,
    ) => Promise<void> | void;
    /**
     * This hook will be called **AFTER** the event store has closed its connection pool
     */
    onClose?: () => Promise<void> | void;
  };
} & PoolOrConnectionOptions<Driver> &
  JSONSerializationOptions;

/**
 * @deprecated use `PostgresEventStoreOptions` instead; this alias is removed in
 * the next major.
 */
export type PostgresEventStoreDriverOptions<
  Driver extends AnyPostgreSQLEventStoreDriver = AnyPostgreSQLEventStoreDriver,
> = PostgresEventStoreOptions<Driver>;

/**
 * Options for the `getPostgreSQLEventStore(connectionString, options)` form.
 *
 * @deprecated pass an options object carrying `driver` instead; this form is
 * removed in the next major.
 */
export type PostgresEventStoreConnectionStringOptions = {
  projections?: PostgreSQLProjectionsOptions<PgEventStoreDriver>;
  observability?: EmmettObservabilityConfig;
  schema?: {
    autoMigration?: MigrationStyle;
    components?: ReadonlyArray<AnySchemaComponent>;
    migrations?: SQLMigration[];
  } & EventStoreDatabaseSchemaOptions;
  hooks?: {
    /**
     * This hook will be called **BEFORE** event store schema is created
     */
    onBeforeSchemaCreated?: (
      context: PostgreSQLProjectionHandlerContext<PgEventStoreDriver>,
    ) => Promise<void> | void;
    /**
     * This hook will be called **BEFORE** events were stored in the event store.
     * @type {BeforeEventStoreCommitHandler<PostgresEventStore, HandlerContext>}
     */
    onBeforeCommit?: BeforeEventStoreCommitHandler<
      PostgresEventStore,
      {
        connection: PgConnection;
        transaction: PgTransaction;
      }
    >;
    /**
     * This hook will be called **AFTER** event store schema was created but before transaction commits
     */
    onAfterSchemaCreated?: (
      context: PostgreSQLProjectionHandlerContext<PgEventStoreDriver>,
    ) => Promise<void> | void;
    /**
     * This hook will be called **AFTER** the event store has closed its connection pool
     */
    onClose?: () => Promise<void> | void;
  };
  connectionOptions?: PostgresEventStoreConnectionOptions;
} & JSONSerializationOptions;

export const defaultPostgreSQLOptions: PostgresEventStoreConnectionStringOptions =
  {
    projections: [],
    schema: { autoMigration: 'CreateOrUpdate' },
  };

export const PostgreSQLEventStoreDefaultStreamVersion = 0n;

/**
 * @deprecated pass an options object carrying `driver` instead; this form is
 * removed in the next major.
 */
export function getPostgreSQLEventStore(
  connectionString: string,
  options?: PostgresEventStoreConnectionStringOptions,
): PostgresEventStore;
/**
 * Creates a PostgreSQL event store. It closes only the pool it created, not a
 * pool you pass in.
 */
export function getPostgreSQLEventStore<
  Driver extends AnyPostgreSQLEventStoreDriver = AnyPostgreSQLEventStoreDriver,
>(options: PostgresEventStoreOptions<Driver>): PostgresEventStore;
export function getPostgreSQLEventStore(
  connectionStringOrOptions: string | PostgresEventStoreOptions,
  maybeOptions: PostgresEventStoreConnectionStringOptions = defaultPostgreSQLOptions,
): PostgresEventStore {
  const optionsWithDriver =
    typeof connectionStringOrOptions === 'string'
      ? undefined
      : connectionStringOrOptions;

  const options: PostgresEventStoreOptions = optionsWithDriver
    ? optionsWithDriver
    : (maybeOptions as PostgresEventStoreOptions);

  const poolOptions = {
    connectionString:
      typeof connectionStringOrOptions === 'string'
        ? connectionStringOrOptions
        : '',
    ...(optionsWithDriver ? {} : (maybeOptions.connectionOptions ?? {})),
  };
  /**
   * Built even when a pool is supplied, so the handler context always carries
   * the options the driver would have connected with.
   */
  // TODO: Fix this cast when introducing more drivers
  const dumboOptions = (
    optionsWithDriver
      ? optionsWithDriver.driver.mapToDumboOptions(optionsWithDriver)
      : pgEventStoreDriver.mapToDumboOptions({
          connectionString: poolOptions.connectionString,
          connectionOptions: poolOptions,
        })
  ) as PgPoolOptions;

  // TODO: Fix this cast when introducing more drivers
  const eventStoreDriver = (optionsWithDriver?.driver ??
    pgEventStoreDriver) as PgEventStoreDriver;

  const isOwnPool = optionsWithDriver
    ? !optionsWithDriver.pool
    : !('dumbo' in poolOptions);

  // TODO: Fix this cast when introducing more drivers
  const pool = (
    optionsWithDriver
      ? (optionsWithDriver.pool ??
        dumbo({ serialization: options.serialization, ...dumboOptions }))
      : 'dumbo' in poolOptions
        ? poolOptions.dumbo
        : dumbo({ serialization: options.serialization, ...dumboOptions })
  ) as PgPool;

  const session = {
    pool,
    driver: eventStoreDriver,
    connectionOptions: dumboOptions,
  };

  let migrateSchema: Promise<RunSQLMigrationsResult> | undefined = undefined;

  const autoGenerateSchema =
    options.schema?.autoMigration === undefined ||
    options.schema?.autoMigration !== 'None';

  const databaseSchema = eventStoreDatabaseSchema(options.schema);
  const projectionOptions = Array.isArray(options.projections)
    ? { register: options.projections, onInlineProjectionRefused: undefined }
    : options.projections;
  const projections = (projectionOptions?.register ?? []).map(
    (registration) => ({
      ...registration,
      projection: postgreSQLProjectionWithDatabaseSchemaName(
        registration.projection,
        databaseSchema.projectionsDatabaseSchemaName,
      ),
    }),
  );
  const inlineProjections = projections
    .filter(({ type }) => type === 'inline')
    .map(({ projection }) => projection);
  const asyncProjections = projections
    .filter(({ type }) => type === 'async')
    .map(({ projection }) => projection);
  const projectionSchemaComponents = (
    registrations: typeof projections,
  ): AnySchemaComponent[] =>
    registrations
      .map(({ projection }) => projection)
      .filter(isPostgreSQLProjectionWithSchema)
      .map(({ schema }) => schema.component);
  const schemaMigrator = schemaComponentMigrator({
    pool,
    component: eventStoreSchemaComponent(
      options.schema,
      projectionSchemaComponents(projections),
    ),
    migrationTable: databaseSchema.migrationTable,
  });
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

  const migrate = async (
    migrationOptions?: Omit<SchemaComponentMigrateOptions, 'execute'>,
  ) => {
    if (!migrateSchema) {
      const schemaMigrationOptions = {
        ...options.schema,
        ...migrationOptions,
        ...databaseSchema,
      };

      // TODO: Fix this cast when introducing more drivers
      const migration = createEventStoreSchema({
        ...session,
        hooks: {
          onBeforeSchemaCreated: async (context) => {
            if (options.hooks?.onBeforeSchemaCreated) {
              await options.hooks.onBeforeSchemaCreated(context);
            }
          },
          onAfterSchemaCreated: async (context) => {
            for (const projection of inlineProjections) {
              if (projection.init) {
                await projection.init({
                  version: projection.version ?? 1,
                  status: 'active',
                  registrationType: 'inline',
                  clock: options.clock,
                  context: {
                    ...context,
                    migrationOptions: schemaMigrationOptions,
                    observabilityScope: noopScope,
                  },
                });
              }
            }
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

  const ensureSchemaExists = () => {
    if (!autoGenerateSchema) return Promise.resolve();

    if (options.schema?.autoMigration === 'EnsureMigrated')
      return schemaMigrator.ensureMigrated();

    return migrate();
  };

  const readStreamFromPostgreSQL = <
    EventType extends Event,
    EventPayloadType extends Event = EventType,
  >(
    streamName: string,
    readOptions?: ReadStreamOptions<EventType, EventPayloadType>,
  ): Promise<ReadStreamResult<EventType, PostgresReadEventMetadata>> =>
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
            serialization: options.serialization ?? readOptions?.serialization,
          },
        );
      },
      readOptions?.observability,
    );

  const onBeforeCommitHook = options.hooks?.onBeforeCommit;

  const beforeCommitHook = (
    appendScope: ObservabilityScope,
  ): AppendToStreamBeforeCommitHook | undefined =>
    inlineProjections.length > 0 || onBeforeCommitHook
      ? async (events, context) => {
          await handleProjections({
            projections: inlineProjections,
            events: events as ReadEvent<Event, PostgresReadEventMetadata>[],
            ...transactionToPostgreSQLProjectionHandlerContext(
              session,
              context.transaction,
            ),
            migrationOptions: databaseSchema,
            observabilityScope: appendScope,
            onInlineProjectionRefused:
              projectionOptions?.onInlineProjectionRefused,
          });

          if (onBeforeCommitHook)
            await onBeforeCommitHook(
              events as ReadEvent<Event, PostgresReadEventMetadata>[],
              context,
            );
        }
      : undefined;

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
      { serializer: JSONSerializer },
    );

  const eventStore: PostgresEventStore = {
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
          resetSequences?: boolean;
          truncateProjections?: boolean;
        }): Promise<void> =>
          pool.withTransaction(async (transaction) => {
            await ensureSchemaExists();
            await truncateTables(transaction.execute, {
              ...truncateOptions,
              databaseSchemaName: databaseSchema.databaseSchemaName,
            });

            if (truncateOptions?.truncateProjections) {
              const projectionContext =
                transactionToPostgreSQLProjectionHandlerContext(
                  session,
                  transaction,
                );
              for (const projection of projections) {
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
    async aggregateStream<
      State,
      EventType extends Event,
      EventPayloadType extends Event = EventType,
    >(
      streamName: string,
      options: AggregateStreamOptions<
        State,
        EventType,
        PostgresReadEventMetadata,
        EventPayloadType
      >,
    ): Promise<AggregateStreamResult<State>> {
      return collector.instrumentAggregate(
        streamName,
        async (scope) => {
          const { evolve, initialState, read } = options;

          const expectedStreamVersion = read?.expectedStreamVersion;

          let state = initialState();

          const result = await readStreamFromPostgreSQL<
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
            PostgreSQLEventStoreDefaultStreamVersion,
          );

          for (const event of result.events) {
            if (!event) continue;
            state = evolve(state, event);
          }

          return {
            currentStreamVersion:
              result.events[result.events.length - 1]?.metadata
                .streamPosition ?? PostgreSQLEventStoreDefaultStreamVersion,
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
    ): Promise<ReadStreamResult<EventType, PostgresReadEventMetadata>> =>
      readStreamFromPostgreSQL(streamName, readOptions),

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
          const eventsToAppend: Message[] = prepared.map((message, index) => ({
            ...message,
            metadata: {
              ...message.metadata,
              ...traceContexts[index],
            },
          }));

          const appendResult = await pool.withConnection(async (connection) =>
            appendToStream(
              // TODO: Fix this when introducing more drivers
              connection,
              streamName,
              streamType,
              eventsToAppend,
              {
                ...(appendOptions as AppendToStreamOptions),
                context: scope.context,
                beforeCommitHook: beforeCommitHook(scope),
                databaseSchemaName: databaseSchema.databaseSchemaName,
              },
            ),
          );

          if (!appendResult.success)
            throw new ExpectedVersionConflictError(
              -1n, //TODO: Return actual version in case of error
              appendOptions?.expectedStreamVersion ?? NO_CONCURRENCY_CHECK,
            );

          return {
            nextExpectedStreamVersion: appendResult.nextStreamPosition,
            lastEventGlobalPosition:
              PostgreSQLEventStoreCheckpoint.toProcessorCheckpoint(
                appendResult.checkpoints[appendResult.checkpoints.length - 1]!,
              ),
            createdNewStream:
              appendResult.nextStreamPosition === BigInt(events.length),
          };
        },
        appendOptions?.observability,
      ),

    streamExists: async (
      streamName: string,
      options?: PostgresStreamExistsOptions,
    ): Promise<StreamExistsResult> => {
      await ensureSchemaExists();
      return streamExists(pool.execute, streamName, {
        ...options,
        databaseSchemaName: databaseSchema.databaseSchemaName,
      });
    },

    consumer: <ConsumerMessageType extends Message = AnyMessage>(
      consumerOptions?: PostgreSQLEventStoreConsumerConfig<ConsumerMessageType> & {
        includeAsyncProjections?: boolean;
      },
    ): PostgreSQLEventStoreConsumer<ConsumerMessageType> => {
      const storeMigrates =
        consumerOptions?.schema?.autoMigration === undefined;
      const consumer = postgreSQLEventStoreConsumer<ConsumerMessageType>({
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
        /**
         * The consumer's own `connectionString` option is deprecated and pg
         * specific, so it is read back out of the pg connection context.
         */
        connectionString: dumboOptions.connectionString,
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
            projection: projection as unknown as PostgreSQLProjectionDefinition<
              ConsumerMessageType & AnyEvent
            >,
            migrationOptions: storeMigrates
              ? { ...options.schema, ...databaseSchema, autoMigration: 'None' }
              : undefined,
          });

      consumers.add(consumer);
      return consumer;
    },

    ...storeResource,

    async withSession<T = unknown>(
      callback: (session: EventStoreSession<PostgresEventStore>) => Promise<T>,
      sessionOptions?: PostgreSQLEventStoreSessionOptions,
    ): Promise<T> {
      const sessionStore = (connection: PgConnection) =>
        optionsWithDriver
          ? getPostgreSQLEventStore({
              ...optionsWithDriver,
              pool: dumbo({
                serialization: options.serialization,
                ...dumboOptions,
                driver: optionsWithDriver.driver.dumboDriver,
                connection,
              }),
              schema: {
                ...(options.schema ?? {}),
                autoMigration: 'None',
              },
            })
          : getPostgreSQLEventStore(poolOptions.connectionString, {
              ...options,
              connectionOptions: {
                connection,
              },
              schema: {
                ...(options.schema ?? {}),
                autoMigration: 'None',
              },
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
  };

  return eventStore;
}
