import {
  getInMemoryDatabase,
  type InMemoryDatabase,
} from '../database/inMemoryDatabase';
import { EmmettError } from '../errors';
import type { OperationObservabilityOptions } from '../observability';
import {
  bigIntProcessorCheckpoint,
  type ProcessorCheckpoint,
} from '../processors';
import { guardExclusiveAccess } from '../taskProcessing/executionGuards';
import {
  DefaultMessageSchemaVersion,
  type AnyMessage,
  type ClaimedQueueMessage,
  type DefaultRecord,
  type QueueMessageMetadata,
  type RecordedQueueMessage,
} from '../typing';
import { systemClock, type Clock } from '../utils/clock';
import { asyncDisposable } from '../utils/lifecycle/closeable';
import { queueCollector, queueObservability } from './observability';
import type {
  ClaimQueueMessagesOptions,
  EnqueueQueueMessagesOptions,
  MessageQueue,
  MoveQueueMessagesOptions,
  QueueObservabilityConfig,
  QueueStats,
} from './types';

const QueueMessagesCollection = 'emt_queue_messages';
const QueueSequenceCollection = 'emt_queue_sequences';
const QueueSequenceDocumentId = 'emt:queue:seq';
const DefaultBatchSize = 100;
const DefaultLeaseTimeoutInMs = 30_000;
const DefaultPeekLimit = 100;
const DefaultMoveLimit = 100;

type InMemoryQueueSequenceDocument = {
  _id: string;
  lastSeq: bigint;
};

type InMemoryQueueMessageRow = {
  _id: string;
  seq: bigint;
  position: string;
  queueName: string;
  streamId: string;
  messageId: string;
  messageKind: 'Event' | 'Command';
  messageType: string;
  messageSchemaVersion: number;
  messageData: DefaultRecord;
  messageMetadata: DefaultRecord;
  createdAt: Date;
  visibleAt: number | null;
  receiveCount: number | null;
  leaseToken: string | null;
};

/**
 * Options for {@link getInMemoryMessageQueue}.
 */
export type InMemoryMessageQueueOptions = {
  /** Optional clock used for visibility timeouts, delays, and lag calculation. */
  clock?: Clock;
  /** Optional OpenTelemetry observability configuration. */
  observability?: QueueObservabilityConfig;
  /** Optional shared {@link InMemoryDatabase}; creates a fresh one when omitted. */
  database?: InMemoryDatabase;
};

/**
 * In-memory implementation of {@link MessageQueue} backed by an
 * {@link InMemoryDatabase}.
 */
export type InMemoryMessageQueue = MessageQueue &
  AsyncDisposable & {
    readonly database: InMemoryDatabase;
  };

const toRecordedQueueMessage = (
  row: InMemoryQueueMessageRow,
): RecordedQueueMessage => {
  const { leaseToken: _ignored, ...storedMetadata } = row.messageMetadata;

  const metadata: QueueMessageMetadata = {
    ...storedMetadata,
    messageId: row.messageId,
    streamName: row.streamId,
    checkpoint: row.position as ProcessorCheckpoint,
    channel: {
      name: row.queueName,
      position: row.position,
      attempt: row.receiveCount ?? 0,
      enqueuedAt: row.createdAt,
    },
  };

  return {
    type: row.messageType,
    kind: row.messageKind,
    data: row.messageData,
    schemaVersion: row.messageSchemaVersion,
    metadata,
  } as unknown as RecordedQueueMessage;
};

const isNotActivelyLeased = (
  row: InMemoryQueueMessageRow,
  nowMs: number,
): boolean =>
  row.visibleAt === null || row.visibleAt <= nowMs || row.leaseToken === null;

/**
 * Creates an in-memory {@link MessageQueue} storing queue rows in an
 * {@link InMemoryDatabase}. Registers no shutdown listener and keeps working
 * after `close()`.
 *
 * @param options Optional clock, observability configuration, and database instance.
 * @returns An {@link InMemoryMessageQueue}.
 */
export const getInMemoryMessageQueue = (
  options?: InMemoryMessageQueueOptions,
): InMemoryMessageQueue => {
  const clock = options?.clock ?? systemClock;
  const database = options?.database ?? getInMemoryDatabase();
  const observability = queueObservability(options);
  const collector = queueCollector(observability);
  const lock = guardExclusiveAccess();

  const rowsCollection = () =>
    database.collection<InMemoryQueueMessageRow>(QueueMessagesCollection);

  const allocateSeqs = async (count: number): Promise<bigint[]> => {
    const seqCollection = database.collection<InMemoryQueueSequenceDocument>(
      QueueSequenceCollection,
    );
    let startSeq = 1n;

    await seqCollection.handle(QueueSequenceDocumentId, (existing) => {
      const current = existing?.lastSeq ?? 0n;
      startSeq = current + 1n;
      return {
        _id: QueueSequenceDocumentId,
        lastSeq: current + BigInt(count),
      };
    });

    return Array.from({ length: count }, (_, i) => startSeq + BigInt(i));
  };

  const enqueue = async (
    queueName: string,
    messages: AnyMessage[],
    enqueueOptions?: EnqueueQueueMessagesOptions,
  ): Promise<{ positions: string[] }> => {
    const rawOptions = enqueueOptions as
      | {
          type?: 'queue' | 'stream';
          streamId?: string;
          delayInMs?: number;
          deliverAt?: Date;
        }
      | undefined;

    if (
      rawOptions?.delayInMs !== undefined &&
      rawOptions?.deliverAt !== undefined
    ) {
      throw new EmmettError(
        `Cannot specify both 'delayInMs' and 'deliverAt' when enqueueing to queue '${queueName}'.`,
      );
    }

    const queueType = rawOptions?.type ?? 'queue';

    if (
      queueType === 'stream' &&
      (rawOptions?.delayInMs !== undefined ||
        rawOptions?.deliverAt !== undefined)
    ) {
      throw new EmmettError(
        `Cannot specify 'delayInMs' or 'deliverAt' when enqueueing to stream queue '${queueName}'.`,
      );
    }

    if (messages.length === 0) return { positions: [] };

    return collector.instrumentEnqueue(
      queueName,
      messages,
      async (scope) => {
        const nowMs = clock.now();
        const nowDate = new Date(nowMs);
        const visibleAt =
          queueType === 'stream'
            ? null
            : rawOptions?.deliverAt !== undefined
              ? rawOptions.deliverAt.getTime()
              : rawOptions?.delayInMs !== undefined
                ? nowMs + rawOptions.delayInMs
                : nowMs;
        const receiveCount = queueType === 'stream' ? null : 0;

        const prepared = messages.map((msg) => {
          const rawMeta =
            'metadata' in msg && msg.metadata
              ? (msg.metadata as Record<string, unknown>)
              : {};
          const messageId =
            typeof rawMeta.messageId === 'string'
              ? rawMeta.messageId
              : crypto.randomUUID();
          const streamId =
            rawOptions?.streamId ??
            (typeof rawMeta.streamName === 'string'
              ? rawMeta.streamName
              : undefined) ??
            queueName;
          const messageKind = msg.kind ?? 'Event';
          const schemaVersion =
            'schemaVersion' in msg && typeof msg.schemaVersion === 'number'
              ? msg.schemaVersion
              : DefaultMessageSchemaVersion;

          return {
            message: {
              ...msg,
              metadata: {
                ...rawMeta,
                messageId,
              },
            },
            rawMeta,
            messageId,
            streamId,
            messageKind,
            schemaVersion,
          };
        });

        const traceContexts = await scope.recordMessages(
          prepared.map((p) => p.message),
        );

        return lock.execute(async () => {
          const seqs = await allocateSeqs(prepared.length);
          const collection = rowsCollection();
          const positions: string[] = [];

          for (let i = 0; i < prepared.length; i++) {
            const item = prepared[i]!;
            const seq = seqs[i]!;
            const position = bigIntProcessorCheckpoint(seq);
            const traceContext = traceContexts[i]!;

            const storedMetadata: DefaultRecord = {
              ...item.rawMeta,
              ...traceContext,
              messageId: item.messageId,
              streamName: item.streamId,
              timestamp:
                item.rawMeta.timestamp instanceof Date
                  ? item.rawMeta.timestamp
                  : nowDate,
            };

            await collection.insertOne({
              _id: `${queueName}:${position}`,
              seq,
              position,
              queueName,
              streamId: item.streamId,
              messageId: item.messageId,
              messageKind: item.messageKind,
              messageType: item.message.type as string,
              messageSchemaVersion: item.schemaVersion,
              messageData: item.message.data as DefaultRecord,
              messageMetadata: storedMetadata,
              createdAt: nowDate,
              visibleAt,
              receiveCount,
              leaseToken: null,
            });

            positions.push(position);
          }

          return { positions };
        });
      },
      {
        type: queueType,
        observability: enqueueOptions?.observability,
      },
    );
  };

  const claim = async (
    queueName: string,
    claimOptions?: ClaimQueueMessagesOptions,
  ): Promise<ClaimedQueueMessage[]> => {
    const batchSize = claimOptions?.batchSize ?? DefaultBatchSize;
    const leaseTimeoutInMs =
      claimOptions?.leaseTimeoutInMs ?? DefaultLeaseTimeoutInMs;
    const ordering = claimOptions?.ordering ?? 'standard';

    return collector.instrumentClaim(
      queueName,
      () =>
        lock.execute(async () => {
          const nowMs = clock.now();
          const collection = rowsCollection();
          const queueRows = await collection.find(
            (row) => row.queueName === queueName && row.visibleAt !== null,
          );

          let candidates: InMemoryQueueMessageRow[];
          if (ordering === 'fifo') {
            const headByStream = new Map<string, InMemoryQueueMessageRow>();
            for (const row of queueRows) {
              const currentHead = headByStream.get(row.streamId);
              if (!currentHead || row.seq < currentHead.seq) {
                headByStream.set(row.streamId, row);
              }
            }
            candidates = [...headByStream.values()].filter(
              (row) => row.visibleAt !== null && row.visibleAt <= nowMs,
            );
          } else {
            candidates = queueRows.filter(
              (row) => row.visibleAt !== null && row.visibleAt <= nowMs,
            );
          }

          candidates.sort((a, b) => {
            const visDiff = (a.visibleAt ?? 0) - (b.visibleAt ?? 0);
            if (visDiff !== 0) return visDiff;
            return a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0;
          });

          const selected = candidates.slice(0, batchSize);
          if (selected.length === 0) return [];

          selected.sort((a, b) => (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0));

          const leaseToken = crypto.randomUUID();
          const claimed: ClaimedQueueMessage[] = [];

          for (const row of selected) {
            const updated: InMemoryQueueMessageRow = {
              ...row,
              visibleAt: nowMs + leaseTimeoutInMs,
              receiveCount: (row.receiveCount ?? 0) + 1,
              leaseToken,
            };

            await collection.replaceOne((r) => r._id === row._id, updated);
            claimed.push({
              message: toRecordedQueueMessage(updated),
              leaseToken,
            });
          }

          return claimed;
        }),
      {
        type: 'queue',
        ordering,
        consumerId: claimOptions?.consumerId,
        observability: claimOptions?.observability,
      },
    );
  };

  const ack = async (
    queueName: string,
    items: Array<{ position: string; leaseToken: string }>,
    ackOptions?: {
      consumerId?: string;
      observability?: OperationObservabilityOptions;
    },
  ): Promise<number> => {
    if (items.length === 0) return 0;

    return collector.instrumentAck(
      queueName,
      () =>
        lock.execute(async () => {
          const tokenByPosition = new Map<string, string>(
            items.map((item) => [item.position, item.leaseToken]),
          );
          const result = await rowsCollection().deleteMany(
            (row) =>
              row.queueName === queueName &&
              row.leaseToken !== null &&
              tokenByPosition.get(row.position) === row.leaseToken,
          );
          return result.deletedCount;
        }),
      {
        consumerId: ackOptions?.consumerId,
        observability: ackOptions?.observability,
      },
    );
  };

  const nack = async (
    queueName: string,
    items: Array<{ position: string; leaseToken: string; delayInMs?: number }>,
    nackOptions?: {
      consumerId?: string;
      observability?: OperationObservabilityOptions;
    },
  ): Promise<number> => {
    if (items.length === 0) return 0;

    return collector.instrumentNack(
      queueName,
      () =>
        lock.execute(async () => {
          const nowMs = clock.now();
          const collection = rowsCollection();
          let affected = 0;

          for (const item of items) {
            const existing = await collection.findOne(
              (row) =>
                row.queueName === queueName &&
                row.position === item.position &&
                row.leaseToken === item.leaseToken,
            );
            if (!existing) continue;

            const updated: InMemoryQueueMessageRow = {
              ...existing,
              visibleAt: nowMs + (item.delayInMs ?? 0),
              leaseToken: null,
            };
            await collection.replaceOne(
              (row) => row._id === existing._id,
              updated,
            );
            affected++;
          }

          return affected;
        }),
      {
        consumerId: nackOptions?.consumerId,
        observability: nackOptions?.observability,
      },
    );
  };

  const renewLease = async (
    queueName: string,
    items: Array<{
      position: string;
      leaseToken: string;
      leaseTimeoutInMs?: number;
    }>,
    renewOptions?: { observability?: OperationObservabilityOptions },
  ): Promise<number> => {
    if (items.length === 0) return 0;

    return collector.instrumentRenewLease(
      queueName,
      items.length,
      () =>
        lock.execute(async () => {
          const nowMs = clock.now();
          const collection = rowsCollection();
          let affected = 0;

          for (const item of items) {
            const existing = await collection.findOne(
              (row) =>
                row.queueName === queueName &&
                row.position === item.position &&
                row.leaseToken === item.leaseToken,
            );
            if (!existing) continue;

            const updated: InMemoryQueueMessageRow = {
              ...existing,
              visibleAt:
                nowMs + (item.leaseTimeoutInMs ?? DefaultLeaseTimeoutInMs),
            };
            await collection.replaceOne(
              (row) => row._id === existing._id,
              updated,
            );
            affected++;
          }

          return affected;
        }),
      { observability: renewOptions?.observability },
    );
  };

  const peek = async (
    queueName: string,
    peekOptions?: {
      afterPosition?: string;
      limit?: number;
      observability?: OperationObservabilityOptions;
    },
  ): Promise<RecordedQueueMessage[]> => {
    const limit = peekOptions?.limit ?? DefaultPeekLimit;
    const afterPosition = peekOptions?.afterPosition;

    return collector.instrumentPeek(
      queueName,
      async () => {
        const rows = await rowsCollection().find(
          (row) =>
            row.queueName === queueName &&
            (afterPosition === undefined || row.position > afterPosition),
        );
        rows.sort((a, b) => (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0));
        return rows.slice(0, limit).map(toRecordedQueueMessage);
      },
      { observability: peekOptions?.observability },
    );
  };

  const deleteMessages = async (
    queueName: string,
    positions: string[],
    deleteOptions?: { observability?: OperationObservabilityOptions },
  ): Promise<number> => {
    if (positions.length === 0) return 0;

    return collector.instrumentDelete(
      queueName,
      () =>
        lock.execute(async () => {
          const positionSet = new Set(positions);
          const result = await rowsCollection().deleteMany(
            (row) =>
              row.queueName === queueName && positionSet.has(row.position),
          );
          return result.deletedCount;
        }),
      { observability: deleteOptions?.observability },
    );
  };

  const move = async (
    fromQueue: string,
    toQueue: string,
    moveOptions?: MoveQueueMessagesOptions,
  ): Promise<{ movedCount: number; positions: string[] }> => {
    const rawOptions = moveOptions as
      { positions?: string[]; limit?: number } | undefined;

    if (
      rawOptions?.positions !== undefined &&
      rawOptions?.limit !== undefined
    ) {
      throw new EmmettError(
        `Cannot specify both 'positions' and 'limit' when moving messages from '${fromQueue}' to '${toQueue}'.`,
      );
    }

    if (fromQueue === toQueue) return { movedCount: 0, positions: [] };

    if (
      rawOptions?.positions !== undefined &&
      rawOptions.positions.length === 0
    ) {
      return { movedCount: 0, positions: [] };
    }

    return collector.instrumentMove(
      fromQueue,
      () =>
        lock.execute(async () => {
          const nowMs = clock.now();
          const nowDate = new Date(nowMs);
          const collection = rowsCollection();

          let toMove: InMemoryQueueMessageRow[];
          if (rawOptions?.positions !== undefined) {
            const positionSet = new Set(rawOptions.positions);
            toMove = await collection.find(
              (row) =>
                row.queueName === fromQueue &&
                positionSet.has(row.position) &&
                isNotActivelyLeased(row, nowMs),
            );
            toMove.sort((a, b) => (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0));
          } else {
            const limit = rawOptions?.limit ?? DefaultMoveLimit;
            const eligible = await collection.find(
              (row) =>
                row.queueName === fromQueue && isNotActivelyLeased(row, nowMs),
            );
            eligible.sort((a, b) =>
              a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0,
            );
            toMove = eligible.slice(0, limit);
          }

          if (toMove.length === 0) return { movedCount: 0, positions: [] };

          const movedIds = new Set(toMove.map((row) => row._id));
          await collection.deleteMany((row) => movedIds.has(row._id));

          const seqs = await allocateSeqs(toMove.length);
          const positions: string[] = [];

          for (let i = 0; i < toMove.length; i++) {
            const sourceRow = toMove[i]!;
            const seq = seqs[i]!;
            const position = bigIntProcessorCheckpoint(seq);

            await collection.insertOne({
              _id: `${toQueue}:${position}`,
              seq,
              position,
              queueName: toQueue,
              streamId: sourceRow.streamId,
              messageId: sourceRow.messageId,
              messageKind: sourceRow.messageKind,
              messageType: sourceRow.messageType,
              messageSchemaVersion: sourceRow.messageSchemaVersion,
              messageData: sourceRow.messageData,
              messageMetadata: sourceRow.messageMetadata,
              createdAt: nowDate,
              visibleAt: nowMs,
              receiveCount: 0,
              leaseToken: null,
            });

            positions.push(position);
          }

          return { movedCount: positions.length, positions };
        }),
      { observability: moveOptions?.observability },
    );
  };

  const getStats = async (queueName: string): Promise<QueueStats> => {
    const nowMs = clock.now();
    const rows = await rowsCollection().find(
      (row) => row.queueName === queueName,
    );

    let pendingCount = 0;
    let inFlightCount = 0;
    let oldestVisibleAt: number | null = null;

    for (const row of rows) {
      if (row.visibleAt === null) continue;
      if (row.visibleAt <= nowMs) {
        pendingCount++;
        if (oldestVisibleAt === null || row.visibleAt < oldestVisibleAt) {
          oldestVisibleAt = row.visibleAt;
        }
      } else if (row.leaseToken !== null) {
        inFlightCount++;
      }
    }

    const lagDurationInSeconds =
      oldestVisibleAt !== null
        ? Math.max(0, (nowMs - oldestVisibleAt) / 1000)
        : 0;

    return {
      pendingCount,
      inFlightCount,
      lagDurationInSeconds,
    };
  };

  return asyncDisposable({
    database,
    enqueue,
    claim,
    ack,
    nack,
    renewLease,
    peek,
    delete: deleteMessages,
    move,
    getStats,
    close: () => Promise.resolve(),
  });
};
