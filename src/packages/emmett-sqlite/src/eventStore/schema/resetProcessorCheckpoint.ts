import { SQL, type SQLExecutor } from '@event-driven-io/dumbo';
import {
  bigInt,
  systemClock,
  type Clock,
  type ProcessorCheckpoint,
  type ReadProcessorCheckpointResult,
} from '@event-driven-io/emmett';
import {
  defaultTag,
  processorsTable,
  tableReference,
  unknownTag,
} from './typing';

const placeholderCheckpoint = bigInt.toNormalizedString(0n);

export const resetProcessorCheckpoint = async (
  execute: SQLExecutor,
  options: {
    processorId: string;
    partition?: string;
    version?: number;
    toPosition?: ProcessorCheckpoint | 'BEGINNING';
    databaseSchemaName?: string;
    clock?: Clock;
  },
): Promise<ReadProcessorCheckpointResult> => {
  const partition = options.partition ?? defaultTag;
  const version = options.version ?? 1;
  const nowMs = (options.clock ?? systemClock).now();
  const table = tableReference(
    options.databaseSchemaName,
    processorsTable.name,
  );

  if (options.toPosition === undefined || options.toPosition === 'BEGINNING') {
    await execute.command(
      SQL`
        UPDATE ${table}
        SET
          last_processed_checkpoint = ${placeholderCheckpoint},
          last_updated = ${nowMs}
        WHERE processor_id = ${options.processorId}
          AND partition = ${partition}
          AND version = ${version}
      `,
    );

    return { lastCheckpoint: null };
  }

  await execute.command(
    SQL`
      INSERT INTO ${table} (
        processor_id,
        partition,
        version,
        last_processed_checkpoint,
        status,
        processor_instance_id,
        created_at,
        last_updated
      )
      VALUES (
        ${options.processorId},
        ${partition},
        ${version},
        ${options.toPosition},
        'stopped',
        ${unknownTag},
        ${nowMs},
        ${nowMs}
      )
      ON CONFLICT (processor_id, partition, version) DO UPDATE
      SET
        last_processed_checkpoint = excluded.last_processed_checkpoint,
        last_updated = excluded.last_updated
    `,
  );

  return { lastCheckpoint: options.toPosition };
};
