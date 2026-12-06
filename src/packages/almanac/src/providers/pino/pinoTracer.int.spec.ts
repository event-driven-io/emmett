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
        'messaging.system': 'emmett',
        'messaging.destination.name': 'orders-stream',
        'emmett.stream.name': 'orders-stream',
      });
      s.setAttributes({
        'emmett.command.status': 'success',
        'emmett.command.event_count': 1,
        'emmett.command.event_types': ['OrderPlaced'],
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
        'messaging.system': 'emmett',
        'messaging.destination.name': 'orders-stream',
        'emmett.stream.name': 'orders-stream',
        'emmett.command.status': 'success',
        'emmett.command.event_count': 1,
        'emmett.command.event_types': ['OrderPlaced'],
        'emmett.stream.version.before': 0,
        'emmett.stream.version.after': 1,
        error: false,
        'otel.status_code': 'OK',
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
        'messaging.system': 'emmett',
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
          'messaging.system': 'emmett',
          'emmett.stream.name': 'orders-stream',
          'emmett.command.status': 'success',
          error: false,
          'otel.status_code': 'OK',
          'almanac.span.duration': expect.any(Number) as unknown,
        });
      },
    ]);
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
          'messaging.system': 'emmett',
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
          'messaging.system': 'emmett',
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
        'emmett.processor.batch_size': 2,
        'emmett.processor.event_types': ['OrderPlaced', 'OrderCancelled'],
        'messaging.system': 'emmett',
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
        'emmett.processor.batch_size': 2,
        'emmett.processor.event_types': ['OrderPlaced', 'OrderCancelled'],
        'messaging.system': 'emmett',
        'messaging.batch.message_count': 2,
        'emmett.processor.checkpoint.before': 10,
        'otel.status_code': 'OK',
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
        'messaging.system': 'emmett',
      });
      span.setAttributes({
        'emmett.stream.read.status': 'success',
        'emmett.stream.read.event_count': 3,
        'emmett.stream.read.event_types': [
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
        'messaging.system': 'emmett',
        'emmett.stream.read.status': 'success',
        'emmett.stream.read.event_count': 3,
        'emmett.stream.read.event_types': [
          'OrderPlaced',
          'ItemAdded',
          'OrderConfirmed',
        ],
        'otel.status_code': 'OK',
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
        'messaging.system': 'emmett',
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
        'messaging.system': 'emmett',
        'emmett.stream.append.status': 'success',
        'emmett.stream.version.after': 5,
        'otel.status_code': 'OK',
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
        'messaging.system': 'emmett',
        'emmett.stream.name': 'orders-stream',
      });
      await s.scope(spanDefinition('event_store.read_stream'), (child) => {
        child.setAttributes({
          'emmett.stream.operation': 'read',
          'emmett.stream.read.event_count': 2,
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
          'emmett.stream.read.event_count': 2,
          'otel.status_code': 'OK',
          'almanac.span.duration': expect.any(Number) as unknown,
        });
      },
      (received: Record<string, unknown>) => {
        expect(received).toMatchObject({
          msg: 'command.handle',
          level: 30,
          'emmett.scope.main': true,
          'emmett.scope.type': 'command',
          'messaging.system': 'emmett',
          'emmett.stream.name': 'orders-stream',
          'emmett.stream.operation': 'read',
          'emmett.stream.read.event_count': 2,
          'emmett.command.status': 'success',
          error: false,
          'otel.status_code': 'OK',
          'almanac.span.duration': expect.any(Number) as unknown,
        });
      },
    ]);
  });

  it('addLink does not throw', async () => {
    const stream = pinoTest.sink();
    const logger = pino(stream);
    const tracer = pinoTracer(logger);

    await expect(
      tracer.startSpan('my-span', (span) => {
        span.addLink({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) });
        return Promise.resolve();
      }),
    ).resolves.toBeUndefined();
  });

  it('spanContext returns empty traceId and spanId', async () => {
    const stream = pinoTest.sink();
    const logger = pino(stream);
    const tracer = pinoTracer(logger);

    let ctx: { traceId: string; spanId: string } | undefined;
    await tracer.startSpan('my-span', (span) => {
      ctx = span.spanContext();
      return Promise.resolve();
    });

    expect(ctx).toEqual({ traceId: '', spanId: '' });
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
          'otel.status_code': 'OK',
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
          'otel.status_code': 'OK',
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
          'otel.status_code': 'OK',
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
        'messaging.message.correlation_id': 'corr-1',
        'messaging.message.causation_id': 'cause-1',
      });
    });
  });

  it('scope logs without a trace have no trace_id or span_id fields', async () => {
    const stream = pinoTest.sink();
    const tracer = pinoTracer(pino(stream));
    const scope = ObservabilityScope({ tracer, attributePrefix: 'emmett' });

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
        'messaging.message.correlation_id': 'corr-1',
        'messaging.message.causation_id': 'cause-1',
      });
      expect(received).not.toHaveProperty('trace_id');
      expect(received).not.toHaveProperty('span_id');
    });
  });

  it('startSpan options are silently ignored', async () => {
    const stream = pinoTest.sink();
    const logger = pino(stream);
    const tracer = pinoTracer(logger);

    await expect(
      tracer.startSpan('my-span', () => Promise.resolve('result'), {
        parent: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) },
        links: [{ traceId: 'c'.repeat(32), spanId: 'd'.repeat(16) }],
        propagation: 'propagate',
      }),
    ).resolves.toBe('result');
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
});
