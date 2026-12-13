import { noopScope, ObservabilityScope } from '@event-driven-io/almanac';
import {
  currentDefaultObservability,
  EmmettAttributes,
  EmmettSpans,
} from '../observability';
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
  },
  context: HandlerContext,
) => Promise<ReadProcessorCheckpointResult>;

export const withCheckpointResetSpan = (
  options: { processorId: string },
  context: DefaultRecord | undefined,
  fn: (scope: ObservabilityScope) => Promise<ReadProcessorCheckpointResult>,
): Promise<ReadProcessorCheckpointResult> => {
  const attributes = {
    [EmmettAttributes.processor.id]: options.processorId,
  };
  const run = async (resetScope: ObservabilityScope) => {
    const result = await fn(resetScope);
    if (result.lastCheckpoint !== null) {
      resetScope.setAttributes(
        {
          [EmmettAttributes.processor.checkpoint.last]: result.lastCheckpoint,
        },
        { target: 'currentSpan' },
      );
    }
    return result;
  };
  const callerScope = (
    context as { observabilityScope?: ObservabilityScope } | undefined
  )?.observabilityScope;

  if (callerScope && callerScope !== noopScope) {
    return callerScope.scope(EmmettSpans.processor.checkpoint.reset, run, {
      attributes,
      attributePrefix: 'emmett',
    });
  }

  const defaultObservability = currentDefaultObservability();
  if (defaultObservability?.tracer) {
    return ObservabilityScope({
      ...defaultObservability,
      tracer: defaultObservability.tracer,
      attributePrefix: 'emmett',
    }).startScope(EmmettSpans.processor.checkpoint.reset, run, { attributes });
  }

  return run(noopScope);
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
