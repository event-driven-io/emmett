import { assertEqual, defaultTag } from '@event-driven-io/emmett';
import { describe, it } from 'vitest';
import {
  postgreSQLProcessorLock,
  toProcessorLockKey,
} from './postgreSQLProcessorLock';
import { toProjectionLockKey } from './postgreSQLProjectionLock';
import { PROCESSOR_LOCK_DEFAULT_TIMEOUT_SECONDS } from './tryAcquireProcessorLock';

void describe('PostgreSQL processor lock configuration', () => {
  void it('defaults lock timeout to 30 seconds and renews every 10 seconds', () => {
    const lock = postgreSQLProcessorLock({
      processorId: 'orders',
      partition: defaultTag,
      version: 1,
      processorInstanceId: 'instance',
    });

    assertEqual(30, PROCESSOR_LOCK_DEFAULT_TIMEOUT_SECONDS);
    assertEqual(30_000, lock.timeoutInMs);
    assertEqual(10_000, lock.renewIntervalInMs);
  });

  void it('disables renewal when lockTimeoutSeconds is 0', () => {
    const lock = postgreSQLProcessorLock({
      processorId: 'orders',
      partition: defaultTag,
      version: 1,
      processorInstanceId: 'instance',
      lockTimeoutSeconds: 0,
    });

    assertEqual(0, lock.timeoutInMs);
    assertEqual(0, lock.renewIntervalInMs);
  });

  void it('renews every third of lockTimeoutSeconds, rounded down to whole milliseconds', () => {
    const renewIntervalFor = (lockTimeoutSeconds: number) =>
      postgreSQLProcessorLock({
        processorId: 'orders',
        partition: defaultTag,
        version: 1,
        processorInstanceId: 'instance',
        lockTimeoutSeconds,
      }).renewIntervalInMs;

    assertEqual(10_000, renewIntervalFor(30));
    assertEqual(333, renewIntervalFor(1));
  });

  void it('keys a processor lock by partition, processor id and version, adding the schema name only when given', () => {
    const processor = {
      processorId: 'orders',
      partition: defaultTag,
      version: 1,
    };

    assertEqual(`${defaultTag}:orders:1`, toProcessorLockKey(processor));
    assertEqual(
      `${defaultTag}:orders:1:schema_a`,
      toProcessorLockKey({ ...processor, databaseSchemaName: 'schema_a' }),
    );
  });

  void it('keys a projection lock by partition, projection name and version, adding the schema name only when given', () => {
    const projection = {
      projectionName: 'orders_summary',
      partition: defaultTag,
      version: 1,
    };

    assertEqual(
      `${defaultTag}:orders_summary:1`,
      toProjectionLockKey(projection),
    );
    assertEqual(
      `${defaultTag}:orders_summary:1:schema_a`,
      toProjectionLockKey({ ...projection, databaseSchemaName: 'schema_a' }),
    );
  });

  void it('keys the processor lock of a projector by its projection, so the projector and inline projection share one lock', () => {
    const projector = {
      processorId: 'orders',
      partition: defaultTag,
      version: 1,
      databaseSchemaName: 'schema_a',
      projection: {
        name: 'orders_summary',
        handlingType: 'async' as const,
        kind: 'async',
        version: 1,
      },
    };

    assertEqual(
      toProjectionLockKey({
        projectionName: 'orders_summary',
        partition: defaultTag,
        version: 1,
        databaseSchemaName: 'schema_a',
      }),
      toProcessorLockKey(projector),
    );
  });
});
