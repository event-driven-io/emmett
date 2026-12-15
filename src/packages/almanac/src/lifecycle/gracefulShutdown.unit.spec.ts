import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { onShutdown } from './gracefulShutdown';

describe('onShutdown', () => {
  it.each(['SIGTERM', 'SIGINT'] as const)(
    'runs the shutdown handler on %s',
    (signal) => {
      const handler = vi.fn();
      const stopListening = onShutdown(handler);

      process.emit(signal);

      expect(handler).toHaveBeenCalledOnce();
      stopListening();
    },
  );

  it('stops listening after unregistering', () => {
    const handler = vi.fn();
    const stopListening = onShutdown(handler);

    stopListening();
    process.emit('SIGTERM');

    expect(handler).not.toHaveBeenCalled();
  });
  it('closes entry points, then work, then resources, each after the step before has finished', async () => {
    const calls: string[] = [];
    const entryPointsClosed = Promise.withResolvers<void>();
    const workStarted = Promise.withResolvers<void>();
    const workClosed = Promise.withResolvers<void>();
    const resourcesClosed = Promise.withResolvers<void>();

    const cleanups = [
      onShutdown(
        () => {
          calls.push('resources');
          resourcesClosed.resolve();
        },
        { stage: 'resources' },
      ),
      onShutdown(
        async () => {
          calls.push('work');
          workStarted.resolve();
          await workClosed.promise;
        },
        { stage: 'work' },
      ),
      onShutdown(
        async () => {
          calls.push('entryPoints');
          await entryPointsClosed.promise;
        },
        { stage: 'entryPoints' },
      ),
    ];
    onTestFinished(() => cleanups.forEach((cleanup) => cleanup()));

    process.emit('SIGTERM');
    expect(calls).toEqual(['entryPoints']);

    entryPointsClosed.resolve();
    await workStarted.promise;
    expect(calls).toEqual(['entryPoints', 'work']);

    workClosed.resolve();
    await resourcesClosed.promise;
    expect(calls).toEqual(['entryPoints', 'work', 'resources']);
  });

  it('runs a handler registered without a stage after entry points and before resources', async () => {
    const calls: string[] = [];
    const resourcesClosed = Promise.withResolvers<void>();

    const cleanups = [
      onShutdown(
        () => {
          calls.push('resources');
          resourcesClosed.resolve();
        },
        { stage: 'resources' },
      ),
      onShutdown(() => {
        calls.push('without stage');
      }),
      onShutdown(
        () => {
          calls.push('entryPoints');
        },
        { stage: 'entryPoints' },
      ),
    ];
    onTestFinished(() => cleanups.forEach((cleanup) => cleanup()));

    process.emit('SIGTERM');
    await resourcesClosed.promise;

    expect(calls).toEqual(['entryPoints', 'without stage', 'resources']);
  });

  it('closes resources when a handler of an earlier step rejects', async () => {
    const resourcesClosed = Promise.withResolvers<void>();

    const cleanups = [
      onShutdown(() => Promise.reject(new Error('close failed'))),
      onShutdown(() => resourcesClosed.resolve(), { stage: 'resources' }),
    ];
    onTestFinished(() => cleanups.forEach((cleanup) => cleanup()));

    process.emit('SIGTERM');

    await resourcesClosed.promise;
  });

  it('closes resources when a handler of an earlier step throws', async () => {
    const resourcesClosed = Promise.withResolvers<void>();

    const cleanups = [
      onShutdown(() => {
        throw new Error('close failed');
      }),
      onShutdown(() => resourcesClosed.resolve(), { stage: 'resources' }),
    ];
    onTestFinished(() => cleanups.forEach((cleanup) => cleanup()));

    process.emit('SIGTERM');

    await resourcesClosed.promise;
  });

  it('skips a handler that was unregistered while an earlier step ran', async () => {
    const calls: string[] = [];
    const resourcesClosed = Promise.withResolvers<void>();

    const stopClosingPool = onShutdown(
      () => {
        calls.push('pool');
      },
      { stage: 'resources' },
    );
    const cleanups = [
      stopClosingPool,
      onShutdown(() => {
        calls.push('consumer');
        stopClosingPool();
      }),
      onShutdown(
        () => {
          calls.push('store');
          resourcesClosed.resolve();
        },
        { stage: 'resources' },
      ),
    ];
    onTestFinished(() => cleanups.forEach((cleanup) => cleanup()));

    process.emit('SIGTERM');
    await resourcesClosed.promise;

    expect(calls).toEqual(['consumer', 'store']);
  });

  it('adds one process listener per signal for many handlers', () => {
    const sigtermListeners = process.listenerCount('SIGTERM');
    const sigintListeners = process.listenerCount('SIGINT');

    const cleanups = Array.from({ length: 11 }, () => onShutdown(() => {}));

    expect([
      process.listenerCount('SIGTERM'),
      process.listenerCount('SIGINT'),
    ]).toEqual([sigtermListeners + 1, sigintListeners + 1]);

    cleanups.forEach((cleanup) => cleanup());
  });
});
