import type {
  AsyncRetryOptions,
  Event,
  LockAcquisitionPolicy,
  ProcessorLock,
} from '@event-driven-io/emmett';
import { describe, expectTypeOf, it } from 'vitest';
import type { AnySQLiteEventStoreDriver } from '../eventStoreDriver';
import type {
  SQLiteProcessorHandlerContext,
  SQLiteProcessorLockOption,
  SQLiteProjectorOptions,
  SQLiteReactorOptions,
  SQLiteWorkflowProcessorOptions,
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
