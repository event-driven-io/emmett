import { SpanKind } from '@opentelemetry/api';
import {
  inMemoryOtelTracing,
  otelAssertions,
  otelTracer,
  type InMemoryOtelTracing,
} from '@event-driven-io/almanac/otel';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EmmettAttributes, MessagingAttributes } from '../observability';
import type { Event } from '../typing';
import { getInMemoryEventStore } from './inMemoryEventStore';

type ProductItemAdded = Event<'ProductItemAdded', { productId: string }>;
type ProductItemRemoved = Event<'ProductItemRemoved', { productId: string }>;

describe('in-memory event store create spans with OTel', () => {
  let tracing: InMemoryOtelTracing;

  beforeAll(() => {
    tracing = inMemoryOtelTracing();
  });

  beforeEach(() => tracing.reset());

  afterAll(() => tracing.shutdown());

  it('exports a PRODUCER create span for each appended message as a child of the append span, with the in-memory table and partition', async () => {
    await using eventStore = getInMemoryEventStore({
      observability: { tracer: otelTracer('emmett-event-store-test') },
    });

    await eventStore.appendToStream<ProductItemAdded | ProductItemRemoved>(
      'shopping_cart-123',
      [
        { type: 'ProductItemAdded', data: { productId: 'p-1' } },
        { type: 'ProductItemRemoved', data: { productId: 'p-1' } },
      ],
    );
    const { events } = await eventStore.readStream('shopping_cart-123');

    const spans = tracing.spans();
    for (const [index, type] of [
      'ProductItemAdded',
      'ProductItemRemoved',
    ].entries()) {
      const name = `emmett.stream.message.append ${type}`;
      otelAssertions
        .spans(spans)
        .hasSingleSpanNamed(name)
        .hasParentSpanNamed('emmett.stream.append')
        .hasKind(SpanKind.PRODUCER)
        .hasAttributes({
          [EmmettAttributes.message.type]: type,
          [EmmettAttributes.stream.name]: 'shopping_cart-123',
          [MessagingAttributes.operation.type]: 'create',
          [MessagingAttributes.destination.name]: 'emt:in_memory',
          [MessagingAttributes.destination.partition.id]: 'emt:default',
        });

      const createSpan = spans.find((span) => span.name === name)!;
      expect({
        traceId: events[index]!.metadata.traceId,
        spanId: events[index]!.metadata.spanId,
      }).toEqual({
        traceId: createSpan.spanContext().traceId,
        spanId: createSpan.spanContext().spanId,
      });
    }
  });
});
