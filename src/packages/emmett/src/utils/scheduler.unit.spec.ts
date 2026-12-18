import { describe, it } from 'vitest';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertTrue,
} from '../testing';
import { asyncAwaiter } from './promises';
import { Clock } from './clock';
import { Scheduler } from './scheduler';

void describe('Scheduler', () => {
  void describe('fixed', () => {
    const startedAt = Date.parse('2026-12-14T10:00:00.000Z');

    void it('runs a task only once the clock reaches its due time', async () => {
      const clock = Clock.fixed(startedAt);
      const scheduler = Scheduler.fixed(clock);
      const ranAt: number[] = [];
      scheduler.schedule(() => {
        ranAt.push(clock.now());
      }, 1_000);

      await scheduler.advanceBy(999);
      assertDeepEqual([], ranAt);

      await scheduler.advanceBy(1);
      assertDeepEqual([startedAt + 1_000], ranAt);
    });

    void it('runs due tasks in due time order, each at its own due time, and ends at the advanced time', async () => {
      const clock = Clock.fixed(startedAt);
      const scheduler = Scheduler.fixed(clock);
      const runs: string[] = [];
      scheduler.schedule(() => {
        runs.push(`later at ${clock.now() - startedAt}`);
      }, 300);
      scheduler.schedule(() => {
        runs.push(`sooner at ${clock.now() - startedAt}`);
      }, 100);

      await scheduler.advanceBy(500);

      assertDeepEqual(['sooner at 100', 'later at 300'], runs);
      assertEqual(startedAt + 500, clock.now());
    });

    void it('returns from advanceBy only after an async task finished', async () => {
      const scheduler = Scheduler.fixed();
      const work = asyncAwaiter<void>();
      let finished = false;
      scheduler.schedule(async () => {
        setImmediate(() => work.resolve());
        await work.wait;
        finished = true;
      }, 100);

      await scheduler.advanceBy(100);

      assertEqual(true, finished);
    });

    void it('runs a task scheduled by a due task when it falls within the advanced time', async () => {
      const clock = Clock.fixed(startedAt);
      const scheduler = Scheduler.fixed(clock);
      const ranAt: number[] = [];
      const renew = () => {
        ranAt.push(clock.now() - startedAt);
        scheduler.schedule(renew, 100);
      };
      scheduler.schedule(renew, 100);

      await scheduler.advanceBy(250);

      assertDeepEqual([100, 200], ranAt);
    });

    void it('lets the code a task woke up run at the due time of that task, before the clock moves on', async () => {
      const clock = Clock.fixed(startedAt);
      const scheduler = Scheduler.fixed(clock);
      const woken = asyncAwaiter<void>();
      let continuedAt: number | undefined;
      scheduler.schedule(() => woken.resolve(), 100);
      void (async () => {
        await woken.wait;
        await Promise.resolve();
        continuedAt = clock.now() - startedAt;
      })();

      await scheduler.advanceBy(500);

      assertEqual(100, continuedAt);
    });

    void it('runs a task that code already running schedules after the advance started', async () => {
      const clock = Clock.fixed(startedAt);
      const scheduler = Scheduler.fixed(clock);
      const ranAt: number[] = [];
      void (async () => {
        await Promise.resolve();
        await Promise.resolve();
        scheduler.schedule(() => {
          ranAt.push(clock.now() - startedAt);
        }, 100);
      })();

      await scheduler.advanceBy(100);

      assertDeepEqual([100], ranAt);
    });

    void it('runs a task once it advanced by its delay when given no clock', async () => {
      const scheduler = Scheduler.fixed();
      let ran = false;
      scheduler.schedule(() => {
        ran = true;
      }, 100);

      await scheduler.advanceBy(99);
      assertFalse(ran);

      await scheduler.advanceBy(1);
      assertEqual(true, ran);
    });

    void it('does not run a cancelled task', async () => {
      const scheduler = Scheduler.fixed();
      let ran = false;
      const task = scheduler.schedule(() => {
        ran = true;
      }, 100);

      task.cancel();
      await scheduler.advanceBy(1_000);

      assertFalse(ran);
    });

    void it('counts the tasks that are scheduled and neither ran nor were cancelled', async () => {
      const scheduler = Scheduler.fixed();
      scheduler.schedule(() => {}, 100);
      scheduler.schedule(() => {}, 200).cancel();
      scheduler.schedule(() => {}, 300);

      await scheduler.advanceBy(100);

      assertEqual(1, scheduler.countPending());
    });

    void it('moves time to each due task until the awaited promise settles, and returns its result', async () => {
      const clock = Clock.fixed(startedAt);
      const scheduler = Scheduler.fixed(clock);
      const sleep = (ms: number) =>
        new Promise<void>((resolve) => scheduler.schedule(resolve, ms));
      const ranAt: number[] = [];
      const work = async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        await sleep(100);
        ranAt.push(clock.now() - startedAt);
        await new Promise<void>((resolve) => setImmediate(resolve));
        await sleep(200);
        ranAt.push(clock.now() - startedAt);
        return 'done';
      };

      const result = await scheduler.advanceUntil(work());

      assertEqual('done', result);
      assertDeepEqual([100, 300], ranAt);
      assertEqual(startedAt + 300, clock.now());
    });

    void it('stops moving time once the awaited promise settled, and leaves later tasks pending', async () => {
      const clock = Clock.fixed(startedAt);
      const scheduler = Scheduler.fixed(clock);
      let laterRan = false;
      scheduler.schedule(() => {
        laterRan = true;
      }, 1_000);
      const done = new Promise<void>((resolve) =>
        scheduler.schedule(resolve, 100),
      );

      await scheduler.advanceUntil(done);

      assertFalse(laterRan);
      assertEqual(startedAt + 100, clock.now());
      assertEqual(1, scheduler.countPending());
    });

    void it('returns a value that is not a promise without moving time', async () => {
      const clock = Clock.fixed(startedAt);
      const scheduler = Scheduler.fixed(clock);
      scheduler.schedule(() => {}, 100);

      const result = await scheduler.advanceUntil('done');

      assertEqual('done', result);
      assertEqual(startedAt, clock.now());
    });

    void it('rejects with the error of the awaited promise', async () => {
      const scheduler = Scheduler.fixed();
      const failed = new Promise<void>((_, reject) =>
        scheduler.schedule(() => reject(new Error('Failed')), 100),
      );

      const error = await scheduler.advanceUntil(failed).then(
        () => undefined,
        (error: unknown) => error,
      );

      assertEqual('Failed', (error as Error).message);
    });

    void it('waits for work by moving time to each due task until the work settles', async () => {
      const clock = Clock.fixed(startedAt);
      const scheduler = Scheduler.fixed(clock);
      const done = new Promise<string>((resolve) =>
        scheduler.schedule(() => resolve('done'), 100),
      );

      const result = await scheduler.waitFor(done);

      assertEqual('done', result);
      assertEqual(startedAt + 100, clock.now());
    });

    void it('waits for work without moving time when time moves only by hand', async () => {
      const clock = Clock.fixed(startedAt);
      const scheduler = Scheduler.fixed(clock, { autoAdvance: false });
      const done = new Promise<void>((resolve) =>
        scheduler.schedule(resolve, 100),
      );
      let settled = false;
      const waited = scheduler.waitFor(done).then(() => {
        settled = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assertFalse(settled);
      assertEqual(startedAt, clock.now());

      await scheduler.advanceBy(100);
      await waited;

      assertTrue(settled);
    });

    void it('keeps time still while work is in flight, and moves it once the work ended', async () => {
      const clock = Clock.fixed(startedAt);
      const scheduler = Scheduler.fixed(clock);
      const steps: string[] = [];
      scheduler.schedule(() => {
        steps.push(`timer at ${clock.now() - startedAt}`);
      }, 100);
      const io = asyncAwaiter<void>();
      const work = async () => {
        await scheduler.whileBusy(() => io.wait);
        steps.push('work ended');
        await new Promise<void>((resolve) => scheduler.schedule(resolve, 200));
      };

      const waited = scheduler.waitFor(work());
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
      assertDeepEqual([], steps);
      assertEqual(startedAt, clock.now());

      io.resolve();
      await waited;

      assertDeepEqual(['work ended', 'timer at 100'], steps);
      assertEqual(startedAt + 200, clock.now());
    });

    void it('returns the result of the work it ran as busy', async () => {
      const scheduler = Scheduler.fixed();

      const result = await scheduler.whileBusy(() => Promise.resolve('done'));

      assertEqual('done', result);
    });

    void it('stops moving time once the inner of two nested waits settled', async () => {
      const clock = Clock.fixed(startedAt);
      const scheduler = Scheduler.fixed(clock);
      let laterRan = false;
      const done = new Promise<void>((resolve) =>
        scheduler.schedule(resolve, 100),
      );
      scheduler.schedule(() => {
        laterRan = true;
      }, 150);

      await scheduler.advanceUntil(scheduler.waitFor(done));

      assertFalse(laterRan);
      assertEqual(startedAt + 100, clock.now());
    });

    void it('runs each task once when two waits move time at the same time', async () => {
      const scheduler = Scheduler.fixed();
      let runs = 0;
      scheduler.schedule(() => {
        runs++;
      }, 50);
      const first = new Promise<void>((resolve) =>
        scheduler.schedule(resolve, 100),
      );
      const second = new Promise<void>((resolve) =>
        scheduler.schedule(resolve, 100),
      );

      await Promise.all([scheduler.waitFor(first), scheduler.waitFor(second)]);

      assertEqual(1, runs);
    });

    void it('notifies a waiter once code schedules a task', async () => {
      const scheduler = Scheduler.fixed();
      const runs: string[] = [];
      const waited = scheduler.whenPending().then(() => {
        runs.push('pending');
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      runs.push('scheduled');

      scheduler.schedule(() => {}, 100);
      await waited;

      assertDeepEqual(['scheduled', 'pending'], runs);
    });

    void it('notifies a waiter at once when a task is already pending', async () => {
      const scheduler = Scheduler.fixed();
      scheduler.schedule(() => {}, 100);

      await scheduler.whenPending();

      assertEqual(1, scheduler.countPending());
    });

    void it('keeps a waiter waiting while the only scheduled task was cancelled', async () => {
      const scheduler = Scheduler.fixed();
      scheduler.schedule(() => {}, 100).cancel();
      let notified = false;
      const waited = scheduler.whenPending().then(() => {
        notified = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assertFalse(notified);

      scheduler.schedule(() => {}, 100);
      await waited;

      assertTrue(notified);
    });
  });

  void describe('system', () => {
    void it('runs a scheduled task after its delay', async () => {
      const ran = asyncAwaiter<string>();

      Scheduler.system.schedule(() => ran.resolve('ran'), 0);

      assertEqual('ran', await ran.wait);
    });

    void it('does not run a task cancelled before its delay passed', async () => {
      const runs: string[] = [];
      const laterRan = asyncAwaiter<void>();

      const cancelled = Scheduler.system.schedule(() => {
        runs.push('cancelled');
      }, 0);
      Scheduler.system.schedule(() => {
        runs.push('later');
        laterRan.resolve();
      }, 0);
      cancelled.cancel();
      await laterRan.wait;

      assertDeepEqual(['later'], runs);
    });

    void it('waits for work as it is', async () => {
      const result = await Scheduler.system.waitFor(Promise.resolve('done'));

      assertEqual('done', result);
    });

    void it('returns the result of the work it ran as busy', async () => {
      const result = await Scheduler.system.whileBusy(() =>
        Promise.resolve('done'),
      );

      assertEqual('done', result);
    });

    const timersKeepingProcessAlive = () =>
      process.getActiveResourcesInfo().filter((type) => type === 'Timeout')
        .length;

    void it('keeps the process alive while a task is pending', () => {
      const before = timersKeepingProcessAlive();

      const pending = Scheduler.system.schedule(() => {}, 60_000);
      const whilePending = timersKeepingProcessAlive();
      pending.cancel();

      assertEqual(before + 1, whilePending);
      assertEqual(before, timersKeepingProcessAlive());
    });

    void it('does not keep the process alive for a pending task scheduled with unref', () => {
      const before = timersKeepingProcessAlive();

      const pending = Scheduler.system.schedule(() => {}, 60_000, {
        unref: true,
      });
      const whilePending = timersKeepingProcessAlive();
      pending.cancel();

      assertEqual(before, whilePending);
    });
  });
});
