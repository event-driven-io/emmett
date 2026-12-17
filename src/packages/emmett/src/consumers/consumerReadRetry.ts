import { isTransientError } from '../errors';
import { MessageSourceControlMessage } from '../eventStore/events';
import {
  getCheckpoint,
  type CurrentMessageProcessorPosition,
} from '../processors';
import { systemClock, type Clock } from '../utils/clock';
import type { AnyReadEventMetadata, Message } from '../typing';
import { delayOrAbort } from '../utils';
import type { AsyncRetryOptions } from '../resiliency';
import type { Scheduler } from '../utils/scheduler';
import type {
  MessageSource,
  MessageSourceMessage,
  MessageSourceTracePoll,
} from './messageSources/messageSource';

export type MessageConsumerResilienceOptions = {
  retryOptions?: AsyncRetryOptions;
};

export const DefaultConsumerReadRetryOptions: AsyncRetryOptions = {
  forever: true,
  minTimeout: 100,
  factor: 1.5,
  maxTimeout: 10_000,
  randomize: true,
  shouldRetryError: isTransientError,
};

export const consumerReadRetryDelay = (
  retryOptions: AsyncRetryOptions,
  attempt: number,
  random: () => number = Math.random,
): number =>
  Math.min(
    Math.round(
      ((retryOptions.randomize ?? true) ? 1 + random() : 1) *
        Math.max(retryOptions.minTimeout ?? 1000, 1) *
        Math.pow(retryOptions.factor ?? 2, attempt - 1),
    ),
    retryOptions.maxTimeout ?? Number.POSITIVE_INFINITY,
  );

type ConsumerRetryOptions = {
  signal: AbortSignal;
  retryOptions?: AsyncRetryOptions;
  onRetry?: (error: unknown, attempt: number) => void;
  clock?: Clock;
  scheduler?: Scheduler;
};

const consumerRetry = ({
  signal,
  retryOptions: options,
  onRetry,
  clock = systemClock,
  scheduler,
}: ConsumerRetryOptions) => {
  const retryOptions = options ?? DefaultConsumerReadRetryOptions;
  const shouldRetryError = retryOptions.shouldRetryError ?? (() => true);
  const retries = retryOptions.forever
    ? Number.POSITIVE_INFINITY
    : (retryOptions.retries ?? 10);

  let attempt = 0;
  let failingSince: number | undefined;

  return {
    succeeded: () => {
      attempt = 0;
      failingSince = undefined;
    },
    waitOrThrow: async (error: unknown): Promise<void> => {
      failingSince ??= clock.now();

      if (
        !shouldRetryError(error) ||
        attempt >= retries ||
        clock.now() - failingSince >= (retryOptions.maxRetryTime ?? Infinity)
      )
        throw error;

      attempt++;
      retryOptions.onRetry?.(error, attempt);
      onRetry?.(error, attempt);

      await delayOrAbort(
        consumerReadRetryDelay(retryOptions, attempt),
        signal,
        {
          unref: retryOptions.unref,
          scheduler,
        },
      );
    },
  };
};

export const withRetry = async <Result>(
  operation: () => Promise<Result>,
  options: ConsumerRetryOptions,
): Promise<Result> => {
  const retry = consumerRetry(options);

  for (;;) {
    try {
      return await operation();
    } catch (error) {
      if (options.signal.aborted) throw error;
      await retry.waitOrThrow(error);
    }
  }
};

export type ConsumerReadEnd = 'completed' | 'failed' | 'stopped';

export type ConsumerReadEnded = {
  from: CurrentMessageProcessorPosition;
  end: ConsumerReadEnd;
  messages: number;
  error?: unknown;
};

export async function* readWithRetry<
  MessageType extends Message,
  MessageMetadataType extends AnyReadEventMetadata,
>(
  source: MessageSource<MessageType, MessageMetadataType>,
  options: ConsumerRetryOptions & {
    from: CurrentMessageProcessorPosition;
    batchSize?: number;
    tracePoll?: MessageSourceTracePoll;
    onReadStarted?: (read: { from: CurrentMessageProcessorPosition }) => void;
    onReadEnded?: (read: ConsumerReadEnded) => void;
  },
): AsyncGenerator<MessageSourceMessage<MessageType, MessageMetadataType>> {
  const { batchSize, signal, tracePoll, onReadStarted, onReadEnded } = options;
  const retry = consumerRetry(options);
  let from = options.from;

  while (!signal.aborted) {
    const readFrom = from;
    let messages = 0;
    let end: ConsumerReadEnd = 'stopped';
    let failure: unknown;

    onReadStarted?.({ from: readFrom });
    try {
      for await (const message of source.read({
        from,
        batchSize,
        signal,
        tracePoll,
      })) {
        yield message;
        retry.succeeded();

        if (MessageSourceControlMessage.is(message)) continue;

        messages++;
        const checkpoint = getCheckpoint(message);
        if (checkpoint !== null) from = { lastCheckpoint: checkpoint };
      }
      if (!signal.aborted) end = 'completed';
      return;
    } catch (error) {
      if (signal.aborted) return;
      end = 'failed';
      failure = error;
    } finally {
      onReadEnded?.({
        from: readFrom,
        end,
        messages,
        error: failure,
      });
    }

    await retry.waitOrThrow(failure);
  }
}
