import type {
  CurrentMessageProcessorPosition,
  ProcessorCheckpoint,
} from '../../processors';
import type {
  AnyMessage,
  AnyRecordedMessageMetadata,
  Message,
} from '../../typing';
import type {
  MessageSource,
  MessageSourceMessage,
  MessageSourceReadOptions,
} from './messageSource';
import { toBatchSize } from './messageSource';

export const DefaultSubscriptionQueueCapacity = 100;

export type BoundedMessageQueueOptions = {
  capacity?: number;
};

/**
 * Adapts a push subscription to the pull side of an async iterable. `push`
 * resolves only once there is room, which is how backpressure reaches a change
 * stream that would otherwise run ahead of the processors.
 */
export type BoundedMessageQueue<T> = {
  push: (item: T) => Promise<void>;
  complete: () => void;
  fail: (error: unknown) => void;
  iterate: (signal: AbortSignal) => AsyncIterable<T>;
};

export const boundedMessageQueue = <T>(
  options: BoundedMessageQueueOptions = {},
): BoundedMessageQueue<T> => {
  const capacity = options.capacity ?? DefaultSubscriptionQueueCapacity;

  const items: T[] = [];
  const waitingWriters: (() => void)[] = [];
  let waitingReader: (() => void) | null = null;
  let completed = false;
  let failure: unknown = undefined;

  const notifyReader = () => {
    const reader = waitingReader;
    waitingReader = null;
    reader?.();
  };

  const complete = () => {
    completed = true;
    notifyReader();
    waitingWriters.splice(0).forEach((resolve) => resolve());
  };

  return {
    push: (item) => {
      if (completed || failure !== undefined) return Promise.resolve();

      items.push(item);
      notifyReader();

      if (items.length <= capacity) return Promise.resolve();

      return new Promise<void>((resolve) => waitingWriters.push(resolve));
    },
    complete,
    fail: (error) => {
      failure = error;
      notifyReader();
      waitingWriters.splice(0).forEach((resolve) => resolve());
    },
    iterate: async function* (signal: AbortSignal) {
      try {
        while (!signal.aborted) {
          while (items.length > 0) {
            if (signal.aborted) return;

            const item = items.shift()!;
            waitingWriters.shift()?.();
            yield item;
          }

          // eslint-disable-next-line @typescript-eslint/only-throw-error -- the subscription's failure is rethrown as-is so callers keep the driver's error type
          if (failure !== undefined) throw failure;
          if (completed || signal.aborted) return;

          await new Promise<void>((resolve) => {
            const onAbort = () => resolve();
            waitingReader = () => {
              signal.removeEventListener('abort', onAbort);
              resolve();
            };
            signal.addEventListener('abort', onAbort, { once: true });
          });
        }
      } finally {
        if (signal.aborted) {
          items.length = 0;
          complete();
        }
      }
    },
  };
};

export type SubscribeOptions = {
  from: CurrentMessageProcessorPosition;
  batchSize: number;
  signal: AbortSignal;
};

export type SubscriptionMessageSourceOptions<
  MessageType extends Message = AnyMessage,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
> = {
  subscribe: (
    options: SubscribeOptions,
  ) => AsyncIterable<MessageSourceMessage<MessageType, MessageMetadataType>>;
  readLastMessageCheckpoint: () => Promise<ProcessorCheckpoint | null>;
  batchSize?: number;
  close?: () => Promise<void>;
};

export const subscriptionMessageSource = <
  MessageType extends Message = AnyMessage,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
>(
  options: SubscriptionMessageSourceOptions<MessageType, MessageMetadataType>,
): MessageSource<MessageType, MessageMetadataType> => {
  const {
    subscribe,
    readLastMessageCheckpoint,
    close = () => Promise.resolve(),
  } = options;

  return {
    read: async function* (readOptions: MessageSourceReadOptions) {
      const { signal } = readOptions;
      const batchSize = toBatchSize(
        readOptions.batchSize ?? options.batchSize,
        DefaultSubscriptionQueueCapacity,
      );

      try {
        yield* subscribe({ from: readOptions.from, batchSize, signal });
      } catch (error) {
        if (signal.aborted) return;
        throw error;
      }
    },
    readLastMessageCheckpoint,
    close,
  };
};
