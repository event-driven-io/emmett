import { describe, expect, it } from 'vitest';
import { collectingTracer } from '../testing';
import { compositeTracer } from './compositeTracer';

describe('compositeTracer', () => {
  it('calls startSpan on all inner tracers and returns the function result', async () => {
    const t1 = collectingTracer();
    const t2 = collectingTracer();

    const result = await compositeTracer(t1, t2).startSpan('test', () =>
      Promise.resolve(42),
    );

    expect(result).toBe(42);
    expect(t1.spans.map((s) => s.name)).toContain('test');
    expect(t2.spans.map((s) => s.name)).toContain('test');
  });

  it('propagates errors from the wrapped function', async () => {
    const t1 = collectingTracer();
    const t2 = collectingTracer();

    await expect(
      compositeTracer(t1, t2).startSpan('test', () =>
        Promise.reject(new Error('boom')),
      ),
    ).rejects.toThrow('boom');
  });

  it('forwards setStatus to every inner tracer', async () => {
    const t1 = collectingTracer();
    const t2 = collectingTracer();
    const error = new Error('boom');

    await compositeTracer(t1, t2).startSpan('test', (span) => {
      span.setStatus({ code: 'error', error });
      return Promise.resolve();
    });

    expect(t1.spans[0]!.status).toEqual({ code: 'error', error });
    expect(t2.spans[0]!.status).toEqual({ code: 'error', error });
  });

  it('forwards the kind to every inner tracer', async () => {
    const t1 = collectingTracer();
    const t2 = collectingTracer();

    await compositeTracer(t1, t2).startSpan('test', () => Promise.resolve(), {
      kind: 'producer',
    });

    expect(t1.spans[0]!.startOptions.kind).toBe('producer');
    expect(t2.spans[0]!.startOptions.kind).toBe('producer');
  });

  it('with zero tracers, behaves as noop', async () => {
    const result = await compositeTracer().startSpan('test', () =>
      Promise.resolve(42),
    );
    expect(result).toBe(42);
  });
});
