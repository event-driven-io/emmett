import { describe, expect, it } from 'vitest';
import { LogEvent } from '../loggers/logger';
import { collectingTracer } from './collectingTracer';
import { assertThatSpans } from './spanAssertions';
import { testObservabilityContextGenerator } from './contextGenerator';

describe('collectingTracer', () => {
  it('uses an injected trace context generator for collected spans', async () => {
    const tracer = collectingTracer({
      contextGenerator: testObservabilityContextGenerator({
        traceIds: ['trace-1'],
        spanIds: ['span-1'],
      }),
    });

    await tracer.startSpan('test-span', (span) => {
      span.log(LogEvent.info('test.hello', { body: 'hello' }));
      return Promise.resolve();
    });

    expect(tracer.spans[0]!.ownContext).toEqual({
      traceId: 'trace-1',
      spanId: 'span-1',
    });
    expect(tracer.spans[0]!.logs[0]!.metadata.traceId).toBe('trace-1');
    expect(tracer.spans[0]!.logs[0]!.metadata.spanId).toBe('span-1');
  });

  it('collects the declared kind', async () => {
    const tracer = collectingTracer();

    await tracer.startSpan('emmett.processor.handle', () => Promise.resolve(), {
      kind: 'consumer',
    });

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('emmett.processor.handle')
      .hasKind('consumer');
  });

  it('collects a span without a kind as internal', async () => {
    const tracer = collectingTracer();

    await tracer.startSpan('emmett.stream.append', () => Promise.resolve());

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('emmett.stream.append')
      .hasKind('internal');
  });

  it('records the error status, error.type and error code set through setStatus', async () => {
    class EmmettError extends Error {
      code = 'VERSION_CONFLICT';
    }
    const error = new EmmettError('boom');
    const tracer = collectingTracer();

    await tracer.startSpan('emmett.command.handle', (span) => {
      span.setStatus({ code: 'error', error });
      return Promise.resolve();
    });

    expect(tracer.spans[0]!.status).toEqual({ code: 'error', error });
    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('emmett.command.handle')
      .hasStatus('error')
      .hasAttributes({
        'error.type': 'EmmettError',
        'almanac.error.code': 'VERSION_CONFLICT',
      });
  });

  it('records error.type _OTHER when setStatus receives a non-Error value', async () => {
    const tracer = collectingTracer();

    await tracer.startSpan('emmett.command.handle', (span) => {
      span.setStatus({ code: 'error', error: 'plain failure' });
      return Promise.resolve();
    });

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('emmett.command.handle')
      .hasStatus('error')
      .hasAttribute('error.type', '_OTHER');
  });

  it('records the error status and error.type of a span whose callback throws', async () => {
    class EmmettError extends Error {}
    const tracer = collectingTracer();

    await expect(
      tracer.startSpan('emmett.command.handle', () =>
        Promise.reject(new EmmettError('boom')),
      ),
    ).rejects.toThrow('boom');

    assertThatSpans(tracer.spans)
      .hasSingleSpanNamed('emmett.command.handle')
      .hasStatus('error')
      .hasAttribute('error.type', 'EmmettError');
  });

  it('keeps structured attribute values', async () => {
    const tracer = collectingTracer();
    const cart = { id: 'cart-1', items: [{ sku: 'shoes', quantity: 2 }] };

    await tracer.startSpan('emmett.stream.append', (span) => {
      span.setAttributes({ 'test.cart': cart, 'test.items': cart.items });
      return Promise.resolve();
    });

    expect(tracer.spans[0]!.attributes).toEqual({
      'test.cart': cart,
      'test.items': cart.items,
    });
  });

  it('preserves ids supplied directly on event metadata', async () => {
    const tracer = collectingTracer({
      contextGenerator: testObservabilityContextGenerator({
        traceIds: ['trace-1'],
        spanIds: ['span-1'],
      }),
    });

    await tracer.startSpan('test-span', (span) => {
      span.log(
        LogEvent(
          'test.manual',
          { body: 'manual' },
          {
            level: 'info',
            traceId: 'event-trace',
            spanId: 'event-span',
          },
        ),
      );
      return Promise.resolve();
    });

    expect(tracer.spans[0]!.logs[0]!.metadata.traceId).toBe('event-trace');
    expect(tracer.spans[0]!.logs[0]!.metadata.spanId).toBe('event-span');
  });

  it('supports trace context generator sequences', async () => {
    const tracer = collectingTracer({
      contextGenerator: testObservabilityContextGenerator({
        traceIds: ['trace-1', 'trace-2'],
        spanIds: ['span-1', 'span-2'],
      }),
    });

    await tracer.startSpan('first', () => Promise.resolve());
    await tracer.startSpan('second', () => Promise.resolve());

    expect(tracer.spans.map((s) => s.ownContext)).toEqual([
      { traceId: 'trace-1', spanId: 'span-1' },
      { traceId: 'trace-2', spanId: 'span-2' },
    ]);
  });

  it('records the error of a span whose function fails and rethrows it', async () => {
    const tracer = collectingTracer();
    const failure = new Error('boom');

    await expect(
      tracer.startSpan('failing-span', () => Promise.reject(failure)),
    ).rejects.toBe(failure);

    expect(tracer.spans[0]!.error).toBe(failure);
  });

  it('records no error for a span whose function succeeds', async () => {
    const tracer = collectingTracer();

    await tracer.startSpan('ok-span', () => Promise.resolve());

    expect(tracer.spans[0]!.error).toBeUndefined();
  });

  it('records error.type as _OTHER when a non-Error value is thrown', async () => {
    const tracer = collectingTracer();
    const failure: unknown = 'string failure';

    await expect(
      tracer.startSpan('failing-span', () =>
        Promise.resolve().then(() => {
          throw failure;
        }),
      ),
    ).rejects.toBe('string failure');

    expect(tracer.spans[0]!.attributes['error.type']).toBe('_OTHER');
  });

  it('seeds defined startOptions.attributes and omits undefined attribute values', async () => {
    const tracer = collectingTracer();

    await tracer.startSpan(
      'attr-span',
      (span) => {
        span.setAttributes({ kept: 'yes', dropped: undefined });
        return Promise.resolve();
      },
      { attributes: { initial: 1, skipped: undefined } },
    );

    expect(tracer.spans[0]!.attributes).toEqual({ initial: 1, kept: 'yes' });
  });
});
