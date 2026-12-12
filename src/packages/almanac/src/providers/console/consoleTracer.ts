import { JSONSerializer } from '../../serialization/json';
import type {
  ActiveSpan,
  SpanLink,
  StartSpanOptions,
  ObservabilityContextGenerator,
  Tracer,
} from '../../tracers';
import { formatSimpleAttributes } from '../../loggers/formatters/simpleFormatter';
import { logger } from '../../loggers/logger';
import { startStopwatch, systemClock, type Clock } from '../../meters/clock';
import {
  defaultObservabilityContextGenerator,
  LogLevel,
  noopLogger,
} from '../../tracers';
import { errorAttributes } from '../../tracers/spanError';
import { logEventForSpan } from '../../tracers/spanLogEvent';
import { createConsoleSpanLogSink } from './consoleSpanLogSink';
import type { ConsoleFormat } from './consoleSpanLogger';

export type ConsoleTracerOptions = {
  mode?: ConsoleFormat;
  suppressLogs?: boolean;
  logLevel?: LogLevel;
  contextGenerator?: ObservabilityContextGenerator;
  clock?: Clock;
};

export const consoleTracer = (options?: ConsoleTracerOptions): Tracer => {
  const clock = options?.clock ?? systemClock;
  const mode = options?.mode ?? 'compact';
  const suppressLogs = options?.suppressLogs ?? false;
  const contextGenerator =
    options?.contextGenerator ?? defaultObservabilityContextGenerator;
  const sink = createConsoleSpanLogSink(mode);
  const log = suppressLogs
    ? noopLogger
    : logger({
        minLevel: options?.logLevel ?? LogLevel.info,
        log: sink,
      });

  return {
    now: () => clock.now(),
    log,
    startSpan: async <T>(
      name: string,
      fn: (span: ActiveSpan) => Promise<T>,
      spanOptions?: StartSpanOptions,
    ): Promise<T> => {
      const traceId =
        spanOptions?.parent?.traceId ?? contextGenerator.generateTraceId();
      const spanId = contextGenerator.generateSpanId();
      const context = { traceId, spanId };
      const startedAt = spanOptions?.startTime ?? clock.now();
      const stopwatch = startStopwatch(clock, startedAt);
      const startUnixMs = Math.round(startedAt);
      const attributes: Record<string, unknown> = {};
      const setDefinedAttributes = (attrs: Record<string, unknown>) => {
        for (const [key, value] of Object.entries(attrs)) {
          if (value !== undefined) attributes[key] = value;
        }
      };
      if (spanOptions?.attributes) setDefinedAttributes(spanOptions.attributes);
      const links: SpanLink[] = [...(spanOptions?.links ?? [])];

      let ok = true;
      let spanError: Error | undefined;

      const recordFailure = (error: unknown) => {
        ok = false;
        spanError = error instanceof Error ? error : new Error(String(error));
        setDefinedAttributes(
          errorAttributes(error, spanOptions?.attributePrefix),
        );
      };

      const span: ActiveSpan = {
        spanContext: () => context,
        setAttributes: setDefinedAttributes,
        setStatus: ({ error }) => recordFailure(error),
        addLink: (link) => links.push(link),
        log: (event) => log(logEventForSpan(event, context)),
      };

      try {
        return await fn(span);
      } catch (e) {
        recordFailure(e);
        throw e;
      } finally {
        const durationInSeconds = stopwatch.elapsedSeconds();

        if (mode === 'simple') {
          console.log(
            [
              `[span] ${name} (${durationInSeconds}s)`,
              ...(ok ? [] : ['[failed]']),
              ...formatSimpleAttributes(attributes),
            ].join(' '),
          );
        } else {
          const summary = {
            name,
            traceId,
            spanId,
            ...(spanOptions?.parent?.spanId
              ? { parentSpanId: spanOptions.parent.spanId }
              : {}),
            startTimeUnixNano: (BigInt(startUnixMs) * 1_000_000n).toString(),
            endTimeUnixNano: (
              BigInt(startUnixMs) * 1_000_000n +
              BigInt(Math.round(durationInSeconds * 1_000_000_000))
            ).toString(),
            attributes,
            status: {
              code: ok ? 'UNSET' : 'ERROR',
              ...(spanError !== undefined
                ? { message: spanError.message }
                : {}),
            },
            links,
          };

          console.log(
            JSONSerializer.serialize(summary, {
              format: mode === 'pretty' ? 'pretty' : 'compact',
              safe: true,
            }),
          );
        }
      }
    },
  };
};
