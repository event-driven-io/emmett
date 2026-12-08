import { SpanKind, trace } from '@opentelemetry/api';
import { spanDefinition } from '@event-driven-io/almanac';
import {
  inMemoryOtelTracing,
  otelAssertions,
  otelTracer,
  type InMemoryOtelTracing,
} from '@event-driven-io/almanac/otel';
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import type { TracePropagation } from '../observability';
import { assertEqual } from '../testing';
import type { AnyRecordedMessageMetadata } from '../typing';
import { reactor } from './processors';

type ReadableSpan = ReturnType<InMemoryOtelTracing['spans']>[number];

const creationA = { traceId: 'a'.repeat(32), spanId: 'a'.repeat(16) };
const creationB = { traceId: 'b'.repeat(32), spanId: 'b'.repeat(16) };

const messageCreatedIn = (
  type: string,
  creation: { traceId: string; spanId: string },
) => ({
  type,
  data: {},
  kind: 'Event' as const,
  schemaVersion: 1 as const,
  metadata: {
    ...creation,
    messageId: `${type}-1`,
  } as unknown as AnyRecordedMessageMetadata,
});

const batchSpan = 'emmett.processor.handle cart-summary';
const added = 'emmett.processor.message.handle ProductItemAdded';
const removed = 'emmett.processor.message.handle ProductItemRemoved';

const spanNamed = (spans: ReadableSpan[], name: string) =>
  spans.find((span) => span.name === name)!;

describe('processor traces with OTel', () => {
  let tracing: InMemoryOtelTracing;

  beforeAll(() => {
    tracing = inMemoryOtelTracing();
  });

  beforeEach(() => tracing.reset());

  afterAll(() => tracing.shutdown());

  const handleBatch = async (propagation: TracePropagation) => {
    const processor = reactor({
      processorId: 'cart-summary',
      eachMessage: () =>
        trace
          .getTracer('database-driver')
          .startActiveSpan('db.query', (span) => {
            span.end();
            return Promise.resolve();
          }),
      observability: {
        tracer: otelTracer('emmett-processor-test'),
        propagation,
      },
    });

    await processor.start({});
    await processor.handle(
      [
        messageCreatedIn('ProductItemAdded', creationA),
        messageCreatedIn('ProductItemRemoved', creationB),
      ],
      {},
    );
    await processor.close({});

    return tracing.spans();
  };

  it('records a batch in the default propagation as one trace, with each message span linking its creation context', async () => {
    const spans = await handleBatch('links');
    const assertSpans = otelAssertions.spans(spans);
    const batch = spanNamed(spans, batchSpan);

    assertSpans
      .hasSingleSpanNamed(batchSpan)
      .hasKind(SpanKind.CONSUMER)
      .hasNoParent()
      .hasLinks([creationA, creationB]);
    assertSpans
      .hasSingleSpanNamed(added)
      .hasKind(SpanKind.CONSUMER)
      .hasParent(batch.spanContext())
      .hasLinks([creationA]);
    assertSpans
      .hasSingleSpanNamed(removed)
      .hasKind(SpanKind.CONSUMER)
      .hasParent(batch.spanContext())
      .hasLinks([creationB]);
    assertEqual(
      spanNamed(spans, added).spanContext().traceId,
      batch.spanContext().traceId,
    );
  });

  it('records each message span in propagate mode in the trace that created its message, linking the batch span and the creation context', async () => {
    const spans = await handleBatch('propagate');
    const assertSpans = otelAssertions.spans(spans);
    const batch = spanNamed(spans, batchSpan).spanContext();
    const batchLink = { traceId: batch.traceId, spanId: batch.spanId };

    assertSpans.hasSingleSpanNamed(batchSpan).hasLinks([creationA, creationB]);
    assertSpans
      .hasSingleSpanNamed(added)
      .hasParent(creationA)
      .hasLinks([batchLink, creationA]);
    assertSpans
      .hasSingleSpanNamed(removed)
      .hasParent(creationB)
      .hasLinks([batchLink, creationB]);
  });

  it.each(['links', 'propagate'] as const)(
    'nests the spans of other libraries under the message span with %s',
    async (propagation) => {
      const spans = await handleBatch(propagation);

      const queries = spans.filter((span) => span.name === 'db.query');
      assertEqual(queries.length, 2);
      otelAssertions
        .span(queries[0])
        .hasParent(spanNamed(spans, added).spanContext());
      otelAssertions
        .span(queries[1])
        .hasParent(spanNamed(spans, removed).spanContext());
    },
  );

  it.each(['links', 'propagate'] as const)(
    'nests a scope the handler starts under the message span, in the same trace, with no link, with %s',
    async (propagation) => {
      const processor = reactor({
        processorId: 'cart-summary',
        eachMessage: (_message, context) =>
          context.observabilityScope.scope(
            spanDefinition('shop.summary.update'),
            () => Promise.resolve(),
          ),
        observability: {
          tracer: otelTracer('emmett-processor-test'),
          propagation,
        },
      });

      await processor.start({});
      await processor.handle(
        [messageCreatedIn('ProductItemAdded', creationA)],
        {},
      );
      await processor.close({});

      const spans = tracing.spans();
      const message = spanNamed(spans, added).spanContext();
      otelAssertions
        .spans(spans)
        .hasSingleSpanNamed('shop.summary.update')
        .hasParent(message)
        .hasLinks([]);
      assertEqual(
        spanNamed(spans, 'shop.summary.update').spanContext().traceId,
        message.traceId,
      );
    },
  );
});
