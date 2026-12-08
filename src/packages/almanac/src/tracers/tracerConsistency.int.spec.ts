import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { consoleTracer } from '../providers/console/consoleTracer';
import { otelTracer } from '../providers/otel/otelTracer';
import {
  inMemoryOtelTracing,
  type InMemoryOtelTracing,
} from '../providers/otel/otelTesting';
import { pinoTracer } from '../providers/pino/pinoTracer';
import { ObservabilityScope } from '../scopes/scope';
import { spanDefinition } from '../scopes/spanDefinition';
import { collectingTracer } from '../testing/collectingTracer';
import { rootContext, type SpanContext } from './span';
import type { TracePropagation, Tracer } from './tracer';

type RecordedSpan = {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  links: SpanContext[];
};

type TracerUnderTest = {
  tracer: Tracer;
  recorded: () => Promise<RecordedSpan[]>;
};

const upstream: SpanContext = {
  traceId: '0af7651916cd43dd8448eb211c80319c',
  spanId: 'b7ad6b7169203331',
};
const otherTrace: SpanContext = {
  traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
  spanId: '00f067aa0ba902b7',
};

let otel: InMemoryOtelTracing;

beforeEach(() => {
  otel = inMemoryOtelTracing();
});

afterEach(async () => {
  await otel.shutdown();
  vi.restoreAllMocks();
});

const withOtel = (): TracerUnderTest => ({
  tracer: otelTracer('test', { tracerProvider: otel.provider }),
  recorded: () =>
    Promise.resolve(
      otel.spans().map((span) => ({
        name: span.name,
        traceId: span.spanContext().traceId,
        spanId: span.spanContext().spanId,
        ...(span.parentSpanContext
          ? { parentSpanId: span.parentSpanContext.spanId }
          : {}),
        links: span.links.map(({ context }) => ({
          traceId: context.traceId,
          spanId: context.spanId,
        })),
      })),
    ),
});

const fromCollecting = (
  tracer: ReturnType<typeof collectingTracer>,
): (() => Promise<RecordedSpan[]>) => {
  return () =>
    Promise.resolve(
      tracer.spans.map((span) => ({
        name: span.name,
        traceId: span.ownContext.traceId,
        spanId: span.ownContext.spanId,
        ...(span.startOptions.parent
          ? { parentSpanId: span.startOptions.parent.spanId }
          : {}),
        links: [...(span.startOptions.links ?? []), ...span.links].map(
          ({ traceId, spanId }) => ({ traceId, spanId }),
        ),
      })),
    );
};

const withCollecting = (): TracerUnderTest => {
  const tracer = collectingTracer();
  return { tracer, recorded: fromCollecting(tracer) };
};

const withConsole = (): TracerUnderTest => {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => {
    lines.push(line);
  });
  return {
    tracer: consoleTracer({ mode: 'compact' }),
    recorded: () =>
      Promise.resolve(
        lines.map((line) => {
          const span = JSON.parse(line) as {
            name: string;
            traceId: string;
            spanId: string;
            parentSpanId?: string;
            links: SpanContext[];
          };
          return {
            name: span.name,
            traceId: span.traceId,
            spanId: span.spanId,
            ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
            links: span.links.map(({ traceId, spanId }) => ({
              traceId,
              spanId,
            })),
          };
        }),
      ),
  };
};

const withPino = (): TracerUnderTest => {
  const entries: Record<string, unknown>[] = [];
  const destination = {
    write: (line: string) => {
      entries.push(JSON.parse(line) as Record<string, unknown>);
    },
  };
  return {
    tracer: pinoTracer(pino({}, destination)),
    recorded: () =>
      Promise.resolve(
        entries.map((entry) => ({
          name: entry.msg as string,
          traceId: entry.trace_id as string,
          spanId: entry.span_id as string,
          ...(entry.parent_span_id
            ? { parentSpanId: entry.parent_span_id as string }
            : {}),
          links: (
            (entry.links as
              { trace_id: string; span_id: string }[] | undefined) ?? []
          ).map((link) => ({ traceId: link.trace_id, spanId: link.span_id })),
        })),
      ),
  };
};

const tracers: [string, () => TracerUnderTest][] = [
  ['OpenTelemetry', withOtel],
  ['collecting', withCollecting],
  ['console', withConsole],
  ['Pino', withPino],
];

const operation = spanDefinition('test.operation');
const child = spanDefinition('test.child');

const run = async (
  { tracer, recorded }: TracerUnderTest,
  propagation: TracePropagation | undefined,
  start: (scope: ReturnType<typeof ObservabilityScope>) => Promise<void>,
) => {
  await start(ObservabilityScope({ tracer, propagation }));
  const spans = await recorded();
  return (name: string) => spans.find((span) => span.name === name)!;
};

describe.each(tracers)('%s tracer', (_, givenTracer) => {
  it('starts a new trace linked to the parent of a root scope in links mode', async () => {
    const span = await run(givenTracer(), 'links', ({ startScope }) =>
      startScope(operation, () => Promise.resolve(), { parent: upstream }),
    );

    const recorded = span('test.operation');
    expect(recorded.traceId).not.toBe(upstream.traceId);
    expect(recorded.parentSpanId).toBeUndefined();
    expect(recorded.links).toEqual([upstream]);
  });

  for (const propagation of ['propagate', undefined] as const) {
    it(`puts a root scope under its parent with ${propagation ?? 'no'} propagation`, async () => {
      const span = await run(givenTracer(), propagation, ({ startScope }) =>
        startScope(operation, () => Promise.resolve(), { parent: upstream }),
      );

      const recorded = span('test.operation');
      expect(recorded.traceId).toBe(upstream.traceId);
      expect(recorded.parentSpanId).toBe(upstream.spanId);
      expect(recorded.links).toEqual([]);
    });
  }

  it('starts a new trace for a root scope without a parent in links mode', async () => {
    const span = await run(givenTracer(), 'links', ({ startScope }) =>
      startScope(operation, () => Promise.resolve()),
    );

    const recorded = span('test.operation');
    expect(recorded.traceId).toBeTruthy();
    expect(recorded.parentSpanId).toBeUndefined();
  });

  it('records the links passed to a scope', async () => {
    const span = await run(givenTracer(), 'links', ({ startScope }) =>
      startScope(operation, () => Promise.resolve(), { links: [otherTrace] }),
    );

    expect(span('test.operation').links).toEqual([otherTrace]);
  });

  for (const propagation of ['links', 'propagate', undefined] as const) {
    it(`starts a new trace for a root scope with rootContext as its parent inside another span, with ${propagation ?? 'no'} propagation`, async () => {
      const span = await run(givenTracer(), propagation, ({ startScope }) =>
        startScope(operation, () =>
          startScope(child, () => Promise.resolve(), { parent: rootContext }),
        ),
      );

      const recorded = span('test.child');
      expect(recorded.traceId).not.toBe(span('test.operation').traceId);
      expect(recorded.parentSpanId).toBeUndefined();
      expect(recorded.links).toEqual([]);
    });
  }

  it("keeps a child scope in its scope's trace, under its span, in links mode", async () => {
    const span = await run(givenTracer(), 'links', ({ startScope }) =>
      startScope(operation, (scope) =>
        scope.scope(child, () => Promise.resolve()),
      ),
    );

    const root = span('test.operation');
    const recorded = span('test.child');
    expect(recorded.traceId).toBe(root.traceId);
    expect(recorded.parentSpanId).toBe(root.spanId);
    expect(recorded.links).toEqual([]);
  });
});
