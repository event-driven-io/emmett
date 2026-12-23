import { EmmettError } from '../../errors';
import type { MessageSourceControlMessage } from '../../eventStore/events';
import type {
  CurrentMessageProcessorPosition,
  ProcessorCheckpoint,
} from '../../processors';
import type {
  AnyMessage,
  AnyRecordedMessageMetadata,
  Message,
  RecordedMessage,
} from '../../typing';
import type { MaybePromise } from '../../utils';

/**
 * Wraps one fetch from your store, so the consumer can time and trace it as a
 * poll. A polling source calls it around each fetch; a source that is pushed
 * messages has no fetch to wrap and ignores it.
 */
export type MessageSourceTracePoll = <
  Result extends { messages: readonly unknown[] },
>(
  fetch: () => Promise<Result>,
) => Promise<Result>;

export type MessageSourceReadOptions = {
  from: CurrentMessageProcessorPosition;
  batchSize?: number;
  signal: AbortSignal;
  tracePoll?: MessageSourceTracePoll;
};

/**
 * What comes out of a source: your recorded messages, plus the occasional
 * {@link MessageSourceCaughtUp} it sends to say it has delivered everything it
 * has for now. Processors never see the latter, the consumer takes it out.
 */
export type MessageSourceMessage<
  MessageType extends Message = AnyMessage,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
> =
  | RecordedMessage<MessageType, MessageMetadataType>
  | MessageSourceControlMessage;

/**
 * Implement it to feed a consumer from your store, whether you poll it or
 * subscribe to it. Deliver messages one by one in checkpoint order and take
 * your time: nothing is read until the consumer asks for the next one, so a
 * slow processor slows the reading down instead of piling up in memory.
 * Batching, checkpointing and retries are the consumer's and the processors'
 * job, not yours. Use {@link pollingMessageSource} or
 * {@link subscriptionMessageSource} rather than writing one from scratch.
 */
export type MessageSource<
  MessageType extends Message = AnyMessage,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
> = {
  read(
    options: MessageSourceReadOptions,
  ): AsyncIterable<MessageSourceMessage<MessageType, MessageMetadataType>>;
  /**
   * Return how far your store goes, so a processor asking to start from `'END'`
   * skips what is already there. `null` for an empty store, which starts it from
   * the beginning.
   */
  readLastMessageCheckpoint(): MaybePromise<ProcessorCheckpoint | null>;
  /**
   * Return how many messages this source would read after `after` up to and
   * including `upTo`. `null` as `after` counts every message up to `upTo`.
   * Subtract the two checkpoints when their difference is a number of
   * messages, e.g. gapless global positions; otherwise count them in the
   * store. Without it, the consumer records no processor lag.
   */
  countMessagesBetween?: (
    after: ProcessorCheckpoint | null,
    upTo: ProcessorCheckpoint,
  ) => MaybePromise<number>;
  /**
   * What you read, e.g. a table or a collection. Consumers record it on their
   * poll and processor spans and hand it to handlers in `context.messageSource`.
   */
  name?: string;
  /**
   * The partition you read. Recorded and handed over like {@link name}.
   */
  partition?: string;
  /**
   * Release what you own, e.g. a connection you opened. Skip it when the
   * lifetime of everything you use is somebody else's business.
   */
  close(): MaybePromise<void>;
};

/**
 * A read has to bring back at least one message. Anything smaller would leave
 * every message sitting in the store unread, so it fails loudly here instead of
 * stalling.
 */
export const toBatchSize = (
  requested: number | undefined,
  fallback: number,
): number => {
  if (requested === undefined) return fallback;

  if (!Number.isInteger(requested) || requested < 1)
    throw new EmmettError(
      `Batch size has to be an integer greater than 0, got: ${requested}`,
    );

  return requested;
};
