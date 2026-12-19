import { LogEvent, type TelemetryName } from '@event-driven-io/almanac';
import { EmmettAttributes } from '../../observability';
import type {
  AnyReadEventMetadata,
  Message,
  RecordedMessage,
} from '../../typing';
import { getCheckpoint, type ProcessorCheckpoint } from '../checkpoints';

export const processorFailureLog = (
  operation: TelemetryName,
  failure: string,
  err: unknown,
  attributes: Record<string, unknown>,
  retryAttempt?: number,
): LogEvent => {
  const retrying = retryAttempt !== undefined;

  return LogEvent(
    retrying ? `${operation}.retry` : `${operation}.exception`,
    {
      body: `Processor ${retrying ? 'retrying' : 'stopped'}: ${failure}`,
      error: err,
      attributes: retrying
        ? {
            ...attributes,
            [EmmettAttributes.processor.retry.attempt]: retryAttempt,
          }
        : attributes,
    },
    { level: retrying ? 'warn' : 'error' },
  );
};

export const batchFailureAttributes = <
  MessageType extends Message,
  MessageMetadataType extends AnyReadEventMetadata,
>(
  processorIds: Record<string, string>,
  checkpoint: ProcessorCheckpoint | null,
  messages: RecordedMessage<MessageType, MessageMetadataType>[],
): Record<string, unknown> => {
  const first = messages[0] ? getCheckpoint(messages[0]) : null;
  const last = messages[messages.length - 1]
    ? getCheckpoint(messages[messages.length - 1]!)
    : null;

  return {
    ...processorIds,
    [EmmettAttributes.processor.batch.message.count]: messages.length,
    ...(first !== null
      ? { [EmmettAttributes.processor.batch.checkpoint.first]: first }
      : {}),
    ...(last !== null
      ? { [EmmettAttributes.processor.batch.checkpoint.last]: last }
      : {}),
    ...(checkpoint !== null
      ? { [EmmettAttributes.processor.checkpoint.before]: checkpoint }
      : {}),
  };
};

export const messageFailureAttributes = <
  MessageType extends Message,
  MessageMetadataType extends AnyReadEventMetadata,
>(
  processorIds: Record<string, string>,
  checkpoint: ProcessorCheckpoint | null,
  message: RecordedMessage<MessageType, MessageMetadataType>,
): Record<string, unknown> => {
  const meta = message.metadata as Record<string, unknown>;
  return {
    ...processorIds,
    [EmmettAttributes.message.type]: message.type,
    ...(meta.messageId !== undefined
      ? { [EmmettAttributes.message.id]: meta.messageId }
      : {}),
    ...(meta.streamName !== undefined
      ? { [EmmettAttributes.stream.name]: meta.streamName }
      : {}),
    ...(meta.streamPosition !== undefined
      ? { [EmmettAttributes.stream.position]: Number(meta.streamPosition) }
      : {}),
    ...(checkpoint !== null
      ? { [EmmettAttributes.processor.checkpoint.before]: checkpoint }
      : {}),
  };
};
