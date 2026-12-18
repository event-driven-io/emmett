import {
  describeSQL,
  getFormatter,
  isSchemaComponent,
  JSONSerializer,
  schemaComponent,
  schemaComponentMigrator,
  sqlMigration,
  type AnyConnection,
  type AnyDatabaseTransaction,
  type AnySchemaComponent,
  type DatabaseDriverType,
  type Dumbo,
  type RunSQLMigrationsResult,
  type SchemaComponentMigrateOptions,
  type SchemaComponentMigrator,
  type SQL,
  type SQLExecutor,
  type SQLMigration,
} from '@event-driven-io/dumbo';
import type { PgTimeouts } from '@event-driven-io/dumbo/pg';
import {
  handleInlineProjections,
  EmmettAttributes,
  EmmettMetrics,
  EmmettSpans,
  LogEvent,
  noopScope,
  projection,
  type CanHandle,
  type Event,
  type EventStoreReadSchemaOptions,
  type JSONSerializationOptions,
  type ProjectionDefinition,
  type ProjectionHandler,
  type ProjectionHandlerContext,
  type ReadEvent,
} from '@event-driven-io/emmett';
import type {
  AnyPostgreSQLEventStoreDriver,
  InferDumboConnectionFromEventStoreDriver,
  InferDumboOptionsFromEventStoreDriver,
  InferPoolFromEventStoreDriver,
  InferTransactionFromEventStoreDriver,
} from '../eventStoreDriver';
import type { PostgresReadEventMetadata } from '../postgreSQLEventStore';
import type { EventStoreSchemaMigrationOptions } from '../schema';
import { defaultTag } from '../schema/typing';
import {
  InlineProjectionLockNotAcquiredError,
  InlineProjectionNotActiveError,
  toProjectionLockKey,
} from './locks';
import { tryAcquireProjectionLock } from './locks/tryAcquireProjectionLock';
import { registerProjection } from './management';

export type PostgreSQLProjectionHandlerContext<
  Driver extends AnyPostgreSQLEventStoreDriver = AnyPostgreSQLEventStoreDriver,
> = ProjectionHandlerContext<
  {
    execute: SQLExecutor;
    driverType: DatabaseDriverType;
    driver?: Driver;
  } &
    // TODO: This should be only for Init options
    // Make init options type configurable for projections
    EventStoreSchemaMigrationOptions,
  {
    connection: InferDumboConnectionFromEventStoreDriver<Driver>;
    transaction: InferTransactionFromEventStoreDriver<Driver>;
    pool: InferPoolFromEventStoreDriver<Driver>;
    connectionOptions?: InferDumboOptionsFromEventStoreDriver<Driver>;
  }
>;

export const transactionToPostgreSQLProjectionHandlerContext = <
  Driver extends AnyPostgreSQLEventStoreDriver = AnyPostgreSQLEventStoreDriver,
>(
  session: {
    pool: Dumbo;
    driver?: Driver;
    connectionOptions?: InferDumboOptionsFromEventStoreDriver<Driver>;
  },
  transaction: AnyDatabaseTransaction,
): PostgreSQLProjectionHandlerContext<Driver> =>
  ({
    execute: transaction.execute,
    driverType: session.pool.driverType,
    driver: session.driver,
    session: {
      ...session,
      connection: transaction.connection as AnyConnection,
      transaction: transaction,
    },
    observabilityScope: noopScope,
  }) as PostgreSQLProjectionHandlerContext<Driver>;

export type PostgreSQLProjectionHandler<
  EventType extends Event = Event,
  EventMetaDataType extends PostgresReadEventMetadata =
    PostgresReadEventMetadata,
  Driver extends AnyPostgreSQLEventStoreDriver = AnyPostgreSQLEventStoreDriver,
> = ProjectionHandler<
  EventType,
  EventMetaDataType,
  PostgreSQLProjectionHandlerContext<Driver>
>;

export type PostgreSQLProjectionDefinition<
  EventType extends Event = Event,
  EventPayloadType extends Event = EventType,
  Driver extends AnyPostgreSQLEventStoreDriver = AnyPostgreSQLEventStoreDriver,
> = ProjectionDefinition<
  EventType,
  PostgresReadEventMetadata,
  PostgreSQLProjectionHandlerContext<Driver>,
  EventPayloadType
>;

export type PostgreSQLProjectionHandlerOptions<
  EventType extends Event = Event,
> = {
  events: ReadEvent<EventType, PostgresReadEventMetadata>[];
  projections: PostgreSQLProjectionDefinition<EventType>[];
  partition?: string;
  onInlineProjectionRefused?: 'fail' | 'skip';
} & PostgreSQLProjectionHandlerContext;

export const handleProjections = async <EventType extends Event = Event>(
  options: PostgreSQLProjectionHandlerOptions<EventType>,
): Promise<void> => {
  const {
    projections: allProjections,
    events,
    session,
    partition = defaultTag,
    onInlineProjectionRefused = 'skip',
  } = options;
  const { transaction } = session;

  await handleInlineProjections({
    projections: allProjections,
    events,
    streamName: events[0]?.metadata.streamName,
    observabilityScope: options.observabilityScope,
    partition,
    handle: async (projection, filteredEvents, observabilityScope) => {
      if (projection.name) {
        const identity = {
          projectionName: projection.name,
          partition,
          version: projection.version ?? 1,
        };
        const databaseSchemaName = options.migrationOptions?.databaseSchemaName;
        const lock = await tryAcquireProjectionLock(transaction.execute, {
          ...identity,
          databaseSchemaName,
          lockKey: toProjectionLockKey({
            ...identity,
            databaseSchemaName,
          }),
        });

        if (!lock.acquired) {
          const metricAttributes = {
            [EmmettAttributes.projection.name]: identity.projectionName,
            [EmmettAttributes.projection.version]: identity.version,
            [EmmettAttributes.projection.partition]: identity.partition,
            [EmmettAttributes.projection.handlingType]: 'inline',
            [EmmettAttributes.projection.lock.failureReason]: lock.reason,
            [EmmettAttributes.projection.lock.action]:
              onInlineProjectionRefused,
          };
          const eventAttributes = {
            ...metricAttributes,
            [EmmettAttributes.projection.event.count]: filteredEvents.length,
            [EmmettAttributes.projection.event.ids]: filteredEvents.map(
              ({ metadata }) => metadata.messageId,
            ),
            [EmmettAttributes.projection.stream.names]: filteredEvents.map(
              ({ metadata }) => metadata.streamName,
            ),
            [EmmettAttributes.projection.stream.positions]: filteredEvents.map(
              ({ metadata }) => metadata.streamPosition.toString(),
            ),
          };
          observabilityScope.setAttributes(eventAttributes, {
            target: 'currentSpan',
          });
          observabilityScope.meter
            .counter(EmmettMetrics.projection.handle.refusals)
            .add(1, metricAttributes);

          if (onInlineProjectionRefused === 'fail') {
            throw lock.reason === 'projection_inactive'
              ? InlineProjectionNotActiveError(identity)
              : InlineProjectionLockNotAcquiredError(identity);
          }

          observabilityScope.log(
            LogEvent.warn(
              `${EmmettSpans.projection.handle.operation}.skipped`,
              {
                body:
                  lock.reason === 'projection_inactive'
                    ? 'Inline projection skipped because it is not active'
                    : 'Inline projection skipped because its lock was not acquired',
                attributes: { ...eventAttributes },
              },
            ),
          );
          return;
        }
      }

      await projection.handle(filteredEvents, {
        driverType: options.driverType,
        driver: options.driver,
        session,
        execute: transaction.execute,
        migrationOptions: options.migrationOptions,
        observabilityScope,
      });
    },
  });
};

export const postgreSQLProjection = <
  EventType extends Event,
  EventPayloadType extends Event = EventType,
>(
  definition: PostgreSQLProjectionDefinition<EventType, EventPayloadType>,
): PostgreSQLProjectionDefinition<EventType, EventPayloadType> =>
  projection<
    EventType,
    PostgresReadEventMetadata,
    PostgreSQLProjectionHandlerContext,
    EventPayloadType
  >({
    ...definition,
    init: async (options) => {
      await registerProjection<
        PostgresReadEventMetadata,
        PostgreSQLProjectionHandlerContext
      >(options.context.execute, {
        databaseSchemaName:
          options.context.migrationOptions?.databaseSchemaName,
        // TODO: pass partition from options
        partition: defaultTag,
        status: 'active',
        clock: options.clock,
        registration: {
          type: 'async',
          // TODO: fix this
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-explicit-any
          projection: definition as any,
        },
      });
      if (definition.init) {
        await definition.init(options);
      }
    },
  });

export type PostgreSQLProjectionEnsureMigratedOptions = Parameters<
  SchemaComponentMigrator<AnySchemaComponent, PgTimeouts>['ensureMigrated']
>[0];

export type PostgreSQLProjectionSchemaContext = {
  execute: SQLExecutor;
  session: { pool: Dumbo };
} & EventStoreSchemaMigrationOptions;

export type PostgreSQLProjectionSchema = {
  readonly component: AnySchemaComponent;
  readonly migrations: ReadonlyArray<SQLMigration>;
  sql(): string;
  print(): void;
  withDatabaseSchemaName(
    databaseSchemaName: string,
  ): PostgreSQLProjectionSchema;
  migrate(
    context: PostgreSQLProjectionSchemaContext,
    options?: SchemaComponentMigrateOptions<PgTimeouts>,
  ): Promise<RunSQLMigrationsResult>;
  ensureMigrated(
    context: PostgreSQLProjectionSchemaContext,
    options?: PostgreSQLProjectionEnsureMigratedOptions,
  ): Promise<void>;
};

export type PostgreSQLProjectionWithSchema<
  EventType extends Event = Event,
  EventPayloadType extends Event = EventType,
  Driver extends AnyPostgreSQLEventStoreDriver = AnyPostgreSQLEventStoreDriver,
> = PostgreSQLProjectionDefinition<EventType, EventPayloadType, Driver> & {
  schema: PostgreSQLProjectionSchema;
};

export const isPostgreSQLProjectionWithSchema = <Projection extends object>(
  projection: Projection,
): projection is Projection & { schema: PostgreSQLProjectionSchema } =>
  'schema' in projection &&
  typeof projection.schema === 'object' &&
  projection.schema !== null &&
  'component' in projection.schema &&
  isSchemaComponent(projection.schema.component);

export const postgreSQLProjectionWithDatabaseSchemaName = <
  Projection extends object,
>(
  projection: Projection,
  databaseSchemaName: string | undefined,
): Projection =>
  databaseSchemaName !== undefined &&
  isPostgreSQLProjectionWithSchema(projection)
    ? {
        ...projection,
        schema: projection.schema.withDatabaseSchemaName(databaseSchemaName),
      }
    : projection;

const hasDefaultSchemaName = (
  component: AnySchemaComponent,
): component is AnySchemaComponent & {
  withDefaultSchemaName: (
    defaultSchemaName: string | undefined,
  ) => AnySchemaComponent;
} =>
  'withDefaultSchemaName' in component &&
  typeof component.withDefaultSchemaName === 'function';

export const postgreSQLProjectionSchema = (
  component: AnySchemaComponent,
): PostgreSQLProjectionSchema => {
  const sql = () =>
    describeSQL(
      component.migrations().flatMap(({ sqls }) => sqls),
      getFormatter('PostgreSQL'),
      JSONSerializer,
    );

  const migrator = (context: PostgreSQLProjectionSchemaContext) => {
    const { dryRun: _dryRun, ...migrationOptions } =
      context.migrationOptions ?? {};

    return schemaComponentMigrator({
      ...migrationOptions,
      pool: context.session.pool,
      component,
      execute: context.execute,
    });
  };

  const schema: PostgreSQLProjectionSchema = {
    component,
    get migrations() {
      return component.migrations();
    },
    sql,
    print: () => console.log(sql()),
    withDatabaseSchemaName: (databaseSchemaName) => {
      if (!hasDefaultSchemaName(component)) return schema;

      const mapped = component.withDefaultSchemaName(databaseSchemaName);

      return mapped === component ? schema : postgreSQLProjectionSchema(mapped);
    },
    migrate: (context, options) => migrator(context).migrate(options),
    ensureMigrated: (context, options) =>
      migrator(context).ensureMigrated(options),
  };

  return schema;
};

export type PostgreSQLSchemaOptions = {
  schema?: { definition?: AnySchemaComponent };
  migrations?: SQLMigration[];
};

export const postgreSQLSchemaOf = (
  options: PostgreSQLSchemaOptions,
  databaseSchemaName: string | undefined,
): PostgreSQLProjectionSchema | undefined => {
  const { migrations } = options;
  const component =
    options.schema?.definition ??
    (migrations
      ? schemaComponent('emt:processors:postgresql', {
          migrations: () => migrations,
        })
      : undefined);

  if (!component) return undefined;

  const schema = postgreSQLProjectionSchema(component);

  return databaseSchemaName !== undefined
    ? schema.withDatabaseSchemaName(databaseSchemaName)
    : schema;
};

export type PostgreSQLRawSQLProjectionSchemaOptions =
  | (PostgreSQLSchemaOptions & { init?: never })
  | {
      schema?: never;
      migrations?: never;
      /**
       * @deprecated Use `migrations` or `schema` instead.
       *
       * The returned SQL runs once, as the migration named
       * `emt:projections:<projection name>:init`. If you change the SQL later,
       * migrating fails with a migration hash mismatch. Add the change as a new
       * migration in `migrations` instead.
       *
       * @example
       * migrations: [
       *   sqlMigration('product_sales:create', [
       *     SQL`CREATE TABLE IF NOT EXISTS product_sales (id TEXT PRIMARY KEY)`,
       *   ]),
       * ],
       */
      init?: () => SQL | SQL[];
    };

export type PostgreSQLRawBatchSQLProjection<
  EventType extends Event,
  EventPayloadType extends Event = EventType,
> = {
  name: string;
  kind?: string;
  version?: number;
  evolve: (
    events: EventType[],
    context: PostgreSQLProjectionHandlerContext,
  ) => Promise<SQL[]> | SQL[];
  canHandle: CanHandle<EventType>;
  eventsOptions?: {
    schema?: EventStoreReadSchemaOptions<EventType, EventPayloadType>;
  };
} & PostgreSQLRawSQLProjectionSchemaOptions &
  JSONSerializationOptions;

export const postgreSQLRawBatchSQLProjection = <
  EventType extends Event,
  EventPayloadType extends Event = EventType,
>(
  options: PostgreSQLRawBatchSQLProjection<EventType, EventPayloadType>,
): PostgreSQLProjectionDefinition<EventType, EventPayloadType> => {
  const definition = postgreSQLProjection<EventType, EventPayloadType>({
    name: options.name,
    kind: options.kind ?? 'emt:projections:postgresql:raw_sql:batch',
    version: options.version,
    canHandle: options.canHandle,
    eventsOptions: options.eventsOptions,
    handle: async (events, context) => {
      const sqls: SQL[] = await options.evolve(events, context);

      await context.execute.batchCommand(sqls);
    },
  });

  const { init, migrations } = options;
  const migrationsOf = migrations
    ? () => migrations
    : init
      ? () => [
          sqlMigration(`emt:projections:${options.name}:init`, [init()].flat()),
        ]
      : undefined;
  const component =
    options.schema?.definition ??
    (migrationsOf
      ? schemaComponent('emt:projections:postgresql:raw_sql', {
          migrations: migrationsOf,
        })
      : undefined);

  if (!component) return definition;

  const withSchema: PostgreSQLProjectionWithSchema<
    EventType,
    EventPayloadType
  > = {
    ...definition,
    schema: postgreSQLProjectionSchema(component),
  };

  return withSchema;
};

export type PostgreSQLRawSQLProjection<
  EventType extends Event,
  EventPayloadType extends Event = EventType,
> = {
  name: string;
  kind?: string;
  version?: number;
  evolve: (
    events: EventType,
    context: PostgreSQLProjectionHandlerContext,
  ) => Promise<SQL[]> | SQL[] | Promise<SQL> | SQL;
  canHandle: CanHandle<EventType>;
  eventsOptions?: {
    schema?: EventStoreReadSchemaOptions<EventType, EventPayloadType>;
  };
} & PostgreSQLRawSQLProjectionSchemaOptions &
  JSONSerializationOptions;

export const postgreSQLRawSQLProjection = <
  EventType extends Event,
  EventPayloadType extends Event = EventType,
>(
  options: PostgreSQLRawSQLProjection<EventType, EventPayloadType>,
): PostgreSQLProjectionDefinition<EventType, EventPayloadType> => {
  const { evolve, kind, ...rest } = options;
  return postgreSQLRawBatchSQLProjection<EventType, EventPayloadType>({
    kind: kind ?? 'emt:projections:postgresql:raw:_sql:single',
    ...rest,
    evolve: async (events, context) => {
      const sqls: SQL[] = [];

      for (const event of events) {
        const pendingSqls = await evolve(event, context);
        if (Array.isArray(pendingSqls)) {
          sqls.push(...pendingSqls);
        } else {
          sqls.push(pendingSqls);
        }
      }
      return sqls;
    },
  });
};
