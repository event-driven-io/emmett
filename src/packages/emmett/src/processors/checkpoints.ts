import { EmmettError } from '../errors';
import type {
  AnyMessage,
  AnyReadEventMetadata,
  Brand,
  DefaultRecord,
  Message,
  RecordedMessage,
} from '../typing';
import { bigInt } from '../utils';
import { asyncAwaiter } from '../utils/promises';
import type { ScheduledTask, Scheduler } from '../utils/scheduler';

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

export const skipHandledMessages = <
  MessageType extends Message,
  MessageMetadataType extends AnyReadEventMetadata,
>(
  messages: RecordedMessage<MessageType, MessageMetadataType>[],
  checkpoint: ProcessorCheckpoint | null,
): RecordedMessage<MessageType, MessageMetadataType>[] => {
  let lastHandled = checkpoint;

  return messages.filter((message) => {
    if (wasMessageHandled(message, lastHandled)) return false;

    lastHandled = getCheckpoint(message) ?? lastHandled;
    return true;
  });
};

const withTimeout = (
  promise: Promise<void>,
  timeout: number | undefined,
  message: () => string,
  scheduler: Scheduler,
): Promise<void> => {
  if (timeout === undefined) return promise;

  let timer: ScheduledTask | undefined;
  const timeoutPromise = new Promise<void>((_onFulfill, onReject) => {
    timer = scheduler.schedule(
      () => onReject(new EmmettError(message())),
      timeout,
    );
  });

  return Promise.race([promise, timeoutPromise]).finally(() => timer?.cancel());
};

export const checkpointWaiters = (options: {
  processorId: string;
  instanceId: string;
  scheduler: Scheduler;
}) => {
  const { processorId, instanceId, scheduler } = options;

  const waiters = new Set<{
    target: ProcessorCheckpoint;
    complete: () => void;
    fail: (error: EmmettError) => void;
  }>();

  const reached = (
    current: ProcessorCheckpoint | null,
    target: ProcessorCheckpoint,
  ): boolean =>
    current !== null && ProcessorCheckpoint.compare(current, target) >= 0;

  const stoppedError = (
    target: ProcessorCheckpoint,
    action: 'stopped' | 'closed',
    current: ProcessorCheckpoint | null,
  ) =>
    new EmmettError(
      `Processor ${processorId} with instance id ${instanceId} was ${action} before reaching checkpoint ${target} (last processed checkpoint: ${current ?? 'none'})`,
    );

  return {
    notify: (current: ProcessorCheckpoint | null) => {
      for (const waiter of waiters) {
        if (reached(current, waiter.target)) {
          waiters.delete(waiter);
          waiter.complete();
        }
      }
    },
    rejectAll: (
      action: 'stopped' | 'closed',
      current: ProcessorCheckpoint | null,
    ) => {
      for (const waiter of waiters) {
        waiters.delete(waiter);
        waiter.fail(stoppedError(waiter.target, action, current));
      }
    },
    waitUntil: (
      target: ProcessorCheckpoint,
      state: { current: ProcessorCheckpoint | null; isClosed: boolean },
      timeout?: number,
    ): Promise<void> => {
      if (reached(state.current, target)) return Promise.resolve();

      if (state.isClosed) {
        return Promise.reject(stoppedError(target, 'closed', state.current));
      }

      const awaiter = asyncAwaiter<void>();
      const waiter = {
        target,
        complete: awaiter.resolve,
        fail: awaiter.reject,
      };
      waiters.add(waiter);

      return withTimeout(
        awaiter.wait,
        timeout,
        () =>
          `Processor ${processorId} with instance id ${instanceId} did not process checkpoint ${target} within ${timeout}ms (last processed checkpoint: ${state.current ?? 'none'})`,
        scheduler,
      ).finally(() => waiters.delete(waiter));
    },
  };
};
