import type {
  SpanOptions,
  Tracer as OtelApiTracer,
  TracerProvider,
} from '@opentelemetry/api';
import {
  context,
  ROOT_CONTEXT,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import { type Logger, noopLogger } from '../../loggers/logger';
import type {
  ActiveSpan,
  SpanContext,
  StartSpanOptions,
  Tracer,
} from '../../tracers';
import { logEventForSpan } from '../../tracers/spanLogEvent';

const errorType = (err: unknown): string =>
  (err instanceof Error && err.constructor.name) || '_OTHER';

const errorCode = (err: unknown): string | undefined => {
  const code: unknown = (err as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && code !== '' ? code : undefined;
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
            spanContext: () => ({ traceId, spanId }),
            addLink: () => {
              // No-op for OTel: links are passed at creation time via SpanOptions.
              // Non-OTel strategies (ClickHouse, Pino) can still accept addLink after creation.
            },
            log: spanLog,
          };
          try {
            const result = await fn(span);
            otelSpan.setStatus({ code: SpanStatusCode.OK });
            return result;
          } catch (err) {
            const error = err instanceof Error ? err : new Error(String(err));
            otelSpan.setAttribute('error.type', errorType(err));
            const code = errorCode(err);
            if (code !== undefined)
              otelSpan.setAttribute('almanac.error.code', code);
            otelSpan.setStatus({
              code: SpanStatusCode.ERROR,
              message: error.message,
            });
            throw err;
          } finally {
            otelSpan.end();
          }
        },
      );
    },
  };
};
