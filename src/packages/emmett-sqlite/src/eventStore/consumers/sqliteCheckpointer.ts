import type { AnyMessage, Clock, Message } from '@event-driven-io/emmett';
import {
  bigInt,
  getCheckpoint,
  unknownTag,
  withCheckpointResetSpan,
  type Checkpointer,
  type ReadEventMetadataWithGlobalPosition,
} from '@event-driven-io/emmett';
import type { AnySQLiteEventStoreDriver } from '../eventStoreDriver';
import {
  readProcessorCheckpoint,
  resetProcessorCheckpoint,
  storeProcessorCheckpoint,
} from '../schema';
import type { SQLiteProcessorHandlerContext } from './sqliteProcessor';

const placeholderCheckpoint = bigInt.toNormalizedString(0n);

export type SQLiteCheckpointer<
  MessageType extends AnyMessage = AnyMessage,
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
> = Checkpointer<
  MessageType,
  ReadEventMetadataWithGlobalPosition,
  SQLiteProcessorHandlerContext<Driver>
>;

export const sqliteCheckpointer = <
  MessageType extends Message = Message,
  Driver extends AnySQLiteEventStoreDriver = AnySQLiteEventStoreDriver,
>(config?: {
  useProcessorInstanceId?: boolean;
  clock?: Clock;
}): SQLiteCheckpointer<MessageType, Driver> => ({
  read: async (options, context) => {
    const result = await readProcessorCheckpoint(context.execute, {
      ...options,
      databaseSchemaName: context.migrationOptions?.databaseSchemaName,
    });
    const lastCheckpoint = result?.lastProcessedCheckpoint;

    return {
      lastCheckpoint:
        lastCheckpoint === placeholderCheckpoint ? null : lastCheckpoint,
    };
  },
  store: async (options, context) => {
    const newCheckpoint = getCheckpoint(options.message);
    const processorInstanceId =
      config?.useProcessorInstanceId === false
        ? unknownTag
        : (options.processorInstanceId ?? unknownTag);

    const result = await storeProcessorCheckpoint(context.execute, {
      lastProcessedCheckpoint: options.lastCheckpoint,
      newCheckpoint,
      processorId: options.processorId,
      partition: options.partition,
      version: options.version,
      processorInstanceId,
      databaseSchemaName: context.migrationOptions?.databaseSchemaName,
      clock: config?.clock,
    });

    return result.success
      ? { success: true, newCheckpoint: result.newCheckpoint }
      : result;
  },
  reset: (options, context) =>
    withCheckpointResetSpan(options, context, () =>
      resetProcessorCheckpoint(context.execute, {
        ...options,
        databaseSchemaName: context.migrationOptions?.databaseSchemaName,
        clock: config?.clock,
      }),
    ),
});
