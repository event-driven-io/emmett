import type { SQLExecutor } from '@event-driven-io/dumbo';
import {
  DefaultProcessorLockPolicy,
  EmmettAttributes,
  type LockAcquisitionPolicy,
  type ObservabilityScope,
  type ProcessorLock,
  type ProjectionHandlingType,
} from '@event-driven-io/emmett';
import { toProjectionLockKey } from './postgreSQLProjectionLock';
import {
  releaseProcessorLock,
  tryAcquireProcessorLock,
  type TryAcquireProcessorLockOptions,
} from './tryAcquireProcessorLock';

export type PostgreSQLProcessorLockOptions = {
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
  lockKey?: string | bigint;
  lockTimeoutSeconds?: number;
  /** @deprecated Pass `lock.acquisitionPolicy` to the processor options instead */
  lockAcquisitionPolicy?: LockAcquisitionPolicy;
};

export type PostgreSQLProcessorLockContext = {
  execute: SQLExecutor;
  observabilityScope?: ObservabilityScope;
};

export type PostgreSQLProcessorLock =
  ProcessorLock<PostgreSQLProcessorLockContext>;

export const DefaultPostgreSQLProcessorLockPolicy: LockAcquisitionPolicy =
  DefaultProcessorLockPolicy;

export const postgreSQLProcessorLock = (
  options: PostgreSQLProcessorLockOptions,
): PostgreSQLProcessorLock => {
  let acquired = false;
  const lockKey = options.lockKey ?? toProcessorLockKey(options);
  const lockAttributes = {
    [EmmettAttributes.processor.id]: options.processorId,
    [EmmettAttributes.processor.instanceId]: options.processorInstanceId,
    [EmmettAttributes.processor.lock.key]: String(lockKey),
  };
  const { acquire, release } = EmmettAttributes.processor.lock;
  const recordOutcome = (
    context: PostgreSQLProcessorLockContext,
    outcome:
      | { [acquire.result]: 'acquired' | 'not_acquired' | 'reused' }
      | { [release.result]: 'released' | 'not_held' | 'taken_over' },
  ) =>
    context.observabilityScope?.setAttributes(
      { ...lockAttributes, ...outcome },
      { target: 'currentSpan' },
    );

  return {
    tryAcquire: async (
      context: PostgreSQLProcessorLockContext,
    ): Promise<boolean> => {
      if (acquired) {
        recordOutcome(context, { [acquire.result]: 'reused' });
        return true;
      }

      const result = await tryAcquireProcessorLock(context.execute, {
        ...options,
        lockKey,
      });

      acquired = result.acquired;
      recordOutcome(context, {
        [acquire.result]: acquired ? 'acquired' : 'not_acquired',
      });
      return acquired;
    },

    release: async (context: PostgreSQLProcessorLockContext): Promise<void> => {
      if (!acquired) {
        recordOutcome(context, { [release.result]: 'not_held' });
        return;
      }

      const { projection, ...releaseOptions } = options;

      const ownedByThisInstance = await releaseProcessorLock(context.execute, {
        ...releaseOptions,
        lockKey,
        projectionName: projection?.name,
      });

      acquired = false;
      recordOutcome(context, {
        [release.result]: ownedByThisInstance ? 'released' : 'taken_over',
      });
    },
  };
};

export const toProcessorLockKey = ({
  projection,
  processorId,
  partition,
  version,
}: Pick<
  TryAcquireProcessorLockOptions,
  'projection' | 'processorId' | 'version' | 'partition'
>): string =>
  projection
    ? toProjectionLockKey({
        projectionName: projection.name,
        partition: partition,
        version: projection.version,
      })
    : `${partition}:${processorId}:${version}`;
