import { Clock } from '../../utils/clock';
import { Scheduler } from '../../utils/scheduler';

export const retryTimeline = () => {
  const clock = Clock.fixed(0);
  const scheduler = Scheduler.fixed(clock);

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      scheduler.schedule(() => resolve(), ms);
    });

  const settle = async <T>(promise: Promise<T>): Promise<T> => {
    const settled = promise.then(
      () => true,
      () => true,
    );

    while (
      !(await Promise.race([
        settled,
        scheduler.whenPending().then(() => false),
      ]))
    )
      await scheduler.advanceBy(10_000);

    return promise;
  };

  return { clock, scheduler, context: { clock, scheduler }, sleep, settle };
};
