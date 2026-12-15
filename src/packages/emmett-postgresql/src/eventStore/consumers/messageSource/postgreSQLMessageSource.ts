import type { Dumbo } from '@event-driven-io/dumbo';
import {
  pollingMessageSource,
  type PollingBackoffOptions,
  type Scheduler,
  type AnyMessage,
  type Message,
  type MessageSource,
  type ProcessorCheckpoint,
  type RecordedMessageMetadataWithGlobalPosition,
} from '@event-driven-io/emmett';
import {
  countMessagesBetween,
  PostgreSQLEventStoreCheckpoint,
  readLastCommittedMessageCheckpoint,
  readMessagesBatch,
} from '../../schema';
import { defaultTag, qualifiedMessagesTableName } from '../../schema/typing';

export const DefaultPostgreSQLEventStoreProcessorBatchSize = 100;
export const DefaultPostgreSQLEventStoreProcessorPullingFrequencyInMs = 50;

export type PostgreSQLMessageSourceOptions = {
  pool: Dumbo;
  batchSize?: number;
  pullingFrequencyInMs?: number;
  backoff?: PollingBackoffOptions;
  scheduler?: Scheduler;
  partition?: string;
  databaseSchemaName?: string;
};

export const postgreSQLMessageSource = <
  MessageType extends Message = AnyMessage,
>({
  pool,
  batchSize,
  pullingFrequencyInMs,
  backoff,
  scheduler,
  partition,
  databaseSchemaName,
}: PostgreSQLMessageSourceOptions): MessageSource<
  MessageType,
  RecordedMessageMetadataWithGlobalPosition
> => {
  const toCheckpoint = (
    checkpoint: PostgreSQLEventStoreCheckpoint | null,
  ): ProcessorCheckpoint | null =>
    checkpoint !== null
      ? PostgreSQLEventStoreCheckpoint.toProcessorCheckpoint(checkpoint)
      : null;

  const source = pollingMessageSource<
    MessageType,
    RecordedMessageMetadataWithGlobalPosition
  >({
    readBatch: async ({ after, batchSize: requestedBatchSize }) => {
      const { messages, currentCheckpoint, areMessagesLeft } =
        await readMessagesBatch<MessageType>(pool.execute, {
          after: PostgreSQLEventStoreCheckpoint.parse(after),
          batchSize: requestedBatchSize,
          partition,
          databaseSchemaName,
        });

      return {
        messages,
        currentCheckpoint: toCheckpoint(currentCheckpoint),
        areMessagesLeft,
      };
    },
    readLastMessageCheckpoint: () =>
      pool.withConnection(async (connection) => {
        const { currentCheckpoint } = await readLastCommittedMessageCheckpoint(
          connection.execute,
          { partition, databaseSchemaName },
        );
        return toCheckpoint(currentCheckpoint);
      }),
    batchSize: batchSize ?? DefaultPostgreSQLEventStoreProcessorBatchSize,
    pullingFrequencyInMs:
      pullingFrequencyInMs ??
      DefaultPostgreSQLEventStoreProcessorPullingFrequencyInMs,
    backoff,
    scheduler,
  });

  return {
    ...source,
    name: qualifiedMessagesTableName(databaseSchemaName),
    partition: partition ?? defaultTag,
    countMessagesBetween: (after, upTo) =>
      pool.withConnection((connection) =>
        countMessagesBetween(connection.execute, {
          after:
            after !== null ? PostgreSQLEventStoreCheckpoint.parse(after) : null,
          upTo: PostgreSQLEventStoreCheckpoint.parse(upTo),
          partition,
          databaseSchemaName,
        }),
      ),
  };
};
