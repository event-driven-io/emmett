import { sqlMigration, type SQLMigration } from '@event-driven-io/dumbo';
import {
  eventStoreDatabaseSchema,
  type EventStoreDatabaseSchemaOptions,
} from '../eventStoreDatabaseSchema';
import { eventStoreSchemaSQL, schemaSQL } from '../eventStoreSchemaSQL';
import { migrations_0_38_7 } from './0_38_7';
import { migrations_0_42_0 } from './0_42_0';
import { migrations_0_43_0 } from './0_43_0';
import {
  migration_0_43_0_addMessageTimestampsAppendFor,
  migration_0_43_0_addNumericSchemaVersionAppendFor,
  migration_0_43_0_enforceStreamExistenceFor,
} from './0_43_0/0_43_0.migration';
import {
  migration_1_0_0_processorLockFencing,
  migration_1_0_0_processorLockFencingFor,
  migration_1_0_0_projectionTimestampsFromClock,
  migration_1_0_0_projectionTimestampsFromClockFor,
  migrations_1_0_0,
} from './1_0_0';

export { eventStoreSchemaSQL, schemaSQL };
export * from './0_43_0/migrateSchemaToNumericMessageSchemaVersion';
export {
  migration_1_0_0_processorLockFencing,
  migration_1_0_0_processorLockFencingFor,
  migration_1_0_0_projectionTimestampsFromClock,
  migration_1_0_0_projectionTimestampsFromClockFor,
  migrations_1_0_0,
};

export const currentPostgreSQLEventStoreSchemaVersion = '1.0.0';

export const schemaMigrationFor = (
  options?: EventStoreDatabaseSchemaOptions,
): SQLMigration =>
  sqlMigration(
    'emt:postgresql:eventstore:initial',
    eventStoreSchemaSQL(options),
    { ignoreHashMismatch: true },
  );

export const schemaMigration = schemaMigrationFor();

export const pastEventStoreSchemaMigrations: SQLMigration[] = [
  ...migrations_0_38_7,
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
        migration_0_43_0_enforceStreamExistenceFor(options),
        migration_0_43_0_addNumericSchemaVersionAppendFor(options),
        migration_0_43_0_addMessageTimestampsAppendFor(options),
        migration_1_0_0_processorLockFencingFor(options),
        migration_1_0_0_projectionTimestampsFromClockFor(options),
        schemaMigrationFor(options),
      ];
};
