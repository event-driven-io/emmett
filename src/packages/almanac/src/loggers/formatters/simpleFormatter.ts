import { JSONSerializer, type JSONSerializeOptions } from '../../serialization';
import type { LogEvent } from '../logger';
import { OtelLogFormatter } from './otelLogFormatter';

const formatSimpleValue = (value: unknown): string =>
  typeof value === 'string' && /^[^\s"=]+$/.test(value)
    ? value
    : JSONSerializer.serialize(value, { format: 'compact', safe: true });

export const formatSimpleAttributes = (
  attributes: Record<string, unknown>,
): string[] =>
  Object.entries(attributes).map(
    ([key, value]) => `${key}=${formatSimpleValue(value)}`,
  );

export const SimpleLogFormatter = {
  format: (event: LogEvent, _options?: JSONSerializeOptions): string => {
    const message = event.data.body ?? (event.name ? event.name : undefined);
    const attributes = Object.fromEntries(
      Object.entries(
        (OtelLogFormatter.toOtelLog(event).attributes ?? {}) as Record<
          string,
          unknown
        >,
      ).filter(([key]) => key !== 'exception.stacktrace'),
    );
    return [
      `[${event.metadata.level}]`,
      ...(message !== undefined ? [message] : []),
      ...formatSimpleAttributes(attributes),
    ].join(' ');
  },
};
