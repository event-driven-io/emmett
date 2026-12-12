import type { TelemetryAttributes } from '../attributes';
import type { Logger } from '../loggers/logger';
import { noopLogger } from '../loggers/logger';
import type { TracePropagation } from './tracer';

export type SpanContext = {
  traceId: string;
  spanId: string;
};

export const rootContext: SpanContext = Object.freeze({
  traceId: '',
  spanId: '',
});

export type SpanLink = SpanContext & {
  attributes?: TelemetryAttributes;
};

export type SpanKind = 'client' | 'producer' | 'consumer';

export type SpanStatus = {
  code: 'error';
  error: unknown;
};

export type ActiveSpan = {
  setAttributes(attrs: TelemetryAttributes): void;
  setStatus(status: SpanStatus): void;
  spanContext(): SpanContext;
  addLink(link: SpanLink): void;
  log: Logger;
};

export type StartSpanOptions = {
  kind?: SpanKind;
  attributePrefix?: string;
  parent?: SpanContext;
  attributes?: TelemetryAttributes;
  links?: SpanLink[];
  propagation?: TracePropagation;
  sampleRate?: number;
  startTime?: number;
};

export const noopSpan: ActiveSpan = {
  setAttributes: () => {},
  setStatus: () => {},
  spanContext: () => ({ traceId: '', spanId: '' }),
  addLink: () => {},
  log: noopLogger,
};
