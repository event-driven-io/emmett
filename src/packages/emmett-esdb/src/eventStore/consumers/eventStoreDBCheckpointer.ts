import {
  Clock,
  ProcessorCheckpoint,
  defaultProcessorPartition,
  getCheckpoint,
  systemClock,
  type AnyMessage,
  type AnyRecordedMessageMetadata,
  type Checkpointer,
  type DefaultRecord,
  type ReadProcessorCheckpointResult,
  type ResetProcessorCheckpointResult,
  type StoreProcessorCheckpointResult,
} from '@event-driven-io/emmett';
import type { EventStoreDBClient } from '@eventstore/db-client';
import {
  ANY,
  BACKWARDS,
  END,
  NO_STREAM,
  StreamNotFoundError,
  WrongExpectedVersionError,
  jsonEvent,
} from '@eventstore/db-client';

const CheckpointStoredEventType = '$EmmettProcessorCheckpointStored';

export type EventStoreDBCheckpointStored = {
  subscriptionId: string;
  position: ProcessorCheckpoint | null;
  checkpointedAt: string;
};

type EventStoreDBCheckpointStoredEvent = {
  type: typeof CheckpointStoredEventType;
  data: EventStoreDBCheckpointStored;
};

export type EventStoreDBStoredProcessorCheckpoint =
  ReadProcessorCheckpointResult & {
    storeRevision: bigint | null;
  };

export type EventStoreDBStoreProcessorCheckpointResult =
  | {
      success: true;
      newCheckpoint: ProcessorCheckpoint | null;
      storeRevision: bigint;
    }
  | { success: false; reason: 'MISMATCH' };

type EventStoreDBProcessorCheckpointOptions = {
  processorId: string;
  partition?: string;
};

type EventStoreDBCheckpointerContext = DefaultRecord & {
  session: { client: EventStoreDBClient };
};

const getEventStoreDBCheckpointSubscriptionId = ({
  processorId,
  partition = defaultProcessorPartition,
}: EventStoreDBProcessorCheckpointOptions): string =>
  partition === defaultProcessorPartition
    ? processorId
    : `${processorId}:${partition}`;

export const getEventStoreDBCheckpointStreamName = (
  options: EventStoreDBProcessorCheckpointOptions,
): string => `checkpoint_${getEventStoreDBCheckpointSubscriptionId(options)}`;

const checkpointStored = (
  subscriptionId: string,
  position: ProcessorCheckpoint | null,
  clock: Clock = systemClock,
) =>
  jsonEvent<EventStoreDBCheckpointStoredEvent>({
    type: CheckpointStoredEventType,
    data: {
      subscriptionId,
      position,
      checkpointedAt: Clock.nowIso(clock),
    },
  });

export const readEventStoreDBProcessorCheckpoint = async (
  client: EventStoreDBClient,
  options: EventStoreDBProcessorCheckpointOptions,
): Promise<EventStoreDBStoredProcessorCheckpoint> => {
  const streamName = getEventStoreDBCheckpointStreamName(options);

  try {
    const stream = client.readStream<EventStoreDBCheckpointStoredEvent>(
      streamName,
      {
        direction: BACKWARDS,
        fromRevision: END,
        maxCount: 1,
      },
    );

    let stored: EventStoreDBStoredProcessorCheckpoint | undefined;

    for await (const resolvedEvent of stream) {
      if (stored || !resolvedEvent.event) continue;

      const { position } = resolvedEvent.event.data;

      stored = {
        lastCheckpoint:
          position === null ? null : ProcessorCheckpoint(position),
        storeRevision: resolvedEvent.event.revision,
      };
    }

    if (stored) return stored;
  } catch (error) {
    if (error instanceof StreamNotFoundError)
      return { lastCheckpoint: null, storeRevision: null };

    throw error;
  }

  throw new Error(`Didn't find checkpoint in stream '${streamName}'`);
};

export const storeEventStoreDBProcessorCheckpoint = async (
  client: EventStoreDBClient,
  options: EventStoreDBProcessorCheckpointOptions & {
    newCheckpoint: ProcessorCheckpoint | null;
    previousCheckpoint: EventStoreDBStoredProcessorCheckpoint;
    clock?: Clock;
  },
): Promise<EventStoreDBStoreProcessorCheckpointResult> => {
  const subscriptionId = getEventStoreDBCheckpointSubscriptionId(options);
  const streamName = getEventStoreDBCheckpointStreamName(options);

  if (options.previousCheckpoint.storeRevision === null) {
    await client.setStreamMetadata(
      streamName,
      { maxCount: 1 },
      {
        // Metadata and event appends are not transactional. ANY makes retrying
        // safe if metadata succeeds but the first checkpoint append fails.
        expectedRevision: ANY,
      },
    );
  }

  try {
    const result = await client.appendToStream(
      streamName,
      checkpointStored(subscriptionId, options.newCheckpoint, options.clock),
      {
        expectedRevision: options.previousCheckpoint.storeRevision ?? NO_STREAM,
      },
    );

    return {
      success: true,
      newCheckpoint: options.newCheckpoint,
      storeRevision: result.nextExpectedRevision,
    };
  } catch (error) {
    if (error instanceof WrongExpectedVersionError)
      return { success: false, reason: 'MISMATCH' };

    throw error;
  }
};

export const resetEventStoreDBProcessorCheckpoint = async (
  client: EventStoreDBClient,
  options: EventStoreDBProcessorCheckpointOptions & {
    clock?: Clock;
  },
): Promise<EventStoreDBStoredProcessorCheckpoint> => {
  const subscriptionId = getEventStoreDBCheckpointSubscriptionId(options);
  const result = await client.appendToStream(
    getEventStoreDBCheckpointStreamName(options),
    checkpointStored(subscriptionId, null, options.clock),
    { expectedRevision: ANY },
  );

  return {
    lastCheckpoint: null,
    storeRevision: result.nextExpectedRevision,
  };
};

export type EventStoreDBCheckpointer<
  MessageType extends AnyMessage = AnyMessage,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
  HandlerContext extends EventStoreDBCheckpointerContext =
    EventStoreDBCheckpointerContext,
> = Checkpointer<MessageType, MessageMetadataType, HandlerContext>;

export const eventStoreDBCheckpointer = <
  MessageType extends AnyMessage = AnyMessage,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
  HandlerContext extends EventStoreDBCheckpointerContext =
    EventStoreDBCheckpointerContext,
>(checkpointerOptions?: {
  clock?: Clock;
}): EventStoreDBCheckpointer<
  MessageType,
  MessageMetadataType,
  HandlerContext
> => {
  const checkpoints = new Map<string, EventStoreDBStoredProcessorCheckpoint>();
  const clock = checkpointerOptions?.clock;

  return {
    read: async (options, context) => {
      const checkpoint = await readEventStoreDBProcessorCheckpoint(
        context.session.client,
        options,
      );

      checkpoints.set(getEventStoreDBCheckpointStreamName(options), checkpoint);

      return { lastCheckpoint: checkpoint.lastCheckpoint };
    },
    store: async (
      options,
      context,
    ): Promise<StoreProcessorCheckpointResult> => {
      const streamName = getEventStoreDBCheckpointStreamName(options);
      let previousCheckpoint = checkpoints.get(streamName);

      if (!previousCheckpoint) {
        previousCheckpoint = await readEventStoreDBProcessorCheckpoint(
          context.session.client,
          options,
        );
      }

      if (previousCheckpoint.lastCheckpoint !== options.lastCheckpoint)
        return { success: false, reason: 'MISMATCH' };

      const result = await storeEventStoreDBProcessorCheckpoint(
        context.session.client,
        {
          ...options,
          newCheckpoint: getCheckpoint(options.message),
          previousCheckpoint,
          clock,
        },
      );

      if (!result.success) return result;

      checkpoints.set(streamName, {
        lastCheckpoint: result.newCheckpoint,
        storeRevision: result.storeRevision,
      });

      return { success: true, newCheckpoint: result.newCheckpoint };
    },
    reset: async (
      options,
      context,
    ): Promise<ResetProcessorCheckpointResult> => {
      const nextCheckpoint =
        options.toPosition === undefined || options.toPosition === 'BEGINNING'
          ? null
          : options.toPosition;
      const streamName = getEventStoreDBCheckpointStreamName(options);
      const previousCheckpoint = await readEventStoreDBProcessorCheckpoint(
        context.session.client,
        options,
      );

      if (
        options.expectedCheckpoint !== undefined &&
        previousCheckpoint.lastCheckpoint !== options.expectedCheckpoint
      ) {
        return { success: false, reason: 'MISMATCH' };
      }

      if (
        nextCheckpoint === null &&
        previousCheckpoint.storeRevision === null
      ) {
        checkpoints.set(streamName, previousCheckpoint);
        return { success: true, newCheckpoint: null };
      }

      const result = await storeEventStoreDBProcessorCheckpoint(
        context.session.client,
        {
          ...options,
          newCheckpoint: nextCheckpoint,
          previousCheckpoint,
          clock,
        },
      );

      if (!result.success) return result;

      checkpoints.set(streamName, {
        lastCheckpoint: result.newCheckpoint,
        storeRevision: result.storeRevision,
      });

      return { success: true, newCheckpoint: result.newCheckpoint };
    },
  };
};
