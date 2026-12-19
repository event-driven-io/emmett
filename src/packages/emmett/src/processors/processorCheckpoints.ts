import type { ObservabilityScope } from '@event-driven-io/almanac';
import { EmmettError } from '../errors';
import { EmmettAttributes, EmmettSpans } from '../observability';
import type {
  AnyMessageHandlerContext,
  AnyReadEventMetadata,
  Message,
  PartialHandlerContext,
  RecordedMessage,
} from '../typing';
import type { Clock } from '../utils/clock';
import { Aborted, asyncAwaiter, orAborted } from '../utils/promises';
import type { ScheduledTask, Scheduler } from '../utils/scheduler';
import {
  getCheckpoint,
  ProcessorCheckpoint,
  type Checkpointer,
  type StoreProcessorCheckpointResult,
} from './checkpoints';
import type {
  CurrentMessageProcessorPosition,
  MessageProcessorStartFrom,
  WaitOptions,
} from './types';

export type CheckpointStoreOutcome =
  'stored' | 'unchanged' | 'TAKEN_OVER' | 'MISMATCH';

export type LoadedStartPosition = {
  readonly position: CurrentMessageProcessorPosition;
  readonly kind: 'BEGINNING' | 'END' | 'checkpoint' | 'explicit';
  readonly checkpoint: ProcessorCheckpoint | null;
};

export type ProcessorCheckpointsOptions<
  MessageType extends Message,
  MessageMetadataType extends AnyReadEventMetadata,
  HandlerContext extends AnyMessageHandlerContext,
> = {
  readonly processorId: string;
  readonly instanceId: string;
  readonly partition: string;
  readonly version: number;
  readonly startFrom?: MessageProcessorStartFrom;
  readonly checkpointer?: Checkpointer<
    MessageType,
    MessageMetadataType,
    HandlerContext
  >;
  readonly lockOwnerId?: string;
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  readonly isClosed: () => boolean;
};

const initialPosition = (
  stored: ProcessorCheckpoint | null,
  startFrom: MessageProcessorStartFrom | undefined,
): LoadedStartPosition => {
  if (stored !== null) {
    return {
      position: { lastCheckpoint: stored },
      kind: 'checkpoint',
      checkpoint: stored,
    };
  }

  if (startFrom !== undefined && typeof startFrom !== 'string') {
    return {
      position: startFrom,
      kind: 'explicit',
      checkpoint: startFrom.lastCheckpoint,
    };
  }

  const kind: 'BEGINNING' | 'END' = startFrom === 'END' ? 'END' : 'BEGINNING';
  return { position: kind, kind, checkpoint: null };
};

export const processorCheckpoints = <
  MessageType extends Message,
  MessageMetadataType extends AnyReadEventMetadata,
  HandlerContext extends AnyMessageHandlerContext,
>(
  options: ProcessorCheckpointsOptions<
    MessageType,
    MessageMetadataType,
    HandlerContext
  >,
) => {
  const {
    processorId,
    instanceId,
    partition,
    version,
    startFrom,
    checkpointer,
    lockOwnerId,
    clock,
    scheduler,
    isClosed,
  } = options;

  let current: ProcessorCheckpoint | null = null;
  let stored: ProcessorCheckpoint | null = null;
  let lastHandled: ProcessorCheckpoint | null = null;
  let lastHandledAt: Date | undefined = undefined;
  let progressGate = asyncAwaiter<'progress'>();
  let stopGate = asyncAwaiter<'stopped' | 'closed'>();

  const hasProcessed = (target: ProcessorCheckpoint): boolean =>
    current !== null && ProcessorCheckpoint.compare(current, target) >= 0;

  const stoppedError = (
    target: ProcessorCheckpoint,
    action: 'stopped' | 'closed',
    last: ProcessorCheckpoint | null,
  ) =>
    new EmmettError(
      `Processor ${processorId} with instance id ${instanceId} was ${action} before reaching checkpoint ${target} (last processed checkpoint: ${last ?? 'none'})`,
    );

  const read = async (
    scope: ObservabilityScope,
    context: HandlerContext,
    partialContext: PartialHandlerContext<HandlerContext>,
    recordLastAttribute: boolean,
  ): Promise<ProcessorCheckpoint | null> => {
    if (!checkpointer) return stored;

    return scope.scope(
      EmmettSpans.processor.checkpoint.read,
      async (readScope) => {
        const { lastCheckpoint } = await checkpointer.read(
          { processorId, partition, version },
          { ...partialContext, ...context, observabilityScope: readScope },
        );
        if (recordLastAttribute && lastCheckpoint !== null) {
          readScope.setAttributes(
            { [EmmettAttributes.processor.checkpoint.last]: lastCheckpoint },
            { target: 'currentSpan' },
          );
        }
        return lastCheckpoint;
      },
    );
  };

  const load = async (
    scope: ObservabilityScope,
    context: HandlerContext,
    partialContext: PartialHandlerContext<HandlerContext>,
  ): Promise<LoadedStartPosition> => {
    const persisted = await read(scope, context, partialContext, true);
    const initial = initialPosition(persisted, startFrom);
    stored = persisted;
    current = initial.checkpoint;
    lastHandled = initial.checkpoint;
    lastHandledAt = undefined;
    return initial;
  };

  const reload = async (
    scope: ObservabilityScope,
    context: HandlerContext,
    partialContext: PartialHandlerContext<HandlerContext>,
  ): Promise<void> => {
    if (!checkpointer) return;
    const latest = await read(scope, context, partialContext, false);
    current = latest;
    stored = latest;
  };

  const recordHandled = (
    message: RecordedMessage<MessageType, MessageMetadataType>,
  ) => {
    lastHandled = getCheckpoint(message) ?? lastHandled;
    lastHandledAt = message.metadata.timestamp;
  };

  const notifyProgress = () => {
    const gate = progressGate;
    progressGate = asyncAwaiter<'progress'>();
    gate.resolve('progress');
  };

  const notifyStopped = (action: 'stopped' | 'closed') => {
    const gate = stopGate;
    stopGate = asyncAwaiter<'stopped' | 'closed'>();
    gate.resolve(action);
  };

  const store = async (
    message: RecordedMessage<MessageType, MessageMetadataType> | undefined,
    context: HandlerContext,
    scope: ObservabilityScope,
  ): Promise<CheckpointStoreOutcome> => {
    if (!message) return 'unchanged';

    if (!checkpointer) {
      recordHandled(message);
      return 'unchanged';
    }

    const result: StoreProcessorCheckpointResult = await checkpointer.store(
      {
        processorId,
        version,
        message,
        lastCheckpoint: stored,
        partition,
        processorInstanceId: lockOwnerId,
      },
      context,
    );

    if (result.success) {
      current = result.newCheckpoint;
      stored = result.newCheckpoint;
      recordHandled(message);
      scope.setAttributes({
        [EmmettAttributes.processor.checkpoint.after]:
          result.newCheckpoint ?? undefined,
      });
      return 'stored';
    }

    if (result.reason === 'TAKEN_OVER' || result.reason === 'MISMATCH') {
      current = null;
      stored = null;
      return result.reason;
    }

    recordHandled(message);
    return 'unchanged';
  };

  const whenProcessed = async (
    target: ProcessorCheckpoint,
    waitOptions?: WaitOptions,
  ): Promise<void> => {
    const timeout = waitOptions?.timeout;
    let timer: ScheduledTask | undefined;
    const timeoutController =
      timeout !== undefined ? new AbortController() : undefined;

    if (timeoutController) {
      timer = scheduler.schedule(() => timeoutController.abort(), timeout!);
    }

    try {
      while (!hasProcessed(target)) {
        const lastKnown = current;
        if (isClosed()) {
          throw stoppedError(target, 'closed', lastKnown);
        }

        const outcome = await orAborted(
          Promise.race([progressGate.wait, stopGate.wait]),
          timeoutController?.signal,
        );

        if (outcome === Aborted) {
          throw new EmmettError(
            `Processor ${processorId} with instance id ${instanceId} did not process checkpoint ${target} within ${timeout}ms (last processed checkpoint: ${lastKnown ?? 'none'})`,
          );
        }

        if (outcome === 'stopped' || outcome === 'closed') {
          throw stoppedError(target, outcome, lastKnown);
        }
      }
    } finally {
      timer?.cancel();
    }
  };

  return {
    get current() {
      return current;
    },
    get lastHandled() {
      return lastHandled;
    },
    get hasCheckpointer() {
      return checkpointer !== undefined;
    },
    lastHandledAge: () =>
      lastHandledAt !== undefined
        ? (clock.now() - lastHandledAt.getTime()) / 1000
        : undefined,
    load,
    reload,
    store,
    notifyProgress,
    notifyStopped,
    invalidate: () => {
      current = null;
    },
    reset: () => {
      current = null;
      stored = null;
      lastHandled = null;
      lastHandledAt = undefined;
    },
    whenProcessed,
  };
};
