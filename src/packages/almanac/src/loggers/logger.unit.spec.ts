import { describe, expect, it } from 'vitest';
import type { LogEvent as LogEventValue } from './logger';
import { LogEvent, logger, noopLogger, shouldLog } from './logger';

describe('LogEvent', () => {
  it('builds named events', () => {
    const error = new Error();

    const event = LogEvent(
      'user.greeted',
      {
        body: 'Hi Oskar',
        error,
        attributes: { userId: 'u1' },
      },
      { level: 'info' },
    );

    expect(event.name).toBe('user.greeted');
    expect(event.data).toEqual({
      body: 'Hi Oskar',
      error,
      attributes: { userId: 'u1' },
    });
    expect(event.metadata.level).toBe('info');
    expect(typeof event.metadata.timestamp).toBe('number');
    expect(event.metadata.traceId).toBeUndefined();
    expect(event.metadata.spanId).toBeUndefined();
  });

  it('uses explicit metadata while building named events', () => {
    const event = LogEvent(
      'user.greeted',
      { body: 'hi' },
      {
        level: 'info',
        timestamp: 123,
        traceId: 'trace-1',
        spanId: 'span-1',
      },
    );

    expect(event.metadata.level).toBe('info');
    expect(event.metadata.timestamp).toBe(123);
    expect(event.metadata.traceId).toBe('trace-1');
    expect(event.metadata.spanId).toBe('span-1');
  });

  it('requires a telemetry name for every event', () => {
    // @ts-expect-error a log needs an event name
    LogEvent.info({ body: 'hi' });
    // @ts-expect-error an event name must be lowercase and have a dot
    LogEvent.info('User registered', { body: 'hi' });
    // @ts-expect-error an event name must have a dot
    LogEvent('hi', { body: 'hi' }, { level: 'info' });
    // @ts-expect-error an error log takes its error in the event data
    LogEvent.error(new Error('boom'), 'operation.failed');
    expect(LogEvent).not.toHaveProperty('message');
  });

  it('builds a level event from its name and data, like a named event', () => {
    const error = new Error('boom');

    const event = LogEvent.error('operation.failed', {
      body: 'Operation failed',
      attributes: { orderId: 'o9' },
      error,
    });

    expect(event.name).toBe('operation.failed');
    expect(event.data).toEqual({
      body: 'Operation failed',
      attributes: { orderId: 'o9' },
      error,
    });
    expect(event.metadata.level).toBe('error');
  });

  it('builds a level event that has only a name', () => {
    const event = LogEvent.info('service.started');

    expect(event.name).toBe('service.started');
    expect(event.data).toEqual({});
    expect(event.metadata.level).toBe('info');
  });

  it('can stamp explicit trace context while building events', () => {
    const event = LogEvent.info(
      'user.greeted',
      { body: 'hi' },
      { traceId: 'trace-1', spanId: 'span-1' },
    );

    expect(event.metadata.traceId).toBe('trace-1');
    expect(event.metadata.spanId).toBe('span-1');
  });

  it('supports destructurable level factories', () => {
    const { info, error } = LogEvent;
    const infoEvent = info('user.registered', { attributes: { userId: 'u1' } });
    const err = new Error('boom');
    const errorEvent = error('operation.failed', { error: err });

    expect(infoEvent.name).toBe('user.registered');
    expect(infoEvent.metadata.level).toBe('info');
    expect(infoEvent.data.attributes).toEqual({ userId: 'u1' });
    expect(errorEvent.name).toBe('operation.failed');
    expect(errorEvent.metadata.level).toBe('error');
    expect(errorEvent.data.error).toBe(err);
    expect(errorEvent.metadata.traceId).toBeUndefined();
    expect(errorEvent.metadata.spanId).toBeUndefined();
  });

  it('normalizes non-Error values passed as error while keeping Error and error-like objects', () => {
    const realError = new TypeError('bad input');
    const errorLike = { name: 'OrderNotFound', message: 'missing' };

    const fromError = LogEvent.error('test.failed', { error: realError });
    const fromErrorLike = LogEvent.error('test.failed', { error: errorLike });
    const fromString = LogEvent.error('test.failed', {
      error: 'payment declined',
    });

    expect(fromError.data.error).toBe(realError);
    expect(fromErrorLike.data.error).toBe(errorLike);
    expect(fromString.data.error).toBeInstanceOf(Error);
    expect(fromString.data.error?.message).toBe('payment declined');
  });
});

describe('shouldLog', () => {
  it('drops levels below the configured minimum', () => {
    expect(shouldLog('debug', 'info')).toBe(false);
    expect(shouldLog('error', 'info')).toBe(true);
  });
});

describe('logger', () => {
  const capture = (minLevel?: Parameters<typeof logger>[0]['minLevel']) => {
    const events: LogEventValue[] = [];
    const log = logger({ log: (e) => events.push(e), minLevel });
    return { events, log };
  };

  it('forwards a level event with its name, body and attributes', () => {
    const { events, log } = capture();
    log(
      LogEvent.info('user.registered', {
        body: 'New user signed up',
        attributes: { userId: 'u1' },
      }),
    );

    expect(events).toHaveLength(1);
    expect(events[0]!.name).toBe('user.registered');
    expect(events[0]!.data.body).toBe('New user signed up');
    expect(events[0]!.data.attributes).toEqual({ userId: 'u1' });
  });

  it('forwards a built LogEvent unchanged', () => {
    const { events, log } = capture();
    const event = LogEvent(
      'order.placed',
      {
        body: 'Order o9 placed',
        attributes: { orderId: 'o9' },
      },
      { level: 'info' },
    );
    log(event);

    expect(events[0]).toBe(event);
    expect(events[0]!.name).toBe('order.placed');
    expect(events[0]!.data.body).toBe('Order o9 placed');
    expect(events[0]!.data.attributes).toEqual({ orderId: 'o9' });
  });

  it('forwards debug and trace events when no minLevel is set', () => {
    const { events, log } = capture();
    const debug = LogEvent.debug('cache.missed');
    const trace = LogEvent.trace('handler.entered');

    log(debug);
    log(trace);

    expect(events).toEqual([debug, trace]);
  });

  it('drops events below an explicit minLevel', () => {
    const { events, log } = capture('warn');
    const warn = LogEvent.warn('service.degraded');

    log(LogEvent.info('user.greeted', { attributes: { userId: 'u1' } }));
    log(warn);

    expect(events).toEqual([warn]);
  });

  it('never forwards silent events', () => {
    const withoutMinLevel = capture();
    const withTraceMinLevel = capture('trace');

    const silent = LogEvent.silent('user.whispered');
    withoutMinLevel.log(silent);
    withTraceMinLevel.log(silent);

    expect(withoutMinLevel.events).toEqual([]);
    expect(withTraceMinLevel.events).toEqual([]);
  });

  it('does not expose pino-like methods', () => {
    const { log } = capture();

    expect(typeof log).toBe('function');
    expect((log as unknown as { info?: unknown }).info).toBeUndefined();
    expect((log as unknown as { event?: unknown }).event).toBeUndefined();
  });
});

describe('noopLogger', () => {
  it('accepts LogEvents without throwing', () => {
    expect(() => noopLogger(LogEvent.info('test.noted'))).not.toThrow();
    expect(() =>
      noopLogger(
        LogEvent.info('test.noted', {
          body: 'message',
          attributes: { key: 'value' },
        }),
      ),
    ).not.toThrow();
    expect(() =>
      noopLogger(
        LogEvent.error('test.failed', {
          body: 'oops',
          error: new Error('boom'),
        }),
      ),
    ).not.toThrow();
  });
});
