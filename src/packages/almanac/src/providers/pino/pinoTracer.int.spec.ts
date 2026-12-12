import { spanDefinition } from '../../scopes/spanDefinition';
import pino from 'pino';
import pinoTest from 'pino-test';
import { describe, expect, it } from 'vitest';
import { LogEvent } from '../../loggers/logger';
import { ObservabilityScope } from '../../scopes/scope';
import { pinoTracer } from './pinoTracer';

describe('pinoTracer', () => {
  it('logs command.handle scope with all attributes and its duration in seconds on success', async () => {
    let now = 0;
    const stream = pinoTest.sink();
    const logger = pino(stream);
    const tracer = pinoTracer(logger, { clock: { now: () => now } });
    const scope = ObservabilityScope({ tracer, attributePrefix: 'emmett' });

    await scope.startScope(spanDefinition('command.handle'), (s) => {
      s.setAttributes({
        'emmett.scope.type': 'command',
        'messaging.system.name': 'emmett',
        'messaging.destination.name': 'orders-stream',
        'emmett.stream.name': 'orders-stream',
      });
      s.setAttributes({
        'emmett.command.status': 'success',
        'emmett.command.event.count': 1,
        'emmett.command.event.types': ['OrderPlaced'],
        'emmett.stream.version.before': 0,
        'emmett.stream.version.after': 1,
        error: false,
      });
      now += 1500;
      return Promise.resolve();
    });

    await pinoTest.once(stream, (received: Record<string, unknown>) => {
      expect(received).toMatchObject({
        msg: 'command.handle',
        level: 30,
        'emmett.scope.main': true,
        'emmett.scope.type': 'command',
        'messaging.system.name': 'emmett',
        'messaging.destination.name': 'orders-stream',
        'emmett.stream.name': 'orders-stream',
        'emmett.command.status': 'success',
        'emmett.command.event.count': 1,
        'emmett.command.event.types': ['OrderPlaced'],
        'emmett.stream.version.before': 0,
        'emmett.stream.version.after': 1,
        error: false,
        'otel.status_code': 'UNSET',
        'almanac.span.duration': 1.5,
      });
    });
  });

  it('logs command.validated event within command.handle scope', async () => {
    const stream = pinoTest.sink();
    const logger = pino(stream);
    const tracer = pinoTracer(logger);
    const scope = ObservabilityScope({ tracer, attributePrefix: 'emmett' });

    await scope.startScope(spanDefinition('command.handle'), (s) => {
      s.setAttributes({
        'emmett.scope.type': 'command',
        'messaging.system.name': 'emmett',
        'emmett.stream.name': 'orders-stream',
      });
      s.log(
        LogEvent.info('command.validated', {
          body: 'command.validated',
          attributes: { 'emmett.command.type': 'PlaceOrder' },
        }),
      );
      s.setAttributes({ 'emmett.command.status': 'success', error: false });
      return Promise.resolve();
    });

    await pinoTest.consecutive(stream, [
      (received: Record<string, unknown>) => {
        expect(received).toMatchObject({
          msg: 'command.validated',
          level: 30,
          'emmett.command.type': 'PlaceOrder',
          'almanac.span.name': 'command.handle',
        });
      },
      (received: Record<string, unknown>) => {
        expect(received).toMatchObject({
          msg: 'command.handle',
          level: 30,
          'emmett.scope.main': true,
          'emmett.scope.type': 'command',
          'messaging.system.name': 'emmett',
          'emmett.stream.name': 'orders-stream',
          'emmett.command.status': 'success',
          error: false,
          'otel.status_code': 'UNSET',
          'almanac.span.duration': expect.any(Number) as unknown,
        });
      },
    ]);
  });

  it('omits undefined attributes from startSpan options and setAttributes', async () => {
    const stream = pinoTest.sink();
    const logger = pino(stream);
    const tracer = pinoTracer(logger);

    await tracer.startSpan(
      'test.operation',
      (span) => {
        span.setAttributes({ kept: 'after', omittedLater: undefined });
        return Promise.resolve();
      },
      { attributes: { initial: 'before', omittedInitial: undefined } },
    );

    await pinoTest.once(stream, (received: Record<string, unknown>) => {
      expect(received).toMatchObject({
        msg: 'test.operation',
        initial: 'before',
        kept: 'after',
      });
      expect('omittedInitial' in received).toBe(false);
      expect('omittedLater' in received).toBe(false);
    });
  });

  it('logs command.handle failure with all exception attributes', async () => {
    const stream = pinoTest.sink();
    const logger = pino(stream);
    const tracer = pinoTracer(logger);
    const scope = ObservabilityScope({ tracer, attributePrefix: 'emmett' });
    const error = new Error('stream version conflict');

    await expect(
      scope.startScope(spanDefinition('command.handle'), (s) => {
        s.setAttributes({
          'emmett.scope.type': 'command',
          'messaging.system.name': 'emmett',
          'emmett.stream.name': 'orders-stream',
        });
        s.setAttributes({
          'emmett.command.status': 'failure',
          error: true,
          'exception.message': error.message,
          'exception.type': 'error',
        });
        s.log(LogEvent.error('test.failed', { error }));
        throw error;
      }),
    ).rejects.toThrow('stream version conflict');

    await pinoTest.consecutive(stream, [
      (received: Record<string, unknown>) => {
        expect(received).toMatchObject({
          msg: 'stream version conflict',
          level: 50,
          'almanac.span.name': 'command.handle',
          err: expect.objectContaining({
            message: 'stream version conflict',
          }) as unknown,
        });
      },
      (received: Record<string, unknown>) => {
        expect(received).toMatchObject({
          msg: 'command.handle',
          level: 50,
          'emmett.scope.main': true,
          'emmett.scope.type': 'command',
          'messaging.system.name': 'emmett',
          'emmett.stream.name': 'orders-stream',
          'emmett.command.status': 'failure',
          error: true,
          'exception.message': 'stream version conflict',
          'exception.type': 'error',
          'otel.status_code': 'ERROR',
          'almanac.span.duration': expect.any(Number) as unknown,
          err: expect.objectContaining({
            message: 'stream version conflict',
          }) as unknown,
        });
      },
    ]);
  });

  it('logs processor.handle scope with all processor attributes', async () => {
    const stream = pinoTest.sink();
    const logger = pino(stream);
    const tracer = pinoTracer(logger);
    const scope = ObservabilityScope({ tracer, attributePrefix: 'emmett' });

    await scope.startScope(spanDefinition('processor.handle'), (s) => {
      s.setAttributes({
        'emmett.scope.type': 'processor',
        'emmett.processor.id': 'orders-processor',
        'emmett.processor.type': 'projector',
        'emmett.processor.batch.size': 2,
        'emmett.processor.event_types': ['OrderPlaced', 'OrderCancelled'],
        'messaging.system.name': 'emmett',
        'messaging.batch.message_count': 2,
        'emmett.processor.checkpoint.before': 10,
      });
      return Promise.resolve();
    });

    await pinoTest.once(stream, (received: Record<string, unknown>) => {
      expect(received).toMatchObject({
        msg: 'processor.handle',
        level: 30,
        'emmett.scope.main': true,
        'emmett.scope.type': 'processor',
        'emmett.processor.id': 'orders-processor',
        'emmett.processor.type': 'projector',
        'emmett.processor.batch.size': 2,
        'emmett.processor.event_types': ['OrderPlaced', 'OrderCancelled'],
        'messaging.system.name': 'emmett',
        'messaging.batch.message_count': 2,
        'emmett.processor.checkpoint.before': 10,
        'otel.status_code': 'UNSET',
        'almanac.span.duration': expect.any(Number) as unknown,
      });
    });
  });

  it('logs eventStore.readStream span with all attributes', async () => {
    const stream = pinoTest.sink();
    const logger = pino(stream);
    const tracer = pinoTracer(logger);

    await tracer.startSpan('event_store.read_stream', (span) => {
      span.setAttributes({
        'emmett.stream.operation': 'read',
        'emmett.stream.name': 'orders-stream',
        'messaging.operation.type': 'receive',
        'messaging.destination.name': 'orders-stream',
        'messaging.system.name': 'emmett',
      });
      span.setAttributes({
        'emmett.stream.read.status': 'success',
        'emmett.stream.read.event.count': 3,
        'emmett.stream.read.event.types': [
          'OrderPlaced',
          'ItemAdded',
          'OrderConfirmed',
        ],
      });
      return Promise.resolve();
    });

    await pinoTest.once(stream, (received: Record<string, unknown>) => {
      expect(received).toMatchObject({
        msg: 'event_store.read_stream',
        level: 30,
        'emmett.stream.operation': 'read',
        'emmett.stream.name': 'orders-stream',
        'messaging.operation.type': 'receive',
        'messaging.destination.name': 'orders-stream',
        'messaging.system.name': 'emmett',
        'emmett.stream.read.status': 'success',
        'emmett.stream.read.event.count': 3,
        'emmett.stream.read.event.types': [
          'OrderPlaced',
          'ItemAdded',
          'OrderConfirmed',
        ],
        'otel.status_code': 'UNSET',
        'almanac.span.duration': expect.any(Number) as unknown,
      });
    });
  });

  it('logs eventStore.appendToStream span with all attributes', async () => {
    const stream = pinoTest.sink();
    const logger = pino(stream);
    const tracer = pinoTracer(logger);

    await tracer.startSpan('eventStore.appendToStream', (span) => {
      span.setAttributes({
        'emmett.stream.operation': 'append',
        'emmett.stream.name': 'orders-stream',
        'emmett.stream.append.batch_size': 1,
        'messaging.operation.type': 'send',
        'messaging.batch.message_count': 1,
        'messaging.destination.name': 'orders-stream',
        'messaging.system.name': 'emmett',
      });
      span.setAttributes({
        'emmett.stream.append.status': 'success',
        'emmett.stream.version.after': 5,
      });
      return Promise.resolve();
    });

    await pinoTest.once(stream, (received: Record<string, unknown>) => {
      expect(received).toMatchObject({
        msg: 'eventStore.appendToStream',
        level: 30,
        'emmett.stream.operation': 'append',
        'emmett.stream.name': 'orders-stream',
        'emmett.stream.append.batch_size': 1,
        'messaging.operation.type': 'send',
        'messaging.batch.message_count': 1,
        'messaging.destination.name': 'orders-stream',
        'messaging.system.name': 'emmett',
        'emmett.stream.append.status': 'success',
        'emmett.stream.version.after': 5,
        'otel.status_code': 'UNSET',
        'almanac.span.duration': expect.any(Number) as unknown,
      });
    });
  });

  it('command.handle with nested eventStore.readStream logs child first and bubbles attributes to root', async () => {
    const stream = pinoTest.sink();
    const logger = pino(stream);
    const tracer = pinoTracer(logger);
    const scope = ObservabilityScope({ tracer, attributePrefix: 'emmett' });

    await scope.startScope(spanDefinition('command.handle'), async (s) => {
      s.setAttributes({
        'emmett.scope.type': 'command',
        'messaging.system.name': 'emmett',
        'emmett.stream.name': 'orders-stream',
      });
      await s.scope(spanDefinition('event_store.read_stream'), (child) => {
        child.setAttributes({
          'emmett.stream.operation': 'read',
          'emmett.stream.read.event.count': 2,
        });
        return Promise.resolve();
      });
      s.setAttributes({ 'emmett.command.status': 'success', error: false });
    });

    await pinoTest.consecutive(stream, [
      (received: Record<string, unknown>) => {
        expect(received).toMatchObject({
          msg: 'event_store.read_stream',
          level: 30,
          'emmett.stream.operation': 'read',
          'emmett.stream.read.event.count': 2,
          'otel.status_code': 'UNSET',
          'almanac.span.duration': expect.any(Number) as unknown,
        });
      },
      (received: Record<string, unknown>) => {
        expect(received).toMatchObject({
          msg: 'command.handle',
          level: 30,
          'emmett.scope.main': true,
          'emmett.scope.type': 'command',
          'messaging.system.name': 'emmett',
          'emmett.stream.name': 'orders-stream',
          'emmett.stream.operation': 'read',
          'emmett.stream.read.event.count': 2,
          'emmett.command.status': 'success',
          error: false,
          'otel.status_code': 'UNSET',
          'almanac.span.duration': expect.any(Number) as unknown,
        });
      },
    ]);
  });

  it('writes the links added while the span runs after the links it started with', async () => {
    const stream = pinoTest.sink();
    const tracer = pinoTracer(pino(stream));

    await tracer.startSpan(
      'my-span',
      (span) => {
        span.addLink({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) });
        return Promise.resolve();
      },
      { links: [{ traceId: 'c'.repeat(32), spanId: 'd'.repeat(16) }] },
    );

    await pinoTest.once(stream, (received: Record<string, unknown>) => {
      expect(received.links).toEqual([
        { trace_id: 'c'.repeat(32), span_id: 'd'.repeat(16) },
        { trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16) },
      ]);
    });
  });

  it('spanContext returns the trace id and span id of the span', async () => {
    const stream = pinoTest.sink();
    const logger = pino(stream);
    const tracer = pinoTracer(logger);

    let ctx: { traceId: string; spanId: string } | undefined;
    await tracer.startSpan('my-span', (span) => {
      ctx = span.spanContext();
      return Promise.resolve();
    });

    expect(ctx?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(ctx?.spanId).toMatch(/^[0-9a-f]{16}$/);
  });

  it('LogEvent.error with an Error logs pino.error with err field', async () => {
    const stream = pinoTest.sink();
    const logger = pino(stream);
    const tracer = pinoTracer(logger);

    await tracer.startSpan('command.handle', (span) => {
      span.log(
        LogEvent.error('test.failed', { error: new Error('unexpected state') }),
      );
      return Promise.resolve();
    });

    await pinoTest.consecutive(stream, [
      (received: Record<string, unknown>) => {
        expect(received).toMatchObject({
          msg: 'unexpected state',
          level: 50,
          'almanac.span.name': 'command.handle',
          err: expect.objectContaining({
            message: 'unexpected state',
          }) as unknown,
        });
      },
      (received: Record<string, unknown>) => {
        expect(received).toMatchObject({
          msg: 'command.handle',
          level: 30,
          'otel.status_code': 'UNSET',
          'almanac.span.duration': expect.any(Number) as unknown,
        });
      },
    ]);
  });

  it('log event level routes to the correct pino level', async () => {
    const stream = pinoTest.sink();
    const logger = pino({ level: 'trace' }, stream);
    const tracer = pinoTracer(logger);

    await tracer.startSpan('command.handle', (span) => {
      span.log(
        LogEvent.debug('loading.state', {
          body: 'loading.state',
          attributes: { 'emmett.stream.name': 'orders-stream' },
        }),
      );
      span.log(
        LogEvent.warn('command.validated', {
          body: 'command.validated',
          attributes: { 'emmett.command.type': 'PlaceOrder' },
        }),
      );
      return Promise.resolve();
    });

    await pinoTest.consecutive(stream, [
      (received: Record<string, unknown>) => {
        expect(received).toMatchObject({
          msg: 'loading.state',
          level: 20,
          'emmett.stream.name': 'orders-stream',
          'almanac.span.name': 'command.handle',
        });
      },
      (received: Record<string, unknown>) => {
        expect(received).toMatchObject({
          msg: 'command.validated',
          level: 40,
          'emmett.command.type': 'PlaceOrder',
          'almanac.span.name': 'command.handle',
        });
      },
      (received: Record<string, unknown>) => {
        expect(received).toMatchObject({
          msg: 'command.handle',
          level: 30,
          'otel.status_code': 'UNSET',
          'almanac.span.duration': expect.any(Number) as unknown,
        });
      },
    ]);
  });

  it('lifts the reserved eventName key into an event.name field', async () => {
    const stream = pinoTest.sink();
    const logger = pino(stream);
    const tracer = pinoTracer(logger);

    await tracer.startSpan('my-span', (span) => {
      span.log(
        LogEvent.info('user.registered', { attributes: { userId: 'u1' } }),
      );
      return Promise.resolve();
    });

    await pinoTest.consecutive(stream, [
      (received: Record<string, unknown>) => {
        expect(received).toMatchObject({
          'event.name': 'user.registered',
          userId: 'u1',
          'almanac.span.name': 'my-span',
        });
      },
      (received: Record<string, unknown>) => {
        expect(received).toMatchObject({
          msg: 'my-span',
          level: 30,
          'otel.status_code': 'UNSET',
        });
      },
    ]);
  });

  it('scope logs carry trace_id, span_id and the message correlation and causation ids', async () => {
    const stream = pinoTest.sink();
    const tracer = pinoTracer(pino(stream));
    const scope = ObservabilityScope({ tracer, attributePrefix: 'emmett' });

    await scope.startScope(
      spanDefinition('command.handle'),
      (s) => {
        s.log(
          LogEvent.info(
            'command.validated',
            { body: 'command.validated' },
            {
              traceId: 'trace-1',
              spanId: 'span-1',
            },
          ),
        );
        return Promise.resolve();
      },
      { context: { correlationId: 'corr-1', causationId: 'cause-1' } },
    );

    await pinoTest.once(stream, (received: Record<string, unknown>) => {
      expect(received).toMatchObject({
        msg: 'command.validated',
        trace_id: 'trace-1',
        span_id: 'span-1',
        'emmett.message.correlation_id': 'corr-1',
        'emmett.message.causation_id': 'cause-1',
      });
      expect(received).not.toHaveProperty('messaging.message.correlation_id');
      expect(received).not.toHaveProperty('messaging.message.causation_id');
    });
  });

  it("scope logs carry the span's trace_id and span_id", async () => {
    const stream = pinoTest.sink();
    const tracer = pinoTracer(pino(stream));
    const scope = ObservabilityScope({ tracer });

    await scope.startScope(
      spanDefinition('command.handle'),
      (s) => {
        s.log(
          LogEvent.info('command.validated', { body: 'command.validated' }),
        );
        return Promise.resolve();
      },
      { context: { correlationId: 'corr-1', causationId: 'cause-1' } },
    );

    await pinoTest.once(stream, (received: Record<string, unknown>) => {
      expect(received).toMatchObject({
        msg: 'command.validated',
        'almanac.message.correlation_id': 'corr-1',
        'almanac.message.causation_id': 'cause-1',
      });
      expect(received).not.toHaveProperty('messaging.message.correlation_id');
      expect(received).not.toHaveProperty('messaging.message.causation_id');
      expect(received).toHaveProperty('trace_id');
      expect(received).toHaveProperty('span_id');
    });
  });

  it('writes ERROR with the error after setStatus marks the span failed', async () => {
    class EmmettError extends Error {}
    const error = new EmmettError('boom');
    const stream = pinoTest.sink();
    const tracer = pinoTracer(pino(stream));
    const scope = ObservabilityScope({ tracer });

    await scope.startScope(spanDefinition('emmett.processor.handle'), (s) => {
      s.setStatus({ code: 'error', error });
      return Promise.resolve();
    });

    await pinoTest.once(stream, (received: Record<string, unknown>) => {
      expect(received).toMatchObject({
        msg: 'emmett.processor.handle',
        level: 50,
        'otel.status_code': 'ERROR',
        'error.type': 'EmmettError',
        err: { message: 'boom' },
      });
      expect(received.trace_id).toMatch(/^[0-9a-f]{32}$/);
      expect(received.span_id).toMatch(/^[0-9a-f]{16}$/);
    });
  });

  it('writes error.type and the prefixed error code when the span throws', async () => {
    class EmmettError extends Error {
      code = 'EMT_ERR_CONFLICT';
    }
    const stream = pinoTest.sink();
    const scope = ObservabilityScope({
      tracer: pinoTracer(pino(stream)),
      attributePrefix: 'emmett',
    });

    await expect(
      scope.startScope(spanDefinition('emmett.command.handle'), () =>
        Promise.reject(new EmmettError('boom')),
      ),
    ).rejects.toThrow('boom');

    await pinoTest.once(stream, (received: Record<string, unknown>) => {
      expect(received).toMatchObject({
        msg: 'emmett.command.handle',
        'otel.status_code': 'ERROR',
        'error.type': 'EmmettError',
        'emmett.error.code': 'EMT_ERR_CONFLICT',
      });
      expect(received.trace_id).toMatch(/^[0-9a-f]{32}$/);
      expect(received.span_id).toMatch(/^[0-9a-f]{16}$/);
      expect(received).not.toHaveProperty('almanac.error.code');
    });
  });

  it('writes structured attribute values as objects', async () => {
    const stream = pinoTest.sink();
    const tracer = pinoTracer(pino(stream));
    const cart = { id: 'cart-1', items: [{ sku: 'shoes', quantity: 2 }] };

    await tracer.startSpan('emmett.stream.append', (span) => {
      span.setAttributes({ 'test.cart': cart, 'test.items': cart.items });
      return Promise.resolve();
    });

    await pinoTest.once(stream, (received: Record<string, unknown>) => {
      expect(received).toMatchObject({
        'test.cart': cart,
        'test.items': cart.items,
      });
    });
  });

  it('writes the parent and the start links on the span entry, in the parent trace', async () => {
    const stream = pinoTest.sink();
    const tracer = pinoTracer(pino(stream));

    await expect(
      tracer.startSpan('my-span', () => Promise.resolve('result'), {
        parent: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) },
        links: [{ traceId: 'c'.repeat(32), spanId: 'd'.repeat(16) }],
        propagation: 'propagate',
      }),
    ).resolves.toBe('result');

    await pinoTest.once(stream, (received: Record<string, unknown>) => {
      expect(received).toMatchObject({
        trace_id: 'a'.repeat(32),
        parent_span_id: 'b'.repeat(16),
        links: [{ trace_id: 'c'.repeat(32), span_id: 'd'.repeat(16) }],
      });
      expect(received.span_id).toMatch(/^[0-9a-f]{16}$/);
    });
  });

  it('writes no parent_span_id or links on a span without a parent or links', async () => {
    const stream = pinoTest.sink();
    const tracer = pinoTracer(pino(stream));

    await tracer.startSpan('my-span', () => Promise.resolve());

    await pinoTest.once(stream, (received: Record<string, unknown>) => {
      expect(received.trace_id).toMatch(/^[0-9a-f]{32}$/);
      expect(received.span_id).toMatch(/^[0-9a-f]{16}$/);
      expect(received).not.toHaveProperty('parent_span_id');
      expect(received).not.toHaveProperty('links');
    });
  });

  it('logs the attributes given when the span starts', async () => {
    const stream = pinoTest.sink();
    const logger = pino(stream);
    const tracer = pinoTracer(logger);

    await tracer.startSpan(
      'test.operation',
      (span) => {
        span.setAttributes({ 'test.result': 'done' });
        return Promise.resolve();
      },
      { attributes: { 'test.id': 'op-1' } },
    );

    await pinoTest.once(stream, (received: Record<string, unknown>) => {
      expect(received).toMatchObject({
        msg: 'test.operation',
        'test.id': 'op-1',
        'test.result': 'done',
      });
    });
  });

  it('logs the duration in seconds from the given start reading', async () => {
    let now = 2000;
    const stream = pinoTest.sink();
    const tracer = pinoTracer(pino(stream), { clock: { now: () => now } });

    await tracer.startSpan(
      'test.poll',
      () => {
        now += 500;
        return Promise.resolve();
      },
      { startTime: 1000 },
    );

    await pinoTest.once(stream, (received: Record<string, unknown>) => {
      expect(received).toMatchObject({
        msg: 'test.poll',
        'almanac.span.duration': 1.5,
      });
    });
  });

  it('measures a scope recorded through recordIf from its own clock reading at the start', async () => {
    let now = 2000;
    const stream = pinoTest.sink();
    const tracer = pinoTracer(pino(stream), { clock: { now: () => now } });

    await ObservabilityScope({ tracer }).startScope(
      spanDefinition('test.poll'),
      () => {
        now += 500;
        return Promise.resolve({ items: ['a'] });
      },
      { recordIf: (result) => result.items.length > 0 },
    );

    await pinoTest.once(stream, (received: Record<string, unknown>) => {
      expect(received).toMatchObject({
        msg: 'test.poll',
        'almanac.span.duration': 0.5,
      });
    });
  });

  it('writes a log outside a span without span ids or span name', async () => {
    const stream = pinoTest.sink();
    const tracer = pinoTracer(pino(stream));

    tracer.log(LogEvent.info('test.logged', { body: 'hello' }));

    await pinoTest.once(stream, (received: Record<string, unknown>) => {
      expect(received).toMatchObject({
        msg: 'hello',
        'event.name': 'test.logged',
      });
      expect(received).not.toHaveProperty('trace_id');
      expect(received).not.toHaveProperty('span_id');
      expect(received).not.toHaveProperty('almanac.span.name');
    });
  });

  it("writes the span's trace and span id on logs written in the span", async () => {
    const stream = pinoTest.sink();
    const tracer = pinoTracer(pino(stream));
    let spanContext = { traceId: '', spanId: '' };

    await tracer.startSpan('test.operation', (span) => {
      spanContext = span.spanContext();
      span.log(LogEvent.info('test.logged', { body: 'inside' }));
      return Promise.resolve();
    });

    await pinoTest.once(stream, (received: Record<string, unknown>) => {
      expect(received).toMatchObject({
        msg: 'inside',
        trace_id: spanContext.traceId,
        span_id: spanContext.spanId,
        'almanac.span.name': 'test.operation',
      });
    });
  });
});
