import {
  type Message,
  type ProcessorCheckpoint,
  type ReadProcessorCheckpointResult,
  getCheckpoint,
  withCheckpointResetSpan,
} from '@event-driven-io/emmett';
import type { MongoClient } from 'mongodb';
import { storageDatabaseName } from '../storage';
import { compareTwoCheckpoints } from './messageSource';
import type { MongoDBCheckpointer } from './mongoDBProcessor';
import { DefaultProcessorCheckpointCollectionName, defaultTag } from './types';

export const mongoDBCheckpointer = <
  MessageType extends Message = Message,
>(): MongoDBCheckpointer<MessageType> => ({
  read: async (options, context) => {
    const result = await readProcessorCheckpoint(context.session.client, {
      ...options,
      databaseName: storageDatabaseName(context.storage),
    });

    return { lastCheckpoint: result?.lastCheckpoint };
  },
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
  reset: (options, context) =>
    withCheckpointResetSpan(options, context, () =>
      resetProcessorCheckpoint(context.session.client, {
        ...options,
        databaseName: storageDatabaseName(context.storage),
      }),
    ),
});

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
  }: {
    processorId: string;
    version: number;
    newCheckpoint: Position | null;
    lastStoredCheckpoint: Position | null;
    partition?: string;
    collectionName?: string;
    dbName?: string;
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

  // MISMATCH: we have a checkpoint but lastProcessedCheckpoint doesn’t match
  if (
    current &&
    compareTwoCheckpoints(
      current.lastProcessedCheckpoint,
      lastStoredCheckpoint,
    ) !== 0
  ) {
    return { success: false, reason: 'MISMATCH' };
  }

  // IGNORED: same or earlier position
  if (current?.lastProcessedCheckpoint && newCheckpoint) {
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
    { upsert: true },
  );

  if (updateResult.matchedCount > 0 || updateResult.upsertedCount > 0) {
    return { success: true, newCheckpoint: newCheckpoint! };
  }

  return { success: false, reason: 'MISMATCH' };
};

export const resetProcessorCheckpoint = async (
  client: MongoClient,
  {
    processorId,
    partition,
    version,
    toPosition,
    collectionName,
    databaseName,
  }: {
    processorId: string;
    partition?: string;
    version?: number;
    toPosition?: ProcessorCheckpoint | 'BEGINNING';
    collectionName?: string;
    databaseName?: string;
  },
): Promise<ReadProcessorCheckpointResult> => {
  const checkpoints = client
    .db(databaseName)
    .collection<ReadProcessorCheckpointMongoDBResult>(
      collectionName || DefaultProcessorCheckpointCollectionName,
    );

  const filter = {
    processorId,
    partitionId: partition || defaultTag,
  };

  const nextCheckpoint =
    toPosition === undefined || toPosition === 'BEGINNING' ? null : toPosition;

  if (nextCheckpoint === null) {
    await checkpoints.updateOne(filter, {
      $set: { lastProcessedCheckpoint: null },
    });

    return { lastCheckpoint: null };
  }

  await checkpoints.updateOne(
    filter,
    {
      $set: {
        lastProcessedCheckpoint: nextCheckpoint,
        version: version ?? 0,
      },
    },
    { upsert: true },
  );

  return { lastCheckpoint: nextCheckpoint };
};
