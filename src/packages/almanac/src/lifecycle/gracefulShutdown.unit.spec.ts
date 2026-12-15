import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  exitOnShutdown,
  onShutdown,
  type ShutdownScheduler,
} from './gracefulShutdown';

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

  it('runs the handler once when a second signal arrives while the shutdown runs', () => {
    const handler = vi.fn();
    const stopListening = onShutdown(handler);
    onTestFinished(stopListening);

    process.emit('SIGTERM');
    process.emit('SIGINT');

    expect(handler).toHaveBeenCalledOnce();
  });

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

const pendingTimeouts = () => {
  const timeouts = new Set<{ task: () => void; delayInMs: number }>();
  const scheduler: ShutdownScheduler = {
    schedule: (task, delayInMs) => {
      const timeout = { task, delayInMs };
      timeouts.add(timeout);
      return { cancel: () => timeouts.delete(timeout) };
    },
  };
  return { scheduler, timeouts };
};

describe('exitOnShutdown', () => {
  it('exits with code 0 after every step has finished', async () => {
    const calls: string[] = [];
    const exited = Promise.withResolvers<void>();

    const stopExiting = exitOnShutdown({
      exit: (code) => {
        calls.push(`exit ${code}`);
        exited.resolve();
      },
    });
    const stopClosingStore = onShutdown(
      () => {
        calls.push('resources');
      },
      { stage: 'resources' },
    );
    onTestFinished(() => {
      stopExiting();
      stopClosingStore();
    });

    process.emit('SIGTERM');
    await exited.promise;

    expect(calls).toEqual(['resources', 'exit 0']);
  });

  it('exits with code 1 after every step has finished when a handler failed', async () => {
    const codes: number[] = [];
    const exited = Promise.withResolvers<void>();

    const stopExiting = exitOnShutdown({
      exit: (code) => {
        codes.push(code);
        exited.resolve();
      },
    });
    const stopClosingConsumer = onShutdown(() =>
      Promise.reject(new Error('close failed')),
    );
    onTestFinished(() => {
      stopExiting();
      stopClosingConsumer();
    });

    process.emit('SIGTERM');
    await exited.promise;

    expect(codes).toEqual([1]);
  });

  it('exits with code 1 when the steps take longer than the timeout', () => {
    const codes: number[] = [];
    const { scheduler, timeouts } = pendingTimeouts();
    const consumerClosed = Promise.withResolvers<void>();

    const stopExiting = exitOnShutdown({
      timeoutInMs: 10_000,
      scheduler,
      exit: (code) => codes.push(code),
    });
    const stopClosingConsumer = onShutdown(() => consumerClosed.promise);
    onTestFinished(() => {
      stopExiting();
      stopClosingConsumer();
      consumerClosed.resolve();
    });

    process.emit('SIGTERM');
    const delays = [...timeouts].map(({ delayInMs }) => delayInMs);
    timeouts.forEach(({ task }) => task());

    expect({ delays, codes }).toEqual({ delays: [10_000], codes: [1] });
  });

  it('exits only once when the steps finish before the timeout', async () => {
    const codes: number[] = [];
    const { scheduler, timeouts } = pendingTimeouts();
    const exited = Promise.withResolvers<void>();

    const stopExiting = exitOnShutdown({
      timeoutInMs: 10_000,
      scheduler,
      exit: (code) => {
        codes.push(code);
        exited.resolve();
      },
    });
    const stopClosingConsumer = onShutdown(() => {});
    onTestFinished(() => {
      stopExiting();
      stopClosingConsumer();
    });

    process.emit('SIGTERM');
    await exited.promise;

    expect({ codes, pendingTimeouts: timeouts.size }).toEqual({
      codes: [0],
      pendingTimeouts: 0,
    });
  });

  it('exits with code 1 on a second signal while the steps run', () => {
    const codes: number[] = [];
    const consumerClosed = Promise.withResolvers<void>();

    const stopExiting = exitOnShutdown({
      exit: (code) => codes.push(code),
    });
    const stopClosingConsumer = onShutdown(() => consumerClosed.promise);
    onTestFinished(() => {
      stopExiting();
      stopClosingConsumer();
      consumerClosed.resolve();
    });

    process.emit('SIGTERM');
    process.emit('SIGINT');

    expect(codes).toEqual([1]);
  });

  it('leaves the process running on a second signal once it is cancelled', () => {
    const codes: number[] = [];
    const consumerClosed = Promise.withResolvers<void>();

    const stopExiting = exitOnShutdown({
      exit: (code) => codes.push(code),
    });
    const stopClosingConsumer = onShutdown(() => consumerClosed.promise);
    onTestFinished(() => {
      stopClosingConsumer();
      consumerClosed.resolve();
    });

    stopExiting();
    process.emit('SIGTERM');
    process.emit('SIGINT');

    expect(codes).toEqual([]);
  });
});
