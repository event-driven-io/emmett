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
import { systemClock } from '../../meters/clock';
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

export const otelTracer = (
  tracerName = 'almanac',
  tracerOptions?: {
    logger?: Logger;
    tracer?: OtelApiTracer;
    tracerProvider?: TracerProvider;
  },
): Tracer => {
  const log = tracerOptions?.logger ?? noopLogger;

  return {
    now: () => systemClock.now(),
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

      // Links always added as-is: OTel requires them at creation time.
      if (options?.links?.length) {
        spanOptions.links = options.links.map((l) => ({
          context: { traceId: l.traceId, spanId: l.spanId, traceFlags: 1 },
          attributes: l.attributes as
            Record<string, string | number | boolean> | undefined,
        }));
      }

      // parent handling depends on propagation:
      // 'propagate' → real parent (child span under producer's trace)
      // 'links' → demote parent to a SpanLink, start fresh trace from ROOT_CONTEXT
      // default (no parent) → inherit active context so nested scopes chain naturally
      let ctx =
        options?.propagation === 'links' ? ROOT_CONTEXT : context.active();
      if (options?.parent) {
        const parentCtx = {
          traceId: options.parent.traceId,
          spanId: options.parent.spanId,
          traceFlags: 1,
        };
        if (options.propagation === 'propagate') {
          ctx = trace.setSpanContext(ctx, parentCtx);
        } else {
          spanOptions.links = [
            ...(spanOptions.links ?? []),
            { context: parentCtx },
          ];
        }
      }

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
            addLink: () => {
              // No-op for OTel: links are passed at creation time via SpanOptions.
              // Non-OTel strategies (ClickHouse, Pino) can still accept addLink after creation.
            },
            log: spanLog,
          };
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
