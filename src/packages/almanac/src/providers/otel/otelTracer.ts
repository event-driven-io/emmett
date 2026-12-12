import type {
  Span,
  SpanOptions,
  Tracer as OtelApiTracer,
  TracerProvider,
} from '@opentelemetry/api';
import {
  context,
  ROOT_CONTEXT,
  SpanKind as OtelSpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import { type Logger, noopLogger } from '../../loggers/logger';
import { systemClock, type Clock } from '../../meters/clock';
import type {
  ActiveSpan,
  SpanContext,
  SpanKind,
  StartSpanOptions,
  Tracer,
} from '../../tracers';
import { errorAttributes } from '../../tracers/spanError';
import { logEventForSpan } from '../../tracers/spanLogEvent';

const otelSpanKinds: Record<SpanKind, OtelSpanKind> = {
  client: OtelSpanKind.CLIENT,
  producer: OtelSpanKind.PRODUCER,
  consumer: OtelSpanKind.CONSUMER,
};

const markFailed = (
  otelSpan: Span,
  err: unknown,
  attributePrefix: string | undefined,
): void => {
  const error = err instanceof Error ? err : new Error(String(err));
  otelSpan.setAttributes(errorAttributes(err, attributePrefix));
  otelSpan.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
};

const toOtelLink = (link: {
  traceId: string;
  spanId: string;
  attributes?: Record<string, unknown>;
}) => ({
  context: { traceId: link.traceId, spanId: link.spanId, traceFlags: 1 },
  attributes: link.attributes as
    Record<string, string | number | boolean> | undefined,
});

const resolveParentContext = (options?: StartSpanOptions) => {
  const baseCtx =
    options?.propagation === 'links' ? ROOT_CONTEXT : context.active();
  return options?.parent
    ? trace.setSpanContext(baseCtx, {
        traceId: options.parent.traceId,
        spanId: options.parent.spanId,
        traceFlags: 1,
      })
    : baseCtx;
};

export const otelTracer = (
  tracerName = 'almanac',
  tracerOptions?: {
    logger?: Logger;
    tracer?: OtelApiTracer;
    tracerProvider?: TracerProvider;
    clock?: Clock;
  },
): Tracer => {
  const log = tracerOptions?.logger ?? noopLogger;
  const clock = tracerOptions?.clock ?? systemClock;

  return {
    now: () => clock.now(),
    log,
    startSpan: async <T>(
      name: string,
      fn: (span: ActiveSpan) => Promise<T>,
      options?: StartSpanOptions,
    ): Promise<T> => {
      const tracer =
        tracerOptions?.tracer ??
        tracerOptions?.tracerProvider?.getTracer(tracerName) ??
        trace.getTracer(tracerName);
      const spanOptions: SpanOptions = {};
      if (options?.kind) spanOptions.kind = otelSpanKinds[options.kind];
      if (options?.startTime !== undefined)
        spanOptions.startTime = options.startTime;

      if (options?.links?.length) {
        spanOptions.links = options.links.map(toOtelLink);
      }

      const ctx = resolveParentContext(options);

      return tracer.startActiveSpan(
        name,
        spanOptions,
        ctx,
        async (otelSpan) => {
          const spanContext = otelSpan.spanContext();
          const { traceId, spanId } = spanContext;
          const activeSpanContext: SpanContext = { traceId, spanId };
          const spanLog: Logger = (event) =>
            log(logEventForSpan(event, activeSpanContext));

          const span: ActiveSpan = {
            setAttributes: (attrs) => {
              for (const [key, value] of Object.entries(attrs)) {
                if (value !== undefined) {
                  otelSpan.setAttribute(key, value);
                }
              }
            },
            setStatus: ({ error }) =>
              markFailed(otelSpan, error, options?.attributePrefix),
            spanContext: () => ({ traceId, spanId }),
            addLink: (link) => {
              otelSpan.addLink(toOtelLink(link));
            },
            log: spanLog,
          };
          if (options?.attributes) span.setAttributes(options.attributes);
          try {
            return await fn(span);
          } catch (err) {
            markFailed(otelSpan, err, options?.attributePrefix);
            throw err;
          } finally {
            otelSpan.end();
          }
        },
      );
    },
  };
};
