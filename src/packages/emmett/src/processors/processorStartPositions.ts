import type {
  AnyMessage,
  AnyRecordedMessageMetadata,
  Message,
  AnyMessageHandlerContext,
  PartialHandlerContext,
  RecordedMessage,
} from '../typing';
import type { MaybePromise } from '../utils';
import { combineErrors } from '../utils/lifecycle/closeable';
import { getCheckpoint, ProcessorCheckpoint } from './checkpoints';
import {
  CurrentMessageProcessorPosition,
  type MessageProcessor,
} from './processors';

export type ConsumerStartPositions = {
  earliestPosition: CurrentMessageProcessorPosition;
  afterStartPosition: <
    MessageType extends AnyMessage = AnyMessage,
    MessageMetadataType extends AnyRecordedMessageMetadata =
      AnyRecordedMessageMetadata,
  >(
    processorId: string,
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
  ) => RecordedMessage<MessageType, MessageMetadataType>[];
};

export type ProcessorStartPositions = {
  set: (
    processorId: string,
    position: CurrentMessageProcessorPosition | undefined,
  ) => void;
  zip: () => CurrentMessageProcessorPosition;
  with: (expected: 'START' | 'END') => string[];
  afterStartPosition: <
    MessageType extends AnyMessage = AnyMessage,
    MessageMetadataType extends AnyRecordedMessageMetadata =
      AnyRecordedMessageMetadata,
  >(
    processorId: string,
    messages: RecordedMessage<MessageType, MessageMetadataType>[],
  ) => RecordedMessage<MessageType, MessageMetadataType>[];
};

export const ProcessorStartPositions = (): ProcessorStartPositions => {
  const positions = new Map<
    string,
    CurrentMessageProcessorPosition | undefined
  >();

  return {
    set: (processorId, position) => {
      positions.set(processorId, position);
    },
    with: (expected: 'START' | 'END'): string[] =>
      [...positions.entries()]
        .filter(([, position]) => position === expected)
        .map((p) => p[0]),
    zip: () => CurrentMessageProcessorPosition.zip([...positions.values()]),
    afterStartPosition: (processorId, messages) => {
      const position = positions.get(processorId);

      if (
        position === undefined ||
        position === 'BEGINNING' ||
        position === 'END'
      )
        return messages;

      const { lastCheckpoint } = position;

      return messages.filter((message) => {
        const checkpoint = getCheckpoint(message);
        return (
          checkpoint !== null &&
          ProcessorCheckpoint.compare(checkpoint, lastCheckpoint) > 0
        );
      });
    },
  };
};

export type ResolveConsumerStartPositionsOptions<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ConsumerMessageType extends Message = any,
  HandlerContext extends AnyMessageHandlerContext = AnyMessageHandlerContext,
> = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  processors: Array<MessageProcessor<ConsumerMessageType, any, HandlerContext>>;
  readLastMessageCheckpoint: (
    context: PartialHandlerContext<HandlerContext>,
  ) => MaybePromise<ProcessorCheckpoint | null>;
  handlerContext: PartialHandlerContext<HandlerContext>;
  /**
   * Wraps only the processors' own start calls. The checkpoint read stays
   * outside it,
   * because a scope can hold an exclusive store resource (SQLite's is a single
   * pooled connection) that reading the checkpoint would wait on forever.
   */
  scope?: <Result>(
    handler: (
      context: PartialHandlerContext<HandlerContext>,
    ) => Promise<Result>,
  ) => Promise<Result>;
};

export const ConsumerStartPositions = {
  resolve: async <
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ConsumerMessageType extends Message = any,
    HandlerContext extends AnyMessageHandlerContext = AnyMessageHandlerContext,
  >({
    processors,
    handlerContext: handlerOptions,
    readLastMessageCheckpoint,
    scope,
  }: ResolveConsumerStartPositionsOptions<
    ConsumerMessageType,
    HandlerContext
  >): Promise<ConsumerStartPositions> => {
    const positions = ProcessorStartPositions();

    const inScope =
      scope ??
      (<Result>(
        handler: (
          context: PartialHandlerContext<HandlerContext>,
        ) => Promise<Result>,
      ) => handler(handlerOptions));

    const results = await inScope((context) =>
      Promise.allSettled(
        processors.map(async (o) => {
          const position = await o.start(context);

          if (position !== undefined) positions.set(o.id, position);
          return position;
        }),
      ),
    );

    const errors = results
      .filter(
        (result): result is PromiseRejectedResult =>
          result.status === 'rejected',
      )
      .map((result): unknown => result.reason);

    const hasStarted = results.some(
      (result) => result.status === 'fulfilled' && result.value !== undefined,
    );

    if (!hasStarted && errors.length > 0) {
      throw combineErrors(errors, 'Failed to start processors')!;
    }

    const endProcessorIds = positions.with('END');

    if (endProcessorIds.length > 0) {
      const lastCheckpoint = await readLastMessageCheckpoint(handlerOptions);

      for (const processorId of endProcessorIds)
        positions.set(
          processorId,
          lastCheckpoint ? { lastCheckpoint } : 'BEGINNING',
        );
    }

    const earliestPosition = positions.zip();

    return {
      earliestPosition,
      afterStartPosition: (processorId, messages) =>
        positions.afterStartPosition(processorId, messages),
    };
  },
};
