import type { AnyMessage, Clock, Message } from '@event-driven-io/emmett';
import {
  bigInt,
  getCheckpoint,
  unknownTag,
  type Checkpointer,
  type ProcessorCheckpoint,
  type ReadEventMetadataWithGlobalPosition,
} from '@event-driven-io/emmett';
import type { AnySQLiteEventStoreDriver } from '../eventStoreDriver';
import { readProcessorCheckpoint, storeProcessorCheckpoint } from '../schema';
import type { SQLiteProcessorHandlerContext } from './sqliteProcessor';

const placeholderCheckpoint = bigInt.toNormalizedString(
  0n,
) as ProcessorCheckpoint;

export type SQLiteCheckpointer<
  MessageType extends AnyMessage = AnyMessage,
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
> = Checkpointer<
  MessageType,
  ReadEventMetadataWithGlobalPosition,
  SQLiteProcessorHandlerContext<Driver>
>;

/**
 * Creates a SQLite checkpointer that reads, stores, and resets processor
 * checkpoints in `emt_processors`.
 *
 * @param config Optional clock used for `created_at` and `last_updated` timestamps.
 * @returns A {@link SQLiteCheckpointer} implementing `read`, `store`, and `reset`.
 */
export const sqliteCheckpointer = <
  MessageType extends Message = Message,
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
>(config?: {
  clock?: Clock;
}): SQLiteCheckpointer<MessageType, Driver> => {
  const read: SQLiteCheckpointer<MessageType, Driver>['read'] = async (
    options,
    context,
  ) => {
    const result = await readProcessorCheckpoint(context.execute, {
      ...options,
      databaseSchemaName: context.migrationOptions?.databaseSchemaName,
    });
    const lastCheckpoint = result?.lastProcessedCheckpoint;

    return {
      lastCheckpoint:
        lastCheckpoint === placeholderCheckpoint ? null : lastCheckpoint,
    };
  };

  return {
    read,
    store: async (options, context) => {
      const newCheckpoint = getCheckpoint(options.message);

      const result = await storeProcessorCheckpoint(context.execute, {
        lastProcessedCheckpoint: options.lastCheckpoint,
        newCheckpoint,
        processorId: options.processorId,
        partition: options.partition,
        version: options.version,
        processorInstanceId: options.processorInstanceId ?? unknownTag,
        databaseSchemaName: context.migrationOptions?.databaseSchemaName,
        clock: config?.clock,
      });

      return result.success
        ? { success: true, newCheckpoint: result.newCheckpoint }
        : result;
    },
    reset: async (options, context) => {
      const nextCheckpoint =
        options.toPosition === undefined || options.toPosition === 'BEGINNING'
          ? null
          : options.toPosition;
      const expectedCheckpoint =
        options.expectedCheckpoint !== undefined
          ? options.expectedCheckpoint
          : (await read(options, context)).lastCheckpoint;

      const result = await storeProcessorCheckpoint(context.execute, {
        lastProcessedCheckpoint: expectedCheckpoint,
        newCheckpoint: nextCheckpoint ?? placeholderCheckpoint,
        processorId: options.processorId,
        partition: options.partition,
        version: options.version,
        processorInstanceId: unknownTag,
        databaseSchemaName: context.migrationOptions?.databaseSchemaName,
        clock: config?.clock,
      });

      return result.success
        ? { success: true, newCheckpoint: nextCheckpoint }
        : { success: false, reason: 'MISMATCH' };
    },
  };
};
