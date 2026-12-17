import { Clock, unrefTimer, type FixedClock } from './clock';

export type ScheduledTask = { cancel: () => void };

/**
 * Options for a scheduled task.
 *
 * @property unref When `true`, the pending task does not keep the process alive. Use it for background timers, such as lock renewal, that should not stop the process from exiting. By default a pending task keeps the process alive until it runs or is cancelled.
 */
export type ScheduleOptions = { unref?: boolean | undefined };

/**
 * Runs tasks after a delay. Pass `Scheduler.system` to use real timers, or `Scheduler.fixed` in tests to move time explicitly.
 */
export type Scheduler = {
  schedule: (
    task: () => void | Promise<void>,
    delayInMs: number,
    options?: ScheduleOptions,
  ) => ScheduledTask;
};

/**
 * Scheduler for tests that runs tasks only when the test moves its clock.
 */
export type FixedScheduler = Scheduler & {
  /**
   * Moves the clock forward and runs every task that falls due on the way, in due time order. Like real timers, it does not wait for a task to finish; it lets pending promise callbacks run before the next task, so a task scheduled on the way runs too when it falls due.
   *
   * @param ms Time to move the clock forward by, in milliseconds.
   * @returns Promise that resolves once the due tasks ran and the clock reached the target time.
   */
  advanceBy: (ms: number) => Promise<void>;
  /**
   * @returns Number of tasks that are scheduled and neither ran nor were cancelled.
   */
  countPending: () => number;
  /**
   * Waits until a task is pending, so a test knows the code under test started to wait.
   *
   * @returns Promise that resolves once a task is scheduled, or at once when a task is already pending.
   */
  whenPending: () => Promise<void>;
};

export const startTimer = (
  task: () => void,
  delayInMs: number,
  options?: ScheduleOptions,
): ScheduledTask => {
  const timer = setTimeout(task, delayInMs);
  if (options?.unref) unrefTimer(timer);
  return { cancel: () => clearTimeout(timer) };
};

const systemScheduler: Scheduler = {
  schedule: (task, delayInMs, options) =>
    startTimer(() => void task(), delayInMs, options),
};

type PendingTask = {
  dueAt: number;
  order: number;
  task: () => void | Promise<void>;
};

const fixedScheduler = (clock: FixedClock): FixedScheduler => {
  const pending = new Set<PendingTask>();
  const waiters = new Set<() => void>();
  let scheduled = 0;

  const nextDueBy = (time: number): PendingTask | undefined => {
    let next: PendingTask | undefined;
    for (const candidate of pending) {
      if (candidate.dueAt > time) continue;
      if (
        next === undefined ||
        candidate.dueAt < next.dueAt ||
        (candidate.dueAt === next.dueAt && candidate.order < next.order)
      )
        next = candidate;
    }
    return next;
  };

  const settledNextDueBy = async (
    time: number,
  ): Promise<PendingTask | undefined> => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    return nextDueBy(time);
  };

  return {
    schedule: (task, delayInMs) => {
      const pendingTask: PendingTask = {
        dueAt: clock.now() + Math.max(0, delayInMs),
        order: scheduled++,
        task,
      };
      pending.add(pendingTask);
      for (const notify of waiters) notify();
      waiters.clear();
      return { cancel: () => pending.delete(pendingTask) };
    },
    advanceBy: async (ms) => {
      const target = clock.now() + ms;

      for (
        let next = await settledNextDueBy(target);
        next !== undefined;
        next = await settledNextDueBy(target)
      ) {
        pending.delete(next);
        clock.set(Math.max(clock.now(), next.dueAt));
        void next.task();
      }

      clock.set(target);
    },
    countPending: () => pending.size,
    whenPending: () =>
      pending.size > 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => waiters.add(resolve)),
  };
};

export const Scheduler = {
  system: systemScheduler,
  fixed: (clock: FixedClock = Clock.fixed(0)): FixedScheduler =>
    fixedScheduler(clock),
};
