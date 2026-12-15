import { describe, expectTypeOf, it } from 'vitest';
import {
  ConcurrencyError,
  ConcurrencyInMemoryDatabaseError,
  EmmettError,
  EmmettErrorTypeId,
  IllegalStateError,
  isTransientError,
  NotFoundError,
  TransientError,
  ValidationError,
} from '.';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertTrue,
  assertUndefined,
} from '../testing';
import { ExpectedVersionConflictError } from '../eventStore/expectedVersion';
import { emmettTypeId, hasTypeId } from '../typing';

void describe('EmmettError', () => {
  void it('carries status, message, code and details from options', () => {
    const error = new EmmettError({
      status: 409,
      message: 'Room is already booked',
      code: 'ROOM_ALREADY_BOOKED',
      details: { propertyId: 'property-1', eventId: 'event-1' },
    });

    assertEqual(409, error.status);
    assertEqual('Room is already booked', error.message);
    assertEqual('ROOM_ALREADY_BOOKED', error.code);
    assertDeepEqual(
      {
        propertyId: 'property-1',
        eventId: 'event-1',
      },
      error.details,
    );
  });

  void it('uses a default message with the status when message is not provided', () => {
    const error = new EmmettError({ status: 409 });

    assertEqual(
      `Error with status code '409' ocurred during Emmett processing`,
      error.message,
    );
    assertUndefined(error.details);
  });

  void it('exposes cause as the native error cause', () => {
    const cause = new Error('Connection lost');

    const error = new EmmettError({ status: 503, cause });

    assertEqual(cause, error.cause);
    assertTrue(Object.prototype.hasOwnProperty.call(error, 'cause'));
  });

  void it('returns status from the deprecated errorCode', () => {
    const error = new EmmettError({ status: 404 });

    assertEqual(404, error.errorCode);
  });

  void it('keeps the deprecated errorCode when the error is copied', () => {
    const error = new EmmettError({ status: 404 });

    assertEqual(404, { ...error }.errorCode);
  });

  void it('still accepts errorCode in options', () => {
    const error = new EmmettError({ errorCode: 402, message: 'Pay first' });

    assertEqual(402, error.status);
    assertEqual('Pay first', error.message);
  });

  void it('still accepts a number as status', () => {
    const error = new EmmettError(404);

    assertEqual(404, error.status);
    assertEqual(
      `Error with status code '404' ocurred during Emmett processing`,
      error.message,
    );
  });

  void it('still accepts a string as message', () => {
    const error = new EmmettError('Something failed');

    assertEqual(500, error.status);
    assertEqual('Something failed', error.message);
  });

  void it('uses internal server error status without options', () => {
    const error = new EmmettError();

    assertEqual(500, error.status);
  });

  void it('uses a default code from the status when code is not provided', () => {
    assertEqual('EMT_ERR_VALIDATION', new EmmettError({ status: 400 }).code);
    assertEqual('EMT_ERR_ILLEGAL_STATE', new EmmettError({ status: 403 }).code);
    assertEqual('EMT_ERR_NOT_FOUND', new EmmettError({ status: 404 }).code);
    assertEqual('EMT_ERR_CONCURRENCY', new EmmettError({ status: 412 }).code);
    assertEqual('EMT_ERR_INTERNAL', new EmmettError({ status: 409 }).code);
    assertEqual('EMT_ERR_INTERNAL', new EmmettError({ status: 500 }).code);
  });

  void it('uses a default code from the status for every constructor form', () => {
    assertEqual(
      'EMT_ERR_NOT_FOUND',
      new EmmettError({ errorCode: 404, message: 'Missing' }).code,
    );
    assertEqual('EMT_ERR_CONCURRENCY', new EmmettError(412).code);
    assertEqual('EMT_ERR_INTERNAL', new EmmettError('Something failed').code);
    assertEqual('EMT_ERR_INTERNAL', new EmmettError().code);
  });

  void it('keeps the code passed in options instead of the default one', () => {
    const error = new EmmettError({ status: 404, code: 'ROOM_NOT_FOUND' });

    assertEqual('ROOM_NOT_FOUND', error.code);
  });

  void it('always has a code', () => {
    expectTypeOf(new EmmettError({ status: 400 }).code).toEqualTypeOf<string>();
  });

  void it('carries the Emmett error type id', () => {
    assertTrue(hasTypeId(new EmmettError(), EmmettErrorTypeId));
    assertTrue(hasTypeId(new EmmettError(), emmettTypeId('EmmettError')));
  });

  void it('accepts only the documented options shape', () => {
    type Options = Exclude<
      ConstructorParameters<typeof EmmettError>[0],
      undefined | string | number
    >;

    expectTypeOf<{
      status: number;
      message?: string;
      code?: string;
      cause?: unknown;
      details?: Record<string, unknown>;
    }>().toExtend<Options>();
    expectTypeOf<{ errorCode: number; message?: string }>().toExtend<Options>();

    expectTypeOf<{ status: string }>().not.toExtend<Options>();
    expectTypeOf<{ status: number; code: number }>().not.toExtend<Options>();
    expectTypeOf<{ status: number; details: string }>().not.toExtend<Options>();
    expectTypeOf<{ message: string }>().not.toExtend<Options>();

    expectTypeOf<EmmettError['status']>().toEqualTypeOf<number>();
    expectTypeOf<EmmettError['code']>().toEqualTypeOf<string>();
    expectTypeOf<EmmettError['details']>().toEqualTypeOf<
      Record<string, unknown> | undefined
    >();
  });
});

void describe('built-in Emmett errors', () => {
  const cause = new Error('Original failure');
  const details = { propertyId: 'property-1' };

  void it('ValidationError carries code, cause and details', () => {
    const error = new ValidationError({
      message: 'Invalid dates',
      code: 'INVALID_DATES',
      cause,
      details,
    });

    assertEqual(EmmettError.Codes.ValidationError, error.status);
    assertEqual('Invalid dates', error.message);
    assertEqual('INVALID_DATES', error.code);
    assertEqual(cause, error.cause);
    assertDeepEqual(details, error.details);
    assertTrue(error instanceof ValidationError);
  });

  void it('IllegalStateError carries code, cause and details', () => {
    const error = new IllegalStateError({
      message: 'Room is already booked',
      code: 'ROOM_ALREADY_BOOKED',
      cause,
      details,
    });

    assertEqual(EmmettError.Codes.IllegalStateError, error.status);
    assertEqual('Room is already booked', error.message);
    assertEqual('ROOM_ALREADY_BOOKED', error.code);
    assertEqual(cause, error.cause);
    assertDeepEqual(details, error.details);
    assertTrue(error instanceof IllegalStateError);
  });

  void it('TransientError carries code, cause and details', () => {
    const error = new TransientError({
      message: 'Connection lost',
      code: 'CONNECTION_LOST',
      cause,
      details,
    });

    assertEqual(EmmettError.Codes.ServiceUnavailable, error.status);
    assertEqual('Connection lost', error.message);
    assertEqual('CONNECTION_LOST', error.code);
    assertEqual(cause, error.cause);
    assertDeepEqual(details, error.details);
    assertTrue(error instanceof TransientError);
  });

  void it('TransientError has a default code', () => {
    assertEqual('EMT_ERR_TRANSIENT', new TransientError().code);
  });

  void it('NotFoundError carries code, cause and details', () => {
    const error = new NotFoundError({
      id: 'property-1',
      type: 'Property',
      code: 'PROPERTY_NOT_FOUND',
      cause,
      details,
    });

    assertEqual(EmmettError.Codes.NotFoundError, error.status);
    assertEqual(
      'Property with property-1 was not found during Emmett processing',
      error.message,
    );
    assertEqual('PROPERTY_NOT_FOUND', error.code);
    assertEqual(cause, error.cause);
    assertDeepEqual(details, error.details);
    assertTrue(error instanceof NotFoundError);
  });

  void it('ConcurrencyError carries code, cause and details', () => {
    const error = new ConcurrencyError('1', '2', {
      code: 'BOOKING_CHANGED',
      cause,
      details,
    });

    assertEqual(EmmettError.Codes.ConcurrencyError, error.status);
    assertEqual('Expected version 2 does not match current 1', error.message);
    assertEqual('BOOKING_CHANGED', error.code);
    assertEqual(cause, error.cause);
    assertDeepEqual(details, error.details);
    assertTrue(error instanceof ConcurrencyError);
  });

  void it('ConcurrencyInMemoryDatabaseError carries code, cause and details', () => {
    const error = new ConcurrencyInMemoryDatabaseError({
      message: 'Document changed',
      code: 'DOCUMENT_CHANGED',
      cause,
      details,
    });

    assertEqual(EmmettError.Codes.ConcurrencyError, error.status);
    assertEqual('Document changed', error.message);
    assertEqual('DOCUMENT_CHANGED', error.code);
    assertEqual(cause, error.cause);
    assertDeepEqual(details, error.details);
    assertTrue(error instanceof ConcurrencyInMemoryDatabaseError);
    assertTrue(error instanceof EmmettError);
  });

  void it('have default codes', () => {
    assertEqual('EMT_ERR_VALIDATION', new ValidationError().code);
    assertEqual('EMT_ERR_ILLEGAL_STATE', new IllegalStateError().code);
    assertEqual('EMT_ERR_NOT_FOUND', new NotFoundError().code);
    assertEqual('EMT_ERR_CONCURRENCY', new ConcurrencyError('1', '2').code);
    assertEqual(
      'EMT_ERR_IN_MEMORY_DATABASE_CONCURRENCY',
      new ConcurrencyInMemoryDatabaseError().code,
    );
  });

  void it('always have a code', () => {
    expectTypeOf(new ValidationError().code).toEqualTypeOf<string>();
    expectTypeOf(new IllegalStateError().code).toEqualTypeOf<string>();
    expectTypeOf(new NotFoundError().code).toEqualTypeOf<string>();
    expectTypeOf(new ConcurrencyError('1', '2').code).toEqualTypeOf<string>();
    expectTypeOf(
      new ConcurrencyInMemoryDatabaseError().code,
    ).toEqualTypeOf<string>();
  });

  void it('have default codes when options are passed without code', () => {
    assertEqual(
      'EMT_ERR_VALIDATION',
      new ValidationError('Invalid dates').code,
    );
    assertEqual(
      'EMT_ERR_ILLEGAL_STATE',
      new IllegalStateError({ message: 'Already booked' }).code,
    );
    assertEqual(
      'EMT_ERR_NOT_FOUND',
      new NotFoundError({ id: 'property-1', type: 'Property' }).code,
    );
    assertEqual(
      'EMT_ERR_CONCURRENCY',
      new ConcurrencyError('1', '2', 'Booking changed').code,
    );
    assertEqual(
      'EMT_ERR_IN_MEMORY_DATABASE_CONCURRENCY',
      new ConcurrencyInMemoryDatabaseError('Document changed').code,
    );
  });

  void it('keep their current arguments', () => {
    const validation = new ValidationError('Invalid dates');
    const illegalState = new IllegalStateError('Already booked');
    const notFound = new NotFoundError({ id: 'property-1', type: 'Property' });
    const concurrency = new ConcurrencyError('1', '2', 'Booking changed');

    assertEqual(400, validation.status);
    assertEqual('Invalid dates', validation.message);
    assertEqual(403, illegalState.status);
    assertEqual('Already booked', illegalState.message);
    assertEqual(404, notFound.status);
    assertEqual(
      'Property with property-1 was not found during Emmett processing',
      notFound.message,
    );
    assertEqual(412, concurrency.status);
    assertEqual('1', concurrency.current);
    assertEqual('2', concurrency.expected);
    assertEqual('Booking changed', concurrency.message);
    assertEqual(
      'Document changed',
      new ConcurrencyInMemoryDatabaseError('Document changed').message,
    );
  });

  void it('carry the Emmett error type id', () => {
    assertTrue(hasTypeId(new ValidationError(), EmmettErrorTypeId));
    assertTrue(hasTypeId(new IllegalStateError(), EmmettErrorTypeId));
    assertTrue(hasTypeId(new NotFoundError(), EmmettErrorTypeId));
    assertTrue(hasTypeId(new ConcurrencyError('1', '2'), EmmettErrorTypeId));
    assertTrue(
      hasTypeId(new ConcurrencyInMemoryDatabaseError(), EmmettErrorTypeId),
    );
  });

  void it('keep their default messages', () => {
    assertEqual(
      'Validation Error ocurred during Emmett processing',
      new ValidationError().message,
    );
    assertEqual(
      'Illegal State ocurred during Emmett processing',
      new IllegalStateError().message,
    );
    assertEqual(
      'State was not found during Emmett processing',
      new NotFoundError().message,
    );
    assertEqual(
      'Expected document state does not match current one!',
      new ConcurrencyInMemoryDatabaseError().message,
    );
  });

  void it('accept code, cause and details in ConcurrencyInMemoryDatabaseError options', () => {
    type Options = ConstructorParameters<
      typeof ConcurrencyInMemoryDatabaseError
    >[0];

    expectTypeOf<string>().toExtend<Options>();
    expectTypeOf<{
      message?: string;
      code?: string;
      cause?: unknown;
      details?: Record<string, unknown>;
    }>().toExtend<Options>();
    expectTypeOf<{ status: number }>().not.toExtend<Options>();
  });
});

void describe('EmmettError.mapFrom', () => {
  void it('returns an Emmett error unchanged', () => {
    const error = new IllegalStateError('Already booked');

    assertEqual(EmmettError.mapFrom(error), error);
  });

  void it('returns an error from another copy of Emmett unchanged', () => {
    const error = Object.assign(new Error('Conflict'), {
      status: 409,
      errorCode: 409,
      [Symbol.for('@event-driven-io/emmett/EmmettError')]: true,
    });

    assertEqual<unknown>(EmmettError.mapFrom(error), error);
  });

  void it('maps an error with a numeric status to an Emmett error with that status', () => {
    const error = EmmettError.mapFrom({ status: 409, message: 'Conflict' });

    assertTrue(error instanceof EmmettError);
    assertEqual(409, error.status);
    assertEqual('Conflict', error.message);
  });

  void it('maps an error with a numeric errorCode to an Emmett error with that status', () => {
    const error = EmmettError.mapFrom({ errorCode: 402, message: 'Pay' });

    assertTrue(error instanceof EmmettError);
    assertEqual(402, error.status);
    assertEqual('Pay', error.message);
  });

  void it('maps a copied Emmett error to an Emmett error with the same status', () => {
    const original = new NotFoundError({ id: 'property-1', type: 'Property' });

    const error = EmmettError.mapFrom({ ...original });

    assertTrue(error instanceof EmmettError);
    assertEqual(404, error.status);
  });

  void it('keeps the stack trace of the mapped error', () => {
    const original = new Error('Upstream failed');

    const error = EmmettError.mapFrom(original);

    assertEqual(original.stack, error.stack);
  });

  void it('maps an error without status to internal server error and keeps code, cause and details', () => {
    const cause = new Error('Socket closed');
    const original = Object.assign(new Error('Upstream failed', { cause }), {
      code: 'UPSTREAM_FAILED',
      details: { service: 'payments' },
    });

    const error = EmmettError.mapFrom(original);

    assertTrue(error instanceof EmmettError);
    assertEqual(500, error.status);
    assertEqual('Upstream failed', error.message);
    assertEqual('UPSTREAM_FAILED', error.code);
    assertEqual(cause, error.cause);
    assertDeepEqual({ service: 'payments' }, error.details);
  });

  void it('maps an error without code to an Emmett error with the default code for its status', () => {
    assertEqual(
      'EMT_ERR_NOT_FOUND',
      EmmettError.mapFrom({ status: 404, message: 'Missing' }).code,
    );
    assertEqual(
      'EMT_ERR_INTERNAL',
      EmmettError.mapFrom(new Error('Upstream failed')).code,
    );
  });

  void it('maps an error with a non-string code to an Emmett error with the default code for its status', () => {
    const error = EmmettError.mapFrom(
      Object.assign(new Error('Bad input'), { status: 400, code: 42 }),
    );

    assertEqual('EMT_ERR_VALIDATION', error.code);
  });

  void it('uses a default message when the source has none', () => {
    const error = EmmettError.mapFrom({});

    assertEqual(500, error.status);
    assertEqual('An unknown error occurred', error.message);
  });
});

void describe('EmmettError.isInstanceOf', () => {
  void it('matches an error with a numeric status', () => {
    assertTrue(EmmettError.isInstanceOf({ status: 412 }));
    assertTrue(
      EmmettError.isInstanceOf(
        { status: 412 },
        EmmettError.Codes.ConcurrencyError,
      ),
    );
    assertFalse(
      EmmettError.isInstanceOf(
        { status: 412 },
        EmmettError.Codes.NotFoundError,
      ),
    );
  });

  void it('matches an error with a numeric errorCode', () => {
    assertTrue(EmmettError.isInstanceOf({ errorCode: 404 }));
    assertTrue(
      EmmettError.isInstanceOf(
        { errorCode: 404 },
        EmmettError.Codes.NotFoundError,
      ),
    );
    assertFalse(
      EmmettError.isInstanceOf(
        { errorCode: 404 },
        EmmettError.Codes.ValidationError,
      ),
    );
  });

  void it('matches Emmett errors by their status', () => {
    assertTrue(
      EmmettError.isInstanceOf(
        new ConcurrencyError('1', '2'),
        EmmettError.Codes.ConcurrencyError,
      ),
    );
  });

  void it('matches all concurrency errors by the concurrency status', () => {
    // #region match-concurrency-errors
    assertTrue(
      EmmettError.isInstanceOf(
        new ConcurrencyError('1', '2'),
        EmmettError.Codes.ConcurrencyError,
      ),
    );
    assertTrue(
      EmmettError.isInstanceOf(
        new ExpectedVersionConflictError(1n, 2n),
        EmmettError.Codes.ConcurrencyError,
      ),
    );
    assertTrue(
      EmmettError.isInstanceOf(
        new ConcurrencyInMemoryDatabaseError(),
        EmmettError.Codes.ConcurrencyError,
      ),
    );
    // #endregion match-concurrency-errors
  });

  void it('does not match values without a numeric status or errorCode', () => {
    assertFalse(EmmettError.isInstanceOf(new Error('Plain')));
    assertFalse(EmmettError.isInstanceOf({ status: '404' }));
    assertFalse(EmmettError.isInstanceOf(null));
    assertFalse(EmmettError.isInstanceOf('error'));
  });

  void it('matches a transient error by its status, also from other libraries', () => {
    assertTrue(isTransientError(new TransientError('Connection lost')));
    assertTrue(
      isTransientError({ status: EmmettError.Codes.ServiceUnavailable }),
    );
    assertFalse(isTransientError(new ValidationError('Invalid dates')));
    assertFalse(isTransientError(new Error('Plain')));
  });
});
