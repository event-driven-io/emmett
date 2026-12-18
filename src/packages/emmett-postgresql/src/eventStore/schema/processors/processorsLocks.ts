import { SQL } from '@event-driven-io/dumbo';
import { bigInt } from '@event-driven-io/emmett';
import { createFunctionIfDoesNotExistSQL } from '../createFunctionIfDoesNotExist';
import { postgreSQLFunctionName } from '../postgreSQLFunctionName';
import {
  defaultTag,
  processorsTable,
  projectionsTable,
  tableReference,
  unknownTag,
} from '../typing';

export const tryAcquireProcessorLockSQLFor = (databaseSchemaName?: string) =>
  createFunctionIfDoesNotExistSQL(
    'emt_try_acquire_processor_lock',
    SQL`
CREATE OR REPLACE FUNCTION ${postgreSQLFunctionName(databaseSchemaName, 'emt_try_acquire_processor_lock')}(
    p_lock_key               BIGINT,
    p_processor_id           TEXT,
    p_version                INT,
    p_partition              TEXT       DEFAULT '${SQL.plain(defaultTag)}',
    p_processor_instance_id  TEXT       DEFAULT '${SQL.plain(unknownTag)}',
    p_projection_name        TEXT       DEFAULT NULL,
    p_projection_type        VARCHAR(1) DEFAULT NULL,
    p_projection_kind        TEXT       DEFAULT NULL,
    p_lock_timeout_seconds   INT        DEFAULT 300
)
RETURNS TABLE (acquired BOOLEAN, checkpoint TEXT)
LANGUAGE plpgsql
AS $emt_try_acquire_processor_lock$
DECLARE
  current_position TEXT;
  v_current_time TIMESTAMPTZ := clock_timestamp();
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
$emt_try_acquire_processor_lock$;
`,
    databaseSchemaName,
  );

export const tryAcquireProcessorLockSQL = tryAcquireProcessorLockSQLFor();

export const tryAcquireProcessorLockV2SQLFor = (databaseSchemaName?: string) =>
  createFunctionIfDoesNotExistSQL(
    'emt_try_acquire_processor_lock_v2',
    SQL`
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
            definition,
            created_at,
            last_updated
        )
        SELECT p_projection_name, p_partition, p_version, p_projection_type, p_projection_kind, 'async_processing', '{}'::jsonb, v_current_time, v_current_time
        WHERE p_projection_name IS NOT NULL
          AND (SELECT last_processed_checkpoint FROM ownership_check) IS NOT NULL
        ON CONFLICT (name, partition, version) DO UPDATE
        SET status = 'async_processing',
            last_updated = v_current_time
        RETURNING name
    )
    SELECT
        (SELECT COUNT(*) > 0 FROM ownership_check),
        (SELECT oc.last_processed_checkpoint FROM ownership_check oc);
END;
$emt_try_acquire_processor_lock_v2$;
`,
    databaseSchemaName,
  );

export const tryAcquireProcessorLockV2SQL = tryAcquireProcessorLockV2SQLFor();

export const releaseProcessorLockSQLFor = (databaseSchemaName?: string) =>
  createFunctionIfDoesNotExistSQL(
    'emt_release_processor_lock',
    SQL`
CREATE OR REPLACE FUNCTION ${postgreSQLFunctionName(databaseSchemaName, 'emt_release_processor_lock')}(
    p_lock_key              BIGINT,
    p_processor_id          TEXT,
    p_partition             TEXT,
    p_version               INT,
    p_processor_instance_id TEXT DEFAULT '${SQL.plain(unknownTag)}',
    p_projection_name       TEXT DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
AS $emt_release_processor_lock$
DECLARE
    v_rows_updated INT;
BEGIN
    IF p_projection_name IS NOT NULL THEN
        UPDATE ${tableReference(databaseSchemaName, projectionsTable.name)}
        SET status = 'active',
            last_updated = now()
        WHERE partition = p_partition
          AND name = p_projection_name
          AND version = p_version;
    END IF;

    UPDATE ${tableReference(databaseSchemaName, processorsTable.name)}
    SET status = 'stopped',
        processor_instance_id = '${SQL.plain(unknownTag)}',
        last_updated = now()
    WHERE processor_id = p_processor_id
      AND partition = p_partition
      AND version = p_version
      AND processor_instance_id = p_processor_instance_id;

    GET DIAGNOSTICS v_rows_updated = ROW_COUNT;

    PERFORM pg_advisory_unlock(p_lock_key);

    RETURN v_rows_updated > 0;
END;
$emt_release_processor_lock$;
`,
    databaseSchemaName,
  );

export const releaseProcessorLockSQL = releaseProcessorLockSQLFor();

export const releaseProcessorLockV2SQLFor = (databaseSchemaName?: string) =>
  createFunctionIfDoesNotExistSQL(
    'emt_release_processor_lock_v2',
    SQL`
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
`,
    databaseSchemaName,
  );

export const releaseProcessorLockV2SQL = releaseProcessorLockV2SQLFor();

export type RenewProcessorLockParams = {
  databaseSchemaName?: string;
  processorId: string;
  partition: string;
  version: number;
  processorInstanceId: string;
  now?: string | null;
};

export const renewProcessorLockSQL = (params: RenewProcessorLockParams) =>
  SQL`
    UPDATE ${tableReference(params.databaseSchemaName, processorsTable.name)}
    SET last_updated = COALESCE(${params.now ?? null}::timestamptz, clock_timestamp())
    WHERE processor_id = ${params.processorId}
      AND partition = ${params.partition}
      AND version = ${params.version}
      AND processor_instance_id = ${params.processorInstanceId}
      AND status = 'running';
  `;

type CallTryAcquireProcessorLockParams = {
  databaseSchemaName?: string;
  lockKey: string;
  processorId: string;
  version: number;
  partition: string;
  processorInstanceId: string;
  projectionName: string | null;
  projectionType: 'i' | 'a' | null;
  projectionKind: string | null;
  lockTimeoutSeconds: number;
  now?: string | null;
};

export const callTryAcquireProcessorLock = (
  params: CallTryAcquireProcessorLockParams,
) =>
  SQL`
    SELECT * FROM ${postgreSQLFunctionName(params.databaseSchemaName, 'emt_try_acquire_processor_lock_v2')}(
      ${params.lockKey},
      ${params.processorId},
      ${params.version},
      ${params.partition},
      ${params.processorInstanceId},
      ${params.projectionName},
      ${params.projectionType},
      ${params.projectionKind},
      ${params.lockTimeoutSeconds},
      ${params.now ?? null}::timestamptz
    );
  `;

type CallReleaseProcessorLockParams = {
  databaseSchemaName?: string;
  lockKey: string;
  processorId: string;
  partition: string;
  version: number;
  processorInstanceId: string;
  projectionName: string | null;
  now?: string | null;
};

export const callReleaseProcessorLock = (
  params: CallReleaseProcessorLockParams,
) =>
  SQL`SELECT ${postgreSQLFunctionName(params.databaseSchemaName, 'emt_release_processor_lock_v2')}(
    ${params.lockKey},
    ${params.processorId},
    ${params.partition},
    ${params.version},
    ${params.processorInstanceId},
    ${params.projectionName},
    ${params.now ?? null}::timestamptz
  ) as result;`;
