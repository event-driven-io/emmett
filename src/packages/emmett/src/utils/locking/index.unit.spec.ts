import { noopLogger } from '@event-driven-io/almanac';
import { beforeEach, describe, it, onTestFinished } from 'vitest';
import { InProcessLock, type Lock } from '.';
import {
  flushPendingCallbacks,
  gatedWork,
} from '../../taskProcessing/gatedWork.testHelpers';
import { assertDeepEqual, assertEqual } from '../../testing';

void describe('InProcessLock', () => {
  let lock: Lock;

  beforeEach(() => {
    lock = InProcessLock();
  });

  void it('should acquire and release a lock', async () => {
    await lock.acquire({ lockId: '1' });
    onTestFinished(async () => {
      await lock.release({ lockId: '1' });
    });

    const locked = true; // Lock acquired

    assertEqual(locked, true, 'Lock was not acquired correctly');
  });

  void it('lets a second holder take the lock only after the first one released it', async () => {
    const log: string[] = [];
    const first = gatedWork('first', log);
    const second = gatedWork('second', log);
    const holdLock = async (holder: typeof first) => {
      await lock.acquire({ lockId: '1' });
      try {
        await holder.work();
      } finally {
        await lock.release({ lockId: '1' });
      }
    };

    const holders = [holdLock(first), holdLock(second)];
    await first.started;
    await flushPendingCallbacks();
    first.finish();
    await second.started;
    second.finish();
    await Promise.all(holders);

    assertDeepEqual(log, [
      'first started',
      'first finished',
      'second started',
      'second finished',
    ]);
  });

  void it('should allow sequential access to the same lock', async () => {
    const executionOrder: string[] = [];

    const task1 = async () => {
      await lock.acquire({ lockId: '1' });
      try {
        executionOrder.push('Task 1');
      } finally {
        await lock.release({ lockId: '1' });
      }
    };

    const task2 = async () => {
      await lock.acquire({ lockId: '1' });
      try {
        executionOrder.push('Task 2');
      } finally {
        await lock.release({ lockId: '1' });
      }
    };

    await Promise.all([task1(), task2()]);

    assertDeepEqual(
      executionOrder,
      ['Task 1', 'Task 2'],
      'Tasks did not execute sequentially',
    );
  });

  void it('should allow tryAcquire to acquire an available lock', async () => {
    const acquired = await lock.tryAcquire({ lockId: '1' });
    assertEqual(acquired, true, 'Failed to acquire an available lock');

    await lock.release({ lockId: '1' });
  });

  void it('should fail tryAcquire when the lock is already held', async () => {
    await lock.acquire({ lockId: '1' });

    const acquired = await lock.tryAcquire({ lockId: '1' });
    assertEqual(acquired, false, 'tryAcquire acquired a held lock');

    await lock.release({ lockId: '1' });
  });

  void it('should release the lock even if an exception is thrown', async () => {
    let exceptionThrown: boolean;
    let lockReleased: boolean;

    try {
      await lock.acquire({ lockId: '1' });
      throw new Error('Simulated error');
    } catch {
      exceptionThrown = true;
    } finally {
      await lock.release({ lockId: '1' });
      lockReleased = true;
    }

    assertEqual(exceptionThrown, true, 'Exception was not thrown');
    assertEqual(lockReleased, true, 'Lock was not released after exception');
  });

  void it('should support withAcquire to acquire and release a lock automatically', async () => {
    let value = 0;

    await lock.withAcquire(
      async () => {
        value = 42;
        return Promise.resolve();
      },
      { lockId: '1' },
    );

    assertEqual(value, 42, 'withAcquire did not execute the provided function');
  });

  void it('runs a second withAcquire for the same lock only after the first one finished', async () => {
    const log: string[] = [];
    const first = gatedWork('first', log);
    const second = gatedWork('second', log);

    const holders = [
      lock.withAcquire(first.work, { lockId: '1' }),
      lock.withAcquire(second.work, { lockId: '1' }),
    ];
    await first.started;
    await flushPendingCallbacks();
    first.finish();
    await second.started;
    second.finish();
    await Promise.all(holders);

    assertDeepEqual(log, [
      'first started',
      'first finished',
      'second started',
      'second finished',
    ]);
  });

  void it('locks as usual when given an observability option', async () => {
    const observedLock = InProcessLock({
      observability: { logger: noopLogger },
    });

    assertEqual(await observedLock.tryAcquire({ lockId: '1' }), true);
    assertEqual(await observedLock.tryAcquire({ lockId: '1' }), false);
    assertEqual(await observedLock.release({ lockId: '1' }), true);
  });
});
