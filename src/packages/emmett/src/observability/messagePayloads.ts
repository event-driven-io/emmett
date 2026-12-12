import {
  LogEvent,
  type ObservabilityScope,
  type SpanDefinition,
  type TelemetryAttributes,
  type TelemetryName,
  type TelemetryAttributeValue,
} from '@event-driven-io/almanac';
import { JSONSerializer } from '../serialization';
import type { Message } from '../typing';
import { EmmettAttributes, EmmettAttributeTemplates } from './attributes';
import type {
  EmmettObservabilityConfig,
  IncludeMessagePayloads,
  MessageAttributesFunction,
} from './options';

export type ResolvedMessageSpanObservability = {
  includeMessagePayloads?: IncludeMessagePayloads;
  messageAttributes?: MessageAttributesFunction;
};

export const messageSpanObservability = (
  observability: EmmettObservabilityConfig | undefined,
): ResolvedMessageSpanObservability => ({
  includeMessagePayloads: observability?.includeMessagePayloads ?? false,
  messageAttributes: observability?.messageAttributes,
});

export type MessageSpanAttributes = {
  attributes: TelemetryAttributes;
  logFailure: (
    scope: ObservabilityScope,
    span: SpanDefinition<TelemetryName>,
  ) => void;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const payloadAttributes = (
  includeMessagePayloads: IncludeMessagePayloads | undefined,
  message: Message,
): TelemetryAttributes => {
  if (!includeMessagePayloads || message.data === undefined) return {};

  const fields =
    includeMessagePayloads === true
      ? undefined
      : includeMessagePayloads[message.type];
  if (includeMessagePayloads !== true && fields === undefined) return {};

  const rawData =
    fields !== undefined && isRecord(message.data)
      ? Object.fromEntries(
          fields
            .filter((field) => field in message.data)
            .map((field) => [field, message.data[field]]),
        )
      : message.data;

  const data: unknown = JSONSerializer.deserialize(
    JSONSerializer.serialize(rawData),
  );
  if (!isRecord(data)) return {};

  return Object.fromEntries(
    Object.entries(data)
      .filter(
        ([field, value]) =>
          value !== null && (fields === undefined || fields.includes(field)),
      )
      .map(([field, value]) => [
        `${EmmettAttributeTemplates.message.data}${field}`,
        value as TelemetryAttributeValue,
      ]),
  );
};

type Failure = { body: string; error: unknown };

const attempt = (
  record: () => TelemetryAttributes,
  body: string,
): { attributes: TelemetryAttributes; failure?: Failure } => {
  try {
    return { attributes: record() };
  } catch (error) {
    return { attributes: {}, failure: { body, error } };
  }
};

const emptyMessageSpanAttributes: MessageSpanAttributes = {
  attributes: {},
  logFailure: () => {},
};

export const messageSpanAttributes = (
  observability: ResolvedMessageSpanObservability,
  message: Message,
): MessageSpanAttributes => {
  if (
    !observability.includeMessagePayloads &&
    observability.messageAttributes === undefined
  )
    return emptyMessageSpanAttributes;

  const payload = attempt(
    () => payloadAttributes(observability.includeMessagePayloads, message),
    'Message payload could not be recorded',
  );
  const custom = attempt(
    () => observability.messageAttributes?.(message) ?? {},
    'messageAttributes failed',
  );
  const failures = [payload.failure, custom.failure].filter(
    (failure) => failure !== undefined,
  );

  return {
    attributes: { ...payload.attributes, ...custom.attributes },
    logFailure: (scope, span) =>
      failures.forEach(({ body, error }) =>
        scope.log(
          LogEvent(
            `${span.operation}.attributes.exception`,
            {
              body,
              error,
              attributes: { [EmmettAttributes.message.type]: message.type },
            },
            { level: 'warn' },
          ),
        ),
      ),
  };
};
