import { describe, expectTypeOf, it } from 'vitest';
import {
  assertDeepEqual,
  assertEqual,
  assertNotEqual,
  assertOk,
} from '../../testing';
import * as retry from './retry';

describe('retry.timeouts', () => {
  it('testDefaultValues', () => {
    const timeouts = retry.timeouts();

    assertEqual(timeouts.length, 10);
    assertEqual(timeouts[0], 1000);
    assertEqual(timeouts[1], 2000);
    assertEqual(timeouts[2], 4000);
  });

  it('testDefaultValuesWithRandomize', () => {
    const minTimeout = 5000;
    const timeouts = retry.timeouts({
      minTimeout: minTimeout,
      randomize: true,
    });

    assertEqual(timeouts.length, 10);
    assertOk(timeouts[0]! > minTimeout);
    assertOk(timeouts[1]! > timeouts[0]!);
    assertOk(timeouts[2]! > timeouts[1]!);
  });

  it('testPassedTimeoutsAreUsed', () => {
    const timeoutsArray = [1000, 2000, 3000];
    const timeouts = retry.timeouts(timeoutsArray);
    assertDeepEqual(timeouts, timeoutsArray);
    assertNotEqual(timeouts, timeoutsArray);
  });

  it('testTimeoutsAreWithinBoundaries', () => {
    const minTimeout = 1000;
    const maxTimeout = 10000;
    const timeouts = retry.timeouts({
      minTimeout: minTimeout,
      maxTimeout: maxTimeout,
    });
    for (let i = 0; i < (timeouts as unknown as number); i++) {
      assertOk(timeouts[i]! >= minTimeout);
      assertOk(timeouts[i]! <= maxTimeout);
    }
  });

  it('testTimeoutsAreIncremental', () => {
    const timeouts = retry.timeouts();
    let lastTimeout = timeouts[0]!;
    for (let i = 0; i < (timeouts as unknown as number); i++) {
      assertOk(timeouts[i]! > lastTimeout);
      lastTimeout = timeouts[i]!;
    }
  });

  it('testTimeoutsAreIncrementalForFactorsLessThanOne', () => {
    const timeouts = retry.timeouts({
      retries: 3,
      factor: 0.5,
    });

    const expected = [250, 500, 1000];
    assertDeepEqual(expected, timeouts);
  });

  it('testRetries', () => {
    const timeouts = retry.timeouts({ retries: 2 });
    assertEqual(timeouts.length, 2);
  });

  it('types the timeouts', () => {
    const timeoutsOptions: retry.TimeoutsOptions = {
      retries: 2,
      factor: 1.5,
      minTimeout: 2000,
      maxTimeout: 4000,
      randomize: false,
    };
    const createTimeoutOptions: retry.CreateTimeoutOptions = {
      factor: 1.5,
      minTimeout: 2000,
      maxTimeout: 4000,
      randomize: false,
    };

    expectTypeOf(retry.createTimeout).toBeCallableWith(4);
    expectTypeOf(retry.createTimeout).returns.toEqualTypeOf<number>();
    expectTypeOf(
      retry.createTimeout(4, createTimeoutOptions),
    ).toEqualTypeOf<number>();

    expectTypeOf(retry.timeouts()).toEqualTypeOf<number[]>();
    expectTypeOf(retry.timeouts(timeoutsOptions)).toEqualTypeOf<number[]>();
  });
});
