import { MessageSourceCaughtUp } from '../eventStore/events';
import {
  getCheckpoint,
  parseBigIntProcessorCheckpoint,
  ProcessorCheckpoint,
  type CurrentMessageProcessorPosition,
} from '../processors';
import {
  defaultTag,
  emmettPrefix,
  type AnyMessage,
  type AnyRecordedMessageMetadata,
  type Message,
  type RecordedMessage,
} from '../typing';
import { Aborted, orAborted } from '../utils/promises';
import type { MessageSource } from './messageSources/messageSource';
import { subscriptionMessageSource } from './messageSources/subscriptionMessageSource';

/**
 * Options for {@link inMemoryMessageSource}: either a static message array or
 * a batch stream (shared iterable or per-read factory) paired with a last-checkpoint reader.
 */
export type InMemoryMessageSourceOptions<
  MessageType extends Message = AnyMessage,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
> = { batchSize?: number } & (
  | {
      messages?: RecordedMessage<MessageType, MessageMetadataType>[];
      readLastMessageCheckpoint?: never;
      close?: never;
    }
  | {
      messages:
        | AsyncIterable<RecordedMessage<MessageType, MessageMetadataType>[]>
        | ((options: {
            signal: AbortSignal;
          }) => AsyncIterable<
            RecordedMessage<MessageType, MessageMetadataType>[]
          >);
      readLastMessageCheckpoint: () => ProcessorCheckpoint | null;
      close?: () => Promise<void>;
    }
);

const inMemoryOrigin = {
  name: `${emmettPrefix}:in_memory`,
  partition: defaultTag,
} satisfies Pick<MessageSource, 'name' | 'partition'>;

const sharedBatches = <T>(messages: AsyncIterable<T>) => {
  const iterator = messages[Symbol.asyncIterator]();
  let pending: Promise<IteratorResult<T>> | undefined;

  return async function* ({ signal }: { signal: AbortSignal }) {
    while (!signal.aborted) {
      pending ??= iterator.next();
      const batch = await orAborted(pending, signal);

      if (batch === Aborted) return;
      pending = undefined;
      if (batch.done) return;

      yield batch.value;
    }
  };
};

export const inMemoryMessageSource = <
  MessageType extends Message = AnyMessage,
  MessageMetadataType extends AnyRecordedMessageMetadata =
    AnyRecordedMessageMetadata,
>(
  options: InMemoryMessageSourceOptions<MessageType, MessageMetadataType> = {},
): MessageSource<MessageType, MessageMetadataType> => {
  type Recorded = RecordedMessage<MessageType, MessageMetadataType>;

  const lastCheckpointOf = (messages: Recorded[]) =>
    messages.length > 0 ? getCheckpoint(messages[messages.length - 1]!) : null;

  const messagesAfter = (
    messages: Recorded[],
    after: ProcessorCheckpoint | null,
  ) =>
    messages.filter((message) => {
      const checkpoint = getCheckpoint(message);
      if (checkpoint === null) return false;
      return (
        after === null || ProcessorCheckpoint.compare(checkpoint, after) > 0
      );
    });

  const startAfter = (
    from: CurrentMessageProcessorPosition,
    readLastMessageCheckpoint: () => ProcessorCheckpoint | null,
  ) =>
    from === 'BEGINNING'
      ? null
      : from === 'END'
        ? readLastMessageCheckpoint()
        : from.lastCheckpoint;

  const countMessagesBetween = (
    after: ProcessorCheckpoint | null,
    upTo: ProcessorCheckpoint,
  ): number =>
    Number(
      parseBigIntProcessorCheckpoint(upTo) -
        (after === null ? 0n : parseBigIntProcessorCheckpoint(after)),
    );

  if (options.readLastMessageCheckpoint === undefined) {
    const messages = options.messages ?? [];
    const readLastMessageCheckpoint = () => lastCheckpointOf(messages);

    const source = subscriptionMessageSource<MessageType, MessageMetadataType>({
      subscribe: async function* ({ from, signal }) {
        const after = startAfter(from, readLastMessageCheckpoint);
        const read = messagesAfter(messages, after);

        for (const message of read)
          yield { ...message, metadata: { ...message.metadata } };

        yield MessageSourceCaughtUp(
          lastCheckpointOf(read) ?? after ?? ProcessorCheckpoint('0'),
        );

        await orAborted(new Promise<never>(() => {}), signal);
      },
      readLastMessageCheckpoint: () =>
        Promise.resolve(readLastMessageCheckpoint()),
      batchSize: options.batchSize,
    });

    return { ...source, ...inMemoryOrigin, countMessagesBetween };
  }

  const { readLastMessageCheckpoint } = options;
  const readBatches =
    typeof options.messages === 'function'
      ? options.messages
      : sharedBatches(options.messages);

  const source = subscriptionMessageSource<MessageType, MessageMetadataType>({
    subscribe: async function* ({ from, signal }) {
      let after = startAfter(from, readLastMessageCheckpoint);

      for await (const batch of readBatches({ signal })) {
        if (signal.aborted) return;

        const read = messagesAfter(batch, after);

        for (const message of read)
          yield { ...message, metadata: { ...message.metadata } };

        after = lastCheckpointOf(read) ?? after;

        yield MessageSourceCaughtUp(after ?? ProcessorCheckpoint('0'));
      }
    },
    readLastMessageCheckpoint: () =>
      Promise.resolve(readLastMessageCheckpoint()),
    batchSize: options.batchSize,
    close: options.close,
  });

  return { ...source, ...inMemoryOrigin, countMessagesBetween };
};
