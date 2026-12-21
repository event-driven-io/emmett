import { describe, expectTypeOf, it } from 'vitest';
import { isTransientError, TransientError } from '../../errors';
import {
  assertDeepEqual,
  assertEqual,
  assertRejects,
  assertTrue,
} from '../../testing';
import {
  asyncRetry,
  asyncRetryResult,
  retryPolicy,
  type AsyncRetryOptions,
  type AsyncRetryStopInfo,
} from './index';
import { retryTimeline, retryWaits } from './retry.testHelpers';

void describe('asyncRetry types', () => {
  void it('exports public option types', () => {
    expectTypeOf<AsyncRetryOptions>().toBeObject();
  });

  void it('infers the result type', () => {
    expectTypeOf(asyncRetry(() => 'hello')).toEqualTypeOf<Promise<string>>();
    expectTypeOf(asyncRetry(() => 1)).toEqualTypeOf<Promise<number>>();
    expectTypeOf(asyncRetry(() => Promise.resolve('hello'))).toEqualTypeOf<
      Promise<string>
    >();
    expectTypeOf(asyncRetry(() => Promise.resolve(1))).toEqualTypeOf<
      Promise<number>
    >();

    expectTypeOf(
      asyncRetry((attempt, bail) => {
        expectTypeOf(attempt).toEqualTypeOf<number>();
        expectTypeOf(bail).toEqualTypeOf<(e: unknown) => void>();
      }),
    ).toEqualTypeOf<Promise<void>>();

    expectTypeOf(
      asyncRetry<void, Error>((attempt, bail) => {
        expectTypeOf(attempt).toEqualTypeOf<number>();
        expectTypeOf(bail).toEqualTypeOf<(e: Error) => void>();
      }),
    ).toEqualTypeOf<Promise<void>>();

    expectTypeOf(
      asyncRetry((attempt) => {
        expectTypeOf(attempt).toEqualTypeOf<number>();
      }),
    ).toEqualTypeOf<Promise<void>>();
  });

  void it('accepts the options', () => {
    expectTypeOf(asyncRetry(() => 'hello', { retries: 3 })).toEqualTypeOf<
      Promise<string>
    >();
    expectTypeOf(asyncRetry(() => 'hello', { factor: 2 })).toEqualTypeOf<
      Promise<string>
    >();
    expectTypeOf(asyncRetry(() => 'hello', { minTimeout: 3 })).toEqualTypeOf<
      Promise<string>
    >();
    expectTypeOf(() =>
      asyncRetry(() => 'hello', { maxTimeout: 4 }),
    ).returns.toEqualTypeOf<Promise<string>>();
    expectTypeOf(asyncRetry(() => 'hello', { randomize: true })).toEqualTypeOf<
      Promise<string>
    >();
    expectTypeOf(asyncRetry(() => 'hello', { forever: false })).toEqualTypeOf<
      Promise<string>
    >();
    expectTypeOf(asyncRetry(() => 'hello', { unref: true })).toEqualTypeOf<
      Promise<string>
    >();
    expectTypeOf(asyncRetry(() => 'hello', { maxRetryTime: 1 })).toEqualTypeOf<
      Promise<string>
    >();
  });

  void it('types the onRetry arguments', () => {
    expectTypeOf(
      asyncRetry(() => 'hello', {
        onRetry: (e, attempt) => {
          expectTypeOf(e).toEqualTypeOf<unknown>();
          expectTypeOf(attempt).toEqualTypeOf<number>();
          return 42;
        },
      }),
    ).toEqualTypeOf<Promise<string>>();

    expectTypeOf(
      asyncRetry<string, Error>(() => 'hello', {
        onRetry: (e, attempt) => {
          expectTypeOf(e).toEqualTypeOf<Error>();
          expectTypeOf(attempt).toEqualTypeOf<number>();
          return 42;
        },
      }),
    ).toEqualTypeOf<Promise<string>>();

    expectTypeOf(
      asyncRetry(() => 'hello', {
        onRetry: (e: Error, attempt) => {
          expectTypeOf(e).toEqualTypeOf<Error>();
          expectTypeOf(attempt).toEqualTypeOf<number>();
          return 42;
        },
      }),
    ).toEqualTypeOf<Promise<string>>();
  });
});

void describe('asyncRetry', () => {
  void it('waits between attempts with a valid delay when a timeout option is undefined', async () => {
    const { clock, context, settle } = retryTimeline();
    const triedAt: number[] = [];

    const result = await settle(
      asyncRetry(
        () => {
          triedAt.push(clock.now());
          return Promise.resolve(triedAt.length);
        },
        {
          retries: 1,
          minTimeout: 100,
          maxTimeout: undefined,
          randomize: false,
          shouldRetryResult: (attempt) => attempt < 2,
        },
        context,
      ),
    );

    assertEqual(2, result);
    assertDeepEqual([0, 100], triedAt);
  });

  void it('retries a result that shouldRetryResult rejects even when shouldRetryError would not retry an error', async () => {
    const { context, settle } = retryTimeline();
    let attempts = 0;

    const result = await settle(
      asyncRetry(
        () => Promise.resolve(++attempts),
        {
          retries: 5,
          shouldRetryResult: (attempt) => attempt < 3,
          shouldRetryError: isTransientError,
        },
        context,
      ),
    );

    assertEqual(3, result);
  });

  void it('stops waiting at once when aborted, and fails with the error of the last attempt', async () => {
    const { scheduler, context } = retryTimeline();
    const controller = new AbortController();
    const failure = new TransientError('Lost');
    let attempts = 0;

    await assertRejects(
      asyncRetry(
        () => {
          attempts++;
          return Promise.reject(failure);
        },
        { forever: true, onRetry: () => controller.abort() },
        { ...context, signal: controller.signal },
      ),
      failure,
    );

    assertEqual(1, attempts);
    assertEqual(0, scheduler.countPending());
  });

  void it('does not retry an attempt that fails after the abort', async () => {
    const { scheduler, context } = retryTimeline();
    const controller = new AbortController();
    const failure = new TransientError('Lost');
    let attempts = 0;

    await assertRejects(
      asyncRetry(
        () => {
          attempts++;
          controller.abort();
          return Promise.reject(failure);
        },
        { forever: true },
        { ...context, signal: controller.signal },
      ),
      failure,
    );

    assertEqual(1, attempts);
    assertEqual(0, scheduler.countPending());
  });

  void it('passes the 1-based attempt number to the operation on each try', async () => {
    const { context, settle } = retryTimeline();
    const seen: number[] = [];

    const result = await settle(
      asyncRetry(
        (attempt) => {
          seen.push(attempt);
          if (attempt < 3) return Promise.reject(new TransientError('Lost'));
          return Promise.resolve('ok');
        },
        { retries: 3, minTimeout: 10, randomize: false },
        context,
      ),
    );

    assertEqual('ok', result);
    assertDeepEqual([1, 2, 3], seen);
  });

  void it('calls onStop with not_retryable when shouldRetryError rejects the error', async () => {
    const { context } = retryTimeline();
    const failure = new Error('fatal');
    const stops: AsyncRetryStopInfo[] = [];

    await assertRejects(
      asyncRetry(
        () => Promise.reject(failure),
        {
          retries: 3,
          shouldRetryError: () => false,
          onStop: (info) => stops.push(info),
        },
        context,
      ),
      failure,
    );

    assertDeepEqual(
      [{ attempt: 1, reason: 'not_retryable', error: failure }],
      stops,
    );
  });

  void it('calls onStop with not_retryable when bail is called', async () => {
    const { context, settle } = retryTimeline();
    const failure = new Error('stop now');
    const stops: AsyncRetryStopInfo[] = [];
    let attempts = 0;

    await assertRejects(
      settle(
        asyncRetry(
          (attempt, bail) => {
            attempts = attempt;
            if (attempt === 2) {
              bail(failure);
              return 'ignored';
            }
            return Promise.reject(new TransientError('Lost'));
          },
          {
            retries: 3,
            minTimeout: 10,
            randomize: false,
            onStop: (info) => stops.push(info),
          },
          context,
        ),
      ),
      failure,
    );

    assertEqual(2, attempts);
    assertDeepEqual(
      [{ attempt: 2, reason: 'not_retryable', error: failure }],
      stops,
    );
  });

  void it('calls onStop with attempts_exhausted once retries run out', async () => {
    const { context, settle } = retryTimeline();
    const failure = new TransientError('Lost');
    const stops: AsyncRetryStopInfo[] = [];
    const retried: number[] = [];

    await assertRejects(
      settle(
        asyncRetry(
          () => Promise.reject(failure),
          {
            retries: 2,
            minTimeout: 10,
            randomize: false,
            onRetry: (_error, attempt) => retried.push(attempt),
            onStop: (info) => stops.push(info),
          },
          context,
        ),
      ),
      failure,
    );

    assertDeepEqual([1, 2], retried);
    assertDeepEqual(
      [{ attempt: 3, reason: 'attempts_exhausted', error: failure }],
      stops,
    );
  });

  void it('calls onStop with aborted when the signal aborts during backoff wait', async () => {
    const { context } = retryTimeline();
    const controller = new AbortController();
    const failure = new TransientError('Lost');
    const stops: AsyncRetryStopInfo[] = [];

    await assertRejects(
      asyncRetry(
        () => Promise.reject(failure),
        {
          forever: true,
          onRetry: () => controller.abort(),
          onStop: (info) => stops.push(info),
        },
        { ...context, signal: controller.signal },
      ),
      failure,
    );

    assertDeepEqual([{ attempt: 1, reason: 'aborted', error: failure }], stops);
  });

  void it('calls onStop when retries is zero', async () => {
    const { context } = retryTimeline();
    const failure = new Error('fatal');
    const stops: AsyncRetryStopInfo[] = [];

    await assertRejects(
      asyncRetry(
        (attempt) => {
          assertEqual(1, attempt);
          return Promise.reject(failure);
        },
        {
          retries: 0,
          shouldRetryError: () => false,
          onStop: (info) => stops.push(info),
        },
        context,
      ),
      failure,
    );

    assertDeepEqual(
      [{ attempt: 1, reason: 'not_retryable', error: failure }],
      stops,
    );
  });

  void it('returns the last result and calls onStop when shouldRetryResult still rejects after retries run out', async () => {
    const { context, settle } = retryTimeline();
    const stops: AsyncRetryStopInfo[] = [];
    const retried: Array<{ error: unknown; attempt: number }> = [];

    const result = await settle(
      asyncRetry(
        (attempt) => Promise.resolve(attempt),
        {
          retries: 2,
          minTimeout: 10,
          randomize: false,
          shouldRetryResult: (value) => value < 10,
          onRetry: (error, attempt) => retried.push({ error, attempt }),
          onStop: (info) => stops.push(info),
        },
        context,
      ),
    );

    assertEqual(3, result);
    assertDeepEqual(
      [
        { error: undefined, attempt: 1 },
        { error: undefined, attempt: 2 },
      ],
      retried,
    );
    assertDeepEqual(
      [{ attempt: 3, reason: 'attempts_exhausted', error: undefined }],
      stops,
    );
  });

  void it('fails with the thrown error when the final attempt throws after earlier result retries', async () => {
    const { context, settle } = retryTimeline();
    const failure = new TransientError('Lost');
    const stops: AsyncRetryStopInfo[] = [];

    await assertRejects(
      settle(
        asyncRetry(
          (attempt) =>
            attempt < 3 ? Promise.resolve(attempt) : Promise.reject(failure),
          {
            retries: 2,
            minTimeout: 10,
            randomize: false,
            shouldRetryResult: () => true,
            onStop: (info) => stops.push(info),
          },
          context,
        ),
      ),
      failure,
    );

    assertDeepEqual(
      [{ attempt: 3, reason: 'attempts_exhausted', error: failure }],
      stops,
    );
  });
});

void describe('asyncRetryResult', () => {
  void it('returns ok outcome with attempt count when the first attempt succeeds', async () => {
    const { context } = retryTimeline();

    const outcome = await asyncRetryResult(
      () => Promise.resolve('done'),
      { retries: 2 },
      context,
    );

    assertDeepEqual({ ok: true, result: 'done', attempts: 1 }, outcome);
  });

  void it('passes the rejected result to onRetry and returns attempts_exhausted when retries run out', async () => {
    const { context, settle } = retryTimeline();
    const retried: Array<{ attempt: number; result: unknown }> = [];

    const outcome = await settle(
      asyncRetryResult(
        (attempt) => Promise.resolve({ attempt, ok: false }),
        {
          retries: 2,
          minTimeout: 10,
          randomize: false,
          shouldRetryResult: (value) => !value.ok,
          onRetry: (_error, attempt, result) =>
            retried.push({ attempt, result }),
        },
        context,
      ),
    );

    assertDeepEqual(
      {
        ok: true,
        result: { attempt: 3, ok: false },
        attempts: 3,
        stopReason: 'attempts_exhausted',
      },
      outcome,
    );
    assertDeepEqual(
      [
        { attempt: 1, result: { attempt: 1, ok: false } },
        { attempt: 2, result: { attempt: 2, ok: false } },
      ],
      retried,
    );
  });

  void it('returns aborted outcome without throwing when signal aborts during result retry wait', async () => {
    const { scheduler, context } = retryTimeline();
    const controller = new AbortController();

    const pending = asyncRetryResult(
      (attempt) => Promise.resolve({ attempt }),
      {
        retries: 3,
        minTimeout: 100,
        randomize: false,
        shouldRetryResult: () => true,
      },
      { ...context, signal: controller.signal },
    );

    await Promise.resolve();
    controller.abort();
    const outcome = await pending;

    assertEqual(0, scheduler.countPending());
    assertDeepEqual(
      {
        ok: true,
        result: { attempt: 1 },
        attempts: 1,
        stopReason: 'aborted',
      },
      outcome,
    );
  });

  void it('returns ok: false outcome without throwing when a non-retryable error is thrown', async () => {
    const { context } = retryTimeline();
    const failure = new Error('permanent');

    const outcome = await asyncRetryResult(
      () => Promise.reject(failure),
      { retries: 3, shouldRetryError: isTransientError },
      context,
    );

    assertDeepEqual(
      {
        ok: false,
        error: failure,
        attempts: 1,
        stopReason: 'not_retryable',
      },
      outcome,
    );
  });
});

void describe('retryPolicy', () => {
  void it('waits a random time between minTimeout and twice minTimeout unless randomize is false', async () => {
    const randomWaits = await retryWaits(
      { retries: 20, minTimeout: 1_000, factor: 1 },
      20,
    );
    const fixedWaits = await retryWaits(
      { minTimeout: 1_000, factor: 1, randomize: false },
      3,
    );

    assertTrue(randomWaits.every((wait) => wait >= 1_000 && wait <= 2_000));
    assertTrue(new Set(randomWaits).size > 1);
    assertDeepEqual([1_000, 1_000, 1_000], fixedWaits);
  });

  void it('waits factor times longer after each retry, up to maxTimeout', async () => {
    const waits = await retryWaits(
      { minTimeout: 10, factor: 2, maxTimeout: 50, randomize: false },
      4,
    );

    assertDeepEqual([10, 20, 40, 50], waits);
  });

  void it('waits 1 s, then twice as long after each retry, when no timeouts are set', async () => {
    const waits = await retryWaits({ randomize: false }, 3);

    assertDeepEqual([1_000, 2_000, 4_000], waits);
  });

  void it('fails with the error once the retries run out', async () => {
    const { context, settle } = retryTimeline();
    const failure = new TransientError('Lost');
    const retry = retryPolicy({ retries: 1 }, context);

    await settle(retry.waitOrThrow(failure));

    await assertRejects(retry.waitOrThrow(failure), failure);
  });

  void it('counts the retries again from zero after an attempt succeeded', async () => {
    const { context, settle } = retryTimeline();
    const failure = new TransientError('Lost');
    const retry = retryPolicy({ retries: 1 }, context);

    await settle(retry.waitOrThrow(failure));
    retry.succeeded();

    await settle(retry.waitOrThrow(failure));
  });

  void it('measures maxRetryTime from the first failure after the last success', async () => {
    const { scheduler, context, settle } = retryTimeline();
    const failure = new TransientError('Lost');
    const retry = retryPolicy(
      { forever: true, minTimeout: 100, randomize: false, maxRetryTime: 500 },
      context,
    );

    await settle(retry.waitOrThrow(failure));
    retry.succeeded();
    await scheduler.advanceBy(1_000);

    await settle(retry.waitOrThrow(failure));
  });

  void it('stops waiting at once when aborted, and fails with the error', async () => {
    const { scheduler, context } = retryTimeline();
    const controller = new AbortController();
    const failure = new TransientError('Lost');
    const retry = retryPolicy(
      { forever: true, onRetry: () => controller.abort() },
      { ...context, signal: controller.signal },
    );

    await assertRejects(retry.waitOrThrow(failure), failure);

    assertEqual(0, scheduler.countPending());
  });
});
