import type {
  AnyMessage,
  AnyReadEventMetadata,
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
  MessageMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
> = (
  message: RecordedMessage<MessageType, MessageMetadataType>,
) => ProcessorCheckpoint | null;

export const getCheckpoint = <
  MessageType extends AnyMessage = AnyMessage,
  MessageMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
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
  MessageMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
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
  MessageMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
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
  MessageMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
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

export type ReadProcessorCheckpointResult = {
  lastCheckpoint: ProcessorCheckpoint | null;
};
