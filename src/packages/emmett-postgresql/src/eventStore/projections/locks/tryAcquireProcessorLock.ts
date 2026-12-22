import { single, type SQLExecutor } from '@event-driven-io/dumbo';
import {
  Clock,
  hashText,
  isBigint,
  type ProjectionHandlingType,
} from '@event-driven-io/emmett';
import {
  callReleaseProcessorLock,
  callTryAcquireProcessorLock,
  renewProcessorLockSQL,
} from '../../schema/processors/processorsLocks';

export type TryAcquireProcessorLockOptions = {
  databaseSchemaName?: string;
  processorId: string;
  version: number;
  partition: string;
  processorInstanceId: string;
  projection?: {
    name: string;
    handlingType: ProjectionHandlingType;
    kind: string;
    version: number;
  };
  lockKey: string | bigint;
  lockTimeoutSeconds?: number;
  clock?: Clock;
};

export type TryAcquireProcessorLockResult =
  | {
      acquired: true;
      checkpoint: string;
    }
  | { acquired: false };

/**
 * Default processor lock lease duration in seconds (30 s, renewed every 10 s).
 */
export const PROCESSOR_LOCK_DEFAULT_TIMEOUT_SECONDS = 30;

export const tryAcquireProcessorLock = async (
  execute: SQLExecutor,
  options: TryAcquireProcessorLockOptions,
): Promise<TryAcquireProcessorLockResult> => {
  const lockKeyBigInt = isBigint(options.lockKey)
    ? options.lockKey
    : await hashText(options.lockKey);

  const { acquired, checkpoint } = await single(
    execute.command<{ acquired: boolean; checkpoint: string | null }>(
      callTryAcquireProcessorLock({
        databaseSchemaName: options.databaseSchemaName,
        lockKey: lockKeyBigInt.toString(),
        processorId: options.processorId,
        version: options.version,
        partition: options.partition,
        processorInstanceId: options.processorInstanceId,
        projectionName: options.projection?.name ?? null,
        projectionType: options.projection?.handlingType
          ? options.projection.handlingType === 'inline'
            ? 'i'
            : 'a'
          : null,
        projectionKind: options.projection?.kind ?? null,
        lockTimeoutSeconds:
          options.lockTimeoutSeconds ?? PROCESSOR_LOCK_DEFAULT_TIMEOUT_SECONDS,
        now: options.clock ? Clock.nowIso(options.clock) : null,
      }),
    ),
  );

  return acquired
    ? { acquired: true, checkpoint: checkpoint! }
    : { acquired: false };
};

export type ReleaseProcessorLockOptions = {
  databaseSchemaName?: string;
  processorId: string;
  version: number;
  partition: string;
  processorInstanceId: string;
  projectionName?: string;
  lockKey: string | bigint;
  clock?: Clock;
};

export const releaseProcessorLock = async (
  execute: SQLExecutor,
  options: ReleaseProcessorLockOptions,
): Promise<boolean> => {
  const lockKeyBigInt = isBigint(options.lockKey)
    ? options.lockKey
    : await hashText(options.lockKey);

  const { result } = await single(
    execute.command<{ result: boolean }>(
      callReleaseProcessorLock({
        databaseSchemaName: options.databaseSchemaName,
        lockKey: lockKeyBigInt.toString(),
        processorId: options.processorId,
        partition: options.partition,
        version: options.version,
        processorInstanceId: options.processorInstanceId,
        projectionName: options.projectionName ?? null,
        now: options.clock ? Clock.nowIso(options.clock) : null,
      }),
    ),
  );

  return result;
};

export type RenewProcessorLockOptions = {
  databaseSchemaName?: string;
  processorId: string;
  version: number;
  partition: string;
  processorInstanceId: string;
  clock?: Clock;
};

export const renewProcessorLock = async (
  execute: SQLExecutor,
  options: RenewProcessorLockOptions,
): Promise<boolean> => {
  const result = await execute.command(
    renewProcessorLockSQL({
      databaseSchemaName: options.databaseSchemaName,
      processorId: options.processorId,
      partition: options.partition,
      version: options.version,
      processorInstanceId: options.processorInstanceId,
      now: options.clock ? Clock.nowIso(options.clock) : null,
    }),
  );

  return (result.rowCount ?? 0) > 0;
};
