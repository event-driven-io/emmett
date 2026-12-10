import { SQL, type SQLExecutor } from '@event-driven-io/dumbo';
import type { JSONSerializer } from '@event-driven-io/emmett';
import {
  bigIntProcessorCheckpoint,
  resolveSchemaVersion,
  toTimestamp,
  upcastRecordedMessage,
  withoutSchemaVersion,
  type CombinedReadEventMetadata,
  type Event,
  type ReadEvent,
  type ReadEventMetadataWithGlobalPosition,
  type ReadStreamOptions,
  type ReadStreamResult,
} from '@event-driven-io/emmett';
import { SQLiteEventStoreDefaultStreamVersion } from '../SQLiteEventStore';
import {
  defaultTag,
  messagesTable,
  streamsTable,
  tableReference,
} from './typing';
import { fromCreatedColumn } from './messageRows';

type ReadStreamSqlResult = {
  stream_position: string;
  message_data: string;
  message_metadata: string;
  message_schema_version: number;
  message_kind: string;
  message_type: string;
  message_id: string;
  global_position: string;
  created: string;
};

export const readStream = async <
  EventType extends Event,
  EventPayloadType extends Event = EventType,
>(
  execute: SQLExecutor,
  streamId: string,
  options: ReadStreamOptions<EventType, EventPayloadType> & {
    partition?: string;
    databaseSchemaName?: string;
    serializer: JSONSerializer;
  },
): Promise<
  ReadStreamResult<EventType, ReadEventMetadataWithGlobalPosition>
> => {
  const { serializer } = options;
  const fromCondition: SQL = options.from
    ? SQL`AND stream_position >= ${options.from}`
    : SQL.EMPTY;

  const to = Number(
    options?.to ??
      (options?.maxCount ? (options.from ?? 0n) + options.maxCount : NaN),
  );

  const toCondition: SQL = !isNaN(to)
    ? SQL`AND stream_position <= ${to}`
    : SQL.EMPTY;

  const { rows: results } = await execute.query<ReadStreamSqlResult>(
    SQL`SELECT stream_id, stream_position, global_position, message_data, message_metadata, message_schema_version, message_kind, message_type, message_id, created
        FROM ${tableReference(options?.databaseSchemaName, messagesTable.name)}
        WHERE stream_id = ${streamId} AND partition = ${options?.partition ?? defaultTag} AND is_archived = FALSE ${fromCondition} ${toCondition}
        ORDER BY stream_position ASC`,
  );

  const messages: ReadEvent<EventType, ReadEventMetadataWithGlobalPosition>[] =
    results.map((row) => {
      const rawEvent = {
        type: row.message_type,
        data: serializer.deserialize(row.message_data),
        metadata: serializer.deserialize(row.message_metadata),
      } as unknown as EventPayloadType;

      const metadata: ReadEventMetadataWithGlobalPosition = {
        ...withoutSchemaVersion(
          'metadata' in rawEvent ? (rawEvent.metadata ?? {}) : {},
        ),
        messageId: row.message_id,
        streamName: streamId,
        streamPosition: BigInt(row.stream_position),
        globalPosition: bigIntProcessorCheckpoint(BigInt(row.global_position)),
        checkpoint: bigIntProcessorCheckpoint(BigInt(row.global_position)),
        timestamp:
          toTimestamp(
            (rawEvent as { metadata?: { timestamp?: unknown } }).metadata
              ?.timestamp,
          ) ?? fromCreatedColumn(row.created),
      };

      const event = {
        ...rawEvent,
        kind: row.message_kind === 'C' ? 'Command' : 'Event',
        schemaVersion: resolveSchemaVersion(row.message_schema_version),
        metadata: metadata as CombinedReadEventMetadata<
          EventPayloadType,
          ReadEventMetadataWithGlobalPosition
        >,
      };

      return upcastRecordedMessage(event, options?.schema?.versioning);
    });

  const readsPart =
    options.from !== undefined ||
    options.to !== undefined ||
    options.maxCount !== undefined;

  const currentStreamVersion = readsPart
    ? await readStreamVersion(execute, streamId, options)
    : messages.length > 0
      ? messages[messages.length - 1]!.metadata.streamPosition
      : null;

  return currentStreamVersion !== null
    ? { currentStreamVersion, events: messages, streamExists: true }
    : {
        currentStreamVersion: SQLiteEventStoreDefaultStreamVersion,
        events: [],
        streamExists: false,
      };
};

const readStreamVersion = async (
  execute: SQLExecutor,
  streamId: string,
  options: { partition?: string; databaseSchemaName?: string },
): Promise<bigint | null> => {
  const { rows } = await execute.query<{ stream_position: string | number }>(
    SQL`SELECT stream_position
        FROM ${tableReference(options.databaseSchemaName, streamsTable.name)}
        WHERE stream_id = ${streamId} AND partition = ${options.partition ?? defaultTag} AND is_archived = FALSE`,
  );

  return rows[0] ? BigInt(rows[0].stream_position) : null;
};
