import {
  dumbo,
  schemaComponentMigrator,
  type AnySchemaComponent,
  type MigrationStyle,
  type SQLMigration,
} from '@event-driven-io/dumbo';
import {
  consumer,
  runSteps,
  type AnyCommand,
  type AnyEvent,
  type AnyMessage,
  type AnyRecordedMessageMetadata,
  type JSONSerializationOptions,
  type Message,
  type MessageConsumer,
  type MessageConsumerOptions,
  type PollingBackoffOptions,
  type MessageSource,
  type ReadEventMetadataWithGlobalPosition,
  type WorkflowProcessorContext,
} from '@event-driven-io/emmett';
import type {
  AnySQLiteEventStoreDriver,
  InferDumboOptionsFromEventStoreDriver,
  PoolOrConnectionOptions,
  InferPoolFromEventStoreDriver,
} from '../eventStoreDriver';
import {
  isSQLiteProjectionWithSchema,
  sqliteProjectionWithDatabaseSchemaName,
  sqliteSchemaOf,
  type SQLiteProjectionSchema,
} from '../projections';
import {
  eventStoreDatabaseSchema,
  eventStoreSchemaComponent,
  type EventStoreDatabaseSchemaOptions,
  type EventStoreSchemaMigrationOptions,
} from '../schema';
import {
  getSQLiteEventStore,
  type SQLiteEventStore,
} from '../SQLiteEventStore';
import { sqliteMessageSource } from './messageSource';
import {
  sqliteProjector,
  sqliteReactor,
  sqliteWorkflowProcessor,
  type SQLiteProcessor,
  type SQLiteProcessorHandlerContext,
  type SQLiteProjectorOptions,
  type SQLiteReactorOptions,
  type SQLiteWorkflowProcessorOptions,
} from './sqliteProcessor';

export type SQLiteEventStoreConsumerConfig<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ConsumerMessageType extends Message = any,
> = MessageConsumerOptions<ConsumerMessageType> & {
  stopWhen?: {
    noMessagesLeft?: boolean;
  };
  pulling?: {
    batchSize?: number;
    batchDeadlineInMs?: number;
    pullingFrequencyInMs?: number;
    backoff?: PollingBackoffOptions;
  };
  schema?: {
    autoMigration?: MigrationStyle | undefined;
    components?: ReadonlyArray<AnySchemaComponent>;
    migrations?: SQLMigration[];
  } & EventStoreDatabaseSchemaOptions;
} & JSONSerializationOptions;

/**
 * Where a SQLite consumer reads from: a driver with connection options, or a
 * pool. It can also take its own message source and the event store its
 * processors append to.
 */
export type SQLiteEventStoreConsumerConnectionOptions<
  ConsumerMessageType extends Message = Message,
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
> = {
  driver: Driver;
  source?: MessageSource<
    ConsumerMessageType,
    ReadEventMetadataWithGlobalPosition
  >;
  messageStore?: SQLiteEventStore<Driver>;
} & PoolOrConnectionOptions<Driver>;

export type SQLiteEventStoreConsumerOptions<
  ConsumerMessageType extends Message = Message,
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
> = SQLiteEventStoreConsumerConfig<ConsumerMessageType> &
  SQLiteEventStoreConsumerConnectionOptions<ConsumerMessageType, Driver>;

export type SQLiteReactorFactory<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ConsumerMessageType extends AnyMessage = any,
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
> = <MessageType extends ConsumerMessageType = ConsumerMessageType>(
  options: SQLiteReactorOptions<MessageType, MessageType, Driver>,
) => SQLiteProcessor<MessageType, Driver>;

export type SQLiteProjectorFactory<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ConsumerMessageType extends AnyMessage = any,
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
> = <
  EventType extends ConsumerMessageType & AnyEvent = ConsumerMessageType &
    AnyEvent,
>(
  options: SQLiteProjectorOptions<EventType, EventType, Driver>,
) => SQLiteProcessor<EventType, Driver>;

export type SQLiteWorkflowProcessorFactory<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ConsumerMessageType extends AnyMessage = any,
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
> = <
  Input extends ConsumerMessageType,
  State,
  Output extends ConsumerMessageType,
  MetaDataType extends AnyRecordedMessageMetadata = AnyRecordedMessageMetadata,
  HandlerContext extends SQLiteProcessorHandlerContext<Driver> &
    WorkflowProcessorContext = SQLiteProcessorHandlerContext<Driver> &
    WorkflowProcessorContext,
  StoredMessage extends AnyEvent | AnyCommand = Output,
>(
  options: Omit<
    SQLiteWorkflowProcessorOptions<
      Input,
      State,
      Output,
      MetaDataType,
      HandlerContext,
      StoredMessage,
      Driver
    >,
    'messageStore'
  >,
) => SQLiteProcessor<Input | Output, Driver>;

export type SQLiteEventStoreConsumer<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ConsumerMessageType extends AnyMessage = any,
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
> = MessageConsumer<
  ConsumerMessageType,
  SQLiteReactorFactory<ConsumerMessageType, Driver>,
  SQLiteProjectorFactory<ConsumerMessageType, Driver>,
  SQLiteWorkflowProcessorFactory<ConsumerMessageType, Driver>
>;

/**
 * Creates a consumer that polls the SQLite event store and passes messages to
 * its processors. Closing it closes the pool it created. A started consumer
 * also closes on SIGTERM or SIGINT in the `work` shutdown step.
 *
 * @param options The connection, the processors and the consumer options, such
 * as `hooks`.
 * @returns A consumer that is not started yet.
 */
export const sqliteEventStoreConsumer = <
  ConsumerMessageType extends Message = AnyMessage,
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
>(
  options: SQLiteEventStoreConsumerOptions<ConsumerMessageType, Driver>,
): SQLiteEventStoreConsumer<ConsumerMessageType, Driver> => {
  const databaseSchema = eventStoreDatabaseSchema(options.schema);
  const processorMetadataSchema = {
    ...options.schema,
    ...databaseSchema,
  };
  const autoMigration = options.schema?.autoMigration ?? 'CreateOrUpdate';
  const processorSchemaComponents: AnySchemaComponent[] = [];
  let schemaMigrator: ReturnType<typeof schemaComponentMigrator> | undefined;

  const migrationOptionsFor = (
    migrationOptions: NonNullable<
      EventStoreSchemaMigrationOptions['migrationOptions']
    >,
    schema: SQLiteProjectionSchema | undefined,
  ): NonNullable<EventStoreSchemaMigrationOptions['migrationOptions']> => {
    const processorAutoMigration =
      migrationOptions.autoMigration ?? autoMigration;
    if (!schema || processorAutoMigration !== autoMigration)
      return { ...migrationOptions, autoMigration: processorAutoMigration };

    processorSchemaComponents.push(schema.component);
    return { ...migrationOptions, autoMigration: 'None' };
  };
  const isOwnPool = !options.pool;
  const dumboOptions = {
    serialization: options.serialization,
    ...options.driver.mapToDumboOptions(options),
  } as InferDumboOptionsFromEventStoreDriver<Driver>;

  const pool: InferPoolFromEventStoreDriver<Driver> =
    options.pool ?? dumbo<Driver['dumboDriver']>(dumboOptions);

  const messageStore =
    options.messageStore ??
    getSQLiteEventStore({
      driver: options.driver,
      pool,
      clock: options.clock,
      schema: { ...processorMetadataSchema, autoMigration: 'None' },
    });

  const source = options.source
    ? { ...options.source, close: () => Promise.resolve() }
    : sqliteMessageSource<ConsumerMessageType>({
        pool,
        batchSize: options.pulling?.batchSize,
        pullingFrequencyInMs: options.pulling?.pullingFrequencyInMs,
        backoff: options.pulling?.backoff,
        scheduler: options.scheduler,
        serialization: options.serialization,
        databaseSchemaName: databaseSchema.databaseSchemaName,
      });

  const workflowProcessorFactory: SQLiteWorkflowProcessorFactory<
    ConsumerMessageType,
    Driver
  > = (processorOptions) => {
    const migrationOptions =
      processorOptions.migrationOptions ?? processorMetadataSchema;

    return sqliteWorkflowProcessor({
      ...processorOptions,
      driver: options.driver,
      migrationOptions: migrationOptionsFor(
        migrationOptions,
        sqliteSchemaOf(
          processorOptions,
          eventStoreDatabaseSchema(migrationOptions).databaseSchemaName,
        ),
      ),
    });
  };

  const messageConsumer = consumer<
    ConsumerMessageType,
    ReadEventMetadataWithGlobalPosition,
    SQLiteProcessorHandlerContext<Driver>,
    SQLiteReactorFactory<ConsumerMessageType, Driver>,
    SQLiteProjectorFactory<ConsumerMessageType, Driver>,
    SQLiteWorkflowProcessorFactory<ConsumerMessageType, Driver>
  >({
    ...options,
    source,
    reactorFactory: (processorOptions) => {
      const migrationOptions =
        processorOptions.migrationOptions ?? processorMetadataSchema;

      return sqliteReactor({
        ...processorOptions,
        driver: options.driver,
        migrationOptions: migrationOptionsFor(
          migrationOptions,
          sqliteSchemaOf(
            processorOptions,
            eventStoreDatabaseSchema(migrationOptions).databaseSchemaName,
          ),
        ),
      });
    },
    projectorFactory: (processorOptions) => {
      const migrationOptions =
        processorOptions.migrationOptions ?? processorMetadataSchema;
      const projection = sqliteProjectionWithDatabaseSchemaName(
        processorOptions.projection,
        eventStoreDatabaseSchema(migrationOptions)
          .projectionsDatabaseSchemaName,
      );

      return sqliteProjector({
        ...processorOptions,
        driver: options.driver,
        migrationOptions: migrationOptionsFor(
          migrationOptions,
          isSQLiteProjectionWithSchema(projection)
            ? projection.schema
            : undefined,
        ),
      });
    },
    workflowProcessorFactory,
    batchSize: options.pulling?.batchSize,
    batchDeadlineInMs: options.pulling?.batchDeadlineInMs,
    scope: (handler) =>
      handler({
        session: {
          pool,
          connectionOptions: dumboOptions,
          messageStore,
        },
        execute: pool.execute,
      }),
    until:
      options.until ??
      (options.stopWhen?.noMessagesLeft === true
        ? { noMessagesLeft: true }
        : undefined),
    hooks: {
      onInit: async () => {
        if (options.hooks?.onInit) await options.hooks.onInit();

        if (autoMigration === 'None') return;

        schemaMigrator ??= schemaComponentMigrator({
          pool,
          component: eventStoreSchemaComponent(
            options.schema,
            processorSchemaComponents,
          ),
          migrationTable: databaseSchema.migrationTable,
        });

        if (autoMigration === 'EnsureMigrated')
          await schemaMigrator.ensureMigrated();
        else await schemaMigrator.migrate();
      },
      onStop: options.hooks?.onStop,
      onClose: () =>
        runSteps(
          [
            () => options.hooks?.onClose?.(),
            () => (isOwnPool ? pool.close() : undefined),
          ],
          'Failed to close consumer',
        ),
    },
  });

  return messageConsumer;
};
