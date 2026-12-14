import { SQL, sqlMigration, type SQLMigration } from '@event-driven-io/dumbo';
import { bigInt } from '@event-driven-io/emmett';
import type { EventStoreDatabaseSchemaOptions } from '../../eventStoreDatabaseSchema';
import { postgreSQLFunctionName } from '../../postgreSQLFunctionName';
import {
  defaultTag,
  processorsTable,
  projectionsTable,
  tableReference,
  unknownTag,
} from '../../typing';
import {
  numericMessageSchemaVersionMigrationFor,
  type NumericMessageSchemaVersionMigrationOptions,
} from '../numericMessageSchemaVersionMigration';

const createFunctionIfParentExistsSQL = (
  parentFunctionName: string,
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
      AND p.proname = '${SQL.plain(parentFunctionName)}'
  ) THEN
    ${functionDefinition}
  END IF;
END $$;
`;

const migration_1_1_0_tryAcquireProcessorLockV2SQLFor = (
  databaseSchemaName?: string,
) => SQL`
CREATE OR REPLACE FUNCTION ${postgreSQLFunctionName(databaseSchemaName, 'emt_try_acquire_processor_lock_v2')}(
    p_lock_key               BIGINT,
    p_processor_id           TEXT,
    p_version                INT,
    p_partition              TEXT        DEFAULT '${SQL.plain(defaultTag)}',
    p_processor_instance_id  TEXT        DEFAULT '${SQL.plain(unknownTag)}',
    p_projection_name        TEXT        DEFAULT NULL,
    p_projection_type        VARCHAR(1)  DEFAULT NULL,
    p_projection_kind        TEXT        DEFAULT NULL,
    p_lock_timeout_seconds   INT         DEFAULT 300,
    p_now                    TIMESTAMPTZ DEFAULT NULL
)
RETURNS TABLE (acquired BOOLEAN, checkpoint TEXT)
LANGUAGE plpgsql
AS $emt_try_acquire_processor_lock_v2$
DECLARE
  v_current_time TIMESTAMPTZ := COALESCE(p_now, clock_timestamp());
BEGIN
    RETURN QUERY
    WITH lock_check AS (
        SELECT pg_try_advisory_xact_lock(p_lock_key) AS lock_acquired
    ),
    ownership_check AS (
        INSERT INTO ${tableReference(databaseSchemaName, processorsTable.name)} (
            processor_id,
            partition,
            version,
            processor_instance_id,
            status,
            last_processed_checkpoint,
            last_processed_transaction_id,
            created_at,
            last_updated
        )
        SELECT p_processor_id, p_partition, p_version, p_processor_instance_id, 'running', '${SQL.plain(bigInt.toNormalizedString(0n))}', '0'::xid8, v_current_time, v_current_time
        WHERE (SELECT lock_acquired FROM lock_check) = true
        ON CONFLICT (processor_id, partition, version) DO UPDATE
        SET processor_instance_id = p_processor_instance_id,
            status = 'running',
            last_updated = v_current_time
        WHERE ${SQL.identifier(processorsTable.name)}.processor_instance_id = p_processor_instance_id
           OR ${SQL.identifier(processorsTable.name)}.processor_instance_id = '${SQL.plain(unknownTag)}'
           OR ${SQL.identifier(processorsTable.name)}.status = 'stopped'
           OR ${SQL.identifier(processorsTable.name)}.last_updated < v_current_time - (p_lock_timeout_seconds || ' seconds')::interval
        RETURNING last_processed_checkpoint
    ),
    projection_status AS (
        INSERT INTO ${tableReference(databaseSchemaName, projectionsTable.name)} (
            name,
            partition,
            version,
            type,
            kind,
            status,
            definition
        )
        SELECT p_projection_name, p_partition, p_version, p_projection_type, p_projection_kind, 'async_processing', '{}'::jsonb
        WHERE p_projection_name IS NOT NULL
          AND (SELECT last_processed_checkpoint FROM ownership_check) IS NOT NULL
        ON CONFLICT (name, partition, version) DO UPDATE
        SET status = 'async_processing'
        RETURNING name
    )
    SELECT
        (SELECT COUNT(*) > 0 FROM ownership_check),
        (SELECT oc.last_processed_checkpoint FROM ownership_check oc);
END;
$emt_try_acquire_processor_lock_v2$;
`;

const migration_1_1_0_releaseProcessorLockV2SQLFor = (
  databaseSchemaName?: string,
) => SQL`
CREATE OR REPLACE FUNCTION ${postgreSQLFunctionName(databaseSchemaName, 'emt_release_processor_lock_v2')}(
    p_lock_key              BIGINT,
    p_processor_id          TEXT,
    p_partition             TEXT,
    p_version               INT,
    p_processor_instance_id TEXT        DEFAULT '${SQL.plain(unknownTag)}',
    p_projection_name       TEXT        DEFAULT NULL,
    p_now                   TIMESTAMPTZ DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
AS $emt_release_processor_lock_v2$
DECLARE
    v_rows_updated INT;
    v_current_time TIMESTAMPTZ := COALESCE(p_now, now());
BEGIN
    IF p_projection_name IS NOT NULL THEN
        UPDATE ${tableReference(databaseSchemaName, projectionsTable.name)}
        SET status = 'active',
            last_updated = v_current_time
        WHERE partition = p_partition
          AND name = p_projection_name
          AND version = p_version;
    END IF;

    UPDATE ${tableReference(databaseSchemaName, processorsTable.name)}
    SET status = 'stopped',
        processor_instance_id = '${SQL.plain(unknownTag)}',
        last_updated = v_current_time
    WHERE processor_id = p_processor_id
      AND partition = p_partition
      AND version = p_version
      AND processor_instance_id = p_processor_instance_id;

    GET DIAGNOSTICS v_rows_updated = ROW_COUNT;

    RETURN v_rows_updated > 0;
END;
$emt_release_processor_lock_v2$;
`;

const migration_1_1_0_storeProcessorCheckpointV2SQLFor = (
  databaseSchemaName?: string,
) => SQL`
CREATE OR REPLACE FUNCTION ${postgreSQLFunctionName(databaseSchemaName, 'store_processor_checkpoint_v2')}(
  p_processor_id           TEXT,
  p_version                BIGINT,
  p_position               TEXT,
  p_check_position         TEXT,
  p_transaction_id         xid8,
  p_partition              TEXT        DEFAULT '${SQL.plain(defaultTag)}',
  p_processor_instance_id  TEXT        DEFAULT '${SQL.plain(unknownTag)}',
  p_now                    TIMESTAMPTZ DEFAULT NULL
) RETURNS INT AS $spc_v2$
DECLARE
  current_position TEXT;
  current_instance_id TEXT;
  v_current_time TIMESTAMPTZ := COALESCE(p_now, clock_timestamp());
BEGIN
  IF p_check_position IS NOT NULL THEN
      UPDATE ${tableReference(databaseSchemaName, processorsTable.name)}
      SET
        "last_processed_checkpoint" = p_position,
        "last_processed_transaction_id" = p_transaction_id,
        "last_updated" = v_current_time
      WHERE "processor_id" = p_processor_id
        AND "last_processed_checkpoint" = p_check_position
        AND "partition" = p_partition
        AND "version" = p_version
        AND (p_processor_instance_id = '${SQL.plain(unknownTag)}' OR "processor_instance_id" = p_processor_instance_id);

      IF FOUND THEN
          RETURN 1;
      END IF;

      IF p_check_position LIKE '%:%' THEN
          UPDATE ${tableReference(databaseSchemaName, processorsTable.name)}
          SET
            "last_processed_checkpoint" = p_position,
            "last_processed_transaction_id" = p_transaction_id,
            "last_updated" = v_current_time
          WHERE "processor_id" = p_processor_id
            AND "last_processed_checkpoint" = split_part(p_check_position, ':', 2)
            AND "last_processed_checkpoint" NOT LIKE '%:%'
            AND "partition" = p_partition
            AND "version" = p_version
            AND (p_processor_instance_id = '${SQL.plain(unknownTag)}' OR "processor_instance_id" = p_processor_instance_id);
      ELSE
          UPDATE ${tableReference(databaseSchemaName, processorsTable.name)}
          SET
            "last_processed_checkpoint" = p_position,
            "last_processed_transaction_id" = p_transaction_id,
            "last_updated" = v_current_time
          WHERE "processor_id" = p_processor_id
            AND split_part("last_processed_checkpoint", ':', 2) = p_check_position
            AND "last_processed_checkpoint" LIKE '%:%'
            AND "partition" = p_partition
            AND "version" = p_version
            AND (p_processor_instance_id = '${SQL.plain(unknownTag)}' OR "processor_instance_id" = p_processor_instance_id);
      END IF;

      IF FOUND THEN
          RETURN 1;
      END IF;

      SELECT "last_processed_checkpoint", "processor_instance_id"
      INTO current_position, current_instance_id
      FROM ${tableReference(databaseSchemaName, processorsTable.name)}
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
      INSERT INTO ${tableReference(databaseSchemaName, processorsTable.name)}("processor_id", "version", "last_processed_checkpoint", "partition", "last_processed_transaction_id", "processor_instance_id", "created_at", "last_updated")
      VALUES (p_processor_id, p_version, p_position, p_partition, p_transaction_id, p_processor_instance_id, v_current_time, v_current_time);
      RETURN 1;
  EXCEPTION WHEN unique_violation THEN
      UPDATE ${tableReference(databaseSchemaName, processorsTable.name)}
      SET
        "last_processed_checkpoint" = p_position,
        "last_processed_transaction_id" = p_transaction_id,
        "last_updated" = v_current_time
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
      FROM ${tableReference(databaseSchemaName, processorsTable.name)}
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
$spc_v2$ LANGUAGE plpgsql;
`;

export const migration_1_1_0_processorLockFencingFor = (
  options?: EventStoreDatabaseSchemaOptions,
): SQLMigration =>
  sqlMigration('emt:postgresql:eventstore:1.1.0:processor-lock-fencing', [
    createFunctionIfParentExistsSQL(
      'emt_try_acquire_processor_lock',
      migration_1_1_0_tryAcquireProcessorLockV2SQLFor(
        options?.databaseSchemaName,
      ),
      options?.databaseSchemaName,
    ),
    createFunctionIfParentExistsSQL(
      'emt_release_processor_lock',
      migration_1_1_0_releaseProcessorLockV2SQLFor(options?.databaseSchemaName),
      options?.databaseSchemaName,
    ),
    createFunctionIfParentExistsSQL(
      'store_processor_checkpoint',
      migration_1_1_0_storeProcessorCheckpointV2SQLFor(
        options?.databaseSchemaName,
      ),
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
BEGIN
  IF p_check_position IS NOT NULL THEN
      UPDATE "${SQL.plain(processorsTable.name)}"
      SET
        "last_processed_checkpoint" = p_position,
        "last_processed_transaction_id" = p_transaction_id,
        "last_updated" = now()
      WHERE "processor_id" = p_processor_id
        AND "last_processed_checkpoint" = p_check_position
        AND "partition" = p_partition
        AND "version" = p_version;

      IF FOUND THEN
          RETURN 1;
      END IF;

      SELECT "last_processed_checkpoint" INTO current_position
      FROM "${SQL.plain(processorsTable.name)}"
      WHERE "processor_id" = p_processor_id
        AND "partition" = p_partition
        AND "version" = p_version;

      IF current_position = p_position THEN
          RETURN 0;
      ELSIF current_position > p_position THEN
          RETURN 3;
      ELSE
          RETURN 2;
      END IF;
  END IF;

  BEGIN
      INSERT INTO "${SQL.plain(processorsTable.name)}"("processor_id", "version", "last_processed_checkpoint", "partition", "last_processed_transaction_id", "created_at", "last_updated")
      VALUES (p_processor_id, p_version, p_position, p_partition, p_transaction_id, now(), now());
      RETURN 1;
  EXCEPTION WHEN unique_violation THEN
      UPDATE "${SQL.plain(processorsTable.name)}"
      SET
        "last_processed_checkpoint" = p_position,
        "last_processed_transaction_id" = p_transaction_id,
        "last_updated" = now()
      WHERE "processor_id" = p_processor_id
        AND "last_processed_checkpoint" = '${SQL.plain(bigInt.toNormalizedString(0n))}'
        AND "partition" = p_partition
        AND "version" = p_version;

      IF FOUND THEN
          RETURN 1;
      END IF;

      SELECT "last_processed_checkpoint" INTO current_position
      FROM "${SQL.plain(processorsTable.name)}"
      WHERE "processor_id" = p_processor_id
        AND "partition" = p_partition
        AND "version" = p_version;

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
