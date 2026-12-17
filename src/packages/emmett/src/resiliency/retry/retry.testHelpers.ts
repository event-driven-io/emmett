import { TransientError } from '../../errors';
import { Clock } from '../../utils/clock';
import { Scheduler } from '../../utils/scheduler';
import { retryPolicy } from './asyncRetry';
import type { AsyncRetryOptions } from './retry';

export const retryTimeline = () => {
  const clock = Clock.fixed(0);
  const scheduler = Scheduler.fixed(clock);

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      scheduler.schedule(() => resolve(), ms);
    });

  const settle = <T>(promise: Promise<T>): Promise<T> =>
    scheduler.advanceUntil(promise);

  return { clock, scheduler, context: { clock, scheduler }, sleep, settle };
};

export const retryWaits = async (
  options: AsyncRetryOptions,
  retries: number,
): Promise<number[]> => {
  const clock = Clock.fixed(0);
  const scheduler = Scheduler.fixed(clock);
  const retry = retryPolicy(options, { clock, scheduler });
  const waits: number[] = [];

  for (let i = 0; i < retries; i++) {
    const startedAt = clock.now();
    const waited = retry
      .waitOrThrow(new TransientError('Failed'))
      .then(() => waits.push(clock.now() - startedAt));
    await scheduler.advanceBy(options.maxTimeout ?? 60_000);
    await waited;
  }

  return waits;
};
