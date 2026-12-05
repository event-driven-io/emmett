import {
  EmmettError,
  isTransientError,
  projections,
  type Event,
} from '@event-driven-io/emmett';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type * as PostgreSQLPackage from '../../index';
import type { PostgreSQLProjectionsOptions } from '../postgreSQLEventStore';
import {
  InlineProjectionLockNotAcquiredError,
  InlineProjectionNotActiveError,
  isInlineProjectionLockNotAcquiredError,
  isInlineProjectionNotActiveError,
  type InlineProjectionLockNotAcquiredDetails,
} from './locks';
import type { handleProjections } from './postgreSQLProjection';
import type {
  PostgreSQLProjectionDefinition,
  PostgreSQLProjectionHandlerOptions,
} from './postgreSQLProjection';

type ItemAdded = Event<'ItemAdded', { quantity: number }>;

const details: InlineProjectionLockNotAcquiredDetails = {
  projectionName: 'cart_summary',
  partition: 'tenant',
  version: 2,
};

describe('Inline projection lock errors', () => {
  it('reports a lock held by another append as transient, as it is released soon', () => {
    // Given
    const error: unknown = InlineProjectionLockNotAcquiredError(details);

    // When / Then
    expect(isInlineProjectionLockNotAcquiredError(error)).toBe(true);
    expect(isInlineProjectionNotActiveError(error)).toBe(false);
    if (!isInlineProjectionLockNotAcquiredError(error))
      throw new Error('Expected a projection lock error');
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe('EMT_ERR_INLINE_PROJECTION_LOCK_NOT_ACQUIRED');
    expect(error.status).toBe(503);
    expect(isTransientError(error)).toBe(true);
    expect(error.name).toBe('InlineProjectionLockNotAcquiredError');
    expect(error.details).toEqual(details);
    expect(error.message).toBe(
      "Could not acquire lock for inline projection 'cart_summary'",
    );
  });

  it('reports a projection that is not active as not transient, as it stays so until someone acts', () => {
    // Given
    const error: unknown = InlineProjectionNotActiveError(details);

    // When / Then
    expect(isInlineProjectionNotActiveError(error)).toBe(true);
    expect(isInlineProjectionLockNotAcquiredError(error)).toBe(false);
    if (!isInlineProjectionNotActiveError(error))
      throw new Error('Expected a projection not active error');
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe('EMT_ERR_INLINE_PROJECTION_NOT_ACTIVE');
    expect(error.status).toBe(500);
    expect(isTransientError(error)).toBe(false);
    expect(error.name).toBe('InlineProjectionNotActiveError');
    expect(error.details).toEqual(details);
    expect(error.message).toBe(
      "Inline projection 'cart_summary' is not active",
    );
  });

  it('rejects unrelated errors even if they reuse the same code and details', () => {
    // Given
    const unrelated = new EmmettError({
      status: 503,
      code: 'EMT_ERR_INLINE_PROJECTION_LOCK_NOT_ACQUIRED',
      details,
    });

    // When / Then
    expect(isInlineProjectionLockNotAcquiredError(unrelated)).toBe(false);
    expect(
      isInlineProjectionLockNotAcquiredError(new Error('connection lost')),
    ).toBe(false);
  });

  it('rejects copied and deserialized error data', () => {
    // Given
    const error = InlineProjectionLockNotAcquiredError(details);
    const deserialized: unknown = JSON.parse(JSON.stringify(error));

    // When / Then
    expect(isInlineProjectionLockNotAcquiredError({ ...error })).toBe(false);
    expect(isInlineProjectionLockNotAcquiredError(deserialized)).toBe(false);
    expect(
      isInlineProjectionLockNotAcquiredError({
        status: 503,
        code: error.code,
        details,
      }),
    ).toBe(false);
  });

  it('rejects values that are not errors', () => {
    // Given / When / Then
    for (const value of [null, undefined, 'error', 503, {}])
      expect(isInlineProjectionLockNotAcquiredError(value)).toBe(false);
  });
});

describe('PostgreSQL projection configuration', () => {
  it('keeps array registrations and the agreed advanced form', () => {
    const projection: PostgreSQLProjectionDefinition<ItemAdded> = {
      name: 'cart_summary',
      canHandle: ['ItemAdded'],
      handle: () => Promise.resolve(),
    };
    const register = projections.inline([projection]);

    expectTypeOf<
      keyof Exclude<PostgreSQLProjectionsOptions, unknown[]>
    >().toEqualTypeOf<'register' | 'onInlineProjectionRefused'>();
    expectTypeOf<
      Extract<
        keyof PostgreSQLProjectionHandlerOptions,
        'createLock' | 'onLockNotAcquired'
      >
    >().toBeNever();
    expectTypeOf<
      Parameters<typeof handleProjections<ItemAdded>>
    >().toEqualTypeOf<
      [options: PostgreSQLProjectionHandlerOptions<ItemAdded>]
    >();
    expectTypeOf<
      Extract<keyof typeof PostgreSQLPackage, 'handlePostgreSQLProjections'>
    >().toBeNever();
    expectTypeOf(register).toExtend<PostgreSQLProjectionsOptions>();
    expectTypeOf({ register }).toExtend<PostgreSQLProjectionsOptions>();
    expectTypeOf({
      register,
      onInlineProjectionRefused: 'fail' as const,
    }).toExtend<PostgreSQLProjectionsOptions>();
    expectTypeOf({
      register,
      onInlineProjectionRefused: 'skip' as const,
    }).toExtend<PostgreSQLProjectionsOptions>();
    expectTypeOf<{
      register: typeof register;
      onInlineProjectionRefused: 'retry';
    }>().not.toExtend<PostgreSQLProjectionsOptions>();
  });
});
