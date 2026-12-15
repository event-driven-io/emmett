import { Clock, unrefTimer, type FixedClock } from './clock';

export type ScheduledTask = { cancel: () => void };

export type Scheduler = {
  schedule: (
    task: () => void | Promise<void>,
    delayInMs: number,
  ) => ScheduledTask;
};

export type FixedScheduler = Scheduler & {
  advanceBy: (ms: number) => Promise<void>;
  countPending: () => number;
};

export const startTimer = (
  task: () => void,
  delayInMs: number,
  options?: { unref?: boolean },
): ScheduledTask => {
  const timer = setTimeout(task, delayInMs);
  if (options?.unref) unrefTimer(timer);
  return { cancel: () => clearTimeout(timer) };
};

const systemScheduler: Scheduler = {
  schedule: (task, delayInMs) =>
    startTimer(() => void task(), delayInMs, { unref: true }),
};

type PendingTask = {
  dueAt: number;
  order: number;
  task: () => void | Promise<void>;
};

const fixedScheduler = (clock: FixedClock): FixedScheduler => {
  const pending = new Set<PendingTask>();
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
        await next.task();
      }

      clock.set(target);
    },
    countPending: () => pending.size,
  };
};

export const Scheduler = {
  system: systemScheduler,
  fixed: (clock: FixedClock = Clock.fixed(0)): FixedScheduler =>
    fixedScheduler(clock),
};
