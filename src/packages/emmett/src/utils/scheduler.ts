import { EmmettError } from '../errors';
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
 * Options for `FixedScheduler.advanceUntil`.
 *
 * @property maxSteps Maximum number of scheduled tasks to run before rejecting with an error instead of looping indefinitely. Defaults to `10_000`.
 */
export type AdvanceUntilOptions = { maxSteps?: number };

export const DefaultAdvanceUntilMaxSteps = 10_000;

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
   * Moves the clock to the next pending task and runs it. Returns `false` when no task is pending.
   *
   * @returns Promise that resolves to `true` if a task ran, or `false` if none was pending.
   */
  advanceToNext: () => Promise<boolean>;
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
   * Moves the clock to each due task until the given promise settles. Intended for pure in-memory work without external I/O; rejects with an error if more than `maxSteps` tasks run before the promise settles.
   *
   * @param work Promise of the work the test waits for, or its result when the work finished without waiting.
   * @param options Optional step limit.
   * @returns Promise that settles like the given work. Tasks due after it settled stay pending.
   */
  advanceUntil: <T>(
    work: PromiseLike<T> | T,
    options?: AdvanceUntilOptions,
  ) => Promise<T>;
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

type AwaitedEntry = {
  maxSteps: number;
  fail: (error: EmmettError) => void;
};

const fixedScheduler = (clock: FixedClock): FixedScheduler => {
  const pending = new Set<PendingTask>();
  const waiters = new Set<() => void>();
  let scheduled = 0;
  let advancing = false;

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

  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

  const settledNextDueBy = async (
    time: number,
  ): Promise<PendingTask | undefined> => {
    await settle();
    return nextDueBy(time);
  };

  const run = (task: PendingTask) => {
    if (!pending.delete(task)) return;
    clock.set(Math.max(clock.now(), task.dueAt));
    void task.task();
  };

  const enterManualAdvance = (method: 'advanceBy' | 'advanceToNext') => {
    if (advancing || awaited.size > 0)
      throw new EmmettError(
        `FixedScheduler.${method} cannot be called while time is already advancing`,
      );
    advancing = true;
  };

  const advanceBy = async (ms: number) => {
    enterManualAdvance('advanceBy');
    try {
      const target = clock.now() + ms;

      for (
        let next = await settledNextDueBy(target);
        next !== undefined;
        next = await settledNextDueBy(target)
      )
        run(next);

      clock.set(target);
    } finally {
      advancing = false;
    }
  };

  const advanceToNext = async (): Promise<boolean> => {
    enterManualAdvance('advanceToNext');
    try {
      const next = await settledNextDueBy(Infinity);
      if (next === undefined) return false;

      run(next);
      await settle();
      return true;
    } finally {
      advancing = false;
    }
  };

  const whenPending = () => whenTrue(() => pending.size > 0);

  const awaited = new Set<AwaitedEntry>();
  let driving = false;
  let driveSteps = 0;

  const stepLimit = (): number => {
    let limit = DefaultAdvanceUntilMaxSteps;
    for (const entry of awaited) {
      if (entry.maxSteps < limit) limit = entry.maxSteps;
    }
    return limit;
  };

  const drive = async () => {
    if (driving) return;
    driving = true;
    try {
      while (awaited.size > 0) {
        await whenTrue(() => awaited.size === 0 || pending.size > 0);
        if (awaited.size === 0) return;
        const next = await settledNextDueBy(Infinity);
        if (awaited.size === 0 || next === undefined) continue;

        const limit = stepLimit();
        if (driveSteps >= limit) {
          const error = new EmmettError(
            `FixedScheduler.advanceUntil exceeded ${limit} steps without settling. Use advanceBy or advanceToNext when waiting on real I/O or self-rescheduling timers.`,
          );
          const entries = [...awaited];
          awaited.clear();
          driveSteps = 0;
          for (const entry of entries) entry.fail(error);
          notifyWaiters();
          return;
        }

        driveSteps++;
        run(next);
      }
    } finally {
      driving = false;
      if (awaited.size === 0) driveSteps = 0;
    }
  };

  const advanceUntil = <T>(
    work: PromiseLike<T> | T,
    options?: AdvanceUntilOptions,
  ): Promise<T> => {
    if (advancing)
      return Promise.reject(
        new EmmettError(
          'FixedScheduler.advanceUntil cannot be called while time is already advancing',
        ),
      );

    const promise = Promise.resolve(work);
    let rejectLimit!: (error: EmmettError) => void;
    const limitReached = new Promise<never>((_resolve, reject) => {
      rejectLimit = reject;
    });

    const entry: AwaitedEntry = {
      maxSteps: options?.maxSteps ?? DefaultAdvanceUntilMaxSteps,
      fail: rejectLimit,
    };

    const forget = () => {
      awaited.delete(entry);
      if (awaited.size === 0) driveSteps = 0;
      notifyWaiters();
    };

    void promise.then(forget, forget);
    awaited.add(entry);
    void drive();

    return Promise.race([promise, limitReached]);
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
    advanceToNext,
    countPending: () => pending.size,
    whenPending,
    advanceUntil,
  };
};

/**
 * Schedulers to pass to the code that waits.
 *
 * `system` runs tasks on real timers. `fixed(clock)` runs tasks only when the test moves its clock (a new fixed clock at zero by default).
 */
export const Scheduler = {
  system: systemScheduler,
  fixed: (clock: FixedClock = Clock.fixed(0)): FixedScheduler =>
    fixedScheduler(clock),
};
