import { sqlMigration, type SQLMigration } from '@event-driven-io/dumbo';
import {
  eventStoreDatabaseSchema,
  type EventStoreDatabaseSchemaOptions,
} from '../eventStoreDatabaseSchema';
import { eventStoreSchemaSQL, schemaSQL } from '../eventStoreSchemaSQL';
import { migrations_0_42_0 } from './0_42_0';
import {
  migration_0_43_0_numericMessageSchemaVersionFor,
  migrations_0_43_0,
} from './0_43_0';
import {
  migration_1_0_0_processorLockTimestampsFor,
  migrations_1_0_0,
} from './1_0_0';

export * from './0_41_0';
export * from './0_42_0';
export * from './0_43_0';
export * from './1_0_0';

export { eventStoreSchemaSQL, schemaSQL };

export const currentSQLiteEventStoreSchemaVersion = '1.0.0';

export const schemaMigrationFor = (
  options?: EventStoreDatabaseSchemaOptions,
): SQLMigration =>
  sqlMigration('emt:sqlite:eventstore:initial', eventStoreSchemaSQL(options), {
    ignoreHashMismatch: true,
  });

export const schemaMigration = schemaMigrationFor();

export const pastEventStoreSchemaMigrations: SQLMigration[] = [
  ...migrations_0_42_0,
  ...migrations_0_43_0,
  ...migrations_1_0_0,
];

export const eventStoreSchemaMigrations: SQLMigration[] = [
  ...pastEventStoreSchemaMigrations,
  schemaMigration,
];

export const eventStoreSchemaMigrationsFor = (
  options?: EventStoreDatabaseSchemaOptions,
): SQLMigration[] => {
  const { databaseSchemaName } = eventStoreDatabaseSchema(options);

  return databaseSchemaName === undefined
    ? eventStoreSchemaMigrations
    : [
        migration_0_43_0_numericMessageSchemaVersionFor(options),
        migration_1_0_0_processorLockTimestampsFor(options),
        schemaMigrationFor(options),
      ];
};
