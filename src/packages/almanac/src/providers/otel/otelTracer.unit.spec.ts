import { resetOtelGlobals } from './otelTesting';
import {
  TracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import { SeverityNumber, logs } from '@opentelemetry/api';
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from '@opentelemetry/sdk-logs';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LogEvent, logger } from '../../loggers';
import { ObservabilityScope } from '../../scopes/scope';
import { spanDefinition } from '../../scopes/spanDefinition';
import { otelLogger } from './otelLogger';
import { otelAssertions } from './otelTesting';
import { otelTracer } from './otelTracer';

describe('otelTracer', () => {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter: exporter })],
  });

  const logExporter = new InMemoryLogRecordExporter();
  const loggerProvider = new LoggerProvider({
    processors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
  });

  beforeAll(() => {
    resetOtelGlobals();
    trace.setGlobalTracerProvider(provider);
    logs.setGlobalLoggerProvider(loggerProvider);
  });

  beforeEach(() => {
    exporter.reset();
    logExporter.reset();
  });

  it('creates a span via OTel API', async () => {
    const tracer = otelTracer();
    await tracer.startSpan('test-span', () => Promise.resolve());

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.name).toBe('test-span');
  });

  it('reads current time from the injected clock', () => {
    const tracer = otelTracer('almanac', { clock: { now: () => 123_456 } });

    expect(tracer.now()).toBe(123_456);
  });

  it('uses an injected tracer instead of the global provider', async () => {
    const injectedExporter = new InMemorySpanExporter();
    const injectedProvider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter: injectedExporter })],
    });

    const tracer = otelTracer('almanac', {
      tracer: injectedProvider.getTracer('injected'),
    });
    await tracer.startSpan('injected-span', () => Promise.resolve());

    expect(injectedExporter.getFinishedSpans().map((s) => s.name)).toContain(
      'injected-span',
    );
    expect(exporter.getFinishedSpans().map((s) => s.name)).not.toContain(
      'injected-span',
    );
  });

  it('uses an injected tracerProvider instead of the global provider', async () => {
    const injectedExporter = new InMemorySpanExporter();
    const injectedProvider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter: injectedExporter })],
    });

    const tracer = otelTracer('almanac', {
      tracerProvider: injectedProvider,
    });
    await tracer.startSpan('provider-span', () => Promise.resolve());

    expect(injectedExporter.getFinishedSpans().map((s) => s.name)).toContain(
      'provider-span',
    );
    expect(exporter.getFinishedSpans().map((s) => s.name)).not.toContain(
      'provider-span',
    );
  });

  it('falls back to the global tracer when none is injected', async () => {
    const tracer = otelTracer();
    await tracer.startSpan('global-span', () => Promise.resolve());

    expect(exporter.getFinishedSpans().map((s) => s.name)).toContain(
      'global-span',
    );
  });

  it('setAttributes maps to OTel span.setAttribute', async () => {
    const tracer = otelTracer();
    await tracer.startSpan('test-span', (span) => {
      span.setAttributes({ 'foo.bar': 'baz', count: 42 });
      return Promise.resolve();
    });

    const span = exporter.getFinishedSpans()[0]!;
    expect(span.attributes['foo.bar']).toBe('baz');
    expect(span.attributes['count']).toBe(42);
  });

  it('records attributes passed in startSpan options', async () => {
    const tracer = otelTracer();
    await tracer.startSpan('test-span', () => Promise.resolve(), {
      attributes: { 'foo.bar': 'baz', count: 42 },
    });

    const span = exporter.getFinishedSpans()[0]!;
    expect(span.attributes['foo.bar']).toBe('baz');
    expect(span.attributes['count']).toBe(42);
  });

  it('spanContext returns real OTel traceId and spanId', async () => {
    const tracer = otelTracer();
    let capturedContext: { traceId: string; spanId: string } | undefined;

    await tracer.startSpan('test-span', (span) => {
      capturedContext = span.spanContext();
      return Promise.resolve();
    });

    expect(capturedContext!.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(capturedContext!.spanId).toMatch(/^[0-9a-f]{16}$/);
  });

  it('nested startSpan creates parent-child relationship', async () => {
    const tracer = otelTracer();
    await tracer.startSpan('outer', async (outer) => {
      await tracer.startSpan('inner', () => Promise.resolve(), {
        parent: outer.spanContext(),
        propagation: 'propagate',
      });
    });

    const spans = exporter.getFinishedSpans();
    const outer = spans.find((s) => s.name === 'outer')!;
    const inner = spans.find((s) => s.name === 'inner')!;

    expect(inner.parentSpanContext?.spanId).toBe(outer.spanContext().spanId);
  });

  it('lifts the reserved eventName key into the logged event', async () => {
    const tracer = otelTracer('almanac', { logger: otelLogger() });
    await tracer.startSpan('test-span', (span) => {
      span.log(
        LogEvent.info('user.registered', { attributes: { userId: 'u1' } }),
      );
      return Promise.resolve();
    });

    otelAssertions
      .logs(logExporter.getFinishedLogRecords())
      .haveLogNamed('user.registered')
      .hasSeverity(SeverityNumber.INFO)
      .hasAttribute('userId', 'u1');
  });

  it('does not synthesize span context for standalone OTel logger logs', () => {
    const log = otelLogger();

    log(LogEvent.info('test.standalone', { body: 'standalone' }));

    otelAssertions
      .logs(logExporter.getFinishedLogRecords())
      .haveLogWithBody('standalone');
    expect(logExporter.getFinishedLogRecords()[0]!.spanContext).toBeUndefined();
  });

  it('OTel logger puts correlation and causation ids in attributes', () => {
    const log = otelLogger();

    log(
      LogEvent.info(
        'test.order_placed',
        { body: 'order placed', attributes: { orderId: 'o1' } },
        {
          correlationId: 'corr-1',
          causationId: 'cause-1',
        },
      ),
    );

    expect(logExporter.getFinishedLogRecords()[0]!.attributes).toEqual({
      orderId: 'o1',
      'almanac.message.correlation_id': 'corr-1',
      'almanac.message.causation_id': 'cause-1',
    });
  });

  it('OTel logger writes correlation ids of a scope log under the scope prefix', async () => {
    const scope = ObservabilityScope({
      tracer: otelTracer(),
      logger: otelLogger(),
      attributePrefix: 'emmett',
    });

    await scope.startScope(
      spanDefinition('emmett.command.handle'),
      (s) => {
        s.log(LogEvent.info('emmett.command.handle.validated', {}));
        return Promise.resolve();
      },
      { context: { correlationId: 'corr-1', causationId: 'cmd-1' } },
    );

    const attributes = logExporter.getFinishedLogRecords()[0]!.attributes;
    expect(attributes).toEqual({
      'emmett.message.correlation_id': 'corr-1',
      'emmett.message.causation_id': 'cmd-1',
    });
  });

  it('OTel logger uses the error class name as exception.type for a subclass that does not set name', () => {
    class OrderNotFound extends Error {}
    const log = otelLogger();

    log(
      LogEvent.error('test.order_failed', {
        body: 'order failed',
        error: new OrderNotFound('boom'),
      }),
    );

    expect(
      logExporter.getFinishedLogRecords()[0]!.attributes['exception.type'],
    ).toBe('OrderNotFound');
  });

  it('OTel logger uses the error name as exception.type when the error is not an Error instance', () => {
    const log = otelLogger();

    log(
      LogEvent(
        'order.failed',
        {
          body: 'order failed',
          error: { name: 'OrderNotFound', message: 'boom' },
        },
        { level: 'error' },
      ),
    );

    expect(
      logExporter.getFinishedLogRecords()[0]!.attributes['exception.type'],
    ).toBe('OrderNotFound');
  });

  it('drops debug logs from the OTel logger when no minLevel is set', () => {
    const log = otelLogger();

    log(LogEvent.debug('test.cache_miss', { body: 'cache miss' }));
    log(LogEvent.info('test.standalone', { body: 'standalone' }));

    expect(
      logExporter.getFinishedLogRecords().map((record) => record.body),
    ).toEqual(['standalone']);
  });

  it('stamps injected loggers with the OTel span context', async () => {
    const logs: LogEvent[] = [];
    const log = logger({ log: (event) => logs.push(event) });
    const tracer = otelTracer('almanac', { logger: log });

    await tracer.startSpan('test-span', (span) => {
      span.log(LogEvent.info('test.inside_span', { body: 'inside span' }));
      return Promise.resolve();
    });

    const span = exporter.getFinishedSpans()[0]!;
    expect(logs[0]!.data.body).toBe('inside span');
    expect(logs[0]!.metadata.traceId).toBe(span.spanContext().traceId);
    expect(logs[0]!.metadata.spanId).toBe(span.spanContext().spanId);
  });

  it('a failed span writes no log record', async () => {
    const tracer = otelTracer('almanac', { logger: otelLogger() });
    await expect(
      tracer.startSpan('failing-span', () => Promise.reject(new Error('boom'))),
    ).rejects.toThrow('boom');

    expect(logExporter.getFinishedLogRecords()).toEqual([]);
  });

  it('a failed span has error status, error.type and the message as description', async () => {
    class OrderNotFound extends Error {}
    const tracer = otelTracer();
    await expect(
      tracer.startSpan('failing-span', () =>
        Promise.reject(new OrderNotFound('something went wrong')),
      ),
    ).rejects.toThrow('something went wrong');

    const span = exporter.getFinishedSpans()[0]!;
    expect(span.status).toEqual({
      code: SpanStatusCode.ERROR,
      message: 'something went wrong',
    });
    expect(span.attributes).toEqual({ 'error.type': 'OrderNotFound' });
  });

  it('uses the constructor name as error.type and sets almanac.error.code when the error has a code', async () => {
    class OrderNotFound extends Error {
      code = 'ORDER_NOT_FOUND';
    }
    const tracer = otelTracer();
    await expect(
      tracer.startSpan('failing-span', () =>
        Promise.reject(new OrderNotFound('something went wrong')),
      ),
    ).rejects.toThrow('something went wrong');

    const span = exporter.getFinishedSpans()[0]!;
    expect(span.attributes).toEqual({
      'error.type': 'OrderNotFound',
      'almanac.error.code': 'ORDER_NOT_FOUND',
    });
  });

  it('does not set almanac.error.code when the error has an empty code', async () => {
    class OrderNotFound extends Error {
      code = '';
    }
    const tracer = otelTracer();
    await expect(
      tracer.startSpan('failing-span', () =>
        Promise.reject(new OrderNotFound('something went wrong')),
      ),
    ).rejects.toThrow('something went wrong');

    const span = exporter.getFinishedSpans()[0]!;
    expect(span.attributes).toEqual({ 'error.type': 'OrderNotFound' });
  });

  it('does not set almanac.error.code when the error code is not a string', async () => {
    class OrderNotFound extends Error {
      code = 404;
    }
    const tracer = otelTracer();
    await expect(
      tracer.startSpan('failing-span', () =>
        Promise.reject(new OrderNotFound('something went wrong')),
      ),
    ).rejects.toThrow('something went wrong');

    const span = exporter.getFinishedSpans()[0]!;
    expect(span.attributes).toEqual({ 'error.type': 'OrderNotFound' });
  });

  it('a span failed with a non-Error value has error.type _OTHER', async () => {
    const tracer = otelTracer();
    await expect(
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      tracer.startSpan('failing-span', () => Promise.reject('boom')),
    ).rejects.toBe('boom');

    const span = exporter.getFinishedSpans()[0]!;
    expect(span.status).toEqual({
      code: SpanStatusCode.ERROR,
      message: 'boom',
    });
    expect(span.attributes).toEqual({ 'error.type': '_OTHER' });
  });

  it('a successful span has no error.type and keeps status unset', async () => {
    const tracer = otelTracer();
    await tracer.startSpan('ok-span', () => Promise.resolve());

    const span = exporter.getFinishedSpans()[0]!;
    expect(span.status).toEqual({ code: SpanStatusCode.UNSET });
    expect(span.attributes).toEqual({});
  });

  it('passes links at span creation', async () => {
    const linkTraceId = 'a'.repeat(32);
    const linkSpanId = 'b'.repeat(16);
    const tracer = otelTracer();

    await tracer.startSpan('linked-span', () => Promise.resolve(), {
      links: [{ traceId: linkTraceId, spanId: linkSpanId }],
    });

    const span = exporter.getFinishedSpans()[0]!;
    expect(span.links).toHaveLength(1);
    expect(span.links[0]!.context.traceId).toBe(linkTraceId);
    expect(span.links[0]!.context.spanId).toBe(linkSpanId);
  });

  it('propagation=propagate with parent creates child span', async () => {
    const parentTraceId = 'c'.repeat(32);
    const parentSpanId = 'd'.repeat(16);
    const tracer = otelTracer();

    await tracer.startSpan('child-span', () => Promise.resolve(), {
      parent: { traceId: parentTraceId, spanId: parentSpanId },
      propagation: 'propagate',
    });

    const span = exporter.getFinishedSpans()[0]!;
    expect(span.parentSpanContext?.spanId).toBe(parentSpanId);
    expect(span.parentSpanContext?.traceId).toBe(parentTraceId);
  });

  it('propagation=links with parent creates child span and no link', async () => {
    const parentTraceId = 'e'.repeat(32);
    const parentSpanId = 'f'.repeat(16);
    const tracer = otelTracer();

    await tracer.startSpan('child-span', () => Promise.resolve(), {
      parent: { traceId: parentTraceId, spanId: parentSpanId },
      propagation: 'links',
    });

    const span = exporter.getFinishedSpans()[0]!;
    expect(span.parentSpanContext?.spanId).toBe(parentSpanId);
    expect(span.parentSpanContext?.traceId).toBe(parentTraceId);
    expect(span.links).toHaveLength(0);
  });

  it('propagation=links without parent starts a new trace under an active span', async () => {
    const tracer = otelTracer();

    await tracer.startSpan('caller', () =>
      tracer.startSpan('root-span', () => Promise.resolve(), {
        propagation: 'links',
      }),
    );

    const span = exporter
      .getFinishedSpans()
      .find((s) => s.name === 'root-span')!;
    expect(span.parentSpanContext).toBeUndefined();
  });
});
