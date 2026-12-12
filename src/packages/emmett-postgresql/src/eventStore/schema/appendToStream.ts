import {
  DumboError,
  single,
  SQL,
  UniqueConstraintError,
  type SQLExecutor,
} from '@event-driven-io/dumbo';
import type { PgConnection, PgTransaction } from '@event-driven-io/dumbo/pg';
import {
  NO_CONCURRENCY_CHECK,
  STREAM_DOES_NOT_EXIST,
  STREAM_EXISTS,
  type AppendToStreamOptions,
  type DefaultRecord,
  type ExpectedStreamVersion,
  type Message,
  type ObservabilityContext,
  type RecordedMessage,
  schemaVersionToAppend,
  toTimestamp,
  withoutSchemaVersion,
} from '@event-driven-io/emmett';
import { v4 as uuid } from 'uuid';
import { createFunctionIfDoesNotExistSQL } from './createFunctionIfDoesNotExist';
import { postgreSQLFunctionName } from './postgreSQLFunctionName';
import { PostgreSQLEventStoreCheckpoint } from './readMessagesBatch';
import {
  defaultTag,
  messagesTable,
  streamsTable,
  tableReference,
} from './typing';

const appendToStreamFunctionName = 'emt_append_to_stream';
const appendToStreamWithNumericSchemaVersionFunctionName =
  'emt_append_to_stream_v_0_43_0';

const rejectNonNumericSchemaVersionsSQL = SQL`
      IF EXISTS (
          SELECT 1
          FROM unnest(v_message_schema_versions) AS message(schema_version)
          WHERE schema_version !~ '^0*[1-9][0-9]*$'
      ) THEN
          RAISE EXCEPTION 'Message schema versions must be whole numbers of 1 or more, got: %', v_message_schema_versions;
      END IF;
`;

const appendToStreamFunctionSQLFor = (
  databaseSchemaName: string | undefined,
  functionName: string,
  schemaVersionsType: 'text' | 'int',
  messageTimestamps: boolean,
) => SQL`CREATE OR REPLACE FUNCTION ${postgreSQLFunctionName(databaseSchemaName, functionName)}(
      v_message_ids text[],
      v_messages_data jsonb[],
      v_messages_metadata jsonb[],
      v_message_schema_versions ${SQL.plain(schemaVersionsType)}[],
      v_message_types text[],
      v_message_kinds text[],${
        messageTimestamps
          ? SQL`
      v_message_timestamps timestamptz[],`
          : SQL``
      }
      v_stream_id text,
      v_stream_type text,
      v_expected_stream_position bigint DEFAULT NULL,
      v_partition text DEFAULT ${postgreSQLFunctionName(databaseSchemaName, 'emt_sanitize_name')}('default_partition')
  ) RETURNS TABLE (
      success boolean,
      next_stream_position bigint,
      global_positions bigint[],
      transaction_id xid8
  ) LANGUAGE plpgsql
  AS $emt_append_to_stream$
  DECLARE
      v_next_stream_position bigint;
      v_updated_rows int;
      v_transaction_id xid8;
      v_global_positions bigint[];
  BEGIN
      ${schemaVersionsType === 'text' ? rejectNonNumericSchemaVersionsSQL : SQL``}
      v_transaction_id := pg_current_xact_id();

      IF v_expected_stream_position IS NULL THEN
          SELECT COALESCE(
            (SELECT stream_position 
            FROM ${tableReference(databaseSchemaName, streamsTable.name)}
            WHERE stream_id = v_stream_id 
              AND partition = v_partition 
              AND is_archived = FALSE
            LIMIT 1), 
            0
        ) INTO v_expected_stream_position;
      END IF;

      v_next_stream_position := v_expected_stream_position + array_upper(v_messages_data, 1);

      IF v_expected_stream_position = -1 THEN
          UPDATE ${tableReference(databaseSchemaName, streamsTable.name)} as s
          SET stream_position = s.stream_position + array_upper(v_messages_data, 1)
          WHERE stream_id = v_stream_id AND partition = v_partition AND is_archived = FALSE
          RETURNING s.stream_position INTO v_next_stream_position;

          IF NOT FOUND THEN
              RETURN QUERY SELECT FALSE, NULL::bigint, NULL::bigint[], NULL::xid8;
              RETURN;
          END IF;

          v_expected_stream_position := v_next_stream_position - array_upper(v_messages_data, 1);
      ELSIF v_expected_stream_position = 0 THEN
          INSERT INTO ${tableReference(databaseSchemaName, streamsTable.name)}
              (stream_id, stream_position, partition, stream_type, stream_metadata, is_archived)
          VALUES
              (v_stream_id, v_next_stream_position, v_partition, v_stream_type, '{}', FALSE);
      ELSE
          UPDATE ${tableReference(databaseSchemaName, streamsTable.name)} as s              
          SET stream_position = v_next_stream_position
          WHERE stream_id = v_stream_id AND stream_position = v_expected_stream_position AND partition = v_partition AND is_archived = FALSE;

          get diagnostics v_updated_rows = row_count;

          IF v_updated_rows = 0 THEN
              RETURN QUERY SELECT FALSE, NULL::bigint, NULL::bigint[], NULL::xid8;
              RETURN;
          END IF;
      END IF;

      WITH ev AS (
          SELECT row_number() OVER () + v_expected_stream_position AS stream_position, 
                message_data, 
                message_metadata, 
                schema_version, 
                message_id, 
                message_type,
                message_kind${
                  messageTimestamps
                    ? SQL`,
                message_timestamp`
                    : SQL``
                }
          FROM (
              SELECT *
              FROM 
                unnest(v_message_ids, v_messages_data, v_messages_metadata, v_message_schema_versions, v_message_types, v_message_kinds${messageTimestamps ? SQL`, v_message_timestamps` : SQL``}) 
              AS message(message_id, message_data, message_metadata, schema_version, message_type, message_kind${messageTimestamps ? SQL`, message_timestamp` : SQL``})
          ) AS message
      ),
      all_messages_insert AS (
          INSERT INTO ${tableReference(databaseSchemaName, messagesTable.name)}
              (stream_id, stream_position, partition, message_data, message_metadata, message_schema_version, message_type, message_kind, message_id, transaction_id${messageTimestamps ? SQL`, created` : SQL``})
          SELECT 
              v_stream_id, ev.stream_position, v_partition, ev.message_data, ev.message_metadata, ev.schema_version${SQL.plain(schemaVersionsType === 'text' ? '::int' : '')}, ev.message_type, ev.message_kind, ev.message_id, v_transaction_id${messageTimestamps ? SQL`, COALESCE(ev.message_timestamp, now())` : SQL``}
          FROM ev
          RETURNING global_position
      )
      SELECT 
          array_agg(global_position ORDER BY global_position) INTO v_global_positions
      FROM 
          all_messages_insert;

      RETURN QUERY SELECT TRUE, v_next_stream_position, v_global_positions, v_transaction_id;
  END;
  $emt_append_to_stream$;
  `;

export const appendToStreamSQLFor = (databaseSchemaName?: string) =>
  createFunctionIfDoesNotExistSQL(
    appendToStreamFunctionName,
    appendToStreamFunctionSQLFor(
      databaseSchemaName,
      appendToStreamFunctionName,
      'text',
      false,
    ),
    databaseSchemaName,
  );

export const appendToStreamSQL = appendToStreamSQLFor();

export const appendToStreamWithNumericSchemaVersionSQLFor = (
  databaseSchemaName?: string,
) =>
  createFunctionIfDoesNotExistSQL(
    appendToStreamWithNumericSchemaVersionFunctionName,
    appendToStreamFunctionSQLFor(
      databaseSchemaName,
      appendToStreamWithNumericSchemaVersionFunctionName,
      'int',
      true,
    ),
    databaseSchemaName,
  );

type CallAppendToStreamParams = {
  databaseSchemaName?: string;
  messageIds: string[];
  messagesData: DefaultRecord[];
  messagesMetadata: DefaultRecord[];
  schemaVersions: number[];
  messageTypes: string[];
  messageKinds: string[];
  timestamps: (Date | null)[];
  streamId: string;
  streamType: string;
  expectedStreamPosition: bigint | null;
  partition: string;
};

// TODO: check if we need all those casts
export const callAppendToStream = (params: CallAppendToStreamParams) =>
  SQL`SELECT * FROM ${postgreSQLFunctionName(params.databaseSchemaName, appendToStreamWithNumericSchemaVersionFunctionName)}(
      ${params.messageIds}::text[],
      ${params.messagesData}::jsonb[],
      ${params.messagesMetadata}::jsonb[],
      ${params.schemaVersions}::int[],
      ${params.messageTypes}::text[],
      ${params.messageKinds}::text[],
      ${params.timestamps.map((timestamp) => timestamp?.toISOString() ?? null)}::timestamptz[],
      ${params.streamId}::text,
      ${params.streamType}::text,
      ${params.expectedStreamPosition}::bigint,
      ${params.partition}::text
    )`;

type AppendToStreamResult =
  | {
      success: true;
      nextStreamPosition: bigint;
      checkpoints: PostgreSQLEventStoreCheckpoint[];
    }
  | { success: false };

export type AppendToStreamBeforeCommitHook = (
  messages: RecordedMessage[],
  context: {
    connection: PgConnection;
    transaction: PgTransaction;
  },
) => Promise<void>;

export const appendToStream = (
  connection: PgConnection,
  streamName: string,
  streamType: string,
  messages: Message[],
  options?: AppendToStreamOptions & {
    partition?: string;
    messageIdGenerator?: () => string;
    context?: ObservabilityContext;
    beforeCommitHook?: AppendToStreamBeforeCommitHook;
    databaseSchemaName?: string;
  },
): Promise<AppendToStreamResult> =>
  connection.withTransaction<AppendToStreamResult>(async (transaction) => {
    const { execute } = transaction;

    if (messages.length === 0)
      return { success: false, result: { success: false } };

    try {
      const expectedStreamVersion = toExpectedVersion(
        options?.expectedStreamVersion,
      );

      const messagesToAppend: RecordedMessage[] = messages.map((e) => {
        const existingMetadata = withoutSchemaVersion(
          'metadata' in e ? (e.metadata ?? {}) : {},
        );
        const messageId =
          (existingMetadata as { messageId?: string }).messageId ??
          options?.messageIdGenerator?.() ??
          uuid();
        return {
          ...e,
          kind: e.kind ?? 'Event',
          schemaVersion: schemaVersionToAppend(
            e.schemaVersion,
            'metadata' in e ? e.metadata : undefined,
          ),
          metadata: {
            messageId,
            correlationId: options?.context?.correlationId,
            causationId: options?.context?.causationId,
            traceId: options?.context?.traceId,
            spanId: options?.context?.spanId,
            ...existingMetadata,
          },
        };
      }) as RecordedMessage[];

      const {
        success,
        next_stream_position,
        global_positions,
        transaction_id,
      } = await appentToStreamRaw(
        execute,
        streamName,
        streamType,
        messagesToAppend,
        {
          expectedStreamVersion,
          partition: options?.partition,
          databaseSchemaName: options?.databaseSchemaName,
        },
      );

      if (
        !success ||
        next_stream_position === null ||
        global_positions === null ||
        global_positions.length === 0 ||
        transaction_id == null
      ) {
        return {
          success: false,

          result: { success: false },
        };
      }

      const nextStreamPosition = BigInt(next_stream_position);

      const globalPositions = global_positions.map(BigInt);
      const transactionId = BigInt(transaction_id);

      globalPositions.forEach((globalPosition, index) => {
        messagesToAppend[index]!.metadata = {
          ...messagesToAppend[index]!.metadata,
          streamName,
          streamPosition:
            nextStreamPosition -
            BigInt(messagesToAppend.length) +
            BigInt(index + 1),
          globalPosition: PostgreSQLEventStoreCheckpoint.toProcessorCheckpoint({
            transactionId,
            globalPosition,
          }),
        };
      });

      if (options?.beforeCommitHook)
        await options.beforeCommitHook(messagesToAppend, {
          connection,
          transaction,
        });

      return {
        success: true,

        result: {
          success: true,
          nextStreamPosition,
          checkpoints: globalPositions.map((globalPosition) => ({
            transactionId,
            globalPosition,
          })),
        },
      };
    } catch (error) {
      if (!isOptimisticConcurrencyError(error)) throw error;

      return {
        success: false,
        result: { success: false },
      };
    }
  });

const toExpectedVersion = (
  expected: ExpectedStreamVersion | undefined,
): bigint | null => {
  if (expected === undefined) return null;

  if (expected === NO_CONCURRENCY_CHECK) return null;

  if (expected === STREAM_DOES_NOT_EXIST) return 0n;

  if (expected === STREAM_EXISTS) return -1n;

  return expected as bigint;
};

const isOptimisticConcurrencyError = (error: unknown): boolean =>
  DumboError.isInstanceOf(error, {
    errorType: UniqueConstraintError.ErrorType,
  });

type AppendToStreamSqlResult = {
  success: boolean;
  next_stream_position: string | null;
  global_positions: string[] | null;
  transaction_id: string | null | undefined;
};

export const appentToStreamRaw = (
  execute: SQLExecutor,
  streamId: string,
  streamType: string,
  messages: RecordedMessage[],
  options?: {
    expectedStreamVersion: bigint | null;
    partition?: string;
    databaseSchemaName?: string;
  },
): Promise<AppendToStreamSqlResult> =>
  single(
    execute.command<AppendToStreamSqlResult>(
      callAppendToStream({
        databaseSchemaName: options?.databaseSchemaName,
        messageIds: messages.map((e) => e.metadata.messageId),
        messagesData: messages.map((e) => e.data),
        messagesMetadata: messages.map((e) => {
          const {
            messageId: _messageId,
            timestamp: _timestamp,
            ...rawMetadata
          } = e.metadata;
          return {
            ...rawMetadata,
            schemaVersion: String(
              schemaVersionToAppend(e.schemaVersion, e.metadata),
            ),
          };
        }),
        schemaVersions: messages.map((e) =>
          schemaVersionToAppend(e.schemaVersion, e.metadata),
        ),
        messageTypes: messages.map((e) => e.type),
        messageKinds: messages.map((e) => (e.kind === 'Event' ? 'E' : 'C')),
        timestamps: messages.map(
          (e) => toTimestamp(e.metadata.timestamp) ?? null,
        ),
        streamId,
        streamType,
        expectedStreamPosition: options?.expectedStreamVersion ?? null,
        partition: options?.partition ?? defaultTag,
      }),
    ),
  );
