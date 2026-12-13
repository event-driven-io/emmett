import type { SQLExecutor } from '@event-driven-io/dumbo';
import {
  DefaultProcessorLockPolicy,
  EmmettAttributes,
  EmmettSpans,
  LogEvent,
  type LockAcquisitionPolicy,
  type ObservabilityScope,
  type ProcessorLock,
  type ProjectionHandlingType,
} from '@event-driven-io/emmett';
import { toProjectionLockKey } from './postgreSQLProjectionLock';
import {
  PROCESSOR_LOCK_DEFAULT_TIMEOUT_SECONDS,
  releaseProcessorLock,
  renewProcessorLock,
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
  const lockTimeoutSeconds =
    options.lockTimeoutSeconds ?? PROCESSOR_LOCK_DEFAULT_TIMEOUT_SECONDS;
  const renewIntervalInMs = Math.floor((lockTimeoutSeconds * 1000) / 3);
  const lockKey = options.lockKey ?? toProcessorLockKey(options);
  const lockAttributes = {
    [EmmettAttributes.processor.id]: options.processorId,
    [EmmettAttributes.processor.instanceId]: options.processorInstanceId,
    [EmmettAttributes.processor.lock.key]: String(lockKey),
  };
  const { acquire, release, renew } = EmmettAttributes.processor.lock;
  const recordOutcome = (
    context: PostgreSQLProcessorLockContext,
    outcome:
      | { [acquire.result]: 'acquired' | 'not_acquired' | 'reused' }
      | { [release.result]: 'released' | 'not_held' | 'taken_over' }
      | { [renew.result]: 'renewed' | 'taken_over' | 'not_held' },
  ) =>
    context.observabilityScope?.setAttributes(
      { ...lockAttributes, ...outcome },
      { target: 'currentSpan' },
    );

  return {
    renewIntervalInMs,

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

    renew: async (
      context: PostgreSQLProcessorLockContext,
    ): Promise<boolean> => {
      if (!acquired) {
        recordOutcome(context, { [renew.result]: 'not_held' });
        return false;
      }

      try {
        const renewed = await renewProcessorLock(context.execute, {
          databaseSchemaName: options.databaseSchemaName,
          processorId: options.processorId,
          partition: options.partition,
          version: options.version,
          processorInstanceId: options.processorInstanceId,
        });

        if (!renewed) acquired = false;

        recordOutcome(context, {
          [renew.result]: renewed ? 'renewed' : 'taken_over',
        });
        return renewed;
      } catch (err) {
        context.observabilityScope?.log(
          LogEvent.error(
            `${EmmettSpans.processor.lock.renew.operation}.exception`,
            {
              body: 'Processor lock renewal failed',
              error: err,
              attributes: { ...lockAttributes },
            },
          ),
        );
        throw err;
      }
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
  databaseSchemaName,
  projection,
  processorId,
  partition,
  version,
}: Pick<
  TryAcquireProcessorLockOptions,
  'databaseSchemaName' | 'projection' | 'processorId' | 'version' | 'partition'
>): string =>
  projection
    ? toProjectionLockKey({
        databaseSchemaName,
        projectionName: projection.name,
        partition: partition,
        version: projection.version,
      })
    : `${databaseSchemaName ?? 'public'}:${partition}:${processorId}:${version}`;
