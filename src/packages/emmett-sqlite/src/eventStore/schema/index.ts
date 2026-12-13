import {
  runSQLMigrations,
  schemaComponent,
  type AnySchemaComponent,
  type MigrationStyle,
  type MigratorOptions,
  type RunSQLMigrationsResult,
  type SQLMigration,
} from '@event-driven-io/dumbo';
import type {
  AnySQLiteEventStoreDriver,
  InferDumboOptionsFromEventStoreDriver,
  InferPoolFromEventStoreDriver,
} from '../eventStoreDriver';
import {
  transactionToSQLiteProjectionHandlerContext,
  type SQLiteProjectionHandlerContext,
} from '../projections';
import {
  eventStoreDatabaseSchema,
  type EventStoreDatabaseSchemaOptions,
} from './eventStoreDatabaseSchema';
import { eventStoreSchemaMigrationsFor } from './migrations';

export * from './appendToStream';
export * from './countMessagesBetween';
export * from './eventStoreDatabaseSchema';
export * from './eventStoreSchemaSQL';
export * from './migrations';
export * from './readLastMessageGlobalPosition';
export * from './readMessagesBatch';
export * from './readProcessorCheckpoint';
export * from './readStream';
export * from './storeProcessorCheckpoint';
export * from './streamExists';
export * from './tables';
export * from './typing';

export type CreateEventStoreSchemaOptions = {
  components?: ReadonlyArray<AnySchemaComponent>;
  migrations?: SQLMigration[];
} & Omit<MigratorOptions, 'migrationTable' | 'execute'> &
  EventStoreDatabaseSchemaOptions;

export const eventStoreSchemaComponent = (
  options?: CreateEventStoreSchemaOptions,
  components?: ReadonlyArray<AnySchemaComponent>,
) =>
  schemaComponent('emt:eventStore', {
    migrations: () => eventStoreSchemaMigrationsFor(options),
    components: [
      ...(components ?? []),
      ...(options?.components ?? []),
      schemaComponent('emt:eventStore:custom', {
        migrations: () => options?.migrations ?? [],
      }),
    ],
  });

export type EventStoreSchemaMigrationOptions = {
  migrationOptions?: CreateEventStoreSchemaOptions & {
    autoMigration?: MigrationStyle | undefined;
  };
};

export const createEventStoreSchema = <
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
>({
  hooks,
  schema: options,
  components,
  ...session
}: {
  pool: InferPoolFromEventStoreDriver<Driver>;
  driver?: Driver;
  connectionOptions?: InferDumboOptionsFromEventStoreDriver<Driver>;
  hooks?: {
    onBeforeSchemaCreated?: (
      context: SQLiteProjectionHandlerContext<Driver>,
    ) => Promise<void> | void;
    onAfterSchemaCreated?: (
      context: SQLiteProjectionHandlerContext<Driver>,
    ) => Promise<void> | void;
  };
  schema?: CreateEventStoreSchemaOptions;
  components?: ReadonlyArray<AnySchemaComponent>;
}): Promise<RunSQLMigrationsResult> => {
  const { pool } = session;
  const databaseSchema = eventStoreDatabaseSchema(options);
  const migrations = eventStoreSchemaComponent(
    options,
    components,
  ).migrations();

  if (options?.dryRun === 'diff')
    return runSQLMigrations(pool, migrations, {
      ...options,
      migrationTable: databaseSchema.migrationTable,
    });

  return pool.withTransaction<RunSQLMigrationsResult>(async (tx) => {
    const schemaContext: SQLiteProjectionHandlerContext<Driver> = {
      ...transactionToSQLiteProjectionHandlerContext(session, tx),
      migrationOptions: {
        ...options,
        ...databaseSchema,
      },
    };

    if (hooks?.onBeforeSchemaCreated) {
      await hooks.onBeforeSchemaCreated(schemaContext);
    }

    const result = await runSQLMigrations(pool, migrations, {
      ...options,
      migrationTable: databaseSchema.migrationTable,
      execute: tx.execute,
    });

    if (hooks?.onAfterSchemaCreated) {
      await hooks.onAfterSchemaCreated(schemaContext);
    }

    return options?.dryRun ? { success: false, result } : result;
  });
};
