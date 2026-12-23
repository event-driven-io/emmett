import { isTransientError } from '../errors';
import { MessageSourceControlMessage } from '../eventStore/events';
import {
  getCheckpoint,
  type CurrentMessageProcessorPosition,
} from '../processors';
import type { Clock } from '../utils/clock';
import type { AnyRecordedMessageMetadata, Message } from '../typing';
import { retryPolicy, type AsyncRetryOptions } from '../resiliency';
import type { Scheduler } from '../utils/scheduler';
import type {
  MessageSource,
  MessageSourceMessage,
  MessageSourceTracePoll,
} from './messageSources/messageSource';
import type {
  MessageSourceCollector,
  MessageSourceReadTrace,
} from './messageSources/observability';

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

type ConsumerRetryOptions = {
  signal: AbortSignal;
  retryOptions?: AsyncRetryOptions;
  onRetry?: (error: unknown, attempt: number) => void;
  clock?: Clock;
  scheduler?: Scheduler;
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
  MessageMetadataType extends AnyRecordedMessageMetadata,
>(
  source: MessageSource<MessageType, MessageMetadataType>,
  options: ConsumerRetryOptions & {
    from: CurrentMessageProcessorPosition;
    batchSize?: number;
    tracePoll?: MessageSourceTracePoll;
    onReadStarted?: (read: { from: CurrentMessageProcessorPosition }) => void;
    onReadEnded?: (read: ConsumerReadEnded) => void;
    collector?: MessageSourceCollector;
  },
): AsyncGenerator<MessageSourceMessage<MessageType, MessageMetadataType>> {
  const { batchSize, signal, collector, onReadStarted, onReadEnded } = options;
  const tracePoll: MessageSourceTracePoll | undefined =
    options.tracePoll ??
    (collector ? (fetch) => collector.tracePoll(fetch) : undefined);
  const retryOptions = options.retryOptions ?? DefaultConsumerReadRetryOptions;
  const shouldRetryError = retryOptions.shouldRetryError ?? (() => true);
  const retry = retryPolicy(
    {
      ...retryOptions,
      onRetry: (error, attempt) => {
        retryOptions.onRetry?.(error, attempt);
        options.onRetry?.(error, attempt);
        collector?.logReadRetry(error, attempt);
      },
    },
    { signal, clock: options.clock, scheduler: options.scheduler },
  );
  let from = options.from;

  while (!signal.aborted) {
    const readFrom = from;
    let messages = 0;
    let end: ConsumerReadEnd = 'stopped';
    let failure: unknown;
    const readTrace: MessageSourceReadTrace | undefined = collector?.traceRead(
      typeof readFrom === 'string' ? readFrom : readFrom.lastCheckpoint,
    );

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
      const summary = {
        from: readFrom,
        end,
        messages,
        error: failure,
      };
      readTrace?.end(summary);
      onReadEnded?.(summary);
    }

    if (!shouldRetryError(failure)) throw failure;

    try {
      await retry.waitOrThrow(failure);
    } catch (error) {
      if (signal.aborted) return;
      throw error;
    }
  }
}
