import { MessagingAttributes } from '../../attributes/attributes';
import type { Logger as PinoLogger } from 'pino';
import { shouldLog } from '../../loggers/logger';
import { startStopwatch, type Clock } from '../../meters/clock';
import type { ActiveSpan, StartSpanOptions, Tracer } from '../../tracers';

export const pinoTracer = (
  pino: PinoLogger,
  options: { clock?: Clock } = {},
): Tracer => ({
  startSpan: async <T>(
    name: string,
    fn: (span: ActiveSpan) => Promise<T>,
    spanOptions?: StartSpanOptions,
  ): Promise<T> => {
    const stopwatch = startStopwatch(options.clock);
    const attrs: Record<string, unknown> = { ...spanOptions?.attributes };

    const span: ActiveSpan = {
      setAttributes: (a) => Object.assign(attrs, a),
      spanContext: () => ({ traceId: '', spanId: '' }),
      addLink: () => {},
      log: (event) => {
        if (
          event.metadata.level === 'silent' ||
          !shouldLog(event.metadata.level, 'trace')
        )
          return;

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
                  [MessagingAttributes.message.correlationId]:
                    event.metadata.correlationId,
                }
              : {}),
            ...(event.metadata.causationId !== undefined
              ? {
                  [MessagingAttributes.message.causationId]:
                    event.metadata.causationId,
                }
              : {}),
            'almanac.span.name': name,
          },
          event.data.body ?? event.data.error?.message,
        );
      },
    };
    try {
      const result = await fn(span);
      const duration = stopwatch.elapsedSeconds();
      pino.info(
        {
          ...attrs,
          'almanac.span.duration': duration,
          'otel.status_code': 'OK',
        },
        name,
      );
      return result;
    } catch (err) {
      const duration = stopwatch.elapsedSeconds();
      pino.error(
        {
          ...attrs,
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
