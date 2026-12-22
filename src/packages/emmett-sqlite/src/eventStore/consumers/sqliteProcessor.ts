import {
  dumbo,
  singleOrNull,
  SQL,
  type AnyDatabaseTransaction,
  type DatabaseDriverType,
  type SQLExecutor,
} from '@event-driven-io/dumbo';
import { sqliteAmbientConnectionPool } from '@event-driven-io/dumbo/sqlite';
import type {
  AnyCommand,
  AnyEvent,
  AnyMessage,
  AnyRecordedMessageMetadata,
  AsyncRetryOptions,
  BatchRecordedMessageHandlerWithContext,
  Checkpointer,
  Clock,
  CurrentMessageProcessorPosition,
  JSONSerializationOptions,
  LockAcquisitionPolicy,
  Message,
  MessageHandlerContext,
  MessageProcessingScope,
  ObservabilityScope,
  PartialHandlerContext,
  ProcessorHooks,
  ProcessorLock,
  ProcessorLockOptions,
  ProjectorOptions,
  ReactorOptions,
  ReadEventMetadataWithGlobalPosition,
  SingleMessageHandlerResult,
  SingleRecordedMessageHandlerWithContext,
  WorkflowProcessorContext,
  WorkflowProcessorOptions,
} from '@event-driven-io/emmett';
import {
  bigInt,
  defaultProcessorPartition,
  defaultProcessorVersion,
  deepEquals,
  EmmettAttributes,
  EmmettError,
  getProcessorInstanceId,
  getProjectorId,
  getWorkflowId,
  inMemoryCheckpointer,
  MessageProcessor,
  noopScope,
  projector,
  reactor,
  systemClock,
  unknownTag,
  workflowProcessor,
  type Event,
  type ReadEvent,
} from '@event-driven-io/emmett';
import type {
  AnySQLiteEventStoreDriver,
  InferDumboConnectionFromEventStoreDriver,
  InferDumboOptionsFromEventStoreDriver,
  InferOptionsFromEventStoreDriver,
  InferPoolFromEventStoreDriver,
  InferTransactionFromEventStoreDriver,
} from '../eventStoreDriver';
import { eventStoreDriverOf } from '../eventStoreDriver';
import {
  isSQLiteProjectionWithSchema,
  sqliteProjectionWithDatabaseSchemaName,
  sqliteSchemaOf,
  type SQLiteProjectionSchema,
  type SQLiteSchemaOptions,
} from '../projections';
import {
  eventStoreDatabaseSchema,
  processorsTable,
  tableReference,
  type EventStoreSchemaMigrationOptions,
} from '../schema';
import {
  getSQLiteEventStore,
  type SQLiteEventStore,
} from '../SQLiteEventStore';
import { sqliteCheckpointer } from './sqliteCheckpointer';

export type SQLiteProcessorEventsBatch<EventType extends Event = Event> = {
  messages: ReadEvent<EventType, ReadEventMetadataWithGlobalPosition>[];
};

export type SQLiteProcessorHandlerContext<
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
> = MessageHandlerContext<
  {
    partition: string;
    execute: SQLExecutor;
    driverType: DatabaseDriverType;
    driver?: Driver;
  } &
    // TODO: Reconsider if it should be for all processors
    EventStoreSchemaMigrationOptions,
  {
    connection: InferDumboConnectionFromEventStoreDriver<Driver>;
    transaction: InferTransactionFromEventStoreDriver<Driver>;
    pool: InferPoolFromEventStoreDriver<Driver>;
    messageStore: SQLiteEventStore<Driver>;
    connectionOptions?: InferDumboOptionsFromEventStoreDriver<Driver>;
  }
>;

export type SQLiteProcessor<
  MessageType extends Message = AnyMessage,
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
> = MessageProcessor<
  MessageType,
  ReadEventMetadataWithGlobalPosition,
  SQLiteProcessorHandlerContext<Driver>
>;

export type SQLiteProcessorEachMessageHandler<
  MessageType extends Message = Message,
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
> = SingleRecordedMessageHandlerWithContext<
  MessageType,
  ReadEventMetadataWithGlobalPosition,
  SQLiteProcessorHandlerContext<Driver>
>;

export type SQLiteProcessorEachBatchHandler<
  MessageType extends Message = Message,
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
> = BatchRecordedMessageHandlerWithContext<
  MessageType,
  ReadEventMetadataWithGlobalPosition,
  SQLiteProcessorHandlerContext<Driver>
>;

export type SQLiteProcessorStartFrom =
  CurrentMessageProcessorPosition | 'CURRENT';

export type SQLiteProcessorConnectionOptions<
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
> = {
  connection?: InferDumboConnectionFromEventStoreDriver<Driver>;
  pool?: InferPoolFromEventStoreDriver<Driver>;
} & Partial<InferOptionsFromEventStoreDriver<Driver>>;

type SQLiteConnectionOptions<
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
> = {
  connectionOptions?: SQLiteProcessorConnectionOptions<Driver>;
  driver?: Driver;
} & JSONSerializationOptions;

/**
 * Default SQLite processor lock lease duration in seconds (30 s, renewed every 10 s).
 */
export const SQLITE_PROCESSOR_LOCK_DEFAULT_TIMEOUT_SECONDS = 30;

export type SQLiteProcessorLockOptions = {
  databaseSchemaName?: string;
  processorId: string;
  version: number;
  partition: string;
  processorInstanceId: string;
  lockKey?: string;
  lockTimeoutSeconds?: number;
  clock?: Clock;
};

export type SQLiteProcessorLockContext = {
  execute: SQLExecutor;
  observabilityScope?: ObservabilityScope;
};

export type SQLiteProcessorLock = ProcessorLock<SQLiteProcessorLockContext>;

export const toSQLiteProcessorLockKey = ({
  databaseSchemaName,
  processorId,
  partition,
  version,
}: Pick<
  SQLiteProcessorLockOptions,
  'databaseSchemaName' | 'processorId' | 'partition' | 'version'
>): string =>
  databaseSchemaName
    ? `${partition}:${processorId}:${version}:${databaseSchemaName}`
    : `${partition}:${processorId}:${version}`;

const placeholderCheckpoint = bigInt.toNormalizedString(0n);

/**
 * Creates an opt-in SQLite processor lock backed by `emt_processors`.
 * Defaults to a 30-second lease (`timeoutInMs = 30_000`) renewed every
 * 10 seconds (`renewIntervalInMs = 10_000`).
 *
 * @param options Processor identity, schema, optional lease timeout and clock.
 * @returns A {@link SQLiteProcessorLock} implementing acquire, renew and release.
 */
export const sqliteProcessorLock = (
  options: SQLiteProcessorLockOptions,
): SQLiteProcessorLock => {
  let acquired = false;
  const clock = options.clock ?? systemClock;
  const lockTimeoutSeconds =
    options.lockTimeoutSeconds ?? SQLITE_PROCESSOR_LOCK_DEFAULT_TIMEOUT_SECONDS;
  const timeoutInMs = lockTimeoutSeconds * 1000;
  const renewIntervalInMs =
    lockTimeoutSeconds > 0 ? Math.floor(timeoutInMs / 3) : 0;
  const lockKey = options.lockKey ?? toSQLiteProcessorLockKey(options);
  const table = tableReference(
    options.databaseSchemaName,
    processorsTable.name,
  );
  const lockAttributes = {
    [EmmettAttributes.processor.id]: options.processorId,
    [EmmettAttributes.processor.instanceId]: options.processorInstanceId,
    [EmmettAttributes.processor.lock.key]: lockKey,
  };
  const { acquire, release, renew } = EmmettAttributes.processor.lock;
  const recordOutcome = (
    context: SQLiteProcessorLockContext,
    outcome:
      | { [acquire.result]: 'acquired' | 'not_acquired' | 'reused' }
      | { [release.result]: 'released' | 'not_held' | 'taken_over' }
      | { [renew.result]: 'renewed' | 'taken_over' | 'not_held' },
  ) =>
    context.observabilityScope?.setAttributes(
      { ...lockAttributes, ...outcome },
      { target: 'currentSpan' },
    );

  return {
    processorInstanceId: options.processorInstanceId,
    timeoutInMs,
    renewIntervalInMs,

    tryAcquire: async (
      context: SQLiteProcessorLockContext,
    ): Promise<boolean> => {
      if (acquired) {
        recordOutcome(context, { [acquire.result]: 'reused' });
        return true;
      }

      const nowMs = clock.now();
      const expiryThresholdMs = nowMs - lockTimeoutSeconds * 1000;

      const row = await singleOrNull(
        context.execute.command<{ last_processed_checkpoint: string }>(
          SQL`
            INSERT INTO ${table} (
              processor_id,
              partition,
              version,
              processor_instance_id,
              status,
              last_processed_checkpoint,
              created_at,
              last_updated
            )
            VALUES (
              ${options.processorId},
              ${options.partition},
              ${options.version},
              ${options.processorInstanceId},
              'running',
              ${placeholderCheckpoint},
              ${nowMs},
              ${nowMs}
            )
            ON CONFLICT (processor_id, partition, version) DO UPDATE
            SET processor_instance_id = excluded.processor_instance_id,
                status = 'running',
                last_updated = excluded.last_updated
            WHERE ${table}.processor_instance_id = excluded.processor_instance_id
               OR ${table}.processor_instance_id = ${unknownTag}
               OR ${table}.status = 'stopped'
               OR ${table}.last_updated IS NULL
               OR ${table}.last_updated < ${expiryThresholdMs}
            RETURNING last_processed_checkpoint
          `,
        ),
      );

      acquired = row !== null;
      recordOutcome(context, {
        [acquire.result]: acquired ? 'acquired' : 'not_acquired',
      });
      return acquired;
    },

    renew: async (context: SQLiteProcessorLockContext): Promise<boolean> => {
      if (!acquired) {
        recordOutcome(context, { [renew.result]: 'not_held' });
        return false;
      }

      const result = await context.execute.command(
        SQL`
          UPDATE ${table}
          SET last_updated = ${clock.now()}
          WHERE processor_id = ${options.processorId}
            AND partition = ${options.partition}
            AND version = ${options.version}
            AND processor_instance_id = ${options.processorInstanceId}
            AND status = 'running'
        `,
      );

      const renewed = (result.rowCount ?? 0) > 0;
      if (!renewed) acquired = false;

      recordOutcome(context, {
        [renew.result]: renewed ? 'renewed' : 'taken_over',
      });
      return renewed;
    },

    release: async (context: SQLiteProcessorLockContext): Promise<void> => {
      if (!acquired) {
        recordOutcome(context, { [release.result]: 'not_held' });
        return;
      }

      try {
        const result = await context.execute.command(
          SQL`
            UPDATE ${table}
            SET status = 'stopped',
                processor_instance_id = ${unknownTag},
                last_updated = ${clock.now()}
            WHERE processor_id = ${options.processorId}
              AND partition = ${options.partition}
              AND version = ${options.version}
              AND processor_instance_id = ${options.processorInstanceId}
          `,
        );

        const released = (result.rowCount ?? 0) > 0;
        recordOutcome(context, {
          [release.result]: released ? 'released' : 'taken_over',
        });
      } finally {
        acquired = false;
      }
    },
  };
};

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

export type SQLiteProcessorLockOption<
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
> =
  | boolean
  | {
      lock?: ProcessorLock<SQLiteProcessorHandlerContext<Driver>>;
      acquisitionPolicy?: LockAcquisitionPolicy;
      renewRetry?: AsyncRetryOptions;
      timeoutSeconds?: number;
    };

type SQLiteProcessorOptionsBase<
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
> = SQLiteConnectionOptions<Driver> & {
  lock?: SQLiteProcessorLockOption<Driver>;
} & EventStoreSchemaMigrationOptions;

export type SQLiteReactorOptions<
  MessageType extends Message = Message,
  MessagePayloadType extends AnyMessage = MessageType,
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
> = DistributiveOmit<
  ReactorOptions<
    MessageType,
    ReadEventMetadataWithGlobalPosition,
    SQLiteProcessorHandlerContext<Driver>,
    MessagePayloadType
  >,
  'lock'
> &
  SQLiteProcessorOptionsBase<Driver> &
  SQLiteSchemaOptions;

export type SQLiteProjectorOptions<
  EventType extends AnyEvent = AnyEvent,
  EventPayloadType extends Event = EventType,
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
> = DistributiveOmit<
  ProjectorOptions<
    EventType,
    ReadEventMetadataWithGlobalPosition,
    SQLiteProcessorHandlerContext<Driver>,
    EventPayloadType
  >,
  'lock'
> &
  SQLiteProcessorOptionsBase<Driver>;

export type SQLiteWorkflowProcessorOptions<
  Input extends AnyEvent | AnyCommand,
  State,
  Output extends AnyEvent | AnyCommand,
  MetaDataType extends AnyRecordedMessageMetadata = AnyRecordedMessageMetadata,
  HandlerContext extends WorkflowProcessorContext = WorkflowProcessorContext,
  StoredMessage extends AnyEvent | AnyCommand = Output,
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
> = DistributiveOmit<
  WorkflowProcessorOptions<
    Input,
    State,
    Output,
    MetaDataType,
    HandlerContext,
    StoredMessage
  >,
  'lock'
> &
  SQLiteProcessorOptionsBase<Driver> &
  SQLiteSchemaOptions;

const sqliteProcessingScope = <
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
>(options: {
  pool: InferPoolFromEventStoreDriver<Driver> | null;
  connectionOptions: InferDumboOptionsFromEventStoreDriver<Driver> | null;
  close?: () => Promise<void>;
  processorId: string;
  partition: string;
  migrationOptions?: EventStoreSchemaMigrationOptions['migrationOptions'];
  driver?: Driver;
}): MessageProcessingScope<SQLiteProcessorHandlerContext<Driver>> => {
  const processorConnectionOptions = options.connectionOptions;

  const processorPool = options.pool;

  const processingScope: MessageProcessingScope<
    SQLiteProcessorHandlerContext<Driver>
  > = async <Result = SingleMessageHandlerResult>(
    handler: (
      context: SQLiteProcessorHandlerContext<Driver>,
    ) => Result | Promise<Result>,
    partialContext: PartialHandlerContext<
      SQLiteProcessorHandlerContext<Driver>
    >,
  ) => {
    const session = partialContext?.session;

    const sameConnectionAsConsumer =
      !processorPool ||
      processorPool === session?.pool ||
      (processorConnectionOptions !== null &&
        deepEquals<unknown>(
          processorConnectionOptions,
          session?.connectionOptions,
        ));

    const { pool, connectionOptions } = sameConnectionAsConsumer
      ? { pool: session?.pool, connectionOptions: session?.connectionOptions }
      : {
          pool: processorPool,
          connectionOptions: processorConnectionOptions ?? undefined,
        };

    if (!pool)
      throw new EmmettError(
        `SQLite processor '${options.processorId}' is missing a connection pool. Ensure that you passed connection options through options`,
      );

    const driver = eventStoreDriverOf<Driver>(
      options.driver ?? partialContext?.driver,
    );

    return pool.withTransaction(async (transaction: AnyDatabaseTransaction) => {
      const sqliteTransaction =
        transaction as InferTransactionFromEventStoreDriver<Driver>;
      const connection =
        transaction.connection as InferDumboConnectionFromEventStoreDriver<Driver>;

      const handle = async (messageStore: SQLiteEventStore<Driver>) =>
        handler({
          ...partialContext,
          partition: options.partition,
          execute: sqliteTransaction.execute,
          driver,
          driverType: connection.driverType,
          session: {
            ...partialContext?.session,
            pool,
            connectionOptions,
            connection,
            transaction: sqliteTransaction,
            messageStore,
          },
          migrationOptions: options.migrationOptions,
          observabilityScope: partialContext?.observabilityScope ?? noopScope,
        });

      const consumerMessageStore = sameConnectionAsConsumer
        ? session?.messageStore
        : undefined;

      const result = consumerMessageStore
        ? await consumerMessageStore.withSession(
            ({ eventStore }) => handle(eventStore),
            { transaction: sqliteTransaction },
          )
        : await handle(
            getSQLiteEventStore({
              driver,
              pool: sqliteAmbientConnectionPool<
                InferDumboConnectionFromEventStoreDriver<Driver>
              >({
                driverType: connection.driverType,
                connection,
              }),
              schema: {
                ...options.migrationOptions,
                autoMigration: 'None',
              },
            }),
          );

      return { success: MessageProcessor.result.isSuccess(result), result };
    });
  };

  return options.close
    ? Object.assign(processingScope, { close: options.close })
    : processingScope;
};

const getProcessorPool = <
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
>(
  options: SQLiteConnectionOptions<Driver>,
) => {
  const poolOptions = options.connectionOptions;

  if (!poolOptions)
    return { pool: null, connectionOptions: null, close: undefined };

  if (poolOptions.pool)
    return {
      pool: poolOptions.pool,
      connectionOptions: null,
      close: undefined,
    };

  if (poolOptions.connection)
    return {
      pool: sqliteAmbientConnectionPool<
        InferDumboConnectionFromEventStoreDriver<Driver>
      >({
        driverType: poolOptions.connection.driverType,
        connection: poolOptions.connection,
      }),
      connectionOptions: null,
      close: undefined,
    };

  const driver = eventStoreDriverOf<Driver>(options.driver);

  const connectionOptions = {
    serialization: options.serialization,
    ...driver.mapToDumboOptions(poolOptions),
  } as InferDumboOptionsFromEventStoreDriver<Driver>;

  const processorPool = dumbo<Driver['dumboDriver']>(connectionOptions);

  return {
    pool: processorPool,
    connectionOptions,
    close: () => processorPool.close(),
  };
};

const resolveSQLiteLock = <
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
>(options: {
  lock?: SQLiteProcessorLockOption<Driver>;
  databaseSchemaName?: string;
  processorId: string;
  processorInstanceId: string;
  version: number;
  partition: string;
  clock?: Clock;
}): ProcessorLockOptions<SQLiteProcessorHandlerContext<Driver>> | undefined => {
  const { lock } = options;

  if (lock === undefined || lock === false) {
    return undefined;
  }

  if (lock === true) {
    return {
      lock: sqliteProcessorLock({
        databaseSchemaName: options.databaseSchemaName,
        processorId: options.processorId,
        version: options.version,
        partition: options.partition,
        processorInstanceId: options.processorInstanceId,
        clock: options.clock,
      }),
    };
  }

  if (lock.lock !== undefined) {
    return {
      lock: lock.lock,
      ...(lock.acquisitionPolicy !== undefined
        ? { acquisitionPolicy: lock.acquisitionPolicy }
        : {}),
      renewRetry: lock.renewRetry,
    };
  }

  return {
    lock: sqliteProcessorLock({
      databaseSchemaName: options.databaseSchemaName,
      processorId: options.processorId,
      version: options.version,
      partition: options.partition,
      processorInstanceId: options.processorInstanceId,
      lockTimeoutSeconds: lock.timeoutSeconds,
      clock: options.clock,
    }),
    ...(lock.acquisitionPolicy !== undefined
      ? { acquisitionPolicy: lock.acquisitionPolicy }
      : {}),
    renewRetry: lock.renewRetry,
  };
};

const setupSqliteReactor = <
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
>(
  options: SQLiteProcessorOptionsBase<Driver> & {
    processorId: string;
    processorInstanceId: string;
    version: number;
    partition: string;
    clock?: Clock;
    hooks?: ProcessorHooks<SQLiteProcessorHandlerContext<Driver>>;
    schemaOf: (
      migrationOptions: NonNullable<
        EventStoreSchemaMigrationOptions['migrationOptions']
      >,
    ) => SQLiteProjectionSchema | undefined;
  },
) => {
  const migrationOptions = {
    ...options.migrationOptions,
    ...eventStoreDatabaseSchema(options.migrationOptions),
  };
  const schema = options.schemaOf(migrationOptions);

  const hooks: ProcessorHooks<SQLiteProcessorHandlerContext<Driver>> = {
    ...(options.hooks ?? {}),
    onInit:
      schema || options.hooks?.onInit
        ? async (context: SQLiteProcessorHandlerContext<Driver>) => {
            const schemaContext = { ...context, migrationOptions };
            if (schema) {
              const autoMigration =
                migrationOptions.autoMigration ?? 'CreateOrUpdate';
              if (autoMigration === 'EnsureMigrated')
                await schema.ensureMigrated(schemaContext);
              else if (autoMigration === 'CreateOrUpdate')
                await schema.migrate(schemaContext);
            }
            if (options.hooks?.onInit)
              await options.hooks.onInit(schemaContext);
          }
        : undefined,
  };

  const lock = resolveSQLiteLock<Driver>({
    lock: options.lock,
    databaseSchemaName: migrationOptions.databaseSchemaName,
    processorId: options.processorId,
    processorInstanceId: options.processorInstanceId,
    version: options.version,
    partition: options.partition,
    clock: options.clock,
  });

  const { pool, connectionOptions, close } = getProcessorPool<Driver>(options);

  return {
    hooks,
    lock,
    processingScope: sqliteProcessingScope<Driver>({
      pool,
      connectionOptions,
      close,
      processorId: options.processorId,
      partition: options.partition,
      migrationOptions,
      driver: options.driver,
    }),
  };
};

/**
 * Creates a SQLite workflow processor with checkpoint storage and optional
 * processor locking. Any pool created from `connectionOptions` stays open
 * across `stop()` and closes in `close()`.
 *
 * @param options Workflow definition, connection, lock and lifecycle options.
 * @returns A {@link SQLiteProcessor} for the workflow.
 */
export const sqliteWorkflowProcessor = <
  Input extends AnyEvent | AnyCommand,
  State,
  Output extends AnyEvent | AnyCommand,
  MetaDataType extends AnyRecordedMessageMetadata = AnyRecordedMessageMetadata,
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
  HandlerContext extends SQLiteProcessorHandlerContext<Driver> &
    WorkflowProcessorContext = SQLiteProcessorHandlerContext<Driver> &
    WorkflowProcessorContext,
  StoredMessage extends AnyEvent | AnyCommand = Output,
>(
  options: SQLiteWorkflowProcessorOptions<
    Input,
    State,
    Output,
    MetaDataType,
    HandlerContext,
    StoredMessage,
    Driver
  >,
): SQLiteProcessor<Input | Output, Driver> => {
  const {
    lock: _lock,
    processorId = options.processorId ??
      getWorkflowId({
        workflowName: options.workflow.name ?? 'unknown',
      }),
    processorInstanceId = getProcessorInstanceId(processorId),
    version = defaultProcessorVersion,
    partition = defaultProcessorPartition,
    ...restOptions
  } = options;

  const setup = setupSqliteReactor<Driver>({
    ...options,
    processorId,
    processorInstanceId,
    version,
    partition,
    hooks: options.hooks as unknown as ProcessorHooks<
      SQLiteProcessorHandlerContext<Driver>
    >,
    schemaOf: (migrationOptions) =>
      sqliteSchemaOf(options, migrationOptions.databaseSchemaName),
  });

  return workflowProcessor({
    ...restOptions,
    processorId,
    processorInstanceId,
    version,
    partition,
    hooks: setup.hooks,
    lock: setup.lock,
    processingScope:
      setup.processingScope as unknown as MessageProcessingScope<HandlerContext>,
    checkpoints:
      options.checkpoints === 'DISABLED'
        ? inMemoryCheckpointer<Input | Output, MetaDataType, HandlerContext>()
        : (sqliteCheckpointer<Input | Output, Driver>({
            clock: options.clock,
          }) as unknown as Checkpointer<
            Input | Output,
            MetaDataType,
            HandlerContext
          >),
  }) as SQLiteProcessor<Input | Output, Driver>;
};

/**
 * Creates a SQLite reactor processor with checkpoint storage and optional
 * processor locking. Any pool created from `connectionOptions` stays open
 * across `stop()` and closes in `close()`.
 *
 * @param options Handler, connection, lock and lifecycle options.
 * @returns A {@link SQLiteProcessor} for the reactor.
 */
export const sqliteReactor = <
  MessageType extends Message = Message,
  MessagePayloadType extends AnyMessage = MessageType,
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
>(
  options: SQLiteReactorOptions<MessageType, MessagePayloadType, Driver>,
): SQLiteProcessor<MessageType, Driver> => {
  const {
    lock: _lock,
    processorId = options.processorId,
    processorInstanceId = getProcessorInstanceId(processorId),
    version = defaultProcessorVersion,
    partition = defaultProcessorPartition,
    ...restOptions
  } = options;

  const setup = setupSqliteReactor<Driver>({
    ...options,
    processorId,
    processorInstanceId,
    version,
    partition,
    schemaOf: (migrationOptions) =>
      sqliteSchemaOf(options, migrationOptions.databaseSchemaName),
  });

  return reactor<
    MessageType,
    ReadEventMetadataWithGlobalPosition,
    SQLiteProcessorHandlerContext<Driver>,
    MessagePayloadType
  >({
    ...restOptions,
    processorId,
    processorInstanceId,
    version,
    partition,
    hooks: setup.hooks,
    lock: setup.lock,
    processingScope: setup.processingScope,
    checkpoints:
      options.checkpoints === 'DISABLED'
        ? inMemoryCheckpointer<MessageType>()
        : sqliteCheckpointer<MessageType, Driver>({
            clock: options.clock,
          }),
  });
};

/**
 * Creates a SQLite projector processor with checkpoint storage and optional
 * processor locking. Any pool created from `connectionOptions` stays open
 * across `stop()` and closes in `close()`.
 *
 * @param options Projection definition, connection, lock and lifecycle options.
 * @returns A {@link SQLiteProcessor} for the projection.
 */
export const sqliteProjector = <
  EventType extends Event = Event,
  EventPayloadType extends Event = EventType,
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
>(
  options: SQLiteProjectorOptions<EventType, EventPayloadType, Driver>,
): SQLiteProcessor<EventType, Driver> => {
  const {
    lock: _lock,
    processorId = getProjectorId({
      projectionName: options.projection.name ?? 'unknown',
    }),
    processorInstanceId = getProcessorInstanceId(processorId),
    version = defaultProcessorVersion,
    partition = defaultProcessorPartition,
    ...restOptions
  } = options;

  const setup = setupSqliteReactor<Driver>({
    ...options,
    processorId,
    processorInstanceId,
    version,
    partition,
    hooks: {
      ...(options.hooks ?? {}),
      onInit:
        options.projection.init !== undefined || options.hooks?.onInit
          ? async (context: SQLiteProcessorHandlerContext<Driver>) => {
              if (options.projection.init)
                await options.projection.init({
                  version: options.projection.version ?? version,
                  status: 'active',
                  registrationType: 'async',
                  context,
                });
              if (options.hooks?.onInit) await options.hooks.onInit(context);
            }
          : undefined,
    },
    schemaOf: (migrationOptions) => {
      const projection = sqliteProjectionWithDatabaseSchemaName(
        options.projection,
        migrationOptions.projectionsDatabaseSchemaName,
      );
      return isSQLiteProjectionWithSchema(projection)
        ? projection.schema
        : undefined;
    },
  });

  return projector<
    EventType,
    ReadEventMetadataWithGlobalPosition,
    SQLiteProcessorHandlerContext<Driver>,
    EventPayloadType
  >({
    ...restOptions,
    processorId,
    processorInstanceId,
    version,
    partition,
    hooks: setup.hooks,
    lock: setup.lock,
    processingScope: setup.processingScope,
    checkpoints:
      options.checkpoints === 'DISABLED'
        ? inMemoryCheckpointer<EventType>()
        : sqliteCheckpointer<EventType, Driver>({
            clock: options.clock,
          }),
  });
};
