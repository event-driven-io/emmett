import { describe, expect, it } from 'vitest';
import { LogEvent } from '../loggers/logger';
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

  it("tells the time from the first inner tracer's clock", () => {
    const t1 = collectingTracer({ clock: { now: () => 100 } });
    const t2 = collectingTracer({ clock: { now: () => 200 } });

    expect(compositeTracer(t1, t2).now()).toBe(100);
  });

  it('gives each inner tracer the start on its own clock', async () => {
    const t1 = collectingTracer({ clock: { now: () => 100 } });
    const t2 = collectingTracer({ clock: { now: () => 5000 } });

    await compositeTracer(t1, t2).startSpan('test', () => Promise.resolve(), {
      startTime: 70,
    });

    expect(t1.spans[0]!.startOptions.startTime).toBe(70);
    expect(t2.spans[0]!.startOptions.startTime).toBe(4970);
  });

  it('writes a log outside a span to every inner tracer', () => {
    const t1 = collectingTracer();
    const t2 = collectingTracer();
    const event = LogEvent.info('test.logged', { body: 'hello' });

    compositeTracer(t1, t2).log(event);

    expect(t1.logs).toEqual([event]);
    expect(t2.logs).toEqual([event]);
  });

  it('with zero tracers, behaves as noop', async () => {
    const result = await compositeTracer().startSpan('test', () =>
      Promise.resolve(42),
    );
    expect(result).toBe(42);
  });
});
