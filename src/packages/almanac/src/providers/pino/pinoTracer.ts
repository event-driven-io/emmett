import { scopeAttributes } from '../../attributes/attributes';
import type { Logger as PinoLogger } from 'pino';
import { shouldLog, type LogEvent } from '../../loggers/logger';
import { startStopwatch, systemClock, type Clock } from '../../meters/clock';
import type {
  ActiveSpan,
  ObservabilityContextGenerator,
  SpanLink,
  SpanStatus,
  StartSpanOptions,
  Tracer,
} from '../../tracers';
import { defaultObservabilityContextGenerator } from '../../tracers/observabilityContextGenerator';
import { errorAttributes } from '../../tracers/spanError';
import { logEventForSpan } from '../../tracers/spanLogEvent';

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
  {
    clock = systemClock,
    contextGenerator = defaultObservabilityContextGenerator,
  }: { clock?: Clock; contextGenerator?: ObservabilityContextGenerator } = {},
): Tracer => ({
  now: () => clock.now(),
  log: (event) => writeLog(pino, event),
  startSpan: async <T>(
    name: string,
    fn: (span: ActiveSpan) => Promise<T>,
    spanOptions?: StartSpanOptions,
  ): Promise<T> => {
    const stopwatch = startStopwatch(clock, spanOptions?.startTime);
    const attrs: Record<string, unknown> = {};
    const setDefinedAttributes = (values: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(values)) {
        if (value !== undefined) attrs[key] = value;
      }
    };
    if (spanOptions?.attributes) setDefinedAttributes(spanOptions.attributes);
    let status: SpanStatus | undefined;
    const context = {
      traceId:
        spanOptions?.parent?.traceId ?? contextGenerator.generateTraceId(),
      spanId: contextGenerator.generateSpanId(),
    };
    const links: SpanLink[] = [...(spanOptions?.links ?? [])];
    const spanFields = () => ({
      trace_id: context.traceId,
      span_id: context.spanId,
      ...(spanOptions?.parent
        ? { parent_span_id: spanOptions.parent.spanId }
        : {}),
      ...(links.length > 0
        ? {
            links: links.map((link) => ({
              trace_id: link.traceId,
              span_id: link.spanId,
            })),
          }
        : {}),
    });

    const span: ActiveSpan = {
      setAttributes: setDefinedAttributes,
      setStatus: (spanStatus) => {
        status = spanStatus;
        setDefinedAttributes(
          errorAttributes(spanStatus.error, spanOptions?.attributePrefix),
        );
      },
      spanContext: () => context,
      addLink: (link) => links.push(link),
      log: (event) => writeLog(pino, logEventForSpan(event, context), name),
    };
    try {
      const result = await fn(span);
      const duration = stopwatch.elapsedSeconds();
      if (status)
        pino.error(
          {
            ...attrs,
            ...spanFields(),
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
            ...spanFields(),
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
          ...spanFields(),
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
