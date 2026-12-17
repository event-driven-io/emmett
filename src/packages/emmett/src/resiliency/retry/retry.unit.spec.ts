import { describe, expectTypeOf, it } from 'vitest';
import { isTransientError, TransientError } from '../../errors';
import {
  assertDeepEqual,
  assertEqual,
  assertRejects,
  assertTrue,
} from '../../testing';
import * as retry from './retry';
import { retryPolicy } from './asyncRetry';
import { asyncRetry } from './retry';
import { retryTimeline, retryWaits } from './retry.testHelpers';

// Option values
const att = 4;
const ret = 2;
const fac = 1.5;
const min = 2000;
const max = 4000;
const rnd = false;
const evr = false;
const unr = false;

// Options themselves
const operationOptions: retry.OperationOptions = {
  retries: ret,
  factor: fac,
  minTimeout: min,
  maxTimeout: max,
  randomize: rnd,
  forever: evr,
  unref: unr,
  maxRetryTime: max,
};

const timeoutsOptions: retry.TimeoutsOptions = {
  retries: ret,
  factor: fac,
  minTimeout: min,
  maxTimeout: max,
  randomize: rnd,
};

const createTimeoutOptions: retry.CreateTimeoutOptions = {
  factor: fac,
  minTimeout: min,
  maxTimeout: max,
  randomize: rnd,
};

// Class to be wrapped later on
class Foo {
  bar() {
    //
  }

  baz() {
    //
  }
}

describe('retry types', () => {
  it('types the operation', () => {
    const operation = retry.operation(operationOptions);

    expectTypeOf(operation.errors()).toEqualTypeOf<Error[]>();
    expectTypeOf(operation.mainError()).toEqualTypeOf<Error | null>();
    operation.attempt((current) => {
      expectTypeOf(current).toEqualTypeOf<number>();
    });
    operation.attempt((_current) => {}, { timeout: 10 });
    operation.attempt((_current) => {}, { callback: () => {} });
    expectTypeOf(operation.retry()).toEqualTypeOf<boolean>();
    expectTypeOf(operation.retry(new Error())).toEqualTypeOf<boolean>();
    operation.stop();
    operation.reset();
    expectTypeOf(operation.attempts()).toEqualTypeOf<number>();

    // accept an array of timeouts as well:
    retry.operation([2000, 3000, 4000]);
  });

  it('types the timeouts', () => {
    expectTypeOf(retry.createTimeout).toBeCallableWith(att);
    expectTypeOf(retry.createTimeout).returns.toEqualTypeOf<number>();
    expectTypeOf(
      retry.createTimeout(att, createTimeoutOptions),
    ).toEqualTypeOf<number>();

    expectTypeOf(retry.timeouts()).toEqualTypeOf<number[]>();
    expectTypeOf(retry.timeouts(timeoutsOptions)).toEqualTypeOf<number[]>();
  });

  it('types wrap', () => {
    retry.wrap(new Foo());
    retry.wrap(new Foo(), ['bar']);
    retry.wrap(new Foo(), operationOptions, ['bar']);
    retry.wrap(new Foo(), operationOptions);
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
