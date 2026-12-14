import { single, SQL, type SQLExecutor } from '@event-driven-io/dumbo';
import {
  bigInt,
  type Clock,
  type ProcessorCheckpoint,
} from '@event-driven-io/emmett';
import { createFunctionIfDoesNotExistSQL } from './createFunctionIfDoesNotExist';
import { postgreSQLFunctionName } from './postgreSQLFunctionName';
import {
  defaultTag,
  processorsTable,
  tableReference,
  unknownTag,
} from './typing';

export const storeSubscriptionCheckpointSQLFor = (
  databaseSchemaName?: string,
) =>
  createFunctionIfDoesNotExistSQL(
    'store_processor_checkpoint',
    SQL`
CREATE OR REPLACE FUNCTION ${postgreSQLFunctionName(databaseSchemaName, 'store_processor_checkpoint')}(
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
      UPDATE ${tableReference(databaseSchemaName, processorsTable.name)}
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

      IF p_check_position LIKE '%:%' THEN
          UPDATE ${tableReference(databaseSchemaName, processorsTable.name)}
          SET
            "last_processed_checkpoint" = p_position,
            "last_processed_transaction_id" = p_transaction_id,
            "last_updated" = now()
          WHERE "processor_id" = p_processor_id
            AND "last_processed_checkpoint" = split_part(p_check_position, ':', 2)
            AND "last_processed_checkpoint" NOT LIKE '%:%'
            AND "partition" = p_partition
            AND "version" = p_version;
      ELSE
          UPDATE ${tableReference(databaseSchemaName, processorsTable.name)}
          SET
            "last_processed_checkpoint" = p_position,
            "last_processed_transaction_id" = p_transaction_id,
            "last_updated" = now()
          WHERE "processor_id" = p_processor_id
            AND split_part("last_processed_checkpoint", ':', 2) = p_check_position
            AND "last_processed_checkpoint" LIKE '%:%'
            AND "partition" = p_partition
            AND "version" = p_version;
      END IF;

      IF FOUND THEN
          RETURN 1;
      END IF;

      SELECT "last_processed_checkpoint" INTO current_position
      FROM ${tableReference(databaseSchemaName, processorsTable.name)}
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
      INSERT INTO ${tableReference(databaseSchemaName, processorsTable.name)}("processor_id", "version", "last_processed_checkpoint", "partition", "last_processed_transaction_id", "created_at", "last_updated")
      VALUES (p_processor_id, p_version, p_position, p_partition, p_transaction_id, now(), now());
      RETURN 1;
  EXCEPTION WHEN unique_violation THEN
      UPDATE ${tableReference(databaseSchemaName, processorsTable.name)}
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
      FROM ${tableReference(databaseSchemaName, processorsTable.name)}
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
`,
    databaseSchemaName,
  );

export const storeSubscriptionCheckpointSQL =
  storeSubscriptionCheckpointSQLFor();

export const storeSubscriptionCheckpointV2SQLFor = (
  databaseSchemaName?: string,
) =>
  createFunctionIfDoesNotExistSQL(
    'store_processor_checkpoint_v2',
    SQL`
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
`,
    databaseSchemaName,
  );

export const storeSubscriptionCheckpointV2SQL =
  storeSubscriptionCheckpointV2SQLFor();

type CallStoreProcessorCheckpointParams = {
  databaseSchemaName?: string;
  processorId: string;
  version: number;
  position: string | null;
  checkPosition: string | null;
  partition: string;
  processorInstanceId: string;
  now?: string | null;
};

export const callStoreProcessorCheckpoint = (
  params: CallStoreProcessorCheckpointParams,
) =>
  SQL`
    SELECT ${postgreSQLFunctionName(params.databaseSchemaName, 'store_processor_checkpoint_v2')}(
      ${params.processorId},
      ${params.version},
      ${params.position},
      ${params.checkPosition},
      pg_current_xact_id(),
      ${params.partition},
      ${params.processorInstanceId},
      ${params.now ?? null}::timestamptz
    ) as result;`;

export type StoreProcessorCheckpointResult =
  | {
      success: true;
      newCheckpoint: ProcessorCheckpoint | null;
    }
  | {
      success: false;
      reason: 'IGNORED' | 'MISMATCH' | 'CURRENT_AHEAD' | 'TAKEN_OVER';
    };

export const storeProcessorCheckpoint = async (
  execute: SQLExecutor,
  options: {
    processorId: string;
    version: number | undefined;
    newCheckpoint: ProcessorCheckpoint | null;
    lastProcessedCheckpoint: ProcessorCheckpoint | null;
    partition?: string;
    processorInstanceId?: string;
    databaseSchemaName?: string;
    clock?: Clock;
  },
): Promise<StoreProcessorCheckpointResult> => {
  const now =
    options.clock !== undefined
      ? new Date(options.clock.now()).toISOString()
      : null;

  const { result } = await single(
    execute.command<{ result: 0 | 1 | 2 | 3 | 4 }>(
      callStoreProcessorCheckpoint({
        databaseSchemaName: options.databaseSchemaName,
        processorId: options.processorId,
        version: options.version ?? 1,
        position: options.newCheckpoint !== null ? options.newCheckpoint : null,
        checkPosition:
          options.lastProcessedCheckpoint !== null
            ? options.lastProcessedCheckpoint
            : null,
        partition: options.partition ?? defaultTag,
        processorInstanceId: options.processorInstanceId ?? unknownTag,
        now,
      }),
    ),
  );

  return result === 1
    ? { success: true, newCheckpoint: options.newCheckpoint }
    : {
        success: false,
        reason:
          result === 0
            ? 'IGNORED'
            : result === 3
              ? 'CURRENT_AHEAD'
              : result === 4
                ? 'TAKEN_OVER'
                : 'MISMATCH',
      };
};
