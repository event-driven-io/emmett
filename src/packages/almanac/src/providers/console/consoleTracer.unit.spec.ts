import assert from 'assert';
import {
  type MockInstance,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { LogEvent } from '../../loggers/logger';
import { testObservabilityContextGenerator } from '../../testing';
import { consoleTracer } from './consoleTracer';
import { ObservabilityScope } from '../../scopes/scope';
import { spanDefinition } from '../../scopes/spanDefinition';

type OtlpSpan = {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Record<string, unknown>;
  status: { code: string; message?: string };
  links: { traceId: string; spanId: string }[];
};

describe('consoleTracer', () => {
  let consoleSpy!: MockInstance<typeof console.log>;

  beforeEach(() => {
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns the result of the span function', async () => {
    const tracer = consoleTracer();
    const result = await tracer.startSpan('test', () => Promise.resolve(42));

    assert.strictEqual(result, 42);
  });

  it('logs an OTLP-shaped span summary after execution', async () => {
    const tracer = consoleTracer();
    await tracer.startSpan('my-span', async () => {});

    assert.strictEqual(consoleSpy.mock.calls.length, 1);
    const [output] = consoleSpy.mock.calls[0] as [string];
    const parsed = JSON.parse(output) as OtlpSpan;
    assert.strictEqual(parsed.name, 'my-span');
  });

  it('span summary includes traceId and spanId from the configured generator', async () => {
    const tracer = consoleTracer({
      contextGenerator: testObservabilityContextGenerator({
        traceIds: 'a'.repeat(32),
        spanIds: 'b'.repeat(16),
      }),
    });
    await tracer.startSpan('my-span', async () => {});

    const [output] = consoleSpy.mock.calls[0] as [string];
    const parsed = JSON.parse(output) as OtlpSpan;
    assert.strictEqual(parsed.traceId, 'a'.repeat(32));
    assert.strictEqual(parsed.spanId, 'b'.repeat(16));
  });

  it('span summary carries start and end unix-nano timestamps', async () => {
    const tracer = consoleTracer();
    await tracer.startSpan('my-span', async () => {});

    const [output] = consoleSpy.mock.calls[0] as [string];
    const parsed = JSON.parse(output) as OtlpSpan;
    assert.ok(/^\d+$/.test(parsed.startTimeUnixNano));
    assert.ok(/^\d+$/.test(parsed.endTimeUnixNano));
    assert.ok(
      BigInt(parsed.endTimeUnixNano) >= BigInt(parsed.startTimeUnixNano),
    );
  });

  it('span summary ends the measured duration after its start', async () => {
    let now = 0;
    const tracer = consoleTracer({ clock: { now: () => now } });
    await tracer.startSpan('my-span', () => {
      now += 12;
      return Promise.resolve();
    });

    const [output] = consoleSpy.mock.calls[0] as [string];
    const parsed = JSON.parse(output) as OtlpSpan;
    assert.strictEqual(
      BigInt(parsed.endTimeUnixNano) - BigInt(parsed.startTimeUnixNano),
      12_000_000n,
    );
  });

  it('span summary measures the duration from the given start reading', async () => {
    let now = 20;
    const tracer = consoleTracer({ clock: { now: () => now } });
    await tracer.startSpan(
      'my-span',
      () => {
        now += 12;
        return Promise.resolve();
      },
      { startTime: 5 },
    );

    const [output] = consoleSpy.mock.calls[0] as [string];
    const parsed = JSON.parse(output) as OtlpSpan;
    assert.strictEqual(
      BigInt(parsed.endTimeUnixNano) - BigInt(parsed.startTimeUnixNano),
      27_000_000n,
    );
  });

  it('span summary measures a scope recorded through recordIf from its own clock reading at the start', async () => {
    let now = 20;
    const tracer = consoleTracer({ clock: { now: () => now } });
    await ObservabilityScope({ tracer }).startScope(
      spanDefinition('test.poll'),
      () => {
        now += 12;
        return Promise.resolve({ items: ['a'] });
      },
      { recordIf: (result) => result.items.length > 0 },
    );

    const [output] = consoleSpy.mock.calls[0] as [string];
    const parsed = JSON.parse(output) as OtlpSpan;
    assert.strictEqual(
      BigInt(parsed.endTimeUnixNano) - BigInt(parsed.startTimeUnixNano),
      12_000_000n,
    );
  });

  it('span summary has status UNSET on success', async () => {
    const tracer = consoleTracer();
    await tracer.startSpan('my-span', async () => {});

    const [output] = consoleSpy.mock.calls[0] as [string];
    const parsed = JSON.parse(output) as OtlpSpan;
    assert.strictEqual(parsed.status.code, 'UNSET');
  });

  it('omits undefined attributes from startSpan options and setAttributes', async () => {
    const tracer = consoleTracer();
    await tracer.startSpan(
      'my-span',
      (span) => {
        span.setAttributes({ present: 'after', omittedLater: undefined });
        return Promise.resolve();
      },
      { attributes: { initial: 'before', omittedInitial: undefined } },
    );

    const [output] = consoleSpy.mock.calls[0] as [string];
    const parsed = JSON.parse(output) as OtlpSpan;
    expect(parsed.attributes).toEqual({
      initial: 'before',
      present: 'after',
    });
    expect('omittedInitial' in parsed.attributes).toBe(false);
    expect('omittedLater' in parsed.attributes).toBe(false);
  });

  it('records error.type _OTHER when a non-Error value is thrown', async () => {
    const tracer = consoleTracer();

    await expect(
      tracer.startSpan('my-span', () => {
        const failure: unknown = 'string failure';
        throw failure;
      }),
    ).rejects.toBe('string failure');

    const [output] = consoleSpy.mock.calls[0] as [string];
    const parsed = JSON.parse(output) as OtlpSpan;
    expect(parsed.status).toEqual({
      code: 'ERROR',
      message: 'string failure',
    });
    expect(parsed.attributes).toEqual({ 'error.type': '_OTHER' });
  });

  it('span summary has status ERROR and error.type after setStatus marks the span failed', async () => {
    class EmmettError extends Error {}
    const tracer = consoleTracer();
    await tracer.startSpan('my-span', (span) => {
      span.setStatus({ code: 'error', error: new EmmettError('boom') });
      return Promise.resolve();
    });

    const [output] = consoleSpy.mock.calls[0] as [string];
    const parsed = JSON.parse(output) as OtlpSpan;
    expect(parsed.status).toEqual({ code: 'ERROR', message: 'boom' });
    expect(parsed.attributes).toEqual({ 'error.type': 'EmmettError' });
  });

  it('span summary names the error code after the span prefix', async () => {
    class EmmettError extends Error {
      code = 'EMT_ERR_CONFLICT';
    }
    const tracer = consoleTracer();
    await tracer.startSpan(
      'my-span',
      (span) => {
        span.setStatus({ code: 'error', error: new EmmettError('boom') });
        return Promise.resolve();
      },
      { attributePrefix: 'emmett' },
    );

    const [output] = consoleSpy.mock.calls[0] as [string];
    const parsed = JSON.parse(output) as OtlpSpan;
    expect(parsed.attributes).toEqual({
      'error.type': 'EmmettError',
      'emmett.error.code': 'EMT_ERR_CONFLICT',
    });
  });

  it('span summary keeps structured attribute values', async () => {
    const tracer = consoleTracer();
    const cart = { id: 'cart-1', items: [{ sku: 'shoes', quantity: 2 }] };
    await tracer.startSpan('my-span', (span) => {
      span.setAttributes({ 'test.cart': cart, 'test.items': cart.items });
      return Promise.resolve();
    });

    const [output] = consoleSpy.mock.calls[0] as [string];
    const parsed = JSON.parse(output) as OtlpSpan;
    expect(parsed.attributes).toEqual({
      'test.cart': cart,
      'test.items': cart.items,
    });
  });

  it('span summary carries parentSpanId from the parent option', async () => {
    const tracer = consoleTracer();
    await tracer.startSpan('my-span', async () => {}, {
      parent: { traceId: 'a'.repeat(32), spanId: 'c'.repeat(16) },
    });

    const [output] = consoleSpy.mock.calls[0] as [string];
    const parsed = JSON.parse(output) as OtlpSpan;
    assert.strictEqual(parsed.parentSpanId, 'c'.repeat(16));
  });

  describe('logs inline by default', () => {
    it('logs span events before the span summary', async () => {
      const tracer = consoleTracer({ logLevel: 'info' });
      await tracer.startSpan('my-span', (span) => {
        span.log(
          LogEvent.info('test.hello_from_span', { body: 'hello from span' }),
        );
        return Promise.resolve();
      });

      assert.strictEqual(consoleSpy.mock.calls.length, 2);
      const [firstOutput] = consoleSpy.mock.calls[0] as [string];
      const firstParsed = JSON.parse(firstOutput) as {
        severityText: string;
        body: string;
      };
      assert.strictEqual(firstParsed.severityText, 'INFO');
      assert.strictEqual(firstParsed.body, 'hello from span');
    });

    it('logs written outside a span carry no trace_id or span_id', () => {
      const tracer = consoleTracer({ logLevel: 'info' });

      tracer.log(LogEvent.info('test.logged', { body: 'hello' }));

      assert.strictEqual(consoleSpy.mock.calls.length, 1);
      const [output] = consoleSpy.mock.calls[0] as [string];
      const log = JSON.parse(output) as {
        body: string;
        traceId?: string;
        spanId?: string;
      };
      assert.strictEqual(log.body, 'hello');
      assert.strictEqual(log.traceId, undefined);
      assert.strictEqual(log.spanId, undefined);
    });

    it('logs carry the span trace_id and span_id', async () => {
      const tracer = consoleTracer({
        logLevel: 'info',
        contextGenerator: testObservabilityContextGenerator({
          traceIds: 'c'.repeat(32),
          spanIds: 'd'.repeat(16),
        }),
      });
      await tracer.startSpan('my-span', (span) => {
        span.log(
          LogEvent.info('test.hello_from_span', { body: 'hello from span' }),
        );
        return Promise.resolve();
      });

      const [logOutput] = consoleSpy.mock.calls[0] as [string];
      const [summaryOutput] = consoleSpy.mock.calls[1] as [string];
      const log = JSON.parse(logOutput) as {
        traceId: string;
        spanId: string;
      };
      const summary = JSON.parse(summaryOutput) as OtlpSpan;
      assert.strictEqual(log.traceId, summary.traceId);
      assert.strictEqual(log.spanId, summary.spanId);
      assert.strictEqual(log.traceId, 'c'.repeat(32));
      assert.strictEqual(log.spanId, 'd'.repeat(16));
    });
  });

  it('drops debug span logs when no logLevel is set', async () => {
    const tracer = consoleTracer();
    await tracer.startSpan('my-span', (span) => {
      span.log(LogEvent.debug('test.cache_miss', { body: 'cache miss' }));
      return Promise.resolve();
    });

    assert.strictEqual(consoleSpy.mock.calls.length, 1);
    const [output] = consoleSpy.mock.calls[0] as [string];
    assert.strictEqual((JSON.parse(output) as OtlpSpan).name, 'my-span');
  });

  describe('suppressLogs: true', () => {
    it('suppresses logs, only logs span summary', async () => {
      const tracer = consoleTracer({ suppressLogs: true });
      await tracer.startSpan('my-span', (span) => {
        span.log(
          LogEvent.info('test.this_should_not_appear', {
            body: 'this should not appear',
          }),
        );
        return Promise.resolve();
      });

      assert.strictEqual(consoleSpy.mock.calls.length, 1);
      const [output] = consoleSpy.mock.calls[0] as [string];
      const parsed = JSON.parse(output) as OtlpSpan;
      assert.strictEqual(parsed.name, 'my-span');
    });
  });

  describe('error handling', () => {
    it('propagates exception from span function', async () => {
      const tracer = consoleTracer();
      await assert.rejects(
        () =>
          tracer.startSpan('failing-span', () =>
            Promise.reject(new Error('failure')),
          ),
        (err: Error) => {
          assert.strictEqual(err.message, 'failure');
          return true;
        },
      );
    });

    it('logs span summary with ERROR status when span throws', async () => {
      const tracer = consoleTracer();
      await assert.rejects(() =>
        tracer.startSpan('failing-span', () =>
          Promise.reject(new Error('failure')),
        ),
      );

      assert.strictEqual(consoleSpy.mock.calls.length, 1);
      const [output] = consoleSpy.mock.calls[0] as [string];
      const parsed = JSON.parse(output) as OtlpSpan;
      assert.strictEqual(parsed.name, 'failing-span');
      assert.strictEqual(parsed.status.code, 'ERROR');
      assert.strictEqual(parsed.status.message, 'failure');
    });
  });

  describe('pretty mode', () => {
    it('logs span summary with indentation', async () => {
      const tracer = consoleTracer({ mode: 'pretty' });
      await tracer.startSpan('my-span', async () => {});

      const [output] = consoleSpy.mock.calls[0] as [string];
      assert.ok(output.includes('\n'));
      const parsed = JSON.parse(output) as OtlpSpan;
      assert.strictEqual(parsed.name, 'my-span');
    });
  });

  describe('simple mode', () => {
    it('logs span summary as [span] name (duration in seconds)', async () => {
      let now = 0;
      const tracer = consoleTracer({
        mode: 'simple',
        clock: { now: () => now },
      });
      await tracer.startSpan('my-span', () => {
        now += 12;
        return Promise.resolve();
      });

      const [output] = consoleSpy.mock.calls[0] as [string];
      assert.strictEqual(output, '[span] my-span (0.012s)');
    });

    it('prints the span attributes after the duration', async () => {
      let now = 0;
      const tracer = consoleTracer({
        mode: 'simple',
        clock: { now: () => now },
      });
      await tracer.startSpan(
        'test.lock.acquire',
        (span) => {
          span.setAttributes({ 'test.lock.result': 'acquired' });
          now += 2;
          return Promise.resolve();
        },
        {
          attributes: {
            'test.processor.id': 'carts',
            'test.reason': 'held by other',
            'test.event_types': ['CartOpened'],
            'test.count': 2,
          },
        },
      );

      const [output] = consoleSpy.mock.calls[0] as [string];
      assert.strictEqual(
        output,
        '[span] test.lock.acquire (0.002s) test.processor.id=carts test.reason="held by other" test.event_types=["CartOpened"] test.count=2 test.lock.result=acquired',
      );
    });

    it('marks a failed span before its attributes', async () => {
      const tracer = consoleTracer({
        mode: 'simple',
        clock: { now: () => 0 },
      });
      await expect(
        tracer.startSpan(
          'test.operation',
          () => Promise.reject(new Error('boom')),
          { attributes: { 'test.id': 'op-1' } },
        ),
      ).rejects.toThrow('boom');

      const [output] = consoleSpy.mock.calls[0] as [string];
      assert.strictEqual(
        output,
        '[span] test.operation (0s) [failed] test.id=op-1 error.type=Error',
      );
    });

    it('prints structured attribute values as JSON', async () => {
      const tracer = consoleTracer({
        mode: 'simple',
        clock: { now: () => 0 },
      });
      await tracer.startSpan('test.operation', (span) => {
        span.setAttributes({ 'test.items': [{ sku: 'shoes', quantity: 2 }] });
        return Promise.resolve();
      });

      const [output] = consoleSpy.mock.calls[0] as [string];
      assert.strictEqual(
        output,
        '[span] test.operation (0s) test.items=[{"sku":"shoes","quantity":2}]',
      );
    });
  });
});
