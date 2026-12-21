import type {
  AnyMessage,
  AnyReadEventMetadata,
  Message,
  AnyMessageHandlerContext,
  PartialHandlerContext,
  RecordedMessage,
} from '../typing';
import { Abort } from '../taskProcessing/abort';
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

const rejectedReasons = (results: PromiseSettledResult<unknown>[]): unknown[] =>
  results
    .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    .map((r): unknown => r.reason);

const stopProcessors = async <
  ConsumerMessageType extends Message,
  HandlerContext extends AnyMessageHandlerContext,
>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  processors: Array<MessageProcessor<ConsumerMessageType, any, HandlerContext>>,
  context: PartialHandlerContext<HandlerContext>,
): Promise<unknown[]> =>
  rejectedReasons(
    await Promise.allSettled(
      processors.map((processor) => processor.stop(context)),
    ),
  );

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

    const started: typeof processors = [];
    const startAbort = Abort.scope(
      handlerOptions.signal ? { signal: handlerOptions.signal } : undefined,
    );

    const startAll = async (
      context: PartialHandlerContext<HandlerContext>,
    ): Promise<void> => {
      const mergedContext = { ...handlerOptions, ...context };
      const startContext = { ...mergedContext, signal: startAbort.signal };

      const results = await Promise.allSettled(
        processors.map((processor) =>
          processor.start(startContext).then(
            (position) => {
              if (position === undefined) return;
              started.push(processor);
              positions.set(processor.id, position);
            },
            (error: unknown) => {
              startAbort.abort(error);
              throw error;
            },
          ),
        ),
      );

      const errors = rejectedReasons(results);

      if (errors.length > 0 || startAbort.signal.aborted) {
        errors.push(...(await stopProcessors(started, mergedContext)));
      }

      const combined = combineErrors(errors, 'Failed to start processors');
      if (combined) throw combined;
    };

    try {
      await inScope(startAll);
    } finally {
      startAbort.dispose();
    }

    const endProcessorIds = startAbort.signal.aborted
      ? []
      : positions.with('END');

    if (endProcessorIds.length > 0) {
      const lastCheckpoint = await Promise.resolve()
        .then(() => readLastMessageCheckpoint(handlerOptions))
        .catch(async (error: unknown) => {
          const stopErrors = await inScope((context) =>
            stopProcessors(started, { ...handlerOptions, ...context }),
          ).catch((scopeError: unknown) => [scopeError]);
          throw combineErrors(
            [error, ...stopErrors],
            'Failed to resolve start positions',
          )!;
        });

      for (const processorId of endProcessorIds)
        positions.set(
          processorId,
          lastCheckpoint ? { lastCheckpoint } : 'BEGINNING',
        );
    }

    return {
      earliestPosition: positions.zip(),
      afterStartPosition: (processorId, messages) =>
        positions.afterStartPosition(processorId, messages),
    };
  },
};
