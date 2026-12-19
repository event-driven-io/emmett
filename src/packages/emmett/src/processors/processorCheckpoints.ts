import type { ObservabilityScope } from '@event-driven-io/almanac';
import { EmmettError } from '../errors';
import {
  EmmettAttributes,
  EmmettSpans,
  type WithObservabilityScope,
} from '../observability';
import type {
  AnyMessage,
  AnyMessageHandlerContext,
  AnyReadEventMetadata,
  Message,
  PartialHandlerContext,
  RecordedMessage,
} from '../typing';
import { asyncAwaiter } from '../utils/promises';
import type { ScheduledTask, Scheduler } from '../utils/scheduler';
import {
  getCheckpoint,
  ProcessorCheckpoint,
  type Checkpointer,
  type StoreProcessorCheckpointResult,
} from './checkpoints';
import type {
  CurrentMessageProcessorPosition,
  MessageProcessingScope,
  MessageProcessorStartFrom,
} from './types';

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

const skippingHandledMessages = <
  MessageType extends AnyMessage,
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

const raceWithTimeout = (
  promise: Promise<void>,
  timeout: number | undefined,
  message: () => string,
  scheduler: Scheduler,
): Promise<void> => {
  if (timeout === undefined) return promise;

  let timer: ScheduledTask | undefined;
  const timeoutPromise = new Promise<void>((_resolve, reject) => {
    timer = scheduler.schedule(
      () => reject(new EmmettError(message())),
      timeout,
    );
  });

  return Promise.race([promise, timeoutPromise]).finally(() => timer?.cancel());
};

export type ResolvedStartPosition = {
  position: CurrentMessageProcessorPosition;
  startFromKind: 'BEGINNING' | 'END' | 'checkpoint' | 'explicit';
  checkpoint: ProcessorCheckpoint | null;
};

export type StoreCheckpointOutcome =
  | { status: 'stored' }
  | { status: 'unchanged' }
  | { status: 'stopped'; reason: 'TAKEN_OVER' | 'MISMATCH' };

export type ProcessorCheckpoints<
  MessageType extends Message,
  MessageMetadataType extends AnyReadEventMetadata,
  HandlerContext extends AnyMessageHandlerContext,
> = {
  readonly current: ProcessorCheckpoint | null;
  readonly lastHandled: ProcessorCheckpoint | null;
  readonly lastHandledAge: (nowMs: number) => number | undefined;
  readonly filterUnhandled: (
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
  ) => RecordedMessage<MessageType, MessageMetadataType>[];
  readonly readAndResolveStart: (
    startFrom: MessageProcessorStartFrom | undefined,
    context: HandlerContext,
    startOptions: WithObservabilityScope<PartialHandlerContext<HandlerContext>>,
    checkAborted: () => void,
  ) => Promise<ResolvedStartPosition>;
  readonly reload: (
    partialContext: PartialHandlerContext<HandlerContext>,
    scope: ObservabilityScope,
  ) => Promise<void>;
  readonly recordAndStore: (
    checkpointMessage:
      RecordedMessage<MessageType, MessageMetadataType> | undefined,
    context: HandlerContext,
    processorInstanceId: string | undefined,
    scope: ObservabilityScope,
  ) => Promise<StoreCheckpointOutcome>;
  readonly invalidate: () => void;
  readonly invalidateStored: () => void;
  readonly reset: () => void;
  readonly notifyWaiters: () => void;
  readonly rejectWaiters: (action: 'stopped' | 'closed') => void;
  readonly whenProcessed: (
    target: ProcessorCheckpoint,
    isClosed: boolean,
    timeout?: number,
  ) => Promise<void>;
};

export const processorCheckpoints = <
  MessageType extends Message,
  MessageMetadataType extends AnyReadEventMetadata,
  HandlerContext extends AnyMessageHandlerContext,
>(options: {
  processorId: string;
  instanceId: string;
  partition: string;
  version: number;
  checkpointer:
    Checkpointer<MessageType, MessageMetadataType, HandlerContext> | undefined;
  processingScope: MessageProcessingScope<HandlerContext>;
  scheduler: Scheduler;
}): ProcessorCheckpoints<MessageType, MessageMetadataType, HandlerContext> => {
  const {
    processorId,
    instanceId,
    partition,
    version,
    checkpointer,
    processingScope,
    scheduler,
  } = options;

  let current: ProcessorCheckpoint | null = null;
  let stored: ProcessorCheckpoint | null = null;
  let lastHandled: ProcessorCheckpoint | null = null;
  let lastHandledTimestamp: Date | undefined = undefined;

  const waiters = new Set<{
    target: ProcessorCheckpoint;
    resolve: () => void;
    reject: (error: EmmettError) => void;
  }>();

  const hasProcessed = (target: ProcessorCheckpoint): boolean =>
    current !== null && ProcessorCheckpoint.compare(current, target) >= 0;

  const stoppedError = (
    checkpoint: ProcessorCheckpoint,
    action: 'stopped' | 'closed',
  ) =>
    new EmmettError(
      `Processor ${processorId} with instance id ${instanceId} was ${action} before reaching checkpoint ${checkpoint} (last processed checkpoint: ${current ?? 'none'})`,
    );

  return {
    get current() {
      return current;
    },
    get lastHandled() {
      return lastHandled;
    },
    lastHandledAge: (nowMs) =>
      lastHandledTimestamp !== undefined
        ? (nowMs - lastHandledTimestamp.getTime()) / 1000
        : undefined,
    filterUnhandled: (messages) =>
      checkpointer
        ? skippingHandledMessages(messages, current)
        : messages.filter((message) => !wasMessageHandled(message, current)),
    readAndResolveStart: async (
      startFrom,
      context,
      startOptions,
      checkAborted,
    ) => {
      if (checkpointer) {
        stored = await context.observabilityScope.scope(
          EmmettSpans.processor.checkpoint.read,
          async (readScope) => {
            const { lastCheckpoint } = await checkpointer.read(
              { processorId, partition, version },
              {
                ...startOptions,
                ...context,
                observabilityScope: readScope,
              },
            );
            if (lastCheckpoint !== null) {
              readScope.setAttributes(
                {
                  [EmmettAttributes.processor.checkpoint.last]: lastCheckpoint,
                },
                { target: 'currentSpan' },
              );
            }
            return lastCheckpoint;
          },
        );
      }

      checkAborted();

      current = stored;
      lastHandled = stored;
      lastHandledTimestamp = undefined;

      if (current !== null) {
        return {
          position: { lastCheckpoint: current },
          startFromKind: 'checkpoint',
          checkpoint: current,
        };
      }

      if (startFrom !== undefined && typeof startFrom !== 'string') {
        current = startFrom.lastCheckpoint;
        lastHandled = startFrom.lastCheckpoint;
        return {
          position: startFrom,
          startFromKind: 'explicit',
          checkpoint: startFrom.lastCheckpoint,
        };
      }

      if (startFrom === 'BEGINNING' || startFrom === 'END') {
        return {
          position: startFrom,
          startFromKind: startFrom,
          checkpoint: null,
        };
      }

      return {
        position: 'BEGINNING',
        startFromKind: 'BEGINNING',
        checkpoint: null,
      };
    },
    reload: async (partialContext, scope) => {
      if (!checkpointer) return;

      await processingScope(
        async (context) => {
          const { lastCheckpoint } = await scope.scope(
            EmmettSpans.processor.checkpoint.read,
            (readScope) =>
              checkpointer.read(
                { processorId, partition, version },
                {
                  ...partialContext,
                  ...context,
                  observabilityScope: readScope,
                },
              ),
          );
          current = lastCheckpoint;
          stored = lastCheckpoint;
        },
        { ...partialContext, observabilityScope: scope },
      );
    },
    recordAndStore: async (
      checkpointMessage,
      context,
      processorInstanceId,
      scope,
    ) => {
      if (!checkpointMessage) return { status: 'unchanged' };

      const previousHandled = lastHandled;
      const previousTimestamp = lastHandledTimestamp;

      lastHandled = getCheckpoint(checkpointMessage) ?? lastHandled;
      lastHandledTimestamp = checkpointMessage.metadata.timestamp;

      if (!checkpointer) return { status: 'unchanged' };

      const storeResult: StoreProcessorCheckpointResult =
        await checkpointer.store(
          {
            processorId,
            version,
            message: checkpointMessage,
            lastCheckpoint: stored,
            partition,
            processorInstanceId,
          },
          context,
        );

      if (storeResult.success) {
        current = storeResult.newCheckpoint;
        stored = storeResult.newCheckpoint;
        scope.setAttributes({
          [EmmettAttributes.processor.checkpoint.after]:
            storeResult.newCheckpoint ?? undefined,
        });
        return { status: 'stored' };
      }

      if (
        storeResult.reason === 'TAKEN_OVER' ||
        storeResult.reason === 'MISMATCH'
      ) {
        lastHandled = previousHandled;
        lastHandledTimestamp = previousTimestamp;
        return { status: 'stopped', reason: storeResult.reason };
      }

      return { status: 'unchanged' };
    },
    invalidate: () => {
      current = null;
    },
    invalidateStored: () => {
      current = null;
      stored = null;
    },
    reset: () => {
      current = null;
      stored = null;
      lastHandled = null;
      lastHandledTimestamp = undefined;
    },
    notifyWaiters: () => {
      for (const waiter of waiters) {
        if (hasProcessed(waiter.target)) {
          waiters.delete(waiter);
          waiter.resolve();
        }
      }
    },
    rejectWaiters: (action) => {
      for (const waiter of waiters) {
        waiters.delete(waiter);
        waiter.reject(stoppedError(waiter.target, action));
      }
    },
    whenProcessed: (target, isClosed, timeout) => {
      if (hasProcessed(target)) return Promise.resolve();

      if (isClosed) {
        return Promise.reject(stoppedError(target, 'closed'));
      }

      const awaiter = asyncAwaiter<void>();
      const waiter = {
        target,
        resolve: awaiter.resolve,
        reject: awaiter.reject,
      };
      waiters.add(waiter);

      return raceWithTimeout(
        awaiter.wait,
        timeout,
        () =>
          `Processor ${processorId} with instance id ${instanceId} did not process checkpoint ${target} within ${timeout}ms (last processed checkpoint: ${current ?? 'none'})`,
        scheduler,
      ).finally(() => waiters.delete(waiter));
    },
  };
};
