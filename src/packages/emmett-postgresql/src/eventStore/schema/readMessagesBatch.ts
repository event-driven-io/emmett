import { mapRows, SQL, type SQLExecutor } from '@event-driven-io/dumbo';
import {
  bigIntProcessorCheckpoint,
  type CombinedMessageMetadata,
  type Message,
  type MessageDataOf,
  type MessageMetaDataOf,
  type MessageTypeOf,
  type ProcessorCheckpoint,
  type RecordedMessage,
  type RecordedMessageMetadata,
  type RecordedMessageMetadataWithGlobalPosition,
  resolveSchemaVersion,
  toTimestamp,
  withoutSchemaVersion,
} from '@event-driven-io/emmett';
import { defaultTag, messagesTable, tableReference } from './typing';

type ReadMessagesBatchSqlResult<MessageType extends Message> = {
  stream_position: string;
  stream_id: string;
  message_data: MessageDataOf<MessageType>;
  message_metadata: MessageMetaDataOf<MessageType>;
  message_schema_version: string;
  message_kind: string;
  message_type: MessageTypeOf<MessageType>;
  message_id: string;
  global_position: string;
  transaction_id: string;
  created: string;
};

export const PostgreSQLEventStoreCheckpoint = {
  default: {
    transactionId: 0n,
    globalPosition: 0n,
  },
  parse: (
    checkPoint: ProcessorCheckpoint | undefined | null,
  ): PostgreSQLEventStoreCheckpoint => {
    if (checkPoint === undefined || checkPoint === null)
      return PostgreSQLEventStoreCheckpoint.default;

    const [transactionId, globalPosition] = checkPoint.split(':');
    return {
      transactionId: BigInt(transactionId!),
      globalPosition: BigInt(globalPosition!),
    };
  },
  toProcessorCheckpoint: (
    checkPoint: PostgreSQLEventStoreCheckpoint,
  ): ProcessorCheckpoint =>
    `${checkPoint.transactionId.toString().padStart(20, '0')}:${bigIntProcessorCheckpoint(checkPoint.globalPosition)}` as ProcessorCheckpoint,
};

export type PostgreSQLEventStoreCheckpoint = {
  transactionId: bigint;
  globalPosition: bigint;
};

export type ReadMessagesBatchOptions =
  | {
      after: PostgreSQLEventStoreCheckpoint;
      batchSize: number;
    }
  | {
      from: PostgreSQLEventStoreCheckpoint;
      batchSize: number;
    }
  | { to: PostgreSQLEventStoreCheckpoint; batchSize: number }
  | {
      from: PostgreSQLEventStoreCheckpoint;
      to: PostgreSQLEventStoreCheckpoint;
    };

export type ReadMessagesBatchResult<
  MessageType extends Message,
  MessageMetadataType extends RecordedMessageMetadata = RecordedMessageMetadata,
> = {
  currentCheckpoint: PostgreSQLEventStoreCheckpoint;
  messages: RecordedMessage<MessageType, MessageMetadataType>[];
  areMessagesLeft: boolean;
};

export const readMessagesBatchSQL = (
  options: ReadMessagesBatchOptions & {
    partition?: string;
    databaseSchemaName?: string;
  },
): SQL => {
  const from = 'from' in options ? options.from : undefined;
  const after = 'after' in options ? options.after : undefined;

  const fromCondition: SQL =
    from !== undefined
      ? SQL`AND (transaction_id, global_position) >= (${from.transactionId}, ${from.globalPosition})`
      : after !== undefined
        ? SQL`AND (transaction_id, global_position) > (${after.transactionId}, ${after.globalPosition})`
        : SQL.EMPTY;

  const toCondition: SQL =
    'to' in options
      ? SQL`AND (transaction_id, global_position) <= (${options.to.transactionId}, ${options.to.globalPosition})`
      : SQL.EMPTY;

  const limitCondition: SQL =
    'batchSize' in options ? SQL`LIMIT ${options.batchSize}` : SQL.EMPTY;

  return SQL`
    SELECT stream_id, stream_position, global_position, message_data, message_metadata, message_schema_version::text AS message_schema_version, message_kind, message_type, message_id, transaction_id, created
    FROM ${tableReference(options.databaseSchemaName, messagesTable.name)}
    WHERE partition = ${options?.partition ?? defaultTag}
      AND is_archived = FALSE
      AND transaction_id < pg_snapshot_xmin(pg_current_snapshot())
      ${fromCondition} ${toCondition}
    ORDER BY transaction_id, global_position
    ${limitCondition}`;
};

export const readMessagesBatch = async <
  MessageType extends Message,
  RecordedMessageMetadataType extends
    RecordedMessageMetadataWithGlobalPosition =
    RecordedMessageMetadataWithGlobalPosition,
>(
  execute: SQLExecutor,
  options: ReadMessagesBatchOptions & {
    partition?: string;
    databaseSchemaName?: string;
  },
): Promise<
  ReadMessagesBatchResult<MessageType, RecordedMessageMetadataType>
> => {
  const batchSize =
    'batchSize' in options
      ? options.batchSize
      : options.to.globalPosition - options.from.globalPosition;

  const query = readMessagesBatchSQL(options);

  const messages: RecordedMessage<MessageType, RecordedMessageMetadataType>[] =
    await mapRows(
      execute.query<ReadMessagesBatchSqlResult<MessageType>>(query),
      (row) => {
        const rawEvent = {
          type: row.message_type,
          data: row.message_data,
          metadata: row.message_metadata,
        } as unknown as MessageType;

        const globalPosition =
          PostgreSQLEventStoreCheckpoint.toProcessorCheckpoint({
            transactionId: BigInt(row.transaction_id),
            globalPosition: BigInt(row.global_position),
          });

        const metadata: RecordedMessageMetadataWithGlobalPosition = {
          ...withoutSchemaVersion(row.message_metadata ?? {}),
          messageId: row.message_id,
          streamName: row.stream_id,
          streamPosition: BigInt(row.stream_position),
          globalPosition,
          checkpoint: globalPosition,
          timestamp:
            toTimestamp(
              (row.message_metadata as { timestamp?: unknown } | undefined)
                ?.timestamp,
            ) ?? new Date(row.created),
        };

        return {
          ...rawEvent,
          kind: row.message_kind === 'C' ? 'Command' : 'Event',
          schemaVersion: resolveSchemaVersion(
            row.message_schema_version,
            row.message_metadata,
          ),
          metadata: metadata as CombinedMessageMetadata<
            MessageType,
            RecordedMessageMetadataType
          >,
        };
      },
    );

  return messages.length > 0
    ? {
        currentCheckpoint: PostgreSQLEventStoreCheckpoint.parse(
          messages[messages.length - 1]!.metadata.checkpoint,
        ),
        messages: messages,
        areMessagesLeft: messages.length === batchSize,
      }
    : {
        currentCheckpoint:
          'from' in options
            ? options.from
            : 'after' in options
              ? options.after
              : PostgreSQLEventStoreCheckpoint.default,
        messages: [],
        areMessagesLeft: false,
      };
};
