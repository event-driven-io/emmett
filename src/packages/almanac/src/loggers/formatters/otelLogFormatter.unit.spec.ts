import { describe, expect, it } from 'vitest';
import { ObservabilityScope } from '../../scopes/scope';
import { spanDefinition } from '../../scopes/spanDefinition';
import { noopTracer } from '../../tracers/tracer';
import { LogEvent } from '../logger';
import {
  OtelLogFormatter,
  severityNumberFor,
  severityTextFor,
} from './otelLogFormatter';

describe('severity helpers', () => {
  it('maps each level to its OTel severity number', () => {
    expect(severityNumberFor('trace')).toBe(1);
    expect(severityNumberFor('debug')).toBe(5);
    expect(severityNumberFor('info')).toBe(9);
    expect(severityNumberFor('warn')).toBe(13);
    expect(severityNumberFor('error')).toBe(17);
    expect(severityNumberFor('fatal')).toBe(21);
    expect(severityNumberFor('silent')).toBe(0);
  });

  it('maps each level to its uppercase severity text', () => {
    expect(severityTextFor('info')).toBe('INFO');
    expect(severityTextFor('error')).toBe('ERROR');
  });
});

describe('OtelLogFormatter', () => {
  it('keeps trace and span ids native and puts correlation and causation ids in attributes', () => {
    const event = LogEvent.info(
      'test.order_placed',
      { body: 'order placed', attributes: { orderId: 'o1' } },
      {
        timestamp: 1,
        traceId: 'trace-1',
        spanId: 'span-1',
        correlationId: 'corr-1',
        causationId: 'cause-1',
      },
    );

    expect(OtelLogFormatter.toOtelLog(event)).toEqual({
      timestamp: 1,
      severityNumber: 9,
      severityText: 'INFO',
      eventName: 'test.order_placed',
      traceId: 'trace-1',
      spanId: 'span-1',
      body: 'order placed',
      attributes: {
        orderId: 'o1',
        'almanac.message.correlation_id': 'corr-1',
        'almanac.message.causation_id': 'cause-1',
      },
    });
  });

  it('writes correlation ids of a scope log under the scope prefix', async () => {
    const logged: LogEvent[] = [];
    const scope = ObservabilityScope({
      tracer: noopTracer(),
      logger: (event) => logged.push(event),
    });

    await scope.startScope(
      spanDefinition('almanac.test.run'),
      (s) => {
        s.log(LogEvent.info('almanac.test.run.started', {}));
        return Promise.resolve();
      },
      { context: { correlationId: 'corr-1', causationId: 'cause-1' } },
    );

    expect(OtelLogFormatter.toOtelLog(logged[0]!).attributes).toEqual({
      'almanac.message.correlation_id': 'corr-1',
      'almanac.message.causation_id': 'cause-1',
    });
  });

  it('uses the error class name as exception.type for a subclass that does not set name', () => {
    class OrderNotFound extends Error {}
    const event = LogEvent.error('test.order_failed', {
      body: 'order failed',
      error: new OrderNotFound('boom'),
    });

    expect(OtelLogFormatter.toOtelLog(event).attributes).toMatchObject({
      'exception.type': 'OrderNotFound',
    });
  });

  it('uses the error name as exception.type when the error is not an Error instance', () => {
    const event = LogEvent(
      'order.failed',
      {
        body: 'order failed',
        error: { name: 'OrderNotFound', message: 'boom' },
      },
      { level: 'error' },
    );

    expect(OtelLogFormatter.toOtelLog(event).attributes).toMatchObject({
      'exception.type': 'OrderNotFound',
    });
  });
});
