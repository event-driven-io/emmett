import {
  assertEqual,
  defaultTag,
  type AsyncRetryOptions,
  type Event,
  type LockAcquisitionPolicy,
  type ProcessorLock,
} from '@event-driven-io/emmett';
import { describe, expectTypeOf, it } from 'vitest';
import type { AnySQLiteEventStoreDriver } from '../eventStoreDriver';
import {
  SQLITE_PROCESSOR_LOCK_DEFAULT_TIMEOUT_SECONDS,
  sqliteProcessorLock,
  toSQLiteProcessorLockKey,
  type SQLiteProcessorHandlerContext,
  type SQLiteProcessorLockOption,
  type SQLiteProjectorOptions,
  type SQLiteReactorOptions,
  type SQLiteWorkflowProcessorOptions,
} from './sqliteProcessor';

type OrderPlaced = Event<'OrderPlaced', { orderId: string }>;

describe('SQLite processor lock option types', () => {
  it('accepts boolean or options object on sqliteReactor, sqliteProjector, and sqliteWorkflowProcessor', () => {
    type ExpectedLockOption =
      | boolean
      | {
          lock?: ProcessorLock<
            SQLiteProcessorHandlerContext<AnySQLiteEventStoreDriver>
          >;
          acquisitionPolicy?: LockAcquisitionPolicy;
          renewRetry?: AsyncRetryOptions;
          timeoutSeconds?: number;
        }
      | undefined;

    expectTypeOf<
      SQLiteReactorOptions<OrderPlaced>['lock']
    >().toEqualTypeOf<ExpectedLockOption>();

    expectTypeOf<
      SQLiteProjectorOptions<OrderPlaced>['lock']
    >().toEqualTypeOf<ExpectedLockOption>();

    expectTypeOf<
      SQLiteWorkflowProcessorOptions<
        OrderPlaced,
        { count: number },
        OrderPlaced
      >['lock']
    >().toEqualTypeOf<ExpectedLockOption>();

    expectTypeOf<SQLiteProcessorLockOption>().toEqualTypeOf<
      NonNullable<ExpectedLockOption>
    >();
  });
});

describe('SQLite processor lock configuration', () => {
  it('defaults lock timeout to 30 seconds and renews every 10 seconds', () => {
    const lock = sqliteProcessorLock({
      processorId: 'orders',
      partition: defaultTag,
      version: 1,
      processorInstanceId: 'instance',
    });

    assertEqual(30, SQLITE_PROCESSOR_LOCK_DEFAULT_TIMEOUT_SECONDS);
    assertEqual(30_000, lock.timeoutInMs);
    assertEqual(10_000, lock.renewIntervalInMs);
  });

  it('disables renewal when lockTimeoutSeconds is 0', () => {
    const lock = sqliteProcessorLock({
      processorId: 'orders',
      partition: defaultTag,
      version: 1,
      processorInstanceId: 'instance',
      lockTimeoutSeconds: 0,
    });

    assertEqual(0, lock.timeoutInMs);
    assertEqual(0, lock.renewIntervalInMs);
  });

  it('keys a processor lock by partition, processor id and version, adding the schema name only when given', () => {
    const processor = {
      processorId: 'orders',
      partition: defaultTag,
      version: 1,
    };

    assertEqual(`${defaultTag}:orders:1`, toSQLiteProcessorLockKey(processor));
    assertEqual(
      `${defaultTag}:orders:1:tenant_a`,
      toSQLiteProcessorLockKey({
        ...processor,
        databaseSchemaName: 'tenant_a',
      }),
    );
  });
});
