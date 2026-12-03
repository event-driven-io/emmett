import { ObservabilitySpec } from '@event-driven-io/almanac';
import { dumbo, type SQLExecutor } from '@event-driven-io/dumbo';
import { pgDumboDriver, type PgTransaction } from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertThrowsAsync,
  EmmettAttributes,
  EmmettMetrics,
  eventStoreCollector,
  eventStoreObservability,
  projections,
  type EmmettObservabilityConfig,
  type Event,
  type ReadEvent,
} from '@event-driven-io/emmett';
import { afterAll, describe, expect, expectTypeOf, it } from 'vitest';
import { pgEventStoreDriver } from '../../pg';
import type {
  PostgresReadEventMetadata,
  PostgreSQLProjectionsOptions,
} from '../postgreSQLEventStore';
import {
  InlineProjectionLockNotAcquiredError,
  isInlineProjectionLockNotAcquiredError,
} from './locks';
import {
  handleProjections,
  transactionToPostgreSQLProjectionHandlerContext,
  type PostgreSQLProjectionDefinition,
  type PostgreSQLProjectionHandlerOptions,
} from './postgreSQLProjection';

type ItemAdded = Event<'ItemAdded', { quantity: number }>;

const pool = dumbo({
  driver: pgDumboDriver,
  connectionString: 'postgresql://localhost/unused',
});
const contextFor = (execute: SQLExecutor) =>
  transactionToPostgreSQLProjectionHandlerContext(
    { pool, driver: pgEventStoreDriver },
    { execute } as PgTransaction,
  );
const events: ReadEvent<ItemAdded, PostgresReadEventMetadata>[] = [3, 4].map(
  (quantity) => ({
    type: 'ItemAdded',
    kind: 'Event',
    schemaVersion: 1,
    data: { quantity },
    metadata: {} as PostgresReadEventMetadata,
  }),
);
const projectionLockDatabase = () => {
  let remaining = 0;
  let reason: 'lock_not_acquired' | 'projection_inactive' = 'lock_not_acquired';
  const execute: SQLExecutor = {
    ...pool.execute,
    query: <Result>() => {
      const denied = remaining > 0;
      if (denied) remaining--;
      return Promise.resolve({
        rowCount: 1,
        rows: [
          {
            acquired: !denied || reason === 'projection_inactive',
            is_active: !denied || reason === 'lock_not_acquired',
          } as Result,
        ],
      });
    },
  };
  return {
    execute,
    denyNextAcquisitions: (
      count: number,
      failureReason: typeof reason = 'lock_not_acquired',
    ) => {
      remaining = count;
      reason = failureReason;
    },
  };
};
const recordingProjection = (
  name: string | undefined,
  handled: string[],
): PostgreSQLProjectionDefinition<ItemAdded> => ({
  name,
  version: 2,
  canHandle: ['ItemAdded'],
  handle: () => {
    handled.push(name ?? 'unnamed');
    return Promise.resolve();
  },
});

afterAll(() => pool.close());

describe('Inline projection lock handling', () => {
  for (const action of [undefined, 'skip'] as const) {
    it(`skips the blocked projection and handles the others with ${action ?? 'default'} handling`, async () => {
      // Given
      const locks = projectionLockDatabase();
      locks.denyNextAcquisitions(1);
      const handled: string[] = [];

      // When
      await handleProjections({
        ...contextFor(locks.execute),
        projections: [
          recordingProjection('cart_summary', handled),
          recordingProjection('sales_summary', handled),
        ],
        events,
        onInlineLockNotAcquired: action,
      });

      // Then
      assertDeepEqual(handled, ['sales_summary']);
    });
  }

  it('stops handling projections and identifies the blocked projection when configured to fail', async () => {
    // Given
    const locks = projectionLockDatabase();
    locks.denyNextAcquisitions(1);
    const handled: string[] = [];

    // When / Then
    await assertThrowsAsync(
      () =>
        handleProjections({
          ...contextFor(locks.execute),
          projections: [
            recordingProjection('cart_summary', handled),
            recordingProjection('sales_summary', handled),
          ],
          partition: 'tenant',
          events,
          onInlineLockNotAcquired: 'fail',
        }),
      (error) => {
        expect(error).toMatchObject({
          name: 'InlineProjectionLockNotAcquiredError',
          code: 'EMT_ERR_INLINE_PROJECTION_LOCK_NOT_ACQUIRED',
          details: {
            projectionName: 'cart_summary',
            version: 2,
            partition: 'tenant',
            reason: 'lock_not_acquired',
          },
        });
        return isInlineProjectionLockNotAcquiredError(error);
      },
    );
    assertDeepEqual(handled, []);
  });

  it('handles the events when a caller retries after the lock becomes available', async () => {
    // Given
    const locks = projectionLockDatabase();
    locks.denyNextAcquisitions(1);
    const handled: string[] = [];
    const options: PostgreSQLProjectionHandlerOptions<ItemAdded> = {
      ...contextFor(locks.execute),
      projections: [recordingProjection('cart_summary', handled)],
      events,
      onInlineLockNotAcquired: 'fail',
    };
    await assertThrowsAsync(
      () => handleProjections(options),
      isInlineProjectionLockNotAcquiredError,
    );

    // When
    await handleProjections(options);

    // Then
    assertDeepEqual(handled, ['cart_summary']);
  });

  it('does not acquire a lock for a projection that does not handle these events', async () => {
    // Given
    const locks = projectionLockDatabase();
    locks.denyNextAcquisitions(1);
    const handled: string[] = [];
    const projection = recordingProjection('cart_summary', handled);
    const options: PostgreSQLProjectionHandlerOptions<ItemAdded> = {
      ...contextFor(locks.execute),
      projections: [{ ...projection, canHandle: [] }],
      events,
      onInlineLockNotAcquired: 'fail',
    };

    // When
    await handleProjections(options);

    // Then
    assertDeepEqual(handled, []);
    await assertThrowsAsync(
      () => handleProjections({ ...options, projections: [projection] }),
      isInlineProjectionLockNotAcquiredError,
    );
  });

  it('continues to handle unnamed projections without acquiring a projection lock', async () => {
    // Given
    const locks = projectionLockDatabase();
    locks.denyNextAcquisitions(1);
    const handled: string[] = [];

    // When
    await handleProjections({
      ...contextFor(locks.execute),
      projections: [recordingProjection(undefined, handled)],
      events,
      onInlineLockNotAcquired: 'fail',
    });

    // Then
    assertDeepEqual(handled, ['unnamed']);
  });

  it('recognises projection lock errors and rejects unrelated errors', () => {
    // Given
    const error = InlineProjectionLockNotAcquiredError({
      projectionName: 'cart_summary',
      version: 2,
      partition: 'tenant',
      reason: 'lock_not_acquired',
    });

    // When / Then
    expect(isInlineProjectionLockNotAcquiredError(error)).toBe(true);
    expect(
      isInlineProjectionLockNotAcquiredError(new Error('connection failed')),
    ).toBe(false);
    expect(isInlineProjectionLockNotAcquiredError(null)).toBe(false);
  });

  it('accepts both configuration forms without changing generic projection registrations', () => {
    const register = projections.inline([
      recordingProjection('cart_summary', []),
    ]);

    expectTypeOf<
      keyof Exclude<PostgreSQLProjectionsOptions, unknown[]>
    >().toEqualTypeOf<'register' | 'onInlineLockNotAcquired'>();
    expectTypeOf<
      Extract<
        keyof PostgreSQLProjectionHandlerOptions,
        'createLock' | 'onLockNotAcquired'
      >
    >().toBeNever();
    expectTypeOf(register).toExtend<PostgreSQLProjectionsOptions>();
    expectTypeOf({
      register,
      onInlineLockNotAcquired: 'fail' as const,
    }).toExtend<PostgreSQLProjectionsOptions>();
    expectTypeOf({
      register,
      onInlineLockNotAcquired: 'skip' as const,
    }).toExtend<PostgreSQLProjectionsOptions>();
    expectTypeOf({ register }).toExtend<PostgreSQLProjectionsOptions>();
    expectTypeOf<{
      register: typeof register;
      onInlineLockNotAcquired: 'retry';
    }>().not.toExtend<PostgreSQLProjectionsOptions>();
  });

  describe('observability', () => {
    const given = ObservabilitySpec.for();
    const A = EmmettAttributes;
    const projection = recordingProjection('cart_summary', []);

    const instrumentedHandler = (
      observability: EmmettObservabilityConfig,
      options: Pick<
        PostgreSQLProjectionHandlerOptions<ItemAdded>,
        'onInlineLockNotAcquired'
      > & {
        execute: SQLExecutor;
      },
    ) => {
      const collector = eventStoreCollector(
        eventStoreObservability({ observability }),
      );
      const counter = observability.meter!.counter(
        EmmettMetrics.projection.lockNotAcquiredCount,
      );
      return {
        handle: (definitions = [projection]) =>
          collector.instrumentAppend('cart-1', events, async (appendScope) => {
            await collector.instrumentInlineProjection(
              'cart-1',
              appendScope,
              (scope) =>
                handleProjections(
                  {
                    ...contextFor(options.execute),
                    onInlineLockNotAcquired: options.onInlineLockNotAcquired,
                    projections: definitions,
                    partition: 'tenant',
                    events,
                    observabilityScope: scope,
                  },
                  counter,
                ),
            );
            return { nextExpectedStreamVersion: 2n, createdNewStream: true };
          }),
      };
    };

    for (const { reason, description, warning } of [
      {
        reason: 'lock_not_acquired',
        description: 'another connection holds the lock',
        warning: 'Inline projection skipped because its lock was not acquired',
      },
      {
        reason: 'projection_inactive',
        description: 'the projection is inactive',
        warning: 'Inline projection skipped because it is not active',
      },
    ] as const) {
      it(`warns and counts the refusal when ${description}`, async () => {
        const locks = projectionLockDatabase();
        locks.denyNextAcquisitions(1, reason);

        await given((config) =>
          instrumentedHandler(config, {
            execute: locks.execute,
            onInlineLockNotAcquired: 'skip',
          }),
        )
          .when((handler) => handler.handle())
          .then(({ spans, metrics }) => {
            spans
              .hasSingleSpanNamed('eventStore.appendToStream')
              .hasNoError()
              .hasChildNamed('eventStore.inlineProjection')
              .hasNoError()
              .hasAttributes({
                [A.projection.lock.action]: 'skip',
                [A.projection.lock.failureReason]: reason,
              })
              .logged('warn', warning, {
                [A.projection.name]: 'cart_summary',
                [A.projection.version]: 2,
                [A.projection.partition]: 'tenant',
                [A.projection.eventCount]: 2,
                [A.projection.lock.failureReason]: reason,
              })
              .loggedCount(1);
            metrics
              .haveCounterNamed(EmmettMetrics.projection.lockNotAcquiredCount)
              .recordedTimes(1)
              .hasValue(1)
              .hasAttributes({
                [A.projection.name]: 'cart_summary',
                [A.projection.version]: 2,
                [A.projection.partition]: 'tenant',
                [A.projection.handlingType]: 'inline',
                [A.projection.lock.failureReason]: reason,
                [A.projection.lock.action]: 'skip',
              })
              .hasAttribute(A.stream.name, undefined)
              .hasAttribute(A.projection.eventCount, undefined);
          });
      });

      it(`records the failed append and counts the refusal when ${description}`, async () => {
        const locks = projectionLockDatabase();
        locks.denyNextAcquisitions(1, reason);

        await given((config) =>
          instrumentedHandler(config, {
            execute: locks.execute,
            onInlineLockNotAcquired: 'fail',
          }),
        )
          .when((handler) => handler.handle())
          .thenThrows(({ error, spans, metrics }) => {
            expect(error).toMatchObject({ details: { reason } });
            expect(isInlineProjectionLockNotAcquiredError(error)).toBe(true);
            spans
              .hasSingleSpanNamed('eventStore.appendToStream')
              .hasError(error)
              .hasChildNamed('eventStore.inlineProjection')
              .hasError(error)
              .hasAttributes({
                [A.projection.name]: 'cart_summary',
                [A.projection.version]: 2,
                [A.projection.partition]: 'tenant',
                [A.projection.lock.action]: 'fail',
                [A.projection.lock.failureReason]: reason,
              })
              .noLogs();
            metrics
              .haveCounterNamed(EmmettMetrics.projection.lockNotAcquiredCount)
              .recordedTimes(1)
              .hasValue(1)
              .hasAttributes({
                [A.projection.lock.failureReason]: reason,
                [A.projection.lock.action]: 'fail',
              });
          });
      });
    }

    it('does not warn or count a refusal when a lock is acquired', async () => {
      await given((config) =>
        instrumentedHandler(config, {
          execute: projectionLockDatabase().execute,
        }),
      )
        .when((handler) => handler.handle())
        .then(({ spans, metrics }) => {
          spans
            .hasSingleSpanNamed('eventStore.inlineProjection')
            .hasNoError()
            .noLogs();
          metrics.haveNoCounterNamed(
            EmmettMetrics.projection.lockNotAcquiredCount,
          );
        });
    });

    it('counts each blocked projection once even when both handle the same event batch', async () => {
      const locks = projectionLockDatabase();
      locks.denyNextAcquisitions(2);

      await given((config) =>
        instrumentedHandler(config, {
          execute: locks.execute,
          onInlineLockNotAcquired: 'skip',
        }),
      )
        .when((handler) =>
          handler.handle([
            projection,
            recordingProjection('sales_summary', []),
          ]),
        )
        .then(({ spans, metrics }) => {
          spans
            .hasSingleSpanNamed('eventStore.inlineProjection')
            .logged('warn', undefined, { [A.projection.name]: 'cart_summary' })
            .logged('warn', undefined, { [A.projection.name]: 'sales_summary' })
            .loggedCount(2);
          metrics
            .haveCounterNamed(EmmettMetrics.projection.lockNotAcquiredCount)
            .recordedTimes(2)
            .recordedValues([1, 1])
            .hasValue(2);
        });
    });

    it('propagates database failures without treating them as skipped projections', async () => {
      const databaseError = new Error('connection lost');

      await given((config) =>
        instrumentedHandler(config, {
          execute: {
            ...pool.execute,
            query: () => Promise.reject(databaseError),
          },
          onInlineLockNotAcquired: 'skip',
        }),
      )
        .when((handler) => handler.handle())
        .thenThrows(({ error, spans, metrics }) => {
          expect(error).toBe(databaseError);
          spans
            .hasSingleSpanNamed('eventStore.inlineProjection')
            .hasError(error)
            .noLogs();
          metrics.haveNoCounterNamed(
            EmmettMetrics.projection.lockNotAcquiredCount,
          );
        });
    });

    it('does not warn or count a refusal for an unrelated event', async () => {
      const locks = projectionLockDatabase();
      locks.denyNextAcquisitions(1);

      await given((config) =>
        instrumentedHandler(config, {
          execute: locks.execute,
          onInlineLockNotAcquired: 'fail',
        }),
      )
        .when((handler) => handler.handle([{ ...projection, canHandle: [] }]))
        .then(({ spans, metrics }) => {
          spans
            .hasSingleSpanNamed('eventStore.inlineProjection')
            .hasNoError()
            .noLogs();
          metrics.haveNoCounterNamed(
            EmmettMetrics.projection.lockNotAcquiredCount,
          );
        });
    });
  });
});
