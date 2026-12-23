import type {
  AnyMessage,
  AnyRecordedMessageMetadata,
  Brand,
  DefaultRecord,
  Message,
  RecordedMessage,
} from '../typing';
import { bigInt } from '../utils';

/////////////////////////////////////
//// Checkpoints
//////////////////////////////////////

export type ProcessorCheckpoint = Brand<string, 'ProcessorCheckpoint'>;

export type BEGINNING = 'BEGINNING' & ProcessorCheckpoint;
export type END = 'BEGINNING' & ProcessorCheckpoint;

export const ProcessorCheckpoint = Object.assign(
  (checkpoint: string): ProcessorCheckpoint =>
    checkpoint as ProcessorCheckpoint,
  {
    END: 'END',
    BEGINNING: 'BEGINNING',
    isBeginning: (
      checkpoint: ProcessorCheckpoint | undefined,
    ): checkpoint is BEGINNING =>
      checkpoint === undefined || checkpoint === 'BEGINNING',
    isEnd: (checkpoint: ProcessorCheckpoint | undefined): checkpoint is END =>
      checkpoint === 'END',
    compare: (a: ProcessorCheckpoint, b: ProcessorCheckpoint) =>
      a > b ? 1 : a < b ? -1 : 0,
  } as const,
);

export const bigIntProcessorCheckpoint = (value: bigint): ProcessorCheckpoint =>
  bigInt.toNormalizedString(value) as ProcessorCheckpoint;

export const parseBigIntProcessorCheckpoint = (
  value: ProcessorCheckpoint,
): bigint => BigInt(value);

export type GetCheckpoint<
  MessageType extends AnyMessage = AnyMessage,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
> = (
  message: RecordedMessage<MessageType, MessageMetadataType>,
) => ProcessorCheckpoint | null;

export const getCheckpoint = <
  MessageType extends AnyMessage = AnyMessage,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
>(
  message: RecordedMessage<MessageType, MessageMetadataType>,
): ProcessorCheckpoint | null => {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return
  return message.metadata.checkpoint;
};

/**
 * Checks whether a message's checkpoint is at or before the given checkpoint.
 */
export const wasMessageHandled = <
  MessageType extends AnyMessage = AnyMessage,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
>(
  message: RecordedMessage<MessageType, MessageMetadataType>,
  checkpoint: ProcessorCheckpoint | null,
): boolean => {
  const messageCheckpoint = getCheckpoint(message);

  return (
    messageCheckpoint !== null &&
    messageCheckpoint !== undefined &&
    checkpoint !== null &&
    checkpoint !== undefined &&
    ProcessorCheckpoint.compare(messageCheckpoint, checkpoint) <= 0
  );
};

/////////////////////////////////////
//// Checkpointer
//////////////////////////////////////

export type Checkpointer<
  MessageType extends AnyMessage = AnyMessage,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
  HandlerContext extends DefaultRecord = DefaultRecord,
> = {
  read: ReadProcessorCheckpoint<HandlerContext>;
  store: StoreProcessorCheckpoint<
    MessageType,
    MessageMetadataType,
    HandlerContext
  >;
  reset: ResetProcessorCheckpoint<HandlerContext>;
};

export type ReadProcessorCheckpoint<
  HandlerContext extends DefaultRecord = DefaultRecord,
> = (
  options: { processorId: string; partition?: string; version?: number },
  context: HandlerContext,
) => Promise<ReadProcessorCheckpointResult>;

export type ResetProcessorCheckpoint<
  HandlerContext extends DefaultRecord = DefaultRecord,
> = (
  options: {
    processorId: string;
    partition?: string;
    version?: number;
    toPosition?: ProcessorCheckpoint | 'BEGINNING';
    expectedCheckpoint?: ProcessorCheckpoint | null;
  },
  context: HandlerContext,
) => Promise<ResetProcessorCheckpointResult>;

export type ResetProcessorCheckpointResult =
  | {
      success: true;
      newCheckpoint: ProcessorCheckpoint | null;
    }
  | {
      success: false;
      reason: 'MISMATCH';
    };

export type StoreProcessorCheckpoint<
  MessageType extends Message = AnyMessage,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
  HandlerContext extends DefaultRecord | undefined = undefined,
> = (
  options: {
    message: RecordedMessage<MessageType, MessageMetadataType>;
    processorId: string;
    version: number | undefined;
    lastCheckpoint: ProcessorCheckpoint | null;
    partition?: string;
    processorInstanceId?: string;
  },
  context: HandlerContext,
) => Promise<StoreProcessorCheckpointResult>;

export type StoreProcessorCheckpointResult =
  | {
      success: true;
      newCheckpoint: ProcessorCheckpoint | null;
    }
  | {
      success: false;
      reason: 'IGNORED' | 'MISMATCH' | 'CURRENT_AHEAD' | 'TAKEN_OVER';
    };

/**
 * Checks whether storing a checkpoint failed because another instance took over the lock or the stored checkpoint no longer matches.
 *
 * @param result Result returned from `Checkpointer.store`.
 * @returns `true` when `result` is a `TAKEN_OVER` or `MISMATCH` failure.
 */
export const isCheckpointConflict = (
  result: StoreProcessorCheckpointResult,
): result is { success: false; reason: 'TAKEN_OVER' | 'MISMATCH' } =>
  !result.success &&
  (result.reason === 'TAKEN_OVER' || result.reason === 'MISMATCH');

export type ReadProcessorCheckpointResult = {
  lastCheckpoint: ProcessorCheckpoint | null;
};

/**
 * A `Checkpointer` decorator that caches the last read or stored checkpoint in
 * memory and exposes `invalidate` to force the next read to hit storage.
 */
export type CachedCheckpointer<
  MessageType extends AnyMessage = AnyMessage,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
  HandlerContext extends DefaultRecord = DefaultRecord,
> = Checkpointer<MessageType, MessageMetadataType, HandlerContext> & {
  /** Last cached checkpoint, or `null` when none is cached or stored. */
  readonly current: ProcessorCheckpoint | null;
  /** Clears the cached checkpoint so the next `read` queries the underlying checkpointer. */
  invalidate: () => void;
};

/**
 * Wraps a `Checkpointer` with an in-memory cache of the last checkpoint.
 * Subsequent `read` calls return the cached value until `invalidate`, `reset`,
 * a fencing failure (`TAKEN_OVER` / `MISMATCH`), or a failed `store` clears it.
 *
 * @param inner The underlying checkpointer to wrap.
 * @returns A `CachedCheckpointer` with the same `Checkpointer` methods plus `current` and `invalidate`.
 */
export const cachedCheckpointer = <
  MessageType extends AnyMessage = AnyMessage,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
  HandlerContext extends DefaultRecord = DefaultRecord,
>(
  inner: Checkpointer<MessageType, MessageMetadataType, HandlerContext>,
): CachedCheckpointer<MessageType, MessageMetadataType, HandlerContext> => {
  let cached: ProcessorCheckpoint | null | undefined = undefined;

  return {
    get current() {
      return cached ?? null;
    },
    invalidate: () => {
      cached = undefined;
    },
    read: async (options, context) => {
      if (cached !== undefined) return { lastCheckpoint: cached };

      const result = await inner.read(options, context);
      cached = result.lastCheckpoint;
      return result;
    },
    store: async (options, context) => {
      try {
        const result = await inner.store(options, context);
        if (result.success) cached = result.newCheckpoint;
        else if (isCheckpointConflict(result)) cached = undefined;
        return result;
      } catch (err) {
        cached = undefined;
        throw err;
      }
    },
    reset: async (options, context) => {
      cached = undefined;
      return inner.reset(options, context);
    },
  };
};

/**
 * Returns a `Checkpointer` that does not persist or track checkpoints.
 *
 * @returns A `Checkpointer` whose `read`, `store`, and `reset` resolve with `null` checkpoints.
 */
export const noopCheckpointer = <
  MessageType extends AnyMessage = AnyMessage,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
  HandlerContext extends DefaultRecord = DefaultRecord,
>(): Checkpointer<MessageType, MessageMetadataType, HandlerContext> => ({
  read: () => Promise.resolve({ lastCheckpoint: null }),
  store: () => Promise.resolve({ success: true, newCheckpoint: null }),
  reset: () => Promise.resolve({ success: true, newCheckpoint: null }),
});
