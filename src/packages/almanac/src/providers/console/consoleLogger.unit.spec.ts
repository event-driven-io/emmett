import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { LogEvent } from '../../loggers/logger';
import { consoleLogger } from './consoleLogger';

describe('consoleLogger', () => {
  let stdout!: MockInstance<typeof console.log>;
  let stderr!: MockInstance<typeof console.error>;
  let stackTrace!: MockInstance<typeof console.trace>;

  beforeEach(() => {
    stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    stackTrace = vi.spyOn(console, 'trace').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const everyLevel = [
    LogEvent.trace('test.trace_message', { body: 'trace message' }),
    LogEvent.debug('test.debug_message', { body: 'debug message' }),
    LogEvent.info('test.info_message', { body: 'info message' }),
    LogEvent.warn('test.warn_message', { body: 'warn message' }),
    LogEvent.error('test.error_message', { body: 'error message' }),
    LogEvent.fatal('test.fatal_message', { body: 'fatal message' }),
  ];

  it('writes every level to stdout by default', () => {
    const log = consoleLogger({ minLevel: 'trace' });

    for (const event of everyLevel) log(event);

    expect(stdout.mock.calls).toEqual([
      ['trace message'],
      ['debug message'],
      ['info message'],
      ['warn message'],
      ['error message'],
      ['fatal message'],
    ]);
    expect(stderr).not.toHaveBeenCalled();
  });

  it('writes every level to stderr when destination is stderr', () => {
    const log = consoleLogger({ destination: 'stderr', minLevel: 'trace' });

    for (const event of everyLevel) log(event);

    expect(stderr.mock.calls).toEqual([
      ['trace message'],
      ['debug message'],
      ['info message'],
      ['warn message'],
      ['error message'],
      ['fatal message'],
    ]);
    expect(stdout).not.toHaveBeenCalled();
  });

  it('does not print a stack trace for trace-level events', () => {
    const log = consoleLogger({ minLevel: 'trace' });

    log(LogEvent.trace('test.entering_handler', { body: 'entering handler' }));

    expect(stackTrace).not.toHaveBeenCalled();
    expect(stdout.mock.calls).toEqual([['entering handler']]);
  });

  it('drops debug events unless minLevel allows them', () => {
    consoleLogger()(LogEvent.debug('test.dropped', { body: 'dropped' }));
    consoleLogger({ minLevel: 'debug' })(
      LogEvent.debug('test.kept', { body: 'kept' }),
    );

    expect(stdout.mock.calls).toEqual([['kept']]);
  });

  it('passes object + msg to the console', () => {
    consoleLogger()(
      LogEvent.info('test.user_logged_in', {
        body: 'user logged in',
        attributes: { userId: 'u1' },
      }),
    );

    expect(stdout.mock.calls).toEqual([['user logged in', { userId: 'u1' }]]);
  });

  it('passes Error + msg to the console', () => {
    const err = new Error('boom');

    consoleLogger()(
      LogEvent.error('test.operation_failed', {
        body: 'operation failed',
        error: err,
      }),
    );

    expect(stdout.mock.calls).toEqual([['operation failed', err]]);
  });

  it('silent does nothing', () => {
    consoleLogger({ minLevel: 'trace' })(
      LogEvent.silent('test.shh', { body: 'shh' }),
    );

    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
  });
});
