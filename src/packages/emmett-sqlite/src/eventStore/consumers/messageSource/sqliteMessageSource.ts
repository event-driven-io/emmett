import type { SQLitePool } from '@event-driven-io/dumbo/sqlite';
import {
  bigIntProcessorCheckpoint,
  JSONSerializer,
  parseBigIntProcessorCheckpoint,
  pollingMessageSource,
  type PollingBackoffOptions,
  type AnyMessage,
  type JSONSerializationOptions,
  type Message,
  type MessageSource,
  type ReadEventMetadataWithGlobalPosition,
  type Scheduler,
} from '@event-driven-io/emmett';
import {
  countMessagesBetween,
  defaultTag,
  qualifiedMessagesTableName,
  readLastMessageGlobalPosition,
  readMessagesBatch,
} from '../../schema';

const readOnly = { readonly: true };

export const DefaultSQLiteEventStoreProcessorBatchSize = 100;
export const DefaultSQLiteEventStoreProcessorPullingFrequencyInMs = 50;

export type SQLiteMessageSourceOptions = {
  pool: SQLitePool;
  batchSize?: number;
  pullingFrequencyInMs?: number;
  backoff?: PollingBackoffOptions;
  scheduler?: Scheduler;
  databaseSchemaName?: string;
} & JSONSerializationOptions;

export const sqliteMessageSource = <MessageType extends Message = AnyMessage>({
  pool,
  batchSize,
  pullingFrequencyInMs,
  backoff,
  scheduler,
  serialization,
  databaseSchemaName,
}: SQLiteMessageSourceOptions): MessageSource<
  MessageType,
  ReadEventMetadataWithGlobalPosition
> => {
  const serializer = JSONSerializer.from({ serialization });

  const readLastMessageCheckpoint = () =>
    pool.withConnection(async (connection) => {
      const { currentGlobalPosition } = await readLastMessageGlobalPosition(
        connection.execute,
        { databaseSchemaName },
      );
      return currentGlobalPosition !== null
        ? bigIntProcessorCheckpoint(currentGlobalPosition)
        : null;
    }, readOnly);

  const source = pollingMessageSource<
    MessageType,
    ReadEventMetadataWithGlobalPosition
  >({
    readBatch: async ({ after, batchSize: requestedBatchSize }) => {
      const { messages, currentGlobalPosition, areMessagesLeft } =
        await readMessagesBatch<MessageType>(pool.execute, {
          after: after !== null ? parseBigIntProcessorCheckpoint(after) : 0n,
          batchSize: requestedBatchSize,
          serializer,
          databaseSchemaName,
        });

      return {
        messages,
        currentCheckpoint: bigIntProcessorCheckpoint(currentGlobalPosition),
        areMessagesLeft,
      };
    },
    readLastMessageCheckpoint,
    batchSize: batchSize ?? DefaultSQLiteEventStoreProcessorBatchSize,
    pullingFrequencyInMs:
      pullingFrequencyInMs ??
      DefaultSQLiteEventStoreProcessorPullingFrequencyInMs,
    backoff,
    scheduler,
  });

  return {
    ...source,
    name: qualifiedMessagesTableName(databaseSchemaName),
    partition: defaultTag,
    countMessagesBetween: (after, upTo) =>
      pool.withConnection(
        (connection) =>
          countMessagesBetween(connection.execute, {
            after:
              after !== null ? parseBigIntProcessorCheckpoint(after) : null,
            upTo: parseBigIntProcessorCheckpoint(upTo),
            databaseSchemaName,
          }),
        readOnly,
      ),
  };
};
