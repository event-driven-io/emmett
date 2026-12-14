import { SQL, sqlMigration, type SQLMigration } from '@event-driven-io/dumbo';
import type { EventStoreDatabaseSchemaOptions } from '../../eventStoreDatabaseSchema';
import {
  globalTag,
  processorsTable,
  tableReference,
  unknownTag,
} from '../../typing';

const { plain } = SQL;

export const migration_1_0_0_processorLockTimestamps_SQLsFor = (
  options?: EventStoreDatabaseSchemaOptions,
): SQL[] => {
  const processors = tableReference(
    options?.databaseSchemaName,
    processorsTable.name,
  );
  const processorsNew = tableReference(
    options?.databaseSchemaName,
    `${processorsTable.name}_new`,
  );

  return [
    SQL`CREATE TABLE IF NOT EXISTS ${processors}(
      processor_id                 TEXT                  NOT NULL,
      version                      INTEGER               NOT NULL DEFAULT 1,
      partition                    TEXT                  NOT NULL DEFAULT '${plain(globalTag)}',
      status                       TEXT                  NOT NULL DEFAULT 'stopped',
      last_processed_checkpoint    TEXT                  NOT NULL,
      processor_instance_id        TEXT                  DEFAULT '${plain(unknownTag)}',
      PRIMARY KEY (processor_id, partition, version)
    )`,
    SQL`DROP TABLE IF EXISTS ${processorsNew}`,
    SQL`CREATE TABLE ${processorsNew}(
      processor_id                 TEXT                  NOT NULL,
      version                      INTEGER               NOT NULL DEFAULT 1,
      partition                    TEXT                  NOT NULL DEFAULT '${plain(globalTag)}',
      status                       TEXT                  NOT NULL DEFAULT 'stopped',
      last_processed_checkpoint    TEXT                  NOT NULL,
      processor_instance_id        TEXT                  DEFAULT '${plain(unknownTag)}',
      created_at                   INTEGER               NULL,
      last_updated                 INTEGER               NULL,
      PRIMARY KEY (processor_id, partition, version)
    )`,
    SQL`INSERT INTO ${processorsNew} (
      processor_id,
      version,
      partition,
      status,
      last_processed_checkpoint,
      processor_instance_id
    )
    SELECT
      processor_id,
      version,
      partition,
      status,
      last_processed_checkpoint,
      processor_instance_id
    FROM ${processors}`,
    SQL`DROP TABLE ${processors}`,
    SQL`ALTER TABLE ${processorsNew} RENAME TO ${processors}`,
  ];
};

export const migration_1_0_0_processorLockTimestampsFor = (
  options?: EventStoreDatabaseSchemaOptions,
): SQLMigration =>
  sqlMigration(
    'emt:sqlite:eventstore:1.0.0:processor-lock-timestamps',
    migration_1_0_0_processorLockTimestamps_SQLsFor(options),
  );

export const migration_1_0_0_processorLockTimestamps: SQLMigration =
  migration_1_0_0_processorLockTimestampsFor();
