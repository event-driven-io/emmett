import { describe, expectTypeOf, it } from 'vitest';
import {
  assertDeepEqual,
  assertEqual,
  assertFails,
  assertTrue,
} from '../../testing';
import * as retry from './retry';
import { retryTimeline } from './retry.testHelpers';

describe('retry.operation', () => {
  it('testReset', async () => {
    const { context, settle } = retryTimeline();
    const error = new Error('some error');
    const operation = retry.operation([1, 2, 3], context);
    let attempts = 0;

    await settle(
      new Promise<void>((finalCallback) => {
        let expectedFinishes = 1;
        let finishes = 0;

        const fn = function () {
          operation.attempt(function (currentAttempt) {
            attempts++;
            assertEqual(currentAttempt, attempts);
            if (operation.retry(error)) {
              return;
            }

            finishes++;
            assertEqual(expectedFinishes, finishes);
            assertEqual(attempts, 4);
            assertEqual(operation.attempts(), attempts);
            assertEqual(operation.mainError(), error);

            if (finishes < 2) {
              attempts = 0;
              expectedFinishes++;
              operation.reset();
              fn();
            } else {
              finalCallback();
            }
          });
        };

        fn();
      }),
    );
  });

  it('testErrors', () => {
    const operation = retry.operation();

    const error = new Error('some error');
    const error2 = new Error('some other error');
    operation._errors.push(error);
    operation._errors.push(error2);

    assertDeepEqual(operation.errors(), [error, error2]);
  });

  it('testMainErrorReturnsMostFrequentError', () => {
    const operation = retry.operation();
    const error = new Error('some error');
    const error2 = new Error('some other error');

    operation._errors.push(error);
    operation._errors.push(error2);
    operation._errors.push(error);

    assertEqual(operation.mainError(), error);
  });

  it('testMainErrorReturnsLastErrorOnEqualCount', () => {
    const operation = retry.operation();
    const error = new Error('some error');
    const error2 = new Error('some other error');

    operation._errors.push(error);
    operation._errors.push(error2);

    assertEqual(operation.mainError(), error2);
  });

  it('testAttempt', () => {
    const { context } = retryTimeline();
    const operation = retry.operation(undefined, context);
    const fn = () => {};

    const timeoutOpts = {
      timeout: 1,
      cb: () => {},
    };
    operation.attempt(fn, timeoutOpts);

    assertEqual(fn, operation._fn);
    assertEqual(timeoutOpts.timeout, operation._operationTimeout);
    assertEqual(timeoutOpts.cb, operation._operationTimeoutCb);
  });

  it('testRetry', async () => {
    const { context, settle } = retryTimeline();
    const error = new Error('some error');
    const operation = retry.operation([1, 2, 3], context);
    let attempts = 0;

    await settle(
      new Promise<void>((finalCallback) => {
        const fn = function () {
          operation.attempt(function (currentAttempt) {
            attempts++;
            assertEqual(currentAttempt, attempts);
            if (operation.retry(error)) {
              return;
            }

            assertEqual(attempts, 4);
            assertEqual(operation.attempts(), attempts);
            assertEqual(operation.mainError(), error);
            finalCallback();
          });
        };

        fn();
      }),
    );
  });

  it('testRetryForever', async () => {
    const { context, settle } = retryTimeline();
    const error = new Error('some error');
    const operation = retry.operation({ retries: 3, forever: true }, context);
    let attempts = 0;

    await settle(
      new Promise<void>((finalCallback) => {
        const fn = function () {
          operation.attempt(function (currentAttempt) {
            attempts++;
            assertEqual(currentAttempt, attempts);
            if (attempts !== 6 && operation.retry(error)) {
              return;
            }

            assertEqual(attempts, 6);
            assertEqual(operation.attempts(), attempts);
            assertEqual(operation.mainError(), error);
            finalCallback();
          });
        };

        fn();
      }),
    );
  });

  it('testRetryForeverNoRetries', async () => {
    const { clock, context, settle } = retryTimeline();
    const error = new Error('some error');
    const delay = 50;
    const operation = retry.operation(
      {
        retries: null as unknown as number,
        forever: true,
        minTimeout: delay,
        maxTimeout: delay,
      },
      context,
    );

    let attempts = 0;
    const startTime = clock.now();

    await settle(
      new Promise<void>((finalCallback) => {
        const fn = function () {
          operation.attempt(function (currentAttempt) {
            attempts++;
            assertEqual(currentAttempt, attempts);
            if (attempts !== 4 && operation.retry(error)) {
              return;
            }

            const endTime = clock.now();
            const minTime = startTime + delay * 3;
            const maxTime = minTime + 20; // add a little headroom for code execution time
            assertTrue(endTime >= minTime);
            assertTrue(endTime < maxTime);
            assertEqual(attempts, 4);
            assertEqual(operation.attempts(), attempts);
            assertEqual(operation.mainError(), error);
            finalCallback();
          });
        };

        fn();
      }),
    );
  });

  it('testStop', async () => {
    const { context, settle } = retryTimeline();
    const error = new Error('some error');
    const operation = retry.operation([1, 2, 3], context);
    let attempts = 0;

    await settle(
      new Promise<void>((finalCallback) => {
        const fn = function () {
          operation.attempt(function (currentAttempt) {
            attempts++;
            assertEqual(currentAttempt, attempts);

            if (attempts === 2) {
              operation.stop();

              assertEqual(attempts, 2);
              assertEqual(operation.attempts(), attempts);
              assertEqual(operation.mainError(), error);
              finalCallback();
            }

            if (operation.retry(error)) {
              return;
            }
          });
        };

        fn();
      }),
    );
  });

  it('testMaxRetryTime', async () => {
    const { clock, scheduler, context, settle } = retryTimeline();
    const error = new Error('some error');
    const maxRetryTime = 30;
    const operation = retry.operation(
      {
        minTimeout: 1,
        maxRetryTime: maxRetryTime,
      },
      context,
    );
    let attempts = 0;

    const longAsyncFunction = function (wait: number, callback: () => void) {
      scheduler.schedule(callback, wait);
    };

    await settle(
      new Promise<void>((finalCallback) => {
        const fn = function () {
          const startTime = clock.now();
          operation.attempt(function (currentAttempt) {
            attempts++;
            assertEqual(currentAttempt, attempts);

            if (attempts !== 2) {
              if (operation.retry(error)) {
                return;
              }
            } else {
              const curTime = clock.now();
              longAsyncFunction(
                maxRetryTime - (curTime - startTime - 1),
                function () {
                  if (operation.retry(error)) {
                    assertFails('timeout should be occurred');
                    return;
                  }

                  assertEqual(operation.mainError(), error);
                  finalCallback();
                },
              );
            }
          });
        };

        fn();
      }),
    );
  });

  it('testErrorsPreservedWhenMaxRetryTimeExceeded', async () => {
    const { clock, scheduler, context, settle } = retryTimeline();
    const error = new Error('some error');
    const maxRetryTime = 30;
    const operation = retry.operation(
      {
        minTimeout: 1,
        maxRetryTime: maxRetryTime,
      },
      context,
    );

    const longAsyncFunction = function (wait: number, callback: () => void) {
      scheduler.schedule(callback, wait);
    };

    await settle(
      new Promise<void>((finalCallback) => {
        const fn = function () {
          const startTime = clock.now();
          operation.attempt(function () {
            const curTime = clock.now();
            longAsyncFunction(
              maxRetryTime - (curTime - startTime - 1),
              function () {
                if (operation.retry(error)) {
                  assertFails('timeout should be occurred');
                  return;
                }

                assertEqual(operation.mainError(), error);
                finalCallback();
              },
            );
          });
        };

        fn();
      }),
    );
  });
});

void describe('retry operation reset', () => {
  void it('counts maxRetryTime again from the first failure after reset', async () => {
    const { scheduler, context } = retryTimeline();
    const operation = retry.operation({ maxRetryTime: 100 }, context);
    operation.attempt(() => {});

    operation.reset();
    await scheduler.advanceBy(1_000);

    assertTrue(operation.retry(new Error('Failed')));
    operation.stop();
  });

  void it('forgets the errors of the attempts before reset', () => {
    const { context } = retryTimeline();
    const operation = retry.operation({}, context);
    operation.attempt(() => {});
    operation.retry(new Error('Failed'));
    operation.stop();

    operation.reset();

    assertDeepEqual([], operation.errors());
    assertEqual(null, operation.mainError());
  });

  void it('types the operation', () => {
    const operationOptions: retry.OperationOptions = {
      retries: 2,
      factor: 1.5,
      minTimeout: 2000,
      maxTimeout: 4000,
      randomize: false,
      forever: false,
      unref: false,
      maxRetryTime: 4000,
    };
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

    retry.operation([2000, 3000, 4000]);
  });
});
