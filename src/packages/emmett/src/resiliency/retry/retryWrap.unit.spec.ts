import { describe, it } from 'vitest';
import { assertEqual, assertNotEqual, assertOk } from '../../testing';
import * as retry from './retry';

const getLib = () => {
  return {
    fn1: () => {},
    fn2: () => {},
    fn3: () => {},
  };
};

const optionsOf = (fn: unknown) =>
  (fn as { options: retry.WrapOptions }).options;

describe('retry.wrap', () => {
  it('wrapAll', () => {
    const lib = getLib();
    retry.wrap(lib);
    assertEqual(lib.fn1.name, 'bound retryWrapper');
    assertEqual(lib.fn2.name, 'bound retryWrapper');
    assertEqual(lib.fn3.name, 'bound retryWrapper');
  });

  it('wrapAllPassOptions', () => {
    const lib = getLib();
    retry.wrap(lib, { retries: 2 });
    assertEqual(lib.fn1.name, 'bound retryWrapper');
    assertEqual(lib.fn2.name, 'bound retryWrapper');
    assertEqual(lib.fn3.name, 'bound retryWrapper');
    assertEqual(optionsOf(lib.fn1).retries, 2);
    assertEqual(optionsOf(lib.fn2).retries, 2);
    assertEqual(optionsOf(lib.fn3).retries, 2);
  });

  it('wrapDefined', () => {
    const lib = getLib();
    retry.wrap(lib, ['fn2', 'fn3']);
    assertNotEqual(lib.fn1.name, 'bound retryWrapper');
    assertEqual(lib.fn2.name, 'bound retryWrapper');
    assertEqual(lib.fn3.name, 'bound retryWrapper');
  });

  it('wrapDefinedAndPassOptions', () => {
    const lib = getLib();
    retry.wrap(lib, { retries: 2 }, ['fn2', 'fn3']);
    assertNotEqual(lib.fn1.name, 'bound retryWrapper');
    assertEqual(lib.fn2.name, 'bound retryWrapper');
    assertEqual(lib.fn3.name, 'bound retryWrapper');
    assertEqual(optionsOf(lib.fn2).retries, 2);
    assertEqual(optionsOf(lib.fn3).retries, 2);
  });

  it('runWrappedWithoutError', () => {
    let callbackCalled: boolean | undefined;
    const lib = {
      method: function (a: number, b: number, callback: () => void) {
        assertEqual(a, 1);
        assertEqual(b, 2);
        assertEqual(typeof callback, 'function');
        callback();
      },
    };
    retry.wrap(lib);
    lib.method(1, 2, function () {
      callbackCalled = true;
    });
    assertOk(callbackCalled);
  });

  it('runWrappedSeveralWithoutError', () => {
    let callbacksCalled = 0;
    const lib = {
      fn1: function (a: number, callback: () => void) {
        assertEqual(a, 1);
        assertEqual(typeof callback, 'function');
        callback();
      },
      fn2: function (a: number, callback: () => void) {
        assertEqual(a, 2);
        assertEqual(typeof callback, 'function');
        callback();
      },
    };
    retry.wrap(lib, {}, ['fn1', 'fn2']);
    lib.fn1(1, function () {
      callbacksCalled++;
    });
    lib.fn2(2, function () {
      callbacksCalled++;
    });
    assertEqual(callbacksCalled, 2);
  });

  it('runWrappedWithError', () => {
    let callbackCalled: boolean | undefined;
    const lib = {
      method: function (callback: (err?: Error) => void) {
        callback(new Error('Some error'));
      },
    };
    retry.wrap(lib, { retries: 1 });
    lib.method(function (err) {
      callbackCalled = true;
      assertOk(err instanceof Error);
    });
    assertOk(!callbackCalled);
  });

  it('types wrap', () => {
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
    const target = { bar: () => {}, baz: () => {} };

    retry.wrap(target);
    retry.wrap(target, ['bar']);
    retry.wrap(target, operationOptions, ['bar']);
    retry.wrap(target, operationOptions);
  });
});
