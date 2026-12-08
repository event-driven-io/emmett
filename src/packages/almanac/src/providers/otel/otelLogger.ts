import { scopeAttributes } from '../../attributes/attributes';
import type { LogRecord } from '@opentelemetry/api';
import { logs, SeverityNumber } from '@opentelemetry/api';
import {
  exceptionTypeFor,
  severityTextFor,
} from '../../loggers/formatters/otelLogFormatter';
import type { LogEvent, Logger } from '../../loggers/logger';
import { logger, LogLevel } from '../../loggers/logger';

const severityNumbers: Record<LogLevel, SeverityNumber> = {
  fatal: SeverityNumber.FATAL,
  error: SeverityNumber.ERROR,
  warn: SeverityNumber.WARN,
  info: SeverityNumber.INFO,
  debug: SeverityNumber.DEBUG,
  trace: SeverityNumber.TRACE,
  silent: SeverityNumber.UNSPECIFIED,
};

export type OtelLoggerOptions = {
  name?: string;
  minLevel?: LogLevel;
};

export const otelLogger = (options?: OtelLoggerOptions): Logger => {
  const otel = logs.getLogger(options?.name ?? 'almanac');

  const log = (e: LogEvent): void => {
    const { data, metadata } = e;
    const attributes = { ...(data.attributes ?? {}) };
    const messageAttributes = scopeAttributes(metadata.attributePrefix).message;
    if (metadata.correlationId !== undefined)
      attributes[messageAttributes.correlationId] = metadata.correlationId;
    if (metadata.causationId !== undefined)
      attributes[messageAttributes.causationId] = metadata.causationId;
    if (data.error !== undefined) {
      attributes['exception.type'] = exceptionTypeFor(data.error);
      attributes['exception.message'] = data.error.message;
      if (data.error.stack !== undefined)
        attributes['exception.stacktrace'] = data.error.stack;
    }

    const log: LogRecord = {
      timestamp: e.metadata.timestamp,
      severityNumber: severityNumbers[e.metadata.level],
      severityText: severityTextFor(e.metadata.level),
      attributes,
    };
    if (e.name) log.eventName = e.name;
    if (data.body !== undefined) log.body = data.body;
    otel.emit(log);
  };

  return logger({ log, minLevel: options?.minLevel ?? LogLevel.info });
};
