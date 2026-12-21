import { getEventListeners } from 'node:events';
import { describe, it } from 'vitest';
import { assertEqual, assertThrowsAsync } from '../testing';
import { Clock } from './clock';
import {
  Aborted,
  delayOrAbort,
  orAborted,
  orTimeout,
  TimedOut,
} from './promises';
import { Scheduler } from './scheduler';

void describe('delayOrAbort', () => {
  const startedAt = Date.parse('2026-12-14T10:00:00.000Z');

  void it('resolves once the given scheduler reaches the end of the delay', async () => {
    const clock = Clock.fixed(startedAt);
    const scheduler = Scheduler.fixed(clock);
    let resolvedAt: number | undefined;

    void delayOrAbort(100, new AbortController().signal, { scheduler }).then(
      () => {
        resolvedAt = clock.now() - startedAt;
      },
    );
    await scheduler.advanceBy(500);

    assertEqual(100, resolvedAt);
  });

  void it('resolves at once when the signal aborts before the delay passed', async () => {
    const controller = new AbortController();
    const waiting = delayOrAbort(100, controller.signal, {
      scheduler: Scheduler.fixed(),
    });

    controller.abort();

    await waiting;
  });
});

void describe('orAborted', () => {
  void it('resolves with the promise result when the signal does not abort', async () => {
    const controller = new AbortController();

    assertEqual(1, await orAborted(Promise.resolve(1), controller.signal));
  });

  void it('resolves Aborted when the signal aborts while the promise is pending', async () => {
    const controller = new AbortController();
    const result = orAborted(new Promise<never>(() => {}), controller.signal);

    controller.abort();

    assertEqual(Aborted, await result);
  });

  void it('resolves Aborted when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    assertEqual(
      Aborted,
      await orAborted(Promise.resolve(1), controller.signal),
    );
  });

  void it('rejects with the promise error', async () => {
    const controller = new AbortController();

    await assertThrowsAsync(
      () => orAborted(Promise.reject(new Error('failed')), controller.signal),
      (error) => error.message === 'failed',
    );
  });

  void it('removes its abort listener once the promise resolves', async () => {
    const controller = new AbortController();

    await orAborted(Promise.resolve(1), controller.signal);

    assertEqual(0, getEventListeners(controller.signal, 'abort').length);
  });
});

void describe('orTimeout', () => {
  void it('resolves with the promise result and cancels the timer when it settles before the timeout', async () => {
    const scheduler = Scheduler.fixed();

    const result = await orTimeout(Promise.resolve(42), 100, scheduler);

    assertEqual(42, result);
    assertEqual(0, scheduler.countPending());
  });

  void it('resolves TimedOut when the timeout elapses before the promise settles', async () => {
    const scheduler = Scheduler.fixed();
    const pending = orTimeout(new Promise<number>(() => {}), 100, scheduler);

    await scheduler.advanceBy(100);

    assertEqual(TimedOut, await pending);
  });

  void it('awaits the promise with no timer when timeout is undefined', async () => {
    const scheduler = Scheduler.fixed();

    const result = await orTimeout(Promise.resolve('ok'), undefined, scheduler);

    assertEqual('ok', result);
    assertEqual(0, scheduler.countPending());
  });

  void it('rejects with the promise error and cancels the timer', async () => {
    const scheduler = Scheduler.fixed();

    await assertThrowsAsync(
      () => orTimeout(Promise.reject(new Error('boom')), 100, scheduler),
      (error) => error.message === 'boom',
    );
    assertEqual(0, scheduler.countPending());
  });
});
