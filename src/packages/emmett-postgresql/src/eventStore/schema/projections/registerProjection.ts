import { SQL } from '@event-driven-io/dumbo';
import { createFunctionIfDoesNotExistSQL } from '../createFunctionIfDoesNotExist';
import { postgreSQLFunctionName } from '../postgreSQLFunctionName';
import { projectionsTable, tableReference } from '../typing';

export const registerProjectionSQLFor = (databaseSchemaName?: string) =>
  createFunctionIfDoesNotExistSQL(
    'emt_register_projection',
    SQL`
CREATE OR REPLACE FUNCTION ${postgreSQLFunctionName(databaseSchemaName, 'emt_register_projection')}(
    p_lock_key      BIGINT,
    p_name          TEXT,
    p_partition     TEXT,
    p_version       INT,
    p_type          VARCHAR(1),
    p_kind          TEXT,
    p_status        TEXT,
    p_definition    JSONB
)
RETURNS BOOLEAN
LANGUAGE plpgsql
AS $emt_register_projection$
DECLARE
    v_result BOOLEAN;
BEGIN
    WITH lock_check AS (
        SELECT pg_try_advisory_xact_lock(p_lock_key) AS lock_acquired
    ),
    upsert_result AS (
        INSERT INTO ${tableReference(databaseSchemaName, projectionsTable.name)} (
            name, partition, version, type, kind, status, definition, created_at, last_updated
        )
        SELECT p_name, p_partition, p_version, p_type, p_kind, p_status, p_definition, now(), now()
        WHERE (SELECT lock_acquired FROM lock_check) = true
        ON CONFLICT (name, partition, version) DO UPDATE
        SET definition = EXCLUDED.definition,
            last_updated = now()
        RETURNING name
    )
    SELECT COUNT(*) > 0 INTO v_result FROM upsert_result;

    RETURN v_result;
END;
$emt_register_projection$;
`,
    databaseSchemaName,
  );

export const registerProjectionSQL = registerProjectionSQLFor();

/**
 * SQL that creates `emt_register_projection_v2` in the given schema when it does not exist. It registers a projection like `emt_register_projection`, and stamps it with `p_now`, or with the database time when `p_now` is `NULL`.
 *
 * @param databaseSchemaName Schema to create the function in. Defaults to the current schema.
 * @returns The SQL statement.
 */
export const registerProjectionV2SQLFor = (databaseSchemaName?: string) =>
  createFunctionIfDoesNotExistSQL(
    'emt_register_projection_v2',
    SQL`
CREATE OR REPLACE FUNCTION ${postgreSQLFunctionName(databaseSchemaName, 'emt_register_projection_v2')}(
    p_lock_key      BIGINT,
    p_name          TEXT,
    p_partition     TEXT,
    p_version       INT,
    p_type          VARCHAR(1),
    p_kind          TEXT,
    p_status        TEXT,
    p_definition    JSONB,
    p_now           TIMESTAMPTZ DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
AS $emt_register_projection_v2$
DECLARE
    v_result BOOLEAN;
    v_current_time TIMESTAMPTZ := COALESCE(p_now, now());
BEGIN
    WITH lock_check AS (
        SELECT pg_try_advisory_xact_lock(p_lock_key) AS lock_acquired
    ),
    upsert_result AS (
        INSERT INTO ${tableReference(databaseSchemaName, projectionsTable.name)} (
            name, partition, version, type, kind, status, definition, created_at, last_updated
        )
        SELECT p_name, p_partition, p_version, p_type, p_kind, p_status, p_definition, v_current_time, v_current_time
        WHERE (SELECT lock_acquired FROM lock_check) = true
        ON CONFLICT (name, partition, version) DO UPDATE
        SET definition = EXCLUDED.definition,
            last_updated = v_current_time
        RETURNING name
    )
    SELECT COUNT(*) > 0 INTO v_result FROM upsert_result;

    RETURN v_result;
END;
$emt_register_projection_v2$;
`,
    databaseSchemaName,
  );

/** SQL that creates `emt_register_projection_v2` in the current schema. */
export const registerProjectionV2SQL = registerProjectionV2SQLFor();

export const activateProjectionSQLFor = (databaseSchemaName?: string) =>
  createFunctionIfDoesNotExistSQL(
    'emt_activate_projection',
    SQL`
CREATE OR REPLACE FUNCTION ${postgreSQLFunctionName(databaseSchemaName, 'emt_activate_projection')}(
    p_lock_key   BIGINT,
    p_name       TEXT,
    p_partition  TEXT,
    p_version    INT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
AS $emt_activate_projection$
DECLARE
    v_result BOOLEAN;
BEGIN
    WITH lock_check AS (
        SELECT pg_try_advisory_xact_lock(p_lock_key) AS lock_acquired
    ),
    update_result AS (
        UPDATE ${tableReference(databaseSchemaName, projectionsTable.name)}
        SET status = 'active',
            last_updated = now()
        WHERE name = p_name
          AND partition = p_partition
          AND version = p_version
          AND (SELECT lock_acquired FROM lock_check) = true
        RETURNING name
    )
    SELECT COUNT(*) > 0 INTO v_result FROM update_result;

    RETURN v_result;
END;
$emt_activate_projection$;
`,
    databaseSchemaName,
  );

export const activateProjectionSQL = activateProjectionSQLFor();

/**
 * SQL that creates `emt_activate_projection_v2` in the given schema when it does not exist. It activates a projection like `emt_activate_projection`, and stamps it with `p_now`, or with the database time when `p_now` is `NULL`.
 *
 * @param databaseSchemaName Schema to create the function in. Defaults to the current schema.
 * @returns The SQL statement.
 */
export const activateProjectionV2SQLFor = (databaseSchemaName?: string) =>
  createFunctionIfDoesNotExistSQL(
    'emt_activate_projection_v2',
    SQL`
CREATE OR REPLACE FUNCTION ${postgreSQLFunctionName(databaseSchemaName, 'emt_activate_projection_v2')}(
    p_lock_key   BIGINT,
    p_name       TEXT,
    p_partition  TEXT,
    p_version    INT,
    p_now        TIMESTAMPTZ DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
AS $emt_activate_projection_v2$
DECLARE
    v_result BOOLEAN;
BEGIN
    WITH lock_check AS (
        SELECT pg_try_advisory_xact_lock(p_lock_key) AS lock_acquired
    ),
    update_result AS (
        UPDATE ${tableReference(databaseSchemaName, projectionsTable.name)}
        SET status = 'active',
            last_updated = COALESCE(p_now, now())
        WHERE name = p_name
          AND partition = p_partition
          AND version = p_version
          AND (SELECT lock_acquired FROM lock_check) = true
        RETURNING name
    )
    SELECT COUNT(*) > 0 INTO v_result FROM update_result;

    RETURN v_result;
END;
$emt_activate_projection_v2$;
`,
    databaseSchemaName,
  );

/** SQL that creates `emt_activate_projection_v2` in the current schema. */
export const activateProjectionV2SQL = activateProjectionV2SQLFor();

export const deactivateProjectionSQLFor = (databaseSchemaName?: string) =>
  createFunctionIfDoesNotExistSQL(
    'emt_deactivate_projection',
    SQL`
CREATE OR REPLACE FUNCTION ${postgreSQLFunctionName(databaseSchemaName, 'emt_deactivate_projection')}(
    p_lock_key   BIGINT,
    p_name       TEXT,
    p_partition  TEXT,
    p_version    INT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
AS $emt_deactivate_projection$
DECLARE
    v_result BOOLEAN;
BEGIN
    WITH lock_check AS (
        SELECT pg_try_advisory_xact_lock(p_lock_key) AS lock_acquired
    ),
    update_result AS (
        UPDATE ${tableReference(databaseSchemaName, projectionsTable.name)}
        SET status = 'inactive',
            last_updated = now()
        WHERE name = p_name
          AND partition = p_partition
          AND version = p_version
          AND (SELECT lock_acquired FROM lock_check) = true
        RETURNING name
    )
    SELECT COUNT(*) > 0 INTO v_result FROM update_result;

    RETURN v_result;
END;
$emt_deactivate_projection$;
`,
    databaseSchemaName,
  );

export const deactivateProjectionSQL = deactivateProjectionSQLFor();

/**
 * SQL that creates `emt_deactivate_projection_v2` in the given schema when it does not exist. It deactivates a projection like `emt_deactivate_projection`, and stamps it with `p_now`, or with the database time when `p_now` is `NULL`.
 *
 * @param databaseSchemaName Schema to create the function in. Defaults to the current schema.
 * @returns The SQL statement.
 */
export const deactivateProjectionV2SQLFor = (databaseSchemaName?: string) =>
  createFunctionIfDoesNotExistSQL(
    'emt_deactivate_projection_v2',
    SQL`
CREATE OR REPLACE FUNCTION ${postgreSQLFunctionName(databaseSchemaName, 'emt_deactivate_projection_v2')}(
    p_lock_key   BIGINT,
    p_name       TEXT,
    p_partition  TEXT,
    p_version    INT,
    p_now        TIMESTAMPTZ DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
AS $emt_deactivate_projection_v2$
DECLARE
    v_result BOOLEAN;
BEGIN
    WITH lock_check AS (
        SELECT pg_try_advisory_xact_lock(p_lock_key) AS lock_acquired
    ),
    update_result AS (
        UPDATE ${tableReference(databaseSchemaName, projectionsTable.name)}
        SET status = 'inactive',
            last_updated = COALESCE(p_now, now())
        WHERE name = p_name
          AND partition = p_partition
          AND version = p_version
          AND (SELECT lock_acquired FROM lock_check) = true
        RETURNING name
    )
    SELECT COUNT(*) > 0 INTO v_result FROM update_result;

    RETURN v_result;
END;
$emt_deactivate_projection_v2$;
`,
    databaseSchemaName,
  );

/** SQL that creates `emt_deactivate_projection_v2` in the current schema. */
export const deactivateProjectionV2SQL = deactivateProjectionV2SQLFor();

type CallRegisterProjectionParams = {
  databaseSchemaName?: string;
  lockKey: string;
  name: string;
  partition: string;
  version: number;
  type: 'i' | 'a';
  kind: string;
  status: string;
  definition: string;
  now: string | null;
};

export const callRegisterProjection = (params: CallRegisterProjectionParams) =>
  SQL`
    SELECT ${postgreSQLFunctionName(params.databaseSchemaName, 'emt_register_projection_v2')}(${params.lockKey}, ${params.name}, ${params.partition}, ${params.version}, ${params.type}, ${params.kind}, ${params.status}, ${params.definition}, ${params.now}::timestamptz) AS registered
  `;

type CallActivateProjectionParams = {
  databaseSchemaName?: string;
  lockKey: string;
  name: string;
  partition: string;
  version: number;
  now: string | null;
};

export const callActivateProjection = (params: CallActivateProjectionParams) =>
  SQL`SELECT ${postgreSQLFunctionName(params.databaseSchemaName, 'emt_activate_projection_v2')}(${params.lockKey}, ${params.name}, ${params.partition}, ${params.version}, ${params.now}::timestamptz) AS activated`;

type CallDeactivateProjectionParams = {
  databaseSchemaName?: string;
  lockKey: string;
  name: string;
  partition: string;
  version: number;
  now: string | null;
};

export const callDeactivateProjection = (
  params: CallDeactivateProjectionParams,
) =>
  SQL`SELECT ${postgreSQLFunctionName(params.databaseSchemaName, 'emt_deactivate_projection_v2')}(${params.lockKey}, ${params.name}, ${params.partition}, ${params.version}, ${params.now}::timestamptz) AS deactivated`;
