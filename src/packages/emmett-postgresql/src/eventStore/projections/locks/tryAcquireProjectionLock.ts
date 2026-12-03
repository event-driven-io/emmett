import { single, type SQLExecutor } from '@event-driven-io/dumbo';
import { hashText, isBigint } from '@event-driven-io/emmett';
import { callTryAcquireProjectionLock } from '../../schema/projections/projectionsLocks';

export type TryAcquireProjectionLockOptions = {
  databaseSchemaName?: string;
  projectionName: string;
  partition: string;
  version: number;
  lockKey: string | bigint;
};

export type ProjectionLockAcquisitionResult =
  | { acquired: true }
  | {
      acquired: false;
      reason: 'lock_not_acquired' | 'projection_inactive';
    };

export const tryAcquireProjectionLock = async (
  execute: SQLExecutor,
  options: TryAcquireProjectionLockOptions,
): Promise<boolean> =>
  (await tryAcquireProjectionLockResult(execute, options)).acquired;

export const tryAcquireProjectionLockResult = async (
  execute: SQLExecutor,
  {
    lockKey,
    databaseSchemaName,
    projectionName,
    partition,
    version,
  }: TryAcquireProjectionLockOptions,
): Promise<ProjectionLockAcquisitionResult> => {
  const lockKeyBigInt = isBigint(lockKey) ? lockKey : await hashText(lockKey);

  const { acquired, is_active } = await single(
    execute.query<{
      acquired: boolean;
      is_active: boolean;
    }>(
      callTryAcquireProjectionLock({
        databaseSchemaName,
        lockKey: lockKeyBigInt.toString(),
        partition,
        name: projectionName,
        version,
      }),
    ),
  );

  if (acquired !== true)
    return { acquired: false, reason: 'lock_not_acquired' };
  if (is_active !== true)
    return { acquired: false, reason: 'projection_inactive' };

  return { acquired: true };
};
