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
  /**
   * Waits for work the code under test does, such as a consumer reaching a checkpoint. `Scheduler.system` waits in real time. `Scheduler.fixed` moves its clock to each due task until the work settles.
   *
   * @param work Promise of the work, or its result when the work finished without waiting.
   * @returns Promise that settles like the work.
   */
  waitFor: <T>(work: PromiseLike<T> | T) => Promise<T>;
};

/**
 * Options of `Scheduler.fixed`.
 *
 * @property autoAdvance When `false`, `waitFor` does not move the clock, so time moves only through `advanceBy` and `advanceUntil`. Use it in tests that move time by hand to reach a precise point. Defaults to `true`.
 */
export type FixedSchedulerOptions = { autoAdvance?: boolean };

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
  /**
   * Moves the clock while the given promise is pending, the way time-skipping test environments do. Each step moves the clock to the next due task and runs it, as `advanceBy` does. When no task is pending, or while a consumer of this scheduler reads its source, it waits for the code under test instead of moving the clock, so it works with code that waits on real I/O between its scheduled waits.
   *
   * @param work Promise of the work the test waits for, or its result when the work finished without waiting.
   * @returns Promise that settles like the given work. Tasks due after it settled stay pending.
   */
  advanceUntil: <T>(work: PromiseLike<T> | T) => Promise<T>;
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
  waitFor: (work) => Promise.resolve(work),
};

const busyWork = Symbol('busyWork');

type BusyWork = {
  [busyWork]: <T>(work: () => PromiseLike<T> | T) => Promise<T>;
};

const tracksBusyWork = (
  scheduler: Scheduler,
): scheduler is Scheduler & BusyWork => busyWork in scheduler;

/**
 * Runs work that waits on real I/O, such as a consumer's read. `Scheduler.fixed` does not move its clock on its own while such work is in flight, the way the clock of a real process does not jump ahead while it waits on the database. Other schedulers run the work as it is.
 *
 * @param scheduler Scheduler of the code that does the work.
 * @param work Function that starts the work.
 * @returns Promise that settles like the work.
 */
export const whileBusy = async <T>(
  scheduler: Scheduler,
  work: () => PromiseLike<T> | T,
): Promise<T> =>
  tracksBusyWork(scheduler) ? scheduler[busyWork](work) : work();

type PendingTask = {
  dueAt: number;
  order: number;
  task: () => void | Promise<void>;
};

const fixedScheduler = (
  clock: FixedClock,
  options: FixedSchedulerOptions,
): FixedScheduler & BusyWork => {
  const pending = new Set<PendingTask>();
  const waiters = new Set<() => void>();
  let scheduled = 0;
  let busy = 0;

  const notifyWaiters = () => {
    for (const notify of waiters) notify();
    waiters.clear();
  };

  const whenTrue = async (condition: () => boolean) => {
    while (!condition())
      await new Promise<void>((resolve) => waiters.add(resolve));
  };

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

  const run = (task: PendingTask) => {
    if (!pending.delete(task)) return;
    clock.set(Math.max(clock.now(), task.dueAt));
    void task.task();
  };

  const advanceBy = async (ms: number) => {
    const target = clock.now() + ms;

    for (
      let next = await settledNextDueBy(target);
      next !== undefined;
      next = await settledNextDueBy(target)
    )
      run(next);

    clock.set(target);
  };

  const whenPending = () => whenTrue(() => pending.size > 0);

  const runBusy = async <T>(work: () => PromiseLike<T> | T): Promise<T> => {
    busy++;
    try {
      return await work();
    } finally {
      busy--;
      notifyWaiters();
    }
  };

  const awaited = new Set<Promise<void>>();
  let driving = false;

  const drive = async () => {
    if (driving) return;
    driving = true;
    try {
      while (awaited.size > 0) {
        await whenTrue(
          () => awaited.size === 0 || (pending.size > 0 && busy === 0),
        );
        const next = await settledNextDueBy(Infinity);
        if (awaited.size > 0 && busy === 0 && next !== undefined) run(next);
      }
    } finally {
      driving = false;
    }
  };

  const advanceUntil = <T>(work: PromiseLike<T> | T): Promise<T> => {
    const promise = Promise.resolve(work);
    const settled: Promise<void> = promise.then(
      () => forget(),
      () => forget(),
    );
    const forget = () => {
      awaited.delete(settled);
      notifyWaiters();
    };
    awaited.add(settled);
    void drive();

    return promise;
  };

  return {
    schedule: (task, delayInMs) => {
      const pendingTask: PendingTask = {
        dueAt: clock.now() + Math.max(0, delayInMs),
        order: scheduled++,
        task,
      };
      pending.add(pendingTask);
      notifyWaiters();
      return { cancel: () => pending.delete(pendingTask) };
    },
    advanceBy,
    countPending: () => pending.size,
    whenPending,
    advanceUntil,
    waitFor: (work) =>
      options.autoAdvance === false
        ? Promise.resolve(work)
        : advanceUntil(work),
    [busyWork]: runBusy,
  };
};

/**
 * Schedulers to pass to the code that waits.
 *
 * `system` runs tasks on real timers. `fixed(clock, options)` runs tasks only when time moves: `clock` is the fixed clock it moves (a new one at zero by default), and `options.autoAdvance` decides whether `waitFor` moves it on its own (by default it does).
 */
export const Scheduler = {
  system: systemScheduler,
  fixed: (
    clock: FixedClock = Clock.fixed(0),
    options: FixedSchedulerOptions = {},
  ): FixedScheduler => fixedScheduler(clock, options),
};
