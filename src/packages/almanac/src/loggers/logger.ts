import { systemClock } from '../meters/clock';
import type { TelemetryName } from '../naming';

export type LogLevel =
  'silent' | 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export const LogLevel = {
  default: 'info' as LogLevel,
  silent: 'silent' as LogLevel,
  trace: 'trace' as LogLevel,
  debug: 'debug' as LogLevel,
  info: 'info' as LogLevel,
  warn: 'warn' as LogLevel,
  error: 'error' as LogLevel,
  fatal: 'fatal' as LogLevel,
};

export const shouldLog = (
  logLevel: LogLevel,
  definedLogLevel: LogLevel | undefined,
): boolean => {
  definedLogLevel ??= LogLevel.default;

  switch (definedLogLevel) {
    case 'fatal':
      return logLevel === LogLevel.fatal;
    case 'error':
      return [LogLevel.fatal, LogLevel.error].includes(logLevel);
    case 'warn':
      return [LogLevel.fatal, LogLevel.error, LogLevel.warn].includes(logLevel);
    case 'info':
      return [
        LogLevel.fatal,
        LogLevel.error,
        LogLevel.warn,
        LogLevel.info,
      ].includes(logLevel);
    case 'debug':
      return [
        LogLevel.fatal,
        LogLevel.error,
        LogLevel.warn,
        LogLevel.info,
        LogLevel.debug,
      ].includes(logLevel);
    case 'trace':
      return [
        LogLevel.fatal,
        LogLevel.error,
        LogLevel.warn,
        LogLevel.info,
        LogLevel.debug,
        LogLevel.trace,
      ].includes(logLevel);
    case 'silent':
      return false;
  }
};

export type LogAttributes = Record<string, unknown>;

export type LogEventData<Attributes extends LogAttributes = LogAttributes> = {
  error?: Error;
  body?: string;
  attributes?: Attributes;
};

export type LogEventDataInput<
  Attributes extends LogAttributes = LogAttributes,
> = {
  error?: unknown;
  body?: string;
  attributes?: Attributes;
};

export type LogEventMetadata = {
  level: LogLevel;
  timestamp: number;
  traceId?: string;
  spanId?: string;
  correlationId?: string;
  causationId?: string;
  attributePrefix?: string;
};

export type LogEventMetadataInput = {
  level: LogLevel;
  timestamp?: number;
  traceId?: string;
  spanId?: string;
  correlationId?: string;
  causationId?: string;
};

type LogEventMetadataOverrides = Omit<LogEventMetadataInput, 'level'>;

export type LogInput<
  EventName extends TelemetryName = TelemetryName,
  Attributes extends LogAttributes = LogAttributes,
> = {
  name: EventName;
  data: LogEventData<Attributes>;
  metadata: LogEventMetadata;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyLogInput = LogEvent<any, any>;

export type LogEvent<
  EventName extends TelemetryName = TelemetryName,
  Attributes extends LogAttributes = LogAttributes,
> = Readonly<{
  name: EventName;
  data: LogEventData<Attributes>;
  metadata: LogEventMetadata;
}>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyLogEvent = LogEvent<any, any>;

const normalizeError = (error: unknown): Error => {
  if (error instanceof Error) return error;
  if (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    typeof error.name === 'string' &&
    'message' in error &&
    typeof error.message === 'string'
  )
    return error as Error;
  return new Error(String(error));
};

const logEvent = <
  Attributes extends LogAttributes = LogAttributes,
  EventName extends TelemetryName = TelemetryName,
>(
  eventName: EventName,
  data: LogEventDataInput<Attributes>,
  eventMetadata: LogEventMetadataInput,
): LogEvent<EventName, Attributes> => {
  const normalizedData: LogEventData<Attributes> =
    data.error === undefined
      ? (data as LogEventData<Attributes>)
      : { ...data, error: normalizeError(data.error) };

  return {
    name: eventName,
    data: normalizedData,
    metadata: {
      ...eventMetadata,
      timestamp: eventMetadata.timestamp ?? systemClock.now(),
    },
  };
};

const forLevel =
  (level: LogLevel) =>
  <
    EventName extends TelemetryName,
    Attributes extends LogAttributes = LogAttributes,
  >(
    eventName: EventName,
    data: LogEventDataInput<Attributes> = {},
    eventMetadata?: LogEventMetadataOverrides,
  ): LogEvent<EventName, Attributes> =>
    logEvent(eventName, data, { level, ...eventMetadata });

export const LogEvent = Object.assign(logEvent, {
  fatal: forLevel('fatal'),
  error: forLevel('error'),
  warn: forLevel('warn'),
  info: forLevel('info'),
  debug: forLevel('debug'),
  trace: forLevel('trace'),
  silent: forLevel('silent'),
});

export type Logger = (event: LogEvent) => void;

export const logger = (options: {
  log: (event: LogEvent) => void;
  minLevel?: LogLevel;
}): Logger => {
  const { log, minLevel } = options;
  return (event: LogEvent): void => {
    if (
      event.metadata.level === 'silent' ||
      (minLevel !== undefined && !shouldLog(event.metadata.level, minLevel))
    )
      return;
    log(event);
  };
};

export const noopLogger: Logger = logger({ log: () => {} });
