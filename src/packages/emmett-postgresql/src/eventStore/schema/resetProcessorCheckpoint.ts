import { SQL, type SQLExecutor } from '@event-driven-io/dumbo';
import {
  bigInt,
  type ProcessorCheckpoint,
  type ReadProcessorCheckpointResult,
} from '@event-driven-io/emmett';
import { PostgreSQLEventStoreCheckpoint } from './readMessagesBatch';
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
  },
): Promise<ReadProcessorCheckpointResult> => {
  const partition = options.partition ?? defaultTag;
  const version = options.version ?? 1;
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
          last_processed_transaction_id = '0'::xid8,
          last_updated = clock_timestamp()
        WHERE processor_id = ${options.processorId}
          AND partition = ${partition}
          AND version = ${version}
      `,
    );

    return { lastCheckpoint: null };
  }

  const transactionId = PostgreSQLEventStoreCheckpoint.parse(
    options.toPosition,
  ).transactionId.toString();

  await execute.command(
    SQL`
      INSERT INTO ${table} (
        processor_id,
        partition,
        version,
        last_processed_checkpoint,
        last_processed_transaction_id,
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
        ${transactionId}::xid8,
        'stopped',
        ${unknownTag},
        clock_timestamp(),
        clock_timestamp()
      )
      ON CONFLICT (processor_id, partition, version) DO UPDATE
      SET
        last_processed_checkpoint = EXCLUDED.last_processed_checkpoint,
        last_processed_transaction_id = EXCLUDED.last_processed_transaction_id,
        last_updated = clock_timestamp()
    `,
  );

  return { lastCheckpoint: options.toPosition };
};
