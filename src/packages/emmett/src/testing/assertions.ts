import { JSONSerializer } from '../serialization';
import type { DefaultRecord } from '../typing';
import { deepEquals } from '../utils';

export class AssertionError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export const isSubset = (superObj: unknown, subObj: unknown): boolean => {
  const sup = superObj as DefaultRecord;
  const sub = subObj as DefaultRecord;

  assertOk(sup);
  assertOk(sub);

  return Object.keys(sub).every((ele: string) => {
    if (sub[ele] !== null && typeof sub[ele] == 'object') {
      return isSubset(sup[ele], sub[ele]);
    }
    return sub[ele] === sup[ele];
  });
};

export const assertFails = (message?: string) => {
  throw new AssertionError(message ?? 'That should not ever happened, right?');
};

export const assertThrowsAsync = async <TError extends Error>(
  fun: () => Promise<unknown>,
  errorCheck?: (error: TError) => boolean,
): Promise<TError> => {
  try {
    await fun();
  } catch (error) {
    const typedError = error as TError;
    if (typedError instanceof AssertionError || !errorCheck) {
      assertFalse(
        typedError instanceof AssertionError,
        "Function didn't throw expected error",
      );
      return typedError;
    }

    assertTrue(
      errorCheck(typedError),
      `Error doesn't match the expected condition: ${JSONSerializer.serialize(error)}`,
    );

    return typedError;
  }
  throw new AssertionError("Function didn't throw expected error");
};

export const assertThrows = <TError extends Error>(
  fun: () => void,
  errorCheck?: (error: TError) => boolean,
): TError => {
  try {
    fun();
  } catch (error) {
    const typedError = error as TError;

    if (errorCheck) {
      assertTrue(
        errorCheck(typedError),
        `Error doesn't match the expected condition: ${JSONSerializer.serialize(error)}`,
      );
    } else if (typedError instanceof AssertionError) {
      assertFalse(
        typedError instanceof AssertionError,
        "Function didn't throw expected error",
      );
    }

    return typedError;
  }
  throw new AssertionError("Function didn't throw expected error");
};

export const assertDoesNotThrow = <TError extends Error>(
  fun: () => void,
  errorCheck?: (error: Error) => boolean,
): TError | null => {
  try {
    fun();
    return null;
  } catch (error) {
    const typedError = error as TError;

    if (errorCheck) {
      assertFalse(
        errorCheck(typedError),
        `Error matching the expected condition was thrown!: ${JSONSerializer.serialize(error)}`,
      );
    } else {
      assertFails(
        `Function threw an error: ${JSONSerializer.serialize(error)}`,
      );
    }

    return typedError;
  }
};

export const assertRejects = async <T, TError extends Error = Error>(
  promise: Promise<T>,
  errorCheck?: ((error: TError) => boolean) | TError,
) => {
  try {
    await promise;
    throw new AssertionError("Function didn't throw expected error");
  } catch (error) {
    if (!errorCheck) return;

    if (errorCheck instanceof Error) assertDeepEqual(errorCheck, error);
    else assertTrue(errorCheck(error as TError));
  }
};

export const assertMatches = (
  expected: unknown,
  actual: unknown,
  message?: string,
) => {
  if (!isSubset(actual, expected))
    throw new AssertionError(
      message ??
        `subObj:\n${JSONSerializer.serialize(expected)}\nis not subset of\n${JSONSerializer.serialize(actual)}`,
    );
};

export const assertDeepEqual = <T = unknown>(
  expected: NoInfer<T>,
  actual: T,
  message?: string,
) => {
  if (!deepEquals(actual, expected))
    throw new AssertionError(
      message ??
        `subObj:\n${JSONSerializer.serialize(expected)}\nis not equal to\n${JSONSerializer.serialize(actual)}`,
    );
};

export const assertNotDeepEqual = <T = unknown>(
  expected: NoInfer<T>,
  actual: T,
  message?: string,
) => {
  if (deepEquals(actual, expected))
    throw new AssertionError(
      message ??
        `subObj:\n${JSONSerializer.serialize(expected)}\nis equals to\n${JSONSerializer.serialize(actual)}`,
    );
};

export const assertThat = <T>(item: T) => {
  return {
    isEqualTo: (other: T) => assertTrue(deepEquals(item, other)),
  };
};

export function assertDefined<T>(
  value: T,
  message?: string | Error,
): asserts value is NonNullable<T> {
  if (value === undefined || value === null) {
    const msg = message instanceof Error ? message.message : message;
    throw new AssertionError(msg ?? 'Value is not defined');
  }
}

export function assertUndefined<T>(
  value: T | undefined,
  message?: string | Error,
): asserts value is undefined {
  if (value !== undefined && value !== null) {
    const msg = message instanceof Error ? message.message : message;
    throw new AssertionError(msg ?? 'Value is defined');
  }
}

export function assertFalse(
  condition: boolean,
  message?: string,
): asserts condition is false {
  if (condition !== false)
    throw new AssertionError(message ?? `Condition is true`);
}

export function assertTrue(
  condition: boolean,
  message?: string,
): asserts condition is true {
  if (condition !== true)
    throw new AssertionError(message ?? `Condition is false`);
}

// TODO: replace with assertDefined
export function assertOk<T>(
  obj: T | null | undefined,
  message?: string,
): asserts obj is T {
  if (!obj) throw new AssertionError(message ?? `Condition is not truthy`);
}

export function assertEqual<T>(
  expected: T | null | undefined,
  actual: T | null | undefined,
  message?: string,
): void {
  if (expected !== actual)
    throw new AssertionError(
      `${message ?? 'Objects are not equal'}:\nExpected: ${JSONSerializer.serialize(expected)}\nActual: ${JSONSerializer.serialize(actual)}`,
    );
}

export function assertNotEqual<T>(
  expected: T | null | undefined,
  actual: T | null | undefined,
  message?: string,
): void {
  if (expected === actual)
    throw new AssertionError(
      message ?? `Objects are equal: ${JSONSerializer.serialize(actual)}`,
    );
}

export function assertIsNotNull<
  T extends object | string | bigint | boolean | number,
>(result: T | null): asserts result is T {
  assertNotEqual(null, result);
  assertOk(result);
}

export function assertIsNull<
  T extends object | string | bigint | boolean | number,
>(result: T | null): asserts result is null {
  assertEqual(null, result);
}

type Call = {
  arguments: unknown[];
  result: unknown;
  target: unknown;
  this: unknown;
};

export type ArgumentMatcher = (arg: unknown) => boolean;

export const argValue =
  <T>(value: T): ArgumentMatcher =>
  (arg) =>
    deepEquals(arg, value);

export const argMatches =
  <T>(matches: (arg: T) => boolean): ArgumentMatcher =>
  (arg) =>
    matches(arg as T);

// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
export type MockedFunction = Function & { mock?: { calls: Call[] } };

export function verifyThat(fn: MockedFunction) {
  return {
    calledTimes: (times: number) => {
      assertEqual(times, fn.mock?.calls?.length);
    },
    notCalled: () => {
      assertEqual(0, fn?.mock?.calls?.length);
    },
    called: () => {
      assertTrue(
        fn.mock?.calls.length !== undefined && fn.mock.calls.length > 0,
      );
    },
    calledWith: (...args: unknown[]) => {
      assertTrue(
        fn.mock?.calls.length !== undefined &&
          fn.mock.calls.length >= 1 &&
          fn.mock.calls.some((call) => deepEquals(call.arguments, args)),
      );
    },
    calledOnceWith: (...args: unknown[]) => {
      assertTrue(
        fn.mock?.calls.length !== undefined &&
          fn.mock.calls.length === 1 &&
          fn.mock.calls.some((call) => deepEquals(call.arguments, args)),
      );
    },
    calledWithArgumentMatching: (...matches: ArgumentMatcher[]) => {
      assertTrue(
        fn.mock?.calls.length !== undefined && fn.mock.calls.length >= 1,
      );
      assertTrue(
        fn.mock?.calls.length !== undefined &&
          fn.mock.calls.length >= 1 &&
          fn.mock.calls.some(
            (call) =>
              call.arguments &&
              call.arguments.length >= matches.length &&
              matches.every((match, index) => match(call.arguments[index])),
          ),
      );
    },
    notCalledWithArgumentMatching: (...matches: ArgumentMatcher[]) => {
      assertFalse(
        fn.mock?.calls.length !== undefined &&
          fn.mock.calls.length >= 1 &&
          fn.mock.calls[0]!.arguments &&
          fn.mock.calls[0]!.arguments.length >= matches.length &&
          matches.every((match, index) =>
            match(fn.mock!.calls[0]!.arguments[index]),
          ),
      );
    },
  };
}

export const assertThatArray = <T>(array: T[]) => {
  return {
    isEmpty: () =>
      assertEqual(
        0,
        array.length,
        `Array is not empty ${JSONSerializer.serialize(array)}`,
      ),
    isNotEmpty: () => assertNotEqual(0, array.length, `Array is empty`),
    hasSize: (length: number) => assertEqual(length, array.length),
    containsElements: (other: T[]) => {
      assertTrue(other.every((ts) => array.some((o) => deepEquals(ts, o))));
    },
    containsElementsMatching: (other: T[]) => {
      assertTrue(other.every((ts) => array.some((o) => isSubset(o, ts))));
    },
    containsOnlyElementsMatching: (other: T[]) => {
      assertEqual(other.length, array.length, `Arrays lengths don't match`);
      assertTrue(other.every((ts) => array.some((o) => isSubset(o, ts))));
    },
    containsExactlyInAnyOrder: (other: T[]) => {
      assertEqual(other.length, array.length);
      assertTrue(array.every((ts) => other.some((o) => deepEquals(ts, o))));
    },
    containsExactlyInAnyOrderElementsOf: (other: T[]) => {
      assertEqual(other.length, array.length);
      assertTrue(array.every((ts) => other.some((o) => deepEquals(ts, o))));
    },
    containsExactlyElementsOf: (other: T[]) => {
      assertEqual(other.length, array.length);
      for (let i = 0; i < array.length; i++) {
        assertTrue(deepEquals(array[i], other[i]));
      }
    },
    containsExactly: (elem: T) => {
      assertEqual(1, array.length);
      assertTrue(deepEquals(array[0], elem));
    },
    contains: (elem: T) => {
      assertTrue(array.some((a) => deepEquals(a, elem)));
    },
    containsOnlyOnceElementsOf: (other: T[]) => {
      assertTrue(
        other
          .map((o) => array.filter((a) => deepEquals(a, o)).length)
          .filter((a) => a === 1).length === other.length,
      );
    },
    containsAnyOf: (other: T[]) => {
      assertTrue(array.some((a) => other.some((o) => deepEquals(a, o))));
    },
    allMatch: (matches: (item: T) => boolean) => {
      assertTrue(array.every(matches));
    },
    anyMatches: (matches: (item: T) => boolean) => {
      assertTrue(array.some(matches));
    },
    allMatchAsync: async (
      matches: (item: T) => Promise<boolean>,
    ): Promise<void> => {
      for (const item of array) {
        assertTrue(await matches(item));
      }
    },
  };
};
