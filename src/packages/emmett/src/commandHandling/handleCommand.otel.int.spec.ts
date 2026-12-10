import { trace } from '@opentelemetry/api';
import {
  inMemoryOtelTracing,
  otelAssertions,
  otelTracer,
  type InMemoryOtelTracing,
} from '@event-driven-io/almanac/otel';
import { v4 as uuid } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import { getInMemoryEventStore } from '../eventStore';
import type { TracePropagation } from '../observability';
import { assertNotEqual } from '../testing';
import type { Event } from '../typing';
import { CommandHandler } from './handleCommand';
import { before } from './middleware';

type ItemAdded = Event<'ItemAdded', { productId: string }>;
type Cart = { count: number };

const upstream = { traceId: 'a'.repeat(32), spanId: 'a'.repeat(16) };
const commandSpan = 'emmett.command.handle';

describe('command handler traces with OTel', () => {
  let tracing: InMemoryOtelTracing;

  beforeAll(() => {
    tracing = inMemoryOtelTracing();
  });

  beforeEach(() => tracing.reset());

  afterAll(() => tracing.shutdown());

  const handleInsideRequest = async (
    propagation: TracePropagation | undefined,
  ) => {
    const handle = CommandHandler<Cart, ItemAdded>({
      evolve: (state) => state,
      initialState: () => ({ count: 0 }),
      observability: { tracer: otelTracer('emmett-command-test') },
    });

    await trace
      .getTracer('http-server')
      .startActiveSpan('http.request', async (request) => {
        await handle(
          getInMemoryEventStore(),
          uuid(),
          () => [{ type: 'ItemAdded', data: { productId: 'p1' } }],
          { observability: { parent: upstream, propagation } },
        );
        request.end();
      });

    return tracing.spans();
  };

  it.each(['propagate', undefined] as const)(
    'keeps observability.parent as the parent of the command span with %s propagation',
    async (propagation) => {
      const spans = await handleInsideRequest(propagation);

      otelAssertions
        .spans(spans)
        .hasSingleSpanNamed(commandSpan)
        .hasParent(upstream)
        .hasLinks([]);
    },
  );

  it('turns observability.parent into a link in a new trace with links propagation', async () => {
    const spans = await handleInsideRequest('links');
    const command = spans.find((span) => span.name === commandSpan)!;

    otelAssertions
      .spans(spans)
      .hasSingleSpanNamed(commandSpan)
      .hasNoParent()
      .hasLinks([upstream]);
    assertNotEqual(command.spanContext().traceId, upstream.traceId);
  });

  it("nests a span the decision middleware starts under the step's decide span", async () => {
    const handle = CommandHandler<Cart, ItemAdded>({
      evolve: (state) => state,
      initialState: () => ({ count: 0 }),
      commandType: 'AddItem',
      middleware: {
        decision: [
          before(() =>
            trace
              .getTracer('validation')
              .startActiveSpan('validate', (span) => span.end()),
          ),
        ],
      },
      observability: { tracer: otelTracer('emmett-command-test') },
    });

    await handle(getInMemoryEventStore(), uuid(), () => [
      { type: 'ItemAdded', data: { productId: 'p1' } },
    ]);

    otelAssertions
      .spans(tracing.spans())
      .hasSingleSpanNamed('validate')
      .hasParentSpanNamed('emmett.command.decide AddItem');
  });
});
