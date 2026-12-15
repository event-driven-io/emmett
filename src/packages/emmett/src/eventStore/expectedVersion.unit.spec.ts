import { describe, expectTypeOf, it } from 'vitest';
import { ConcurrencyError, EmmettError, isTransientError } from '../errors';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertOk,
  assertTrue,
} from '../testing';
import type { StreamPosition } from '../typing';
import {
  ExpectedVersionConflictError,
  type ExpectedStreamVersion,
  NO_CONCURRENCY_CHECK,
  STREAM_DOES_NOT_EXIST,
  STREAM_EXISTS,
  isExpectedVersionConflictError,
  matchesExpectedVersion,
} from './expectedVersion';

void describe('matchesExpectedVersion', () => {
  const defaultVersion = -123n;
  void it('When NO_CONCURRENCY_CHECK provided returns `true` for any current version', () => {
    const allCurrentVersions = [defaultVersion, 0n, -1n, 1n, 100n];

    for (const currentStreamVersion of allCurrentVersions) {
      assertOk(
        matchesExpectedVersion(
          currentStreamVersion,
          NO_CONCURRENCY_CHECK,
          defaultVersion,
        ),
      );
    }
  });

  void it('When STREAM_DOES_NOT_EXIST provided returns `true` for current equals default version', () => {
    assertOk(
      matchesExpectedVersion(
        defaultVersion,
        STREAM_DOES_NOT_EXIST,
        defaultVersion,
      ),
    );
  });

  void it('When STREAM_DOES_NOT_EXIST provided returns `false` for current different than default version', () => {
    const definedStreamVersion = [0n, -1n, 1n, 100n];

    for (const currentStreamVersion of definedStreamVersion) {
      assertEqual(
        false,
        matchesExpectedVersion(
          currentStreamVersion,
          STREAM_DOES_NOT_EXIST,
          defaultVersion,
        ),
      );
    }
  });

  void it('When STREAM_EXISTS provided returns `true` for current different than default version', () => {
    const definedStreamVersion = [0n, -1n, 1n, 100n];

    for (const currentStreamVersion of definedStreamVersion) {
      assertOk(
        matchesExpectedVersion(
          currentStreamVersion,
          STREAM_EXISTS,
          defaultVersion,
        ),
      );
    }
  });

  void it('When STREAM_EXISTS provided returns `false` for current equals default version', () => {
    assertEqual(
      false,
      matchesExpectedVersion(defaultVersion, STREAM_EXISTS, defaultVersion),
    );
  });

  void it('When value provided returns `true` for current matching expected value', () => {
    const definedStreamVersion = [0n, -1n, 1n, 100n];

    for (const streamVersion of definedStreamVersion) {
      assertOk(
        matchesExpectedVersion(streamVersion, streamVersion, defaultVersion),
      );
    }
  });

  void it('When value provided returns `false` for current notmatching expected value', () => {
    const definedStreamVersion = [
      { current: 100n, expected: 0n },
      { current: 0n, expected: -1n },
      { current: -1n, expected: 1n },
      { current: 0n, expected: 100n },
    ];

    for (const streamVersion of definedStreamVersion) {
      assertEqual(
        false,
        matchesExpectedVersion(
          streamVersion.current,
          streamVersion.expected,
          defaultVersion,
        ),
      );
    }
  });
});

void describe('ExpectedVersionConflictError', () => {
  void it('keeps its current arguments', () => {
    const error = new ExpectedVersionConflictError(1n, 2n);

    assertEqual(EmmettError.Codes.ConcurrencyError, error.status);
    assertEqual(1n, error.current);
    assertEqual<unknown>(2n, error.expected);
    assertEqual('Expected version 2 does not match current 1', error.message);
    assertTrue(error instanceof ConcurrencyError);
    assertTrue(isExpectedVersionConflictError(error));
  });

  void it('has a default code', () => {
    const error = new ExpectedVersionConflictError(1n, 2n);

    assertEqual('EMT_ERR_EXPECTED_VERSION_CONFLICT', error.code);
  });

  void it('has a default code when options are passed without code', () => {
    const error = new ExpectedVersionConflictError(1n, 2n, 'Booking changed');

    assertEqual('Booking changed', error.message);
    assertEqual('EMT_ERR_EXPECTED_VERSION_CONFLICT', error.code);
  });

  void it('carries code, cause and details', () => {
    const cause = new Error('Original failure');
    const details = { propertyId: 'property-1' };

    const error = new ExpectedVersionConflictError(1n, 2n, {
      message: 'Booking changed',
      code: 'BOOKING_CHANGED',
      cause,
      details,
    });

    assertEqual(EmmettError.Codes.ConcurrencyError, error.status);
    assertEqual('Booking changed', error.message);
    assertEqual('BOOKING_CHANGED', error.code);
    assertEqual(cause, error.cause);
    assertDeepEqual(details, error.details);
  });

  void it('is not transient by default', () => {
    const error = new ExpectedVersionConflictError(1n, 2n);

    assertFalse(isTransientError(error));
  });

  void it('is transient when created as transient', () => {
    const error = new ExpectedVersionConflictError(1n, 2n, undefined, true);

    assertTrue(isTransientError(error));
    assertTrue(isExpectedVersionConflictError(error));
  });

  void it('keeps the current version as a stream position and the expected version as an expected stream version', () => {
    expectTypeOf<
      ExpectedVersionConflictError['current']
    >().toEqualTypeOf<StreamPosition>();
    expectTypeOf<
      ExpectedVersionConflictError['expected']
    >().toEqualTypeOf<ExpectedStreamVersion>();
  });

  void it('accepts the same options as ConcurrencyError', () => {
    expectTypeOf<
      ConstructorParameters<typeof ExpectedVersionConflictError>[2]
    >().toEqualTypeOf<ConstructorParameters<typeof ConcurrencyError>[2]>();
  });
});
