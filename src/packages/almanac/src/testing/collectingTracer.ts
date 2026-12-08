import { shouldLog, type LogEvent } from '../loggers/logger';
import { systemClock, type Clock } from '../meters/clock';
import type {
  ActiveSpan,
  StartSpanOptions,
  ObservabilityContextGenerator,
  Tracer,
} from '../tracers';
import { defaultObservabilityContextGenerator } from '../tracers';
import { errorAttributes } from '../tracers/spanError';
import { logEventForSpan } from '../tracers/spanLogEvent';
import type { CollectedSpan } from './collectedSpan';

export type CollectingTracer = Tracer & {
  spans: CollectedSpan[];
  logs: LogEvent[];
};

export type CollectingTracerOptions = {
  contextGenerator?: ObservabilityContextGenerator;
  clock?: Clock;
};

export const collectingTracer = (
  options?: CollectingTracerOptions,
): CollectingTracer => {
  const spans: CollectedSpan[] = [];
  const logs: LogEvent[] = [];
  const contextGenerator =
    options?.contextGenerator ?? defaultObservabilityContextGenerator;

  const clock = options?.clock ?? systemClock;

  return {
    spans,
    logs,
    now: () => clock.now(),
    log: (event) => {
      if (shouldLog(event.metadata.level, 'trace')) logs.push(event);
    },
    startSpan: async <T>(
      name: string,
      fn: (span: ActiveSpan) => Promise<T>,
      options?: StartSpanOptions,
    ): Promise<T> => {
      const traceId =
        options?.parent?.traceId ?? contextGenerator.generateTraceId();
      const spanId = contextGenerator.generateSpanId();
      const context = { traceId, spanId };

      const collected: CollectedSpan = {
        name,
        attributes: {},
        logs: [],
        links: [],
        startOptions: options ?? {},
        ownContext: context,
      };
      spans.push(collected);

      const span: ActiveSpan = {
        setAttributes: (attrs) => Object.assign(collected.attributes, attrs),
        setStatus: (status) => {
          collected.status = status;
          Object.assign(
            collected.attributes,
            errorAttributes(status.error, options?.attributePrefix),
          );
        },
        spanContext: () => context,
        addLink: (link) => collected.links.push(link),
        log: (event) => {
          if (!shouldLog(event.metadata.level, 'trace')) return;
          collected.logs.push(logEventForSpan(event, context));
        },
      };

      try {
        return await fn(span);
      } catch (error) {
        collected.error = error;
        span.setStatus({
          code: 'error',
          error: error instanceof Error ? error : new Error(String(error)),
        });
        throw error;
      }
    },
  };
};
