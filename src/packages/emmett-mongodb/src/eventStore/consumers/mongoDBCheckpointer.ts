import {
  type Message,
  type ReadProcessorCheckpointResult,
  getCheckpoint,
} from '@event-driven-io/emmett';
import type { MongoClient } from 'mongodb';
import { storageDatabaseName } from '../storage';
import { compareTwoCheckpoints } from './messageSource';
import type { MongoDBCheckpointer } from './mongoDBProcessor';
import { DefaultProcessorCheckpointCollectionName, defaultTag } from './types';

export const mongoDBCheckpointer = <
  MessageType extends Message = Message,
>(): MongoDBCheckpointer<MessageType> => {
  const read: MongoDBCheckpointer<MessageType>['read'] = async (
    options,
    context,
  ) => {
    const result = await readProcessorCheckpoint(context.session.client, {
      ...options,
      databaseName: storageDatabaseName(context.storage),
    });

    return { lastCheckpoint: result?.lastCheckpoint };
  };

  return {
    read,
    store: async (options, context) => {
      const newCheckpoint = getCheckpoint(options.message);

      const result = await storeProcessorCheckpoint(context.session.client, {
        lastStoredCheckpoint: options.lastCheckpoint,
        newCheckpoint,
        processorId: options.processorId,
        partition: options.partition,
        version: options.version || 0,
        dbName: storageDatabaseName(context.storage),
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

      if (expectedCheckpoint === null && nextCheckpoint === null) {
        if (options.expectedCheckpoint === null) {
          const current = await read(options, context);
          if (current.lastCheckpoint !== null) {
            return { success: false, reason: 'MISMATCH' };
          }
        }
        return { success: true, newCheckpoint: null };
      }

      const result = await storeProcessorCheckpoint(context.session.client, {
        lastStoredCheckpoint: expectedCheckpoint,
        newCheckpoint: nextCheckpoint,
        processorId: options.processorId,
        partition: options.partition,
        version: options.version ?? 0,
        dbName: storageDatabaseName(context.storage),
        allowRewind: true,
      });

      return result.success
        ? { success: true, newCheckpoint: result.newCheckpoint }
        : { success: false, reason: 'MISMATCH' };
    },
  };
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ReadProcessorCheckpointMongoDBResult<Position = any> = {
  lastProcessedCheckpoint: Position;
  processorId: string;
  partitionId: string;
  version: number;
};

export const readProcessorCheckpoint = async (
  client: MongoClient,
  options: {
    processorId: string;
    partition?: string;
    collectionName?: string;
    databaseName?: string;
  },
): Promise<ReadProcessorCheckpointResult> => {
  const result = await client
    .db(options.databaseName)
    .collection<ReadProcessorCheckpointMongoDBResult>(
      options.collectionName || DefaultProcessorCheckpointCollectionName,
    )
    .findOne({
      processorId: options.processorId,
      partitionId: options.partition || defaultTag,
    });

  return {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    lastCheckpoint: result !== null ? result.lastProcessedCheckpoint : null,
  };
};

type StoreLastProcessedProcessorPositionResult<Position = unknown> =
  | {
      success: true;
      newCheckpoint: Position;
    }
  | { success: false; reason: 'IGNORED' | 'MISMATCH' };

export const storeProcessorCheckpoint = async <Position>(
  client: MongoClient,
  {
    processorId,
    version,
    newCheckpoint,
    lastStoredCheckpoint,
    partition,
    collectionName,
    dbName,
    allowRewind = false,
  }: {
    processorId: string;
    version: number;
    newCheckpoint: Position | null;
    lastStoredCheckpoint: Position | null;
    partition?: string;
    collectionName?: string;
    dbName?: string;
    allowRewind?: boolean;
  },
): Promise<
  StoreLastProcessedProcessorPositionResult<
    null extends Position ? Position | null : Position
  >
> => {
  const checkpoints = client
    .db(dbName)
    .collection<ReadProcessorCheckpointMongoDBResult>(
      collectionName || DefaultProcessorCheckpointCollectionName,
    );

  const filter = {
    processorId: processorId,
    partitionId: partition || defaultTag,
  };

  const current = await checkpoints.findOne(filter);

  if (current === null && lastStoredCheckpoint !== null) {
    return { success: false, reason: 'MISMATCH' };
  }

  if (
    current &&
    compareTwoCheckpoints(
      current.lastProcessedCheckpoint,
      lastStoredCheckpoint,
    ) !== 0
  ) {
    return { success: false, reason: 'MISMATCH' };
  }

  if (!allowRewind && current?.lastProcessedCheckpoint && newCheckpoint) {
    if (
      compareTwoCheckpoints(current.lastProcessedCheckpoint, newCheckpoint) !==
      -1
    ) {
      return { success: false, reason: 'IGNORED' };
    }
  }

  const updateResult = await checkpoints.updateOne(
    { ...filter, lastProcessedCheckpoint: lastStoredCheckpoint },
    { $set: { lastProcessedCheckpoint: newCheckpoint, version } },
    { upsert: current === null },
  );

  if (updateResult.matchedCount > 0 || updateResult.upsertedCount > 0) {
    return { success: true, newCheckpoint: newCheckpoint! };
  }

  return { success: false, reason: 'MISMATCH' };
};
