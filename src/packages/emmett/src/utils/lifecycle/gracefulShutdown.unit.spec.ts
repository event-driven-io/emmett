import { describe, it, onTestFinished } from 'vitest';
import { assertDeepEqual, assertEqual, assertOk } from '../../testing';
import { asyncAwaiter } from '../promises';
import { onShutdown } from './gracefulShutdown';

void describe('onGracefulShutdown', () => {
  void it('should register handler for SIGTERM in Node.js', () => {
    let called = false;
    const handler = () => {
      called = true;
    };

    const cleanup = onShutdown(handler);

    assertOk(typeof cleanup === 'function');

    process.emit('SIGTERM');
    assertEqual(true, called);

    cleanup();
  });

  void it('should register handler for SIGINT in Node.js', () => {
    let called = false;
    const handler = () => {
      called = true;
    };

    const cleanup = onShutdown(handler);

    process.emit('SIGINT');

    assertEqual(true, called);

    cleanup();
  });

  void it('should handle both SIGTERM and SIGINT', () => {
    let count = 0;
    const handler = () => {
      count++;
    };

    const cleanup = onShutdown(handler);

    process.emit('SIGTERM');
    assertEqual(1, count);

    process.emit('SIGINT');
    assertEqual(2, count);

    cleanup();
  });

  void it('should cleanup handlers when cleanup function is called', () => {
    let count = 0;
    const handler = () => {
      count++;
    };

    const cleanup = onShutdown(handler);

    process.emit('SIGTERM');
    assertEqual(1, count);

    cleanup();

    process.emit('SIGTERM');
    assertEqual(1, count);

    process.emit('SIGINT');
    assertEqual(1, count);
  });

  void it('should support async handlers', async () => {
    let asyncValue = '';
    const handler = async () => {
      await Promise.resolve();
      asyncValue = 'done';
    };

    const cleanup = onShutdown(handler);

    process.emit('SIGTERM');

    await Promise.resolve();

    assertEqual('done', asyncValue);

    cleanup();
  });

  void it('should allow multiple handlers to be registered independently', () => {
    let count1 = 0;
    let count2 = 0;

    const cleanup1 = onShutdown(() => {
      count1++;
    });
    const cleanup2 = onShutdown(() => {
      count2++;
    });

    process.emit('SIGTERM');

    assertEqual(1, count1);
    assertEqual(1, count2);

    cleanup1();
    process.emit('SIGTERM');

    assertEqual(1, count1);
    assertEqual(2, count2);

    cleanup2();
  });

  void it('should add one process listener per signal for many handlers', () => {
    const sigtermListeners = process.listenerCount('SIGTERM');
    const sigintListeners = process.listenerCount('SIGINT');

    const cleanups = Array.from({ length: 11 }, () => onShutdown(() => {}));

    assertEqual(sigtermListeners + 1, process.listenerCount('SIGTERM'));
    assertEqual(sigintListeners + 1, process.listenerCount('SIGINT'));

    cleanups.forEach((cleanup) => cleanup());
  });

  void it('should remove process listeners when all handlers are cleaned up', () => {
    const sigtermListeners = process.listenerCount('SIGTERM');
    const sigintListeners = process.listenerCount('SIGINT');

    const cleanups = Array.from({ length: 11 }, () => onShutdown(() => {}));
    cleanups.forEach((cleanup) => cleanup());

    assertEqual(sigtermListeners, process.listenerCount('SIGTERM'));
    assertEqual(sigintListeners, process.listenerCount('SIGINT'));
  });
  void it('closes entry points, then work, then resources, each after the step before has finished', async () => {
    const calls: string[] = [];
    const entryPointsClosed = asyncAwaiter();
    const workStarted = asyncAwaiter();
    const workClosed = asyncAwaiter();
    const resourcesClosed = asyncAwaiter();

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
          await workClosed.wait;
        },
        { stage: 'work' },
      ),
      onShutdown(
        async () => {
          calls.push('entryPoints');
          await entryPointsClosed.wait;
        },
        { stage: 'entryPoints' },
      ),
    ];
    onTestFinished(() => cleanups.forEach((cleanup) => cleanup()));

    process.emit('SIGTERM');
    assertDeepEqual(['entryPoints'], calls);

    entryPointsClosed.resolve();
    await workStarted.wait;
    assertDeepEqual(['entryPoints', 'work'], calls);

    workClosed.resolve();
    await resourcesClosed.wait;
    assertDeepEqual(['entryPoints', 'work', 'resources'], calls);
  });

  void it('runs a handler registered without a stage after entry points and before resources', async () => {
    const calls: string[] = [];
    const resourcesClosed = asyncAwaiter();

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
    await resourcesClosed.wait;

    assertDeepEqual(['entryPoints', 'without stage', 'resources'], calls);
  });

  void it('closes resources when a handler of an earlier step rejects', async () => {
    const resourcesClosed = asyncAwaiter();

    const cleanups = [
      onShutdown(() => Promise.reject(new Error('close failed'))),
      onShutdown(() => resourcesClosed.resolve(), { stage: 'resources' }),
    ];
    onTestFinished(() => cleanups.forEach((cleanup) => cleanup()));

    process.emit('SIGTERM');

    await resourcesClosed.wait;
  });

  void it('closes resources when a handler of an earlier step throws', async () => {
    const resourcesClosed = asyncAwaiter();

    const cleanups = [
      onShutdown(() => {
        throw new Error('close failed');
      }),
      onShutdown(() => resourcesClosed.resolve(), { stage: 'resources' }),
    ];
    onTestFinished(() => cleanups.forEach((cleanup) => cleanup()));

    process.emit('SIGTERM');

    await resourcesClosed.wait;
  });

  void it('skips a handler that was unregistered while an earlier step ran', async () => {
    const calls: string[] = [];
    const resourcesClosed = asyncAwaiter();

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
    await resourcesClosed.wait;

    assertDeepEqual(['consumer', 'store'], calls);
  });
});
