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
      const stopwatch = startStopwatch(clock, spanOptions?.startTime);
      const startUnixMs = Math.round(
        Date.now() - stopwatch.elapsedSeconds() * 1000,
      );
      const attributes: Record<string, unknown> = {
        ...spanOptions?.attributes,
      };
      const links: SpanLink[] = [...(spanOptions?.links ?? [])];

      let ok = true;
      let spanError: Error | undefined;

      const span: ActiveSpan = {
        spanContext: () => context,
        setAttributes: (attrs) => Object.assign(attributes, attrs),
        setStatus: ({ error }) => {
          ok = false;
          spanError = error;
          Object.assign(
            attributes,
            errorAttributes(error, spanOptions?.attributePrefix),
          );
        },
        addLink: (link) => links.push(link),
        log: (event) => log(logEventForSpan(event, context)),
      };

      try {
        return await fn(span);
      } catch (e) {
        span.setStatus({
          code: 'error',
          error: e instanceof Error ? e : new Error(String(e)),
        });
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
