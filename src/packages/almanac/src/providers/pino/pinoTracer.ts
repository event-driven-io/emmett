import { scopeAttributes } from '../../attributes/attributes';
import type { Logger as PinoLogger } from 'pino';
import { shouldLog, type LogEvent } from '../../loggers/logger';
import { startStopwatch, systemClock, type Clock } from '../../meters/clock';
import type {
  ActiveSpan,
  SpanStatus,
  StartSpanOptions,
  Tracer,
} from '../../tracers';
import { errorAttributes } from '../../tracers/spanError';

const writeLog = (
  pino: PinoLogger,
  event: LogEvent,
  spanName?: string,
): void => {
  if (
    event.metadata.level === 'silent' ||
    !shouldLog(event.metadata.level, 'trace')
  )
    return;

  const messageAttributes = scopeAttributes(
    event.metadata.attributePrefix,
  ).message;
  pino[event.metadata.level](
    {
      ...(event.data.attributes ?? {}),
      ...(event.name ? { 'event.name': event.name } : {}),
      ...(event.data.error ? { err: event.data.error } : {}),
      ...(event.metadata.traceId !== undefined
        ? { trace_id: event.metadata.traceId }
        : {}),
      ...(event.metadata.spanId !== undefined
        ? { span_id: event.metadata.spanId }
        : {}),
      ...(event.metadata.correlationId !== undefined
        ? {
            [messageAttributes.correlationId]: event.metadata.correlationId,
          }
        : {}),
      ...(event.metadata.causationId !== undefined
        ? {
            [messageAttributes.causationId]: event.metadata.causationId,
          }
        : {}),
      ...(spanName !== undefined ? { 'almanac.span.name': spanName } : {}),
    },
    event.data.body ?? event.data.error?.message,
  );
};

export const pinoTracer = (
  pino: PinoLogger,
  { clock = systemClock }: { clock?: Clock } = {},
): Tracer => ({
  now: () => clock.now(),
  log: (event) => writeLog(pino, event),
  startSpan: async <T>(
    name: string,
    fn: (span: ActiveSpan) => Promise<T>,
    spanOptions?: StartSpanOptions,
  ): Promise<T> => {
    const stopwatch = startStopwatch(clock, spanOptions?.startTime);
    const attrs: Record<string, unknown> = { ...spanOptions?.attributes };
    let status: SpanStatus | undefined;

    const span: ActiveSpan = {
      setAttributes: (a) => Object.assign(attrs, a),
      setStatus: (spanStatus) => {
        status = spanStatus;
        Object.assign(
          attrs,
          errorAttributes(spanStatus.error, spanOptions?.attributePrefix),
        );
      },
      spanContext: () => ({ traceId: '', spanId: '' }),
      addLink: () => {},
      log: (event) => writeLog(pino, event, name),
    };
    try {
      const result = await fn(span);
      const duration = stopwatch.elapsedSeconds();
      if (status)
        pino.error(
          {
            ...attrs,
            'almanac.span.duration': duration,
            'otel.status_code': 'ERROR',
            err: status.error,
          },
          name,
        );
      else
        pino.info(
          {
            ...attrs,
            'almanac.span.duration': duration,
            'otel.status_code': 'UNSET',
          },
          name,
        );
      return result;
    } catch (err) {
      const duration = stopwatch.elapsedSeconds();
      pino.error(
        {
          ...attrs,
          ...errorAttributes(err, spanOptions?.attributePrefix),
          'almanac.span.duration': duration,
          'otel.status_code': 'ERROR',
          err,
        },
        name,
      );
      throw err;
    }
  },
});
