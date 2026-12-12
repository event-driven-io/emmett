import { describe, expect, it } from 'vitest';
import { LogEvent } from '../loggers/logger';
import { noopTracer } from './tracer';

describe('noopTracer', () => {
  it('executes the function and returns its result', async () => {
    const tracer = noopTracer();
    const result = await tracer.startSpan('test', () => Promise.resolve(42));
    expect(result).toBe(42);
  });

  it('reads current time from the injected clock', () => {
    const tracer = noopTracer({ clock: { now: () => 98_765 } });
    expect(tracer.now()).toBe(98_765);
  });

  it('passes a noop ActiveSpan with setAttributes and spanContext', async () => {
    const tracer = noopTracer();
    await tracer.startSpan('test', (span) => {
      span.setAttributes({ key: 'value' });
      const ctx = span.spanContext();
      expect(ctx.traceId).toBe('');
      expect(ctx.spanId).toBe('');
      return Promise.resolve();
    });
  });

  it('propagates errors from the wrapped function', async () => {
    const tracer = noopTracer();
    await expect(
      tracer.startSpan('test', () => Promise.reject(new Error('boom'))),
    ).rejects.toThrow('boom');
  });

  it('supports setStatus without throwing', async () => {
    const tracer = noopTracer();
    await tracer.startSpan('test', (span) => {
      span.setStatus({ code: 'error', error: new Error('boom') });
      return Promise.resolve();
    });
  });

  it('supports addLink without throwing', async () => {
    const tracer = noopTracer();
    await tracer.startSpan('test', (span) => {
      span.addLink({ traceId: 'abc', spanId: 'def' });
      return Promise.resolve();
    });
  });

  it('span.log accepts all 7 levels without throwing', async () => {
    const tracer = noopTracer();
    await tracer.startSpan('test', (span) => {
      span.log(
        LogEvent.info('test.order_placed', {
          body: 'OrderPlaced',
          attributes: { orderId: '123' },
        }),
      );
      span.log(
        LogEvent.error('test.operation_failed', {
          body: 'operation failed',
          error: new Error('boom'),
        }),
      );
      span.log(LogEvent.warn('test.degraded', { body: 'degraded' }));
      span.log(LogEvent.debug('test.details', { body: 'details' }));
      span.log(LogEvent.trace('test.verbose', { body: 'verbose' }));
      span.log(LogEvent.fatal('test.critical', { body: 'critical' }));
      span.log(LogEvent.silent('test.shh', { body: 'shh' }));
      return Promise.resolve();
    });
  });
});
