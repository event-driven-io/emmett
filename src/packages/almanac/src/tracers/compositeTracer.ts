import {
  noopSpan,
  type ActiveSpan,
  type SpanLink,
  type StartSpanOptions,
} from './span';
import { systemClock } from '../meters/clock';
import type { Tracer } from './tracer';

export const compositeTracer = (...tracers: Tracer[]): Tracer => ({
  now: () => (tracers[0] ?? systemClock).now(),
  log: (event) => tracers.forEach((tracer) => tracer.log(event)),
  startSpan: async <T>(
    name: string,
    fn: (span: ActiveSpan) => Promise<T>,
    options?: StartSpanOptions,
  ): Promise<T> => {
    if (tracers.length === 0) return fn(noopSpan);

    const elapsed =
      options?.startTime !== undefined
        ? tracers[0]!.now() - options.startTime
        : undefined;

    const nest = (index: number, collectedSpans: ActiveSpan[]): Promise<T> => {
      if (index >= tracers.length) {
        return fn(compositeSpan(collectedSpans));
      }
      const tracer = tracers[index]!;
      return tracer.startSpan(
        name,
        async (span) => nest(index + 1, [...collectedSpans, span]),
        elapsed === undefined
          ? options
          : { ...options, startTime: tracer.now() - elapsed },
      );
    };

    return nest(0, []);
  },
});

const compositeSpan = (spans: ActiveSpan[]): ActiveSpan => ({
  setAttributes: (attrs) => spans.forEach((s) => s.setAttributes(attrs)),
  setStatus: (status) => spans.forEach((s) => s.setStatus(status)),
  spanContext: () => (spans[0] ?? noopSpan).spanContext(),
  addLink: (link: SpanLink) => spans.forEach((s) => s.addLink(link)),
  log: (event) => spans.forEach((s) => s.log(event)),
});
