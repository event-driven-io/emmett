import type {
  AnyMessage,
  AnyReadEventMetadata,
  Message,
  AnyMessageHandlerContext,
  PartialHandlerContext,
  RecordedMessage,
} from '../typing';
import { combineErrors, type MaybePromise } from '../utils';
import { getCheckpoint, ProcessorCheckpoint } from './checkpoints';
import {
  CurrentMessageProcessorPosition,
  type MessageProcessor,
} from './processors';

export type ConsumerStartPositions = {
  earliestPosition: CurrentMessageProcessorPosition;
  afterStartPosition: <
    MessageType extends AnyMessage = AnyMessage,
    MessageMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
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
    MessageMetadataType extends AnyReadEventMetadata = AnyReadEventMetadata,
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
      ((
        handler: (
          context: PartialHandlerContext<HandlerContext>,
        ) => Promise<void>,
      ) => handler(handlerOptions));

    const started: typeof processors = [];

    await inScope(async (context) => {
      const mergedContext = { ...handlerOptions, ...context };
      const startAbort = new AbortController();
      const signal = mergedContext.signal
        ? AbortSignal.any([startAbort.signal, mergedContext.signal])
        : startAbort.signal;
      const startContext = { ...mergedContext, signal };

      let firstError: unknown;
      let hasError = false;

      await Promise.allSettled(
        processors.map(async (processor) => {
          try {
            const position = await processor.start(startContext);
            started.push(processor);
            positions.set(processor.id, position);
          } catch (error) {
            if (!hasError) {
              hasError = true;
              firstError = error;
              startAbort.abort(error);
            }
          }
        }),
      );

      if (hasError) {
        const errors: unknown[] = [firstError];
        const stopResults = await Promise.allSettled(
          started.map((processor) => processor.stop(mergedContext)),
        );
        for (const stopResult of stopResults) {
          if (stopResult.status === 'rejected') errors.push(stopResult.reason);
        }
        throw combineErrors(
          errors,
          `Failed to start processors (${errors.length} errors)`,
        )!;
      }
    });

    const endProcessorIds = positions.with('END');

    if (endProcessorIds.length > 0) {
      let lastCheckpoint: ProcessorCheckpoint | null;
      try {
        lastCheckpoint = await readLastMessageCheckpoint(handlerOptions);
      } catch (error) {
        const errors: unknown[] = [error];
        await inScope(async (context) => {
          const mergedContext = { ...handlerOptions, ...context };
          const stopResults = await Promise.allSettled(
            started.map((processor) => processor.stop(mergedContext)),
          );
          for (const stopResult of stopResults) {
            if (stopResult.status === 'rejected') {
              errors.push(stopResult.reason);
            }
          }
        });
        throw combineErrors(
          errors,
          `Failed to resolve start positions (${errors.length} errors)`,
        )!;
      }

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
