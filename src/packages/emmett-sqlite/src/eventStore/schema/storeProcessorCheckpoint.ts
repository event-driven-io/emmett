import {
  DumboError,
  singleOrNull,
  SQL,
  UniqueConstraintError,
  type SQLExecutor,
} from '@event-driven-io/dumbo';
import {
  bigInt,
  systemClock,
  type Clock,
  type ProcessorCheckpoint,
} from '@event-driven-io/emmett';
import {
  defaultTag,
  processorsTable,
  tableReference,
  unknownTag,
} from './typing';

const placeholderCheckpoint = bigInt.toNormalizedString(0n);

async function storeSubscriptionCheckpointSQLite(
  execute: SQLExecutor,
  processorId: string,
  version: number,
  position: ProcessorCheckpoint | null,
  checkPosition: ProcessorCheckpoint | null,
  partition: string,
  databaseSchemaName?: string,
  processorInstanceId?: string,
  clock: Clock = systemClock,
): Promise<0 | 1 | 2 | 4> {
  const instanceId = processorInstanceId ?? unknownTag;
  const table = tableReference(databaseSchemaName, processorsTable.name);
  const nowMs = clock.now();

  if (checkPosition !== null) {
    const updateResult = await execute.command(
      SQL`
          UPDATE ${table}
          SET
            last_processed_checkpoint = ${position},
            last_updated = ${nowMs}
          WHERE processor_id = ${processorId}
            AND last_processed_checkpoint = ${checkPosition}
            AND partition = ${partition}
            AND version = ${version}
            AND (${instanceId} = ${unknownTag} OR processor_instance_id = ${instanceId})
        `,
    );
    if (updateResult.rowCount && updateResult.rowCount > 0) {
      return 1;
    }

    const current = await singleOrNull(
      execute.query<{
        last_processed_checkpoint: string;
        processor_instance_id: string | null;
      }>(
        SQL`
          SELECT last_processed_checkpoint, processor_instance_id
          FROM ${table}
          WHERE processor_id = ${processorId}
            AND partition = ${partition}
            AND version = ${version}
          LIMIT 1`,
      ),
    );

    if (
      current !== null &&
      instanceId !== unknownTag &&
      current.processor_instance_id !== instanceId
    ) {
      return 4;
    }

    const currentPosition = current?.last_processed_checkpoint ?? null;

    if (currentPosition === position) {
      return 0;
    }

    return 2;
  } else {
    try {
      await execute.command(
        SQL`INSERT INTO ${table} (processor_id, version, last_processed_checkpoint, partition, processor_instance_id, created_at, last_updated)
        VALUES (${processorId}, ${version}, ${position}, ${partition}, ${instanceId}, ${nowMs}, ${nowMs})`,
      );
      return 1;
    } catch (err) {
      if (
        !DumboError.isInstanceOf(err, {
          errorType: UniqueConstraintError.ErrorType,
        })
      ) {
        throw err;
      }

      const placeholderUpdate = await execute.command(
        SQL`
          UPDATE ${table}
          SET
            last_processed_checkpoint = ${position},
            last_updated = ${nowMs}
          WHERE processor_id = ${processorId}
            AND last_processed_checkpoint = ${placeholderCheckpoint}
            AND partition = ${partition}
            AND version = ${version}
            AND (${instanceId} = ${unknownTag} OR processor_instance_id = ${instanceId})
        `,
      );
      if (placeholderUpdate.rowCount && placeholderUpdate.rowCount > 0) {
        return 1;
      }

      const current = await singleOrNull(
        execute.query<{
          last_processed_checkpoint: string;
          processor_instance_id: string | null;
        }>(
          SQL`
            SELECT last_processed_checkpoint, processor_instance_id
            FROM ${table}
            WHERE processor_id = ${processorId}
              AND partition = ${partition}
              AND version = ${version}
            LIMIT 1`,
        ),
      );

      if (
        current !== null &&
        instanceId !== unknownTag &&
        current.processor_instance_id !== instanceId
      ) {
        return 4;
      }

      const currentPosition = current?.last_processed_checkpoint ?? null;

      if (currentPosition === position) {
        return 0;
      }

      return 2;
    }
  }
}

export type StoreProcessorCheckpointResult =
  | {
      success: true;
      newCheckpoint: ProcessorCheckpoint | null;
    }
  | { success: false; reason: 'IGNORED' | 'MISMATCH' | 'TAKEN_OVER' };

export async function storeProcessorCheckpoint(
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
): Promise<StoreProcessorCheckpointResult> {
  const result = await storeSubscriptionCheckpointSQLite(
    execute,
    options.processorId,
    options.version ?? 1,
    options.newCheckpoint,
    options.lastProcessedCheckpoint,
    options.partition ?? defaultTag,
    options.databaseSchemaName,
    options.processorInstanceId,
    options.clock,
  );

  return result === 1
    ? { success: true, newCheckpoint: options.newCheckpoint }
    : {
        success: false,
        reason:
          result === 0 ? 'IGNORED' : result === 4 ? 'TAKEN_OVER' : 'MISMATCH',
      };
}
