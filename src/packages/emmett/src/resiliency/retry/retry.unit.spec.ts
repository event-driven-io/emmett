import { describe, expectTypeOf, it, onTestFinished } from 'vitest';
import { assertDeepEqual, assertEqual } from '../../testing';
import * as retry from './retry';
import { asyncRetry } from './retry';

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
    const warnings: string[] = [];
    const collectWarning = (warning: Error) => warnings.push(warning.name);
    process.on('warning', collectWarning);
    onTestFinished(() => {
      process.off('warning', collectWarning);
    });

    let attempts = 0;
    const result = await asyncRetry(() => Promise.resolve(++attempts), {
      retries: 1,
      minTimeout: 0,
      maxTimeout: undefined,
      shouldRetryResult: (attempt) => attempt < 2,
    });

    assertEqual(2, result);
    assertDeepEqual([], warnings);
  });
});
