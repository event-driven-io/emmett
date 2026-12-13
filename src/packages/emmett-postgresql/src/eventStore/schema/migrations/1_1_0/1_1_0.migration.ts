import { SQL, sqlMigration, type SQLMigration } from '@event-driven-io/dumbo';
import { bigInt } from '@event-driven-io/emmett';
import type { EventStoreDatabaseSchemaOptions } from '../../eventStoreDatabaseSchema';
import { releaseProcessorLockFunctionSQLFor } from '../../processors/processorsLocks';
import { storeProcessorCheckpointFunctionSQLFor } from '../../storeProcessorCheckpoint';
import { defaultTag, processorsTable, unknownTag } from '../../typing';
import {
  numericMessageSchemaVersionMigrationFor,
  type NumericMessageSchemaVersionMigrationOptions,
} from '../numericMessageSchemaVersionMigration';

const replaceFunctionIfExistsSQL = (
  functionName: string,
  functionDefinition: SQL,
  databaseSchemaName?: string,
) => SQL`
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = ${databaseSchemaName === undefined ? SQL`current_schema()` : SQL.literal(databaseSchemaName)}
      AND p.proname = '${SQL.plain(functionName)}'
  ) THEN
    ${functionDefinition}
  END IF;
END $$;
`;

export const migration_1_1_0_processorLockFencingFor = (
  options?: EventStoreDatabaseSchemaOptions,
): SQLMigration =>
  sqlMigration('emt:postgresql:eventstore:1_1_0:processor_lock_fencing', [
    replaceFunctionIfExistsSQL(
      'emt_release_processor_lock',
      releaseProcessorLockFunctionSQLFor(options?.databaseSchemaName),
      options?.databaseSchemaName,
    ),
    replaceFunctionIfExistsSQL(
      'store_processor_checkpoint',
      storeProcessorCheckpointFunctionSQLFor(options?.databaseSchemaName),
      options?.databaseSchemaName,
    ),
  ]);

export const migration_1_1_0_processorLockFencing: SQLMigration =
  migration_1_1_0_processorLockFencingFor();

const migration_1_1_0_cleanupObsoleteCheckpointCompatSQL = SQL`
CREATE OR REPLACE FUNCTION store_processor_checkpoint(
  p_processor_id           TEXT,
  p_version                BIGINT,
  p_position               TEXT,
  p_check_position         TEXT,
  p_transaction_id         xid8,
  p_partition              TEXT DEFAULT '${SQL.plain(defaultTag)}',
  p_processor_instance_id  TEXT DEFAULT '${SQL.plain(unknownTag)}'
) RETURNS INT AS $spc$
DECLARE
  current_position TEXT;
  current_instance_id TEXT;
BEGIN
  IF p_check_position IS NOT NULL THEN
      UPDATE "${SQL.plain(processorsTable.name)}"
      SET
        "last_processed_checkpoint" = p_position,
        "last_processed_transaction_id" = p_transaction_id,
        "last_updated" = clock_timestamp()
      WHERE "processor_id" = p_processor_id
        AND "last_processed_checkpoint" = p_check_position
        AND "partition" = p_partition
        AND "version" = p_version
        AND (p_processor_instance_id = '${SQL.plain(unknownTag)}' OR "processor_instance_id" = p_processor_instance_id);

      IF FOUND THEN
          RETURN 1;
      END IF;

      SELECT "last_processed_checkpoint", "processor_instance_id"
      INTO current_position, current_instance_id
      FROM "${SQL.plain(processorsTable.name)}"
      WHERE "processor_id" = p_processor_id
        AND "partition" = p_partition
        AND "version" = p_version;

      IF FOUND
         AND p_processor_instance_id <> '${SQL.plain(unknownTag)}'
         AND current_instance_id IS DISTINCT FROM p_processor_instance_id THEN
          RETURN 4;
      END IF;

      IF current_position = p_position THEN
          RETURN 0;
      ELSIF current_position > p_position THEN
          RETURN 3;
      ELSE
          RETURN 2;
      END IF;
  END IF;

  BEGIN
      INSERT INTO "${SQL.plain(processorsTable.name)}"("processor_id", "version", "last_processed_checkpoint", "partition", "last_processed_transaction_id", "processor_instance_id", "created_at", "last_updated")
      VALUES (p_processor_id, p_version, p_position, p_partition, p_transaction_id, p_processor_instance_id, clock_timestamp(), clock_timestamp());
      RETURN 1;
  EXCEPTION WHEN unique_violation THEN
      UPDATE "${SQL.plain(processorsTable.name)}"
      SET
        "last_processed_checkpoint" = p_position,
        "last_processed_transaction_id" = p_transaction_id,
        "last_updated" = clock_timestamp()
      WHERE "processor_id" = p_processor_id
        AND "last_processed_checkpoint" = '${SQL.plain(bigInt.toNormalizedString(0n))}'
        AND "partition" = p_partition
        AND "version" = p_version
        AND (p_processor_instance_id = '${SQL.plain(unknownTag)}' OR "processor_instance_id" = p_processor_instance_id);

      IF FOUND THEN
          RETURN 1;
      END IF;

      SELECT "last_processed_checkpoint", "processor_instance_id"
      INTO current_position, current_instance_id
      FROM "${SQL.plain(processorsTable.name)}"
      WHERE "processor_id" = p_processor_id
        AND "partition" = p_partition
        AND "version" = p_version;

      IF FOUND
         AND p_processor_instance_id <> '${SQL.plain(unknownTag)}'
         AND current_instance_id IS DISTINCT FROM p_processor_instance_id THEN
          RETURN 4;
      END IF;

      IF current_position = p_position THEN
          RETURN 0;
      ELSIF current_position > p_position THEN
          RETURN 3;
      ELSE
          RETURN 2;
      END IF;
  END;
END;
$spc$ LANGUAGE plpgsql;
`;

export const migration_1_1_0_cleanupObsoleteCheckpointCompat: SQLMigration =
  sqlMigration(
    'emt:postgresql:eventstore:1.1.0:cleanup-obsolete-checkpoint-compat',
    [migration_1_1_0_cleanupObsoleteCheckpointCompatSQL],
  );

export const migration_1_1_0_numericMessageSchemaVersionFor = (
  options?: NumericMessageSchemaVersionMigrationOptions,
): SQLMigration =>
  numericMessageSchemaVersionMigrationFor(
    'emt:postgresql:eventstore:1.1.0:numeric-message-schema-version',
    options,
  );

export const migration_1_1_0_numericMessageSchemaVersion: SQLMigration =
  migration_1_1_0_numericMessageSchemaVersionFor();
