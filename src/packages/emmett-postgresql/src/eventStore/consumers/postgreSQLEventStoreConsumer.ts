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
  type RecordedMessageMetadataWithGlobalPosition,
  type PartialHandlerContext,
  type WorkflowProcessorContext,
} from '@event-driven-io/emmett';
import { pgEventStoreDriver, type PgEventStoreDriverOptions } from '../../pg';
import type {
  AnyPostgreSQLEventStoreDriver,
  InferDumboOptionsFromEventStoreDriver,
  InferPoolFromEventStoreDriver,
  PoolOrConnectionOptions,
} from '../eventStoreDriver';
import {
  getPostgreSQLEventStore,
  type PostgresEventStore,
} from '../postgreSQLEventStore';
import {
  isPostgreSQLProjectionWithSchema,
  postgreSQLProjectionWithDatabaseSchemaName,
  postgreSQLSchemaOf,
  type PostgreSQLProjectionSchema,
} from '../projections';
import {
  eventStoreDatabaseSchema,
  eventStoreSchemaComponent,
  type EventStoreDatabaseSchemaOptions,
  type EventStoreSchemaMigrationOptions,
} from '../schema';
import { postgreSQLMessageSource } from './messageSource';
import {
  postgreSQLProjector,
  postgreSQLReactor,
  postgreSQLWorkflowProcessor,
  type PostgreSQLProcessor,
  type PostgreSQLProcessorHandlerContext,
  type PostgreSQLProjectorOptions,
  type PostgreSQLReactorOptions,
  type PostgreSQLWorkflowProcessorOptions,
} from './postgreSQLProcessor';

export type PostgreSQLEventStoreConsumerConfig<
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
 * Where a PostgreSQL consumer reads from: a driver with connection options, or
 * a pool. It can also take its own message source and the event store its
 * processors append to.
 */
export type PostgreSQLEventStoreConsumerConnectionOptions<
  ConsumerMessageType extends Message = Message,
  Driver extends AnyPostgreSQLEventStoreDriver = AnyPostgreSQLEventStoreDriver,
> = {
  source?: MessageSource<
    NoInfer<ConsumerMessageType>,
    RecordedMessageMetadataWithGlobalPosition
  >;
  messageStore?: PostgresEventStore;
} & {
  /**
   * @deprecated pass `driver` instead; this form is removed in the next major.
   */
  connectionString?: string;
  driver?: Driver;
} & PoolOrConnectionOptions<Driver>;

export type PostgreSQLEventStoreConsumerOptions<
  ConsumerMessageType extends Message = Message,
  Driver extends AnyPostgreSQLEventStoreDriver = AnyPostgreSQLEventStoreDriver,
> = PostgreSQLEventStoreConsumerConfig<ConsumerMessageType> &
  PostgreSQLEventStoreConsumerConnectionOptions<ConsumerMessageType, Driver>;

export type PostgreSQLReactorFactory<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ConsumerMessageType extends AnyMessage = any,
  Driver extends AnyPostgreSQLEventStoreDriver = AnyPostgreSQLEventStoreDriver,
> = <MessageType extends ConsumerMessageType = ConsumerMessageType>(
  options: PostgreSQLReactorOptions<MessageType, MessageType, Driver>,
) => PostgreSQLProcessor<MessageType, Driver>;

export type PostgreSQLProjectorFactory<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ConsumerMessageType extends AnyMessage = any,
  Driver extends AnyPostgreSQLEventStoreDriver = AnyPostgreSQLEventStoreDriver,
> = <
  EventType extends ConsumerMessageType & AnyEvent = ConsumerMessageType &
    AnyEvent,
>(
  options: PostgreSQLProjectorOptions<EventType, EventType, Driver>,
) => PostgreSQLProcessor<EventType, Driver>;

export type PostgreSQLWorkflowProcessorFactory<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ConsumerMessageType extends AnyMessage = any,
  Driver extends AnyPostgreSQLEventStoreDriver = AnyPostgreSQLEventStoreDriver,
> = <
  Input extends ConsumerMessageType,
  State,
  Output extends ConsumerMessageType,
  MetaDataType extends AnyRecordedMessageMetadata = AnyRecordedMessageMetadata,
  HandlerContext extends PostgreSQLProcessorHandlerContext<Driver> &
    WorkflowProcessorContext = PostgreSQLProcessorHandlerContext<Driver> &
    WorkflowProcessorContext,
  StoredMessage extends AnyEvent | AnyCommand = Output,
>(
  options: Omit<
    PostgreSQLWorkflowProcessorOptions<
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
) => PostgreSQLProcessor<Input | Output, Driver>;

export type PostgreSQLEventStoreConsumer<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ConsumerMessageType extends AnyMessage = any,
  Driver extends AnyPostgreSQLEventStoreDriver = AnyPostgreSQLEventStoreDriver,
> = MessageConsumer<
  ConsumerMessageType,
  PostgreSQLReactorFactory<ConsumerMessageType, Driver>,
  PostgreSQLProjectorFactory<ConsumerMessageType, Driver>,
  PostgreSQLWorkflowProcessorFactory<ConsumerMessageType, Driver>
>;

/**
 * Creates a consumer that polls the PostgreSQL event store and passes messages
 * to its processors. Closing it closes the pool it created. A started consumer
 * also closes on SIGTERM or SIGINT in the `work` shutdown step.
 *
 * @param options The connection, the processors and the consumer options, such
 * as `hooks`.
 * @returns A consumer that is not started yet.
 */
export const postgreSQLEventStoreConsumer = <
  ConsumerMessageType extends Message = AnyMessage,
  Driver extends AnyPostgreSQLEventStoreDriver = AnyPostgreSQLEventStoreDriver,
>(
  options: PostgreSQLEventStoreConsumerOptions<ConsumerMessageType, Driver>,
): PostgreSQLEventStoreConsumer<ConsumerMessageType, Driver> => {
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
    schema: PostgreSQLProjectionSchema | undefined,
  ): NonNullable<EventStoreSchemaMigrationOptions['migrationOptions']> => {
    const processorAutoMigration =
      migrationOptions.autoMigration ?? autoMigration;
    if (!schema || processorAutoMigration !== autoMigration)
      return { ...migrationOptions, autoMigration: processorAutoMigration };

    processorSchemaComponents.push(schema.component);
    return { ...migrationOptions, autoMigration: 'None' };
  };
  const isOwnPool = !options.pool;
  const connectionOptions = {
    serialization: options.serialization,
    ...(options.driver ?? pgEventStoreDriver).mapToDumboOptions(
      options as PgEventStoreDriverOptions,
    ),
  } as InferDumboOptionsFromEventStoreDriver<Driver>;

  const pool: InferPoolFromEventStoreDriver<Driver> =
    options.pool ?? dumbo<Driver['dumboDriver']>(connectionOptions);

  const messageStore =
    options.messageStore ??
    getPostgreSQLEventStore({
      driver: options.driver ?? pgEventStoreDriver,
      pool,
      clock: options.clock,
      schema: { ...processorMetadataSchema, autoMigration: 'None' },
    });

  const source: MessageSource<
    ConsumerMessageType,
    RecordedMessageMetadataWithGlobalPosition
  > = options.source
    ? { ...options.source, close: () => Promise.resolve() }
    : postgreSQLMessageSource<ConsumerMessageType>({
        pool,
        batchSize: options.pulling?.batchSize,
        pullingFrequencyInMs: options.pulling?.pullingFrequencyInMs,
        backoff: options.pulling?.backoff,
        scheduler: options.scheduler,
        databaseSchemaName: databaseSchema.databaseSchemaName,
      });

  const processorContext: PartialHandlerContext<
    PostgreSQLProcessorHandlerContext<Driver>
  > = {
    execute: pool.execute,
    migrationOptions: processorMetadataSchema,
    session: { pool, connectionOptions, messageStore },
  };

  const messageConsumer = consumer<
    ConsumerMessageType,
    RecordedMessageMetadataWithGlobalPosition,
    PostgreSQLProcessorHandlerContext<Driver>,
    PostgreSQLReactorFactory<ConsumerMessageType, Driver>,
    PostgreSQLProjectorFactory<ConsumerMessageType, Driver>,
    PostgreSQLWorkflowProcessorFactory<ConsumerMessageType, Driver>
  >({
    ...options,
    source,
    reactorFactory: (processorOptions) => {
      const migrationOptions =
        processorOptions.migrationOptions ?? processorMetadataSchema;

      return postgreSQLReactor({
        ...processorOptions,
        driver: options.driver,
        migrationOptions: migrationOptionsFor(
          migrationOptions,
          postgreSQLSchemaOf(
            processorOptions,
            eventStoreDatabaseSchema(migrationOptions).databaseSchemaName,
          ),
        ),
      });
    },
    projectorFactory: (processorOptions) => {
      const migrationOptions =
        processorOptions.migrationOptions ?? processorMetadataSchema;
      const projection = postgreSQLProjectionWithDatabaseSchemaName(
        processorOptions.projection,
        eventStoreDatabaseSchema(migrationOptions)
          .projectionsDatabaseSchemaName,
      );

      return postgreSQLProjector({
        ...processorOptions,
        driver: options.driver,
        migrationOptions: migrationOptionsFor(
          migrationOptions,
          isPostgreSQLProjectionWithSchema(projection)
            ? projection.schema
            : undefined,
        ),
      });
    },
    workflowProcessorFactory: (processorOptions) => {
      const migrationOptions =
        processorOptions.migrationOptions ?? processorMetadataSchema;

      return postgreSQLWorkflowProcessor({
        ...processorOptions,
        driver: options.driver,
        migrationOptions: migrationOptionsFor(
          migrationOptions,
          postgreSQLSchemaOf(
            processorOptions,
            eventStoreDatabaseSchema(migrationOptions).databaseSchemaName,
          ),
        ),
      });
    },
    batchSize: options.pulling?.batchSize,
    batchDeadlineInMs: options.pulling?.batchDeadlineInMs,
    scope: (handler) => handler(processorContext),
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
