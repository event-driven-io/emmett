import { describe, expectTypeOf, it } from 'vitest';
import {
  asyncRetry as retry,
  type AsyncRetryOptions,
  type RetryFunction,
} from './asyncRetry';

describe('asyncRetry types', () => {
  it('test type exports', () => {
    expectTypeOf<AsyncRetryOptions>().toBeObject();
    expectTypeOf<RetryFunction<void>>().toBeFunction();
  });

  it('infers the result type', () => {
    expectTypeOf(retry(() => 'hello')).toEqualTypeOf<Promise<string>>();
    expectTypeOf(retry(() => 1)).toEqualTypeOf<Promise<number>>();
    expectTypeOf(retry(() => Promise.resolve('hello'))).toEqualTypeOf<
      Promise<string>
    >();
    expectTypeOf(retry(() => Promise.resolve(1))).toEqualTypeOf<
      Promise<number>
    >();

    expectTypeOf(
      retry((bail, attempt) => {
        expectTypeOf(bail).toEqualTypeOf<(e: unknown) => void>();
        expectTypeOf(attempt).toEqualTypeOf<number>();
      }),
    ).toEqualTypeOf<Promise<void>>();

    expectTypeOf(
      retry<void, Error>((bail, attempt) => {
        expectTypeOf(bail).toEqualTypeOf<(e: Error) => void>();
        expectTypeOf(attempt).toEqualTypeOf<number>();
      }),
    ).toEqualTypeOf<Promise<void>>();

    expectTypeOf(
      retry((_: (e: Error) => void, attempt) => {
        expectTypeOf(attempt).toEqualTypeOf<number>();
      }),
    ).toEqualTypeOf<Promise<void>>();
  });

  it('accepts the options', () => {
    expectTypeOf(retry(() => 'hello', { retries: 3 })).toEqualTypeOf<
      Promise<string>
    >();
    expectTypeOf(retry(() => 'hello', { factor: 2 })).toEqualTypeOf<
      Promise<string>
    >();
    expectTypeOf(retry(() => 'hello', { minTimeout: 3 })).toEqualTypeOf<
      Promise<string>
    >();
    expectTypeOf(() =>
      retry(() => 'hello', { maxTimeout: 4 }),
    ).returns.toEqualTypeOf<Promise<string>>();
    expectTypeOf(retry(() => 'hello', { randomize: true })).toEqualTypeOf<
      Promise<string>
    >();
    expectTypeOf(retry(() => 'hello', { forever: false })).toEqualTypeOf<
      Promise<string>
    >();
    expectTypeOf(retry(() => 'hello', { unref: true })).toEqualTypeOf<
      Promise<string>
    >();
    expectTypeOf(retry(() => 'hello', { maxRetryTime: 1 })).toEqualTypeOf<
      Promise<string>
    >();
  });

  it('types the onRetry arguments', () => {
    expectTypeOf(
      retry(() => 'hello', {
        onRetry: (e, attempt) => {
          expectTypeOf(e).toEqualTypeOf<unknown>();
          expectTypeOf(attempt).toEqualTypeOf<number>();
          return 42;
        },
      }),
    ).toEqualTypeOf<Promise<string>>();

    expectTypeOf(
      retry<string, Error>(() => 'hello', {
        onRetry: (e, attempt) => {
          expectTypeOf(e).toEqualTypeOf<Error>();
          expectTypeOf(attempt).toEqualTypeOf<number>();
          return 42;
        },
      }),
    ).toEqualTypeOf<Promise<string>>();

    expectTypeOf(
      retry(() => 'hello', {
        onRetry: (e: Error, attempt) => {
          expectTypeOf(e).toEqualTypeOf<Error>();
          expectTypeOf(attempt).toEqualTypeOf<number>();
          return 42;
        },
      }),
    ).toEqualTypeOf<Promise<string>>();
  });
});
