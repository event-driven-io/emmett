import { describe, it, onTestFinished } from 'vitest';
import {
  assertDeepEqual,
  assertEqual,
  assertRejects,
  assertTrue,
} from '../../testing';
import { asyncAwaiter } from '../promises';
import { closeable, combineErrors, runSteps } from './closeable';
import { onShutdown } from './gracefulShutdown';

void describe('closeable', () => {
  void it('closes once when it is closed twice at the same time', async () => {
    let closes = 0;
    const resource = closeable(() => {
      closes++;
      return Promise.resolve();
    });

    await Promise.all([resource.close(), resource.close()]);

    assertEqual(1, closes);
  });

  void it('closes when the process receives SIGTERM', async () => {
    const closed = asyncAwaiter();
    await using _resource = closeable(() => {
      closed.resolve();
      return Promise.resolve();
    });

    process.emit('SIGTERM');

    await closed.wait;
  });

  void it('stops listening for SIGTERM once it is closed', async () => {
    const listenersBefore = process.listenerCount('SIGTERM');
    const resource = closeable(() => Promise.resolve());

    await resource.close();

    assertEqual(listenersBefore, process.listenerCount('SIGTERM'));
  });

  void it('closes on SIGTERM in the stage it was given, after the work has finished', async () => {
    const calls: string[] = [];
    const workStarted = asyncAwaiter();
    const workFinished = asyncAwaiter();
    const resourceClosed = asyncAwaiter();

    await using _resource = closeable(
      () => {
        calls.push('resource');
        resourceClosed.resolve();
        return Promise.resolve();
      },
      { stage: 'resources' },
    );
    const stopWorkOnShutdown = onShutdown(async () => {
      calls.push('work');
      workStarted.resolve();
      await workFinished.wait;
    });
    onTestFinished(stopWorkOnShutdown);

    process.emit('SIGTERM');
    await workStarted.wait;
    assertDeepEqual(['work'], calls);

    workFinished.resolve();
    await resourceClosed.wait;
    assertDeepEqual(['work', 'resource'], calls);
  });

  void it('closes when it leaves an await using block', async () => {
    let closes = 0;
    {
      await using _resource = closeable(() => {
        closes++;
        return Promise.resolve();
      });
    }

    assertEqual(1, closes);
  });
});

void describe('combineErrors', () => {
  void it('returns undefined when no errors were collected', () => {
    assertEqual(undefined, combineErrors([], 'nothing failed'));
  });

  void it('returns the single Error instance unchanged', () => {
    const failure = new Error('single failure');

    assertEqual(failure, combineErrors([failure], 'ignored'));
  });

  void it('wraps a single non-Error thrown value in an Error', () => {
    const combined = combineErrors(['raw failure'], 'ignored');

    assertTrue(combined instanceof Error);
    assertEqual('raw failure', (combined as Error).message);
  });

  void it('returns an AggregateError holding every error when several failed', () => {
    const first = new Error('first');
    const second = new Error('second');

    const combined = combineErrors([first, second], 'two steps failed');

    assertTrue(combined instanceof AggregateError);
    assertEqual('two steps failed', (combined as AggregateError).message);
    assertDeepEqual([first, second], (combined as AggregateError).errors);
  });

  void it('flattens nested AggregateErrors when combining errors', () => {
    const first = new Error('first');
    const second = new Error('second');
    const third = new Error('third');

    const combined = combineErrors(
      [new AggregateError([first, second], 'inner'), third],
      'outer',
    );

    assertTrue(combined instanceof AggregateError);
    assertEqual('outer', (combined as AggregateError).message);
    assertDeepEqual(
      [first, second, third],
      (combined as AggregateError).errors,
    );
  });
});

void describe('runSteps', () => {
  void it('runs sync and async steps in strict sequential order', async () => {
    const order: string[] = [];
    const secondStarted = asyncAwaiter();
    const gate = asyncAwaiter();

    const running = runSteps([
      () => {
        order.push('first');
      },
      async () => {
        order.push('second-start');
        secondStarted.resolve();
        await gate.wait;
        order.push('second-end');
      },
      () => {
        order.push('third');
      },
    ]);

    await secondStarted.wait;
    assertDeepEqual(['first', 'second-start'], order);

    gate.resolve();
    await running;

    assertDeepEqual(['first', 'second-start', 'second-end', 'third'], order);
  });

  void it('runs every remaining step when one step fails and rejects with that exact error', async () => {
    const order: string[] = [];
    const failure = new Error('step 2 failed');

    const result = runSteps([
      () => {
        order.push('step-1');
      },
      () => {
        order.push('step-2');
        return Promise.reject(failure);
      },
      () => {
        order.push('step-3');
      },
    ]);

    await assertRejects(result, failure);
    assertDeepEqual(['step-1', 'step-2', 'step-3'], order);
  });

  void it('runs every remaining step when several steps fail and rejects with AggregateError in order', async () => {
    const order: string[] = [];
    const first = new Error('first failure');
    const second = new Error('second failure');

    const result = runSteps(
      [
        () => {
          order.push('step-1');
          throw first;
        },
        () => {
          order.push('step-2');
        },
        () => {
          order.push('step-3');
          return Promise.reject(second);
        },
        () => {
          order.push('step-4');
        },
      ],
      'teardown failed',
    );

    await assertRejects(
      result,
      (error: unknown) =>
        error instanceof AggregateError &&
        error.message === 'teardown failed' &&
        error.errors.length === 2 &&
        error.errors[0] === first &&
        error.errors[1] === second,
    );
    assertDeepEqual(['step-1', 'step-2', 'step-3', 'step-4'], order);
  });
});
