import { EmmettSpans, EmmettTelemetryNaming } from '@event-driven-io/emmett';
import { dumbo, SQL, type SQLExecutor } from '@event-driven-io/dumbo';
import { pgDumboDriver, type PgPool } from '@event-driven-io/dumbo/pg';
import {
  ObservabilityScope,
  ObservabilitySpec,
  type ObservabilityTestConfig,
} from '@event-driven-io/almanac';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertTrue,
  asyncAwaiter,
  bigIntProcessorCheckpoint,
  Clock,
  defaultTag,
  EmmettAttributes,
  getProcessorInstanceId,
  unknownTag,
} from '@event-driven-io/emmett';
import { afterAll, beforeAll, describe, it, vi } from 'vitest';
import {
  countAdvisoryLocks,
  postgreSQLConnectionModes,
  sharedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../../../testing/postgreSQLTestDatabase';
import { createEventStoreSchema, storeProcessorCheckpoint } from '../../schema';
import {
  postgreSQLProcessorLock,
  toProcessorLockKey,
  type PostgreSQLProcessorLock,
  type PostgreSQLProcessorLockOptions,
} from './postgreSQLProcessorLock';
import {
  postgreSQLProjectionLock,
  toProjectionLockKey,
} from './postgreSQLProjectionLock';
import {
  handleProjections,
  transactionToPostgreSQLProjectionHandlerContext,
} from '../postgreSQLProjection';
import {
  activateProjection,
  deactivateProjection,
  registerProjection,
} from '../management';
import { pgEventStoreDriver } from '../../../pg';

const naming = {
  ...EmmettTelemetryNaming,
  externalNames: ['almanac.scope.main'],
};

void describe.each(postgreSQLConnectionModes)(
  'tryAcquireProcessorLock (%s)',
  (mode) => {
    let database: PostgreSQLTestDatabase;
    let connectionString: string;
    let pool: PgPool;
    const defaultPartitionAndVersion1 = { partition: defaultTag, version: 1 };

    beforeAll(async () => {
      database = await sharedPostgreSQLDatabase(mode);
      connectionString = database.connectionString;
      pool = dumbo({
        driver: pgDumboDriver,
        connectionString,
        transactionOptions: {
          allowNestedTransactions: true,
        },
      });
      await createEventStoreSchema({ pool });
    });

    afterAll(async () => {
      try {
        await pool?.close();
        await database?.close();
      } catch (error) {
        console.log(error);
      }
    });

    void describe('multiple async processors (exclusive locks)', () => {
      void it('allows only one processor to acquire lock at a time', async () => {
        const lockKey = 'test_processor_lock_exclusive_1';
        const processorId = 'processor_exclusive_1';
        const processorId2 = 'processor_exclusive_2';

        const firstLockHeld = asyncAwaiter();
        const secondLockAttempted = asyncAwaiter();

        const lock1 = postgreSQLProcessorLock({
          lockKey,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: 'instance_1',
        });

        const lock2 = postgreSQLProcessorLock({
          lockKey,
          processorId: processorId2,
          ...defaultPartitionAndVersion1,
          processorInstanceId: 'instance_2',
          lockAcquisitionPolicy: { type: 'skip' },
        });

        const [firstResult, secondResult] = await Promise.all([
          pool.withTransaction(async (tx) => {
            const result = await lock1.tryAcquire({ execute: tx.execute });
            firstLockHeld.resolve();
            await secondLockAttempted.wait;
            return result;
          }),
          (async () => {
            await firstLockHeld.wait;
            const result = await pool.withTransaction((tx) =>
              lock2.tryAcquire({ execute: tx.execute }),
            );
            secondLockAttempted.resolve();
            return result;
          })(),
        ]);

        assertTrue(firstResult, 'Expected first processor to acquire');
        const checkpoint = await getProcessorCheckpoint(pool.execute, {
          processorId,
          ...defaultPartitionAndVersion1,
        });
        assertDeepEqual(
          checkpoint,
          '0000000000000000000',
          'Expected initial checkpoint to be 0000000000000000000',
        );
        assertFalse(
          secondResult,
          'Expected second processor to fail while first holds lock',
        );
      });

      void it('allows second processor to acquire after first releases', async () => {
        const lockKey = 'test_processor_lock_release_1';
        const processorId1 = 'processor_release_1';
        const processorId2 = 'processor_release_2';
        const instanceId1 = 'instance_1';
        const instanceId2 = 'instance_2';

        const lock1 = postgreSQLProcessorLock({
          lockKey,
          processorId: processorId1,
          ...defaultPartitionAndVersion1,
          processorInstanceId: instanceId1,
        });

        const firstAcquired = await pool.withConnection(async (connection) => {
          const result = await lock1.tryAcquire({
            execute: connection.execute,
          });

          if (result) {
            await lock1.release({ execute: connection.execute });
          }

          return result;
        });

        assertTrue(firstAcquired, 'Expected first processor to acquire');

        const lock2 = postgreSQLProcessorLock({
          lockKey,
          processorId: processorId2,
          ...defaultPartitionAndVersion1,
          processorInstanceId: instanceId2,
        });

        const secondAcquired = await pool.withConnection((connection) =>
          lock2.tryAcquire({ execute: connection.execute }),
        );

        assertTrue(
          secondAcquired,
          'Expected second processor to acquire after first releases',
        );
      });
    });

    void describe('processor ownership checks', () => {
      void it('allows same instance to re-acquire lock', async () => {
        const lockKey = 'test_ownership_reacquire';
        const processorId = 'processor_reacquire';
        const instanceId = 'instance_1';

        const lock = postgreSQLProcessorLock({
          lockKey,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: instanceId,
        });

        await pool.withConnection(async (connection) => {
          const firstResult = await lock.tryAcquire({
            execute: connection.execute,
          });

          assertTrue(firstResult, 'Expected first acquire to succeed');

          await lock.release({ execute: connection.execute });
        });

        const lock2 = postgreSQLProcessorLock({
          lockKey,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: instanceId,
        });

        const secondResult = await pool.withConnection((connection) =>
          lock2.tryAcquire({ execute: connection.execute }),
        );

        assertTrue(secondResult, 'Expected same instance to re-acquire');
      });

      void it('blocks different instance when processor is running', async () => {
        const lockKey = 'test_ownership_running';
        const processorId = 'processor_running';
        const instanceId1 = 'instance_1';
        const instanceId2 = 'instance_2';

        const firstLockHeld = asyncAwaiter();
        const secondLockAttempted = asyncAwaiter<boolean>();

        const lock1 = postgreSQLProcessorLock({
          lockKey,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: instanceId1,
        });

        const lock2 = postgreSQLProcessorLock({
          lockKey,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: instanceId2,
          lockAcquisitionPolicy: { type: 'skip' },
        });

        const [firstResult, secondResult] = await Promise.all([
          pool.withConnection(async (connection) => {
            const result = await lock1.tryAcquire({
              execute: connection.execute,
            });
            firstLockHeld.resolve();
            await secondLockAttempted.wait;
            return result;
          }),
          (async () => {
            await firstLockHeld.wait;
            const result = await pool.withConnection((connection) =>
              lock2.tryAcquire({ execute: connection.execute }),
            );
            secondLockAttempted.resolve(result);
            return result;
          })(),
        ]);

        assertTrue(firstResult, 'Expected first instance to acquire');
        assertFalse(
          secondResult,
          'Expected different instance to be blocked when processor is running',
        );
      });

      void it('blocks different instance when processor status is rebuilding', async () => {
        const lockKey = 'test_ownership_rebuilding';
        const processorId = 'processor_rebuilding';
        const instanceId1 = 'instance_1';
        const instanceId2 = 'instance_2';

        await insertProcessor(pool.execute, {
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: instanceId1,
          status: 'async_processing',
        });

        const lock = postgreSQLProcessorLock({
          lockKey,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: instanceId2,
          lockAcquisitionPolicy: { type: 'skip' },
        });

        const result = await pool.withConnection((connection) =>
          lock.tryAcquire({ execute: connection.execute }),
        );

        assertFalse(
          result,
          'Expected different instance to be blocked when processor is rebuilding',
        );
      });

      void it('allows different instance when processor is stopped', async () => {
        const lockKey = 'test_ownership_stopped';
        const processorId = 'processor_stopped';
        const instanceId1 = 'instance_1';
        const instanceId2 = 'instance_2';

        const lock1 = postgreSQLProcessorLock({
          lockKey,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: instanceId1,
        });

        await pool.withConnection(async (connection) => {
          const result = await lock1.tryAcquire({
            execute: connection.execute,
          });

          assertTrue(result, 'Expected first instance to acquire');

          await lock1.release({ execute: connection.execute });
        });

        const status = await getProcessorStatus(pool.execute, {
          processorId,
          ...defaultPartitionAndVersion1,
        });
        assertDeepEqual(
          status?.status,
          'stopped',
          'Expected processor status to be stopped',
        );

        const lock2 = postgreSQLProcessorLock({
          lockKey,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: instanceId2,
        });

        const secondResult = await pool.withConnection((connection) =>
          lock2.tryAcquire({ execute: connection.execute }),
        );

        assertTrue(
          secondResult,
          'Expected different instance to acquire when processor is stopped',
        );
      });

      void it('allows takeover when processor_instance_id is unknown', async () => {
        const lockKey = 'test_ownership_takeover';
        const processorId = 'processor_takeover';
        const instanceId = 'instance_1';

        await insertProcessor(pool.execute, {
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: unknownTag,
          status: 'running',
        });

        const lock = postgreSQLProcessorLock({
          lockKey,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: instanceId,
        });

        const result = await pool.withConnection((connection) =>
          lock.tryAcquire({ execute: connection.execute }),
        );

        assertTrue(
          result,
          'Expected to acquire when processor_instance_id is unknown',
        );
      });
    });

    void describe('projection status management', () => {
      void it('sets projection to rebuilding on acquire', async () => {
        const lockKey = 'test_projection_rebuilding';
        const processorId = 'processor_projection_rebuilding';
        const projectionName = 'projection_rebuilding';

        const lock = postgreSQLProcessorLock({
          ...defaultPartitionAndVersion1,
          lockKey,
          processorId,
          processorInstanceId: getProcessorInstanceId(processorId),
          projection: {
            name: projectionName,
            handlingType: 'async' as const,
            kind: 'async',
            version: 1,
          },
        });

        await pool.withConnection(async (connection) => {
          const result = await lock.tryAcquire({ execute: connection.execute });

          assertTrue(result, 'Expected to acquire lock');
        });

        const status = await getProjectionStatus(pool.execute, {
          name: projectionName,
          ...defaultPartitionAndVersion1,
        });

        assertDeepEqual(
          status?.status,
          'async_processing',
          'Expected projection status to be async_processing',
        );
      });

      void it('sets projection to active on release', async () => {
        const lockKey = 'test_projection_active';
        const processorId = 'processor_projection_active';
        const projectionName = 'projection_active';
        const instanceId = 'instance_1';

        const lock = postgreSQLProcessorLock({
          lockKey,
          processorId,
          ...defaultPartitionAndVersion1,
          projection: {
            name: projectionName,
            handlingType: 'async' as const,
            kind: 'async',
            version: 1,
          },
          processorInstanceId: instanceId,
        });

        await pool.withConnection(async (connection) => {
          const result = await lock.tryAcquire({ execute: connection.execute });

          assertTrue(result, 'Expected to acquire lock');

          await lock.release({ execute: connection.execute });
        });

        const status = await getProjectionStatus(pool.execute, {
          name: projectionName,
          ...defaultPartitionAndVersion1,
        });

        assertDeepEqual(
          status?.status,
          'active',
          'Expected projection status to be active after release',
        );
      });

      void it('creates projection if not exists', async () => {
        const lockKey = 'test_projection_create';
        const processorId = 'processor_projection_create';
        const projectionName = 'new_projection_create';

        const statusBefore = await getProjectionStatus(pool.execute, {
          name: projectionName,
          ...defaultPartitionAndVersion1,
        });

        assertDeepEqual(
          statusBefore,
          null,
          'Expected projection to not exist initially',
        );

        const lock = postgreSQLProcessorLock({
          ...defaultPartitionAndVersion1,
          lockKey,
          processorId,
          projection: {
            name: projectionName,
            handlingType: 'async' as const,
            kind: 'async',
            version: 1,
          },
          processorInstanceId: getProcessorInstanceId(processorId),
        });

        await pool.withConnection(async (connection) => {
          const result = await lock.tryAcquire({ execute: connection.execute });

          assertTrue(result, 'Expected to acquire lock');
        });

        const statusAfter = await getProjectionStatus(pool.execute, {
          name: projectionName,
          ...defaultPartitionAndVersion1,
        });

        assertDeepEqual(
          statusAfter?.status,
          'async_processing',
          'Expected new projection to be created with async_processing status',
        );
      });

      void it('changes existing active projection to async_processing on acquire', async () => {
        const lockKey = 'test_projection_change_active';
        const processorId = 'processor_projection_change_active';
        const projectionName = 'active_projection_change';

        await insertProjection(pool.execute, {
          name: projectionName,
          status: 'active',
        });

        const lock = postgreSQLProcessorLock({
          ...defaultPartitionAndVersion1,
          lockKey,
          processorId,
          projection: {
            name: projectionName,
            handlingType: 'async' as const,
            kind: 'async',
            version: 1,
          },
          processorInstanceId: getProcessorInstanceId(processorId),
        });

        await pool.withConnection(async (connection) => {
          const result = await lock.tryAcquire({ execute: connection.execute });

          assertTrue(result, 'Expected to acquire lock');
        });

        const status = await getProjectionStatus(pool.execute, {
          name: projectionName,
          ...defaultPartitionAndVersion1,
        });

        assertDeepEqual(
          status?.status,
          'async_processing',
          'Expected active projection to change to async_processing',
        );
      });

      void it('does not create projection when lock acquisition fails', async () => {
        const lockKey = 'test_projection_blocked';
        const processorId = 'processor_projection_blocked_1';
        const processorId2 = 'processor_projection_blocked_2';
        const projectionName = 'blocked_projection_1';
        const projectionName2 = 'blocked_projection_2';

        const firstLockHeld = asyncAwaiter();
        const secondLockAttempted = asyncAwaiter();

        const lock1 = postgreSQLProcessorLock({
          lockKey,
          processorId,
          ...defaultPartitionAndVersion1,
          projection: {
            name: projectionName,
            handlingType: 'async' as const,
            kind: 'async',
            version: 1,
          },
          processorInstanceId: getProcessorInstanceId(processorId),
        });

        const lock2 = postgreSQLProcessorLock({
          lockKey,
          processorId: processorId2,
          ...defaultPartitionAndVersion1,
          projection: {
            name: projectionName,
            handlingType: 'async' as const,
            kind: 'async',
            version: 1,
          },
          processorInstanceId: getProcessorInstanceId(processorId),
          lockAcquisitionPolicy: { type: 'skip' },
        });

        await Promise.all([
          pool.withTransaction(async (tx) => {
            await lock1.tryAcquire({ execute: tx.execute });
            firstLockHeld.resolve();
            await secondLockAttempted.wait;
          }),
          (async () => {
            await firstLockHeld.wait;
            await pool.withTransaction(async (tx) =>
              lock2.tryAcquire({ execute: tx.execute }),
            );
            secondLockAttempted.resolve();
          })(),
        ]);

        const status = await getProjectionStatus(pool.execute, {
          name: projectionName2,
          ...defaultPartitionAndVersion1,
        });

        assertDeepEqual(
          status,
          null,
          'Expected projection to not be created when lock fails',
        );
      });
    });

    void describe('lock release and crash scenarios', () => {
      void it('explicitly releases advisory lock', async () => {
        const lockKey = 'test_release_explicit';
        const processorId = 'processor_release_explicit_1';
        const processorId2 = 'processor_release_explicit_2';
        const instanceId = 'instance_1';

        const lock1 = postgreSQLProcessorLock({
          ...defaultPartitionAndVersion1,
          lockKey,
          processorId,
          processorInstanceId: instanceId,
        });

        await pool.withTransaction(async (tx) => {
          const result = await lock1.tryAcquire({ execute: tx.execute });

          assertTrue(result, 'Expected to acquire lock');

          await lock1.release({ execute: tx.execute });
        });

        const lock2 = postgreSQLProcessorLock({
          ...defaultPartitionAndVersion1,
          lockKey,
          processorId: processorId2,
          processorInstanceId: getProcessorInstanceId(processorId2),
        });

        const secondAcquire = await pool.withTransaction(async (tx) =>
          lock2.tryAcquire({ execute: tx.execute }),
        );

        assertTrue(
          secondAcquire,
          'Expected lock to be available after release',
        );
      });

      void it('auto-releases lock when connection terminates', async () => {
        const lockKey = 'test_crash_auto_release';
        const processorId = 'processor_crash_auto_release_1';
        const processorId2 = 'processor_crash_auto_release_2';
        const instanceId = 'instance_1';

        const lock1 = postgreSQLProcessorLock({
          ...defaultPartitionAndVersion1,
          lockKey,
          processorId,
          processorInstanceId: instanceId,
        });

        await pool.withConnection(async (connection) => {
          const result = await lock1.tryAcquire({
            execute: connection.execute,
          });

          assertTrue(result, 'Expected to acquire lock');
        });

        const lock2 = postgreSQLProcessorLock({
          ...defaultPartitionAndVersion1,
          lockKey,
          processorId: processorId2,
          processorInstanceId: getProcessorInstanceId(processorId2),
        });

        const secondAcquire = await pool.withConnection(async (connection) =>
          lock2.tryAcquire({ execute: connection.execute }),
        );

        assertTrue(
          secondAcquire,
          'Expected lock to be released after connection termination',
        );
      });

      void it('leaves processor status as running after crash', async () => {
        const lockKey = 'test_crash_status';
        const processorId = 'processor_crashed_status';
        const instanceId = 'instance_1';

        const lock = postgreSQLProcessorLock({
          ...defaultPartitionAndVersion1,
          lockKey,
          processorId,
          processorInstanceId: instanceId,
        });

        await pool.withConnection(async (connection) => {
          const result = await lock.tryAcquire({ execute: connection.execute });

          assertTrue(result, 'Expected to acquire lock');
        });

        const status = await getProcessorStatus(pool.execute, {
          processorId,
          ...defaultPartitionAndVersion1,
        });

        assertDeepEqual(
          status?.status,
          'running',
          'Expected processor status to remain running after crash',
        );
        assertDeepEqual(
          status?.processor_instance_id,
          instanceId,
          'Expected processor_instance_id to remain set',
        );
      });

      void it('same instance re-acquires after crash without explicit release', async () => {
        const lockKey = 'test_crash_same_instance_reacquire';
        const processorId = 'processor_crash_same_instance';
        const instanceId = 'instance_crash_1';

        const lock1 = postgreSQLProcessorLock({
          ...defaultPartitionAndVersion1,
          lockKey,
          processorId,
          processorInstanceId: instanceId,
        });

        await pool.withConnection(async (connection) => {
          const result = await lock1.tryAcquire({
            execute: connection.execute,
          });
          assertTrue(result, 'Expected first acquire to succeed');
        });

        const statusAfterCrash = await getProcessorStatus(pool.execute, {
          processorId,
          ...defaultPartitionAndVersion1,
        });
        assertDeepEqual(
          statusAfterCrash?.status,
          'running',
          'Expected status to remain running after crash',
        );

        const lock2 = postgreSQLProcessorLock({
          ...defaultPartitionAndVersion1,
          lockKey,
          processorId,
          processorInstanceId: instanceId,
        });

        const reacquired = await pool.withConnection((connection) =>
          lock2.tryAcquire({ execute: connection.execute }),
        );

        assertTrue(
          reacquired,
          'Expected same instance to re-acquire after crash without explicit release',
        );
      });
    });

    void describe('checkpoint handling', () => {
      void it('returns initial checkpoint as 0 for new processor', async () => {
        const lockKey = 'test_checkpoint_initial';
        const processorId = 'processor_checkpoint_initial';

        const lock = postgreSQLProcessorLock({
          ...defaultPartitionAndVersion1,
          lockKey,
          processorId,
          processorInstanceId: getProcessorInstanceId(processorId),
        });

        const result = await pool.withConnection(async (connection) =>
          lock.tryAcquire({ execute: connection.execute }),
        );

        assertTrue(result, 'Expected to acquire lock');
        const checkpoint = await getProcessorCheckpoint(pool.execute, {
          processorId,
          ...defaultPartitionAndVersion1,
        });
        assertDeepEqual(
          checkpoint,
          '0000000000000000000',
          'Expected initial checkpoint to be 0000000000000000000',
        );
      });

      void it('returns existing checkpoint for known processor', async () => {
        const lockKey = 'test_checkpoint_existing';
        const processorId = 'processor_checkpoint_existing';
        const expectedCheckpoint = '12345';

        await insertProcessor(pool.execute, {
          processorId,
          ...defaultPartitionAndVersion1,
          lastProcessedCheckpoint: expectedCheckpoint,
        });

        const lock = postgreSQLProcessorLock({
          lockKey,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: getProcessorInstanceId(processorId),
        });

        const result = await pool.withConnection(async (connection) =>
          lock.tryAcquire({ execute: connection.execute }),
        );

        assertTrue(result, 'Expected to acquire lock');
        const checkpoint = await getProcessorCheckpoint(pool.execute, {
          processorId,
          ...defaultPartitionAndVersion1,
        });
        assertDeepEqual(
          checkpoint,
          expectedCheckpoint,
          'Expected to return existing checkpoint',
        );
      });
    });

    void describe('shared vs exclusive lock interaction', () => {
      void it('prevents shared projection lock when exclusive processor lock is held', async () => {
        const projectionName = 'test_exclusive_blocks_shared';
        const processorId = 'processor_exclusive_blocks_shared';
        const lockKey = toProjectionLockKey({
          projectionName,
          partition: defaultTag,
          version: 1,
        });

        await insertProjection(pool.execute, {
          ...defaultPartitionAndVersion1,
          name: projectionName,
          status: 'active',
        });

        const exclusiveLockHeld = asyncAwaiter();
        const canReleaseExclusiveLock = asyncAwaiter();

        const processorLock = postgreSQLProcessorLock({
          lockKey,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: getProcessorInstanceId(processorId),
        });

        const projectionLock = postgreSQLProjectionLock({
          lockKey,
          projectionName,
          ...defaultPartitionAndVersion1,
        });

        const [, sharedLockAcquired] = await Promise.all([
          pool.withTransaction(async (tx) => {
            const result = await processorLock.tryAcquire({
              execute: tx.execute,
            });
            assertTrue(result, 'Expected processor to acquire lock');
            exclusiveLockHeld.resolve();
            await canReleaseExclusiveLock.wait;
            await processorLock.release({ execute: tx.execute });
          }),
          (async () => {
            await exclusiveLockHeld.wait;
            const result = await pool.withTransaction(async (transaction) =>
              projectionLock.tryAcquire({ execute: transaction.execute }),
            );
            canReleaseExclusiveLock.resolve();
            return result;
          })(),
        ]);

        assertFalse(
          sharedLockAcquired,
          'Expected shared lock to fail when exclusive lock is held',
        );
      });

      void it('returns false when shared projection locks are held', async () => {
        const projectionName = 'test_shared_blocks_exclusive';
        const processorId = 'processor_shared_blocks_exclusive';
        const lockKey = toProjectionLockKey({
          projectionName,
          partition: defaultTag,
          version: 1,
        });

        await insertProjection(pool.execute, {
          name: projectionName,
          ...defaultPartitionAndVersion1,
          status: 'active',
        });

        const sharedLockHeld = asyncAwaiter();
        const canReleaseSharedLock = asyncAwaiter();

        const projectionLock = postgreSQLProjectionLock({
          lockKey,
          projectionName,
          ...defaultPartitionAndVersion1,
        });

        const processorLock = postgreSQLProcessorLock({
          ...defaultPartitionAndVersion1,
          lockKey,
          processorId,
          processorInstanceId: getProcessorInstanceId(processorId),
          lockAcquisitionPolicy: { type: 'skip' },
        });

        const [sharedLockAcquired, exclusiveLockResult] = await Promise.all([
          pool.withTransaction(async (transaction) => {
            const result = await projectionLock.tryAcquire({
              execute: transaction.execute,
            });
            sharedLockHeld.resolve();
            await canReleaseSharedLock.wait;
            return result;
          }),
          (async () => {
            await sharedLockHeld.wait;
            const result = await pool.withConnection(async (connection) =>
              processorLock.tryAcquire({ execute: connection.execute }),
            );
            canReleaseSharedLock.resolve();
            return result;
          })(),
        ]);

        assertTrue(
          sharedLockAcquired,
          'Expected shared lock acquisition to succeed',
        );
        assertFalse(
          exclusiveLockResult,
          'Expected exclusive lock to fail while shared lock is held',
        );
      });
    });

    void describe('lock timeout scenarios', () => {
      void it('blocks takeover when processor was updated within timeout window', async () => {
        const lockKey = 'test_timeout_blocks_takeover';
        const processorId = 'processor_timeout_blocks';
        const instanceId1 = 'instance_1';
        const instanceId2 = 'instance_2';
        const lockTimeoutSeconds = 5;

        await insertProcessor(pool.execute, {
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: instanceId1,
          status: 'running',
        });

        const lock = postgreSQLProcessorLock({
          lockKey,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: instanceId2,
          lockTimeoutSeconds,
          lockAcquisitionPolicy: { type: 'skip' },
        });

        const result = await pool.withConnection((connection) =>
          lock.tryAcquire({ execute: connection.execute }),
        );

        assertFalse(
          result,
          'Expected takeover to fail when processor was recently updated',
        );
      });

      void it('allows takeover when processor last_updated exceeds timeout', async () => {
        const lockKey = 'test_timeout_allows_takeover';
        const processorId = 'processor_timeout_allows';
        const instanceId1 = 'instance_1';
        const instanceId2 = 'instance_2';
        const lockTimeoutSeconds = 2;

        await insertProcessor(pool.execute, {
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: instanceId1,
          status: 'running',
        });

        await setProcessorLastUpdated(pool.execute, {
          processorId,
          ...defaultPartitionAndVersion1,
          secondsAgo: lockTimeoutSeconds + 1,
        });

        const lock = postgreSQLProcessorLock({
          lockKey,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: instanceId2,
          lockTimeoutSeconds,
        });

        const result = await pool.withConnection((connection) =>
          lock.tryAcquire({ execute: connection.execute }),
        );

        assertTrue(
          result,
          'Expected takeover to succeed when processor last_updated exceeds timeout',
        );
      });

      void it('respects custom timeout for takeover decisions', async () => {
        const lockKey = 'test_custom_timeout';
        const processorId = 'processor_custom_timeout';
        const instanceId1 = 'instance_1';
        const instanceId2 = 'instance_2';
        const customTimeout = 10;

        await insertProcessor(pool.execute, {
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: instanceId1,
          status: 'running',
        });

        await setProcessorLastUpdated(pool.execute, {
          processorId,
          ...defaultPartitionAndVersion1,
          secondsAgo: customTimeout - 1,
        });

        const lockBlocked = postgreSQLProcessorLock({
          lockKey,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: instanceId2,
          lockTimeoutSeconds: customTimeout,
          lockAcquisitionPolicy: { type: 'skip' },
        });

        const blockedResult = await pool.withConnection((connection) =>
          lockBlocked.tryAcquire({ execute: connection.execute }),
        );

        assertFalse(
          blockedResult,
          'Expected takeover to fail within custom timeout window',
        );

        await setProcessorLastUpdated(pool.execute, {
          processorId,
          ...defaultPartitionAndVersion1,
          secondsAgo: customTimeout + 1,
        });

        const lockAllowed = postgreSQLProcessorLock({
          lockKey,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: instanceId2,
          lockTimeoutSeconds: customTimeout,
        });

        const allowedResult = await pool.withConnection((connection) =>
          lockAllowed.tryAcquire({ execute: connection.execute }),
        );

        assertTrue(
          allowedResult,
          'Expected takeover to succeed after custom timeout expires',
        );
      });

      void it('different instance with default timeout cannot restart after crash within timeout window', async () => {
        const lockKey = 'test_default_timeout_restart_blocked';
        const processorId = 'processor_default_timeout_restart';
        const instanceId1 = 'instance_1';
        const instanceId2 = 'instance_2'; // simulates v4() generating a new UUID on restart

        const lock1 = postgreSQLProcessorLock({
          lockKey,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: instanceId1,
        });

        await pool.withConnection(async (connection) => {
          const result = await lock1.tryAcquire({
            execute: connection.execute,
          });
          assertTrue(result, 'Expected first instance to acquire');
          // connection closes without explicit release - simulates process crash
        });

        // status is now 'running' with instanceId1, last_updated is very recent
        // restart with a new UUID (v4() pattern) and no lockTimeoutSeconds (default 300s)
        const lock2 = postgreSQLProcessorLock({
          lockKey,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: instanceId2,
          lockAcquisitionPolicy: { type: 'skip' },
        });

        const result = await pool.withConnection((connection) =>
          lock2.tryAcquire({ execute: connection.execute }),
        );

        assertFalse(
          result,
          'Expected restart with new instance ID to fail within default timeout window',
        );
      });

      void it('timeoutSeconds 0 allows immediate takeover after crash', async () => {
        const lockKey = 'test_zero_timeout_crash_takeover';
        const processorId = 'processor_zero_timeout_crash';
        const instanceId1 = 'instance_1';
        const instanceId2 = 'instance_2';

        const lock1 = postgreSQLProcessorLock({
          lockKey,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: instanceId1,
        });

        await pool.withConnection(async (connection) => {
          const result = await lock1.tryAcquire({
            execute: connection.execute,
          });
          assertTrue(result, 'Expected first instance to acquire');
        });

        const statusAfterCrash = await getProcessorStatus(pool.execute, {
          processorId,
          ...defaultPartitionAndVersion1,
        });
        assertDeepEqual(
          statusAfterCrash?.status,
          'running',
          'Expected status to remain running after crash',
        );

        const lock2 = postgreSQLProcessorLock({
          lockKey,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: instanceId2,
          lockTimeoutSeconds: 0,
        });

        const result = await pool.withConnection((connection) =>
          lock2.tryAcquire({ execute: connection.execute }),
        );

        assertTrue(
          result,
          'Expected timeoutSeconds=0 to allow immediate takeover after crash',
        );
      });

      void it('timeoutSeconds 0 cannot steal advisory lock held in active transaction', async () => {
        const lockKey = 'test_zero_timeout_active_lock';
        const processorId = 'processor_zero_timeout_active';
        const instanceId1 = 'instance_1';
        const instanceId2 = 'instance_2';

        const firstLockHeld = asyncAwaiter();
        const secondLockAttempted = asyncAwaiter();

        const lock1 = postgreSQLProcessorLock({
          lockKey,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: instanceId1,
        });

        const lock2 = postgreSQLProcessorLock({
          lockKey,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: instanceId2,
          lockTimeoutSeconds: 0,
          lockAcquisitionPolicy: { type: 'skip' },
        });

        const [firstResult, secondResult] = await Promise.all([
          pool.withTransaction(async (tx) => {
            const result = await lock1.tryAcquire({ execute: tx.execute });
            firstLockHeld.resolve();
            await secondLockAttempted.wait;
            return result;
          }),
          (async () => {
            await firstLockHeld.wait;
            const result = await pool.withTransaction(async (tx) =>
              lock2.tryAcquire({ execute: tx.execute }),
            );
            secondLockAttempted.resolve();
            return result;
          })(),
        ]);

        assertTrue(firstResult, 'Expected first instance to acquire lock');
        assertFalse(
          secondResult,
          'Expected timeoutSeconds=0 to be blocked by actively held advisory lock',
        );
      });
    });

    void describe('lock renewal', () => {
      void it('disables renewal scheduling when lockTimeoutSeconds is 0', () => {
        const lock = postgreSQLProcessorLock({
          processorId: 'processor_zero_timeout_renew_interval',
          ...defaultPartitionAndVersion1,
          processorInstanceId: 'instance_zero_timeout',
          lockTimeoutSeconds: 0,
        });
        assertEqual(lock.renewIntervalInMs, 0);
      });

      void it('returns false without creating a row when renewing an unacquired lock', async () => {
        const processorId = 'processor_renew_not_held';
        const lock = postgreSQLProcessorLock({
          lockKey: `lock_${processorId}`,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: 'instance_1',
          lockTimeoutSeconds: 30,
        });
        assertEqual(lock.renewIntervalInMs, 10_000);

        const renewed = await lock.renew!({ execute: pool.execute });
        const status = await getProcessorStatus(pool.execute, {
          processorId,
          ...defaultPartitionAndVersion1,
        });

        assertFalse(renewed);
        assertEqual(status, null);
      });

      void it('refreshes last_updated on renew and blocks takeover by another instance', async () => {
        const processorId = 'processor_renew_active';
        const clock = Clock.fixed('2026-12-14T10:00:00.000Z');
        const lockA = postgreSQLProcessorLock({
          lockKey: `lock_${processorId}`,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: 'instance_1',
          lockTimeoutSeconds: 30,
          clock,
        });
        const lockB = postgreSQLProcessorLock({
          lockKey: `lock_${processorId}`,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: 'instance_2',
          lockTimeoutSeconds: 30,
          clock,
        });

        const acquiredA = await lockA.tryAcquire({ execute: pool.execute });

        clock.advanceBy(20_000);
        const renewedA = await lockA.renew!({ execute: pool.execute });

        clock.advanceBy(29_999);
        const blockedBeforeBoundary = await lockB.tryAcquire({
          execute: pool.execute,
        });

        clock.advanceBy(2);
        const acquiredAfterBoundary = await lockB.tryAcquire({
          execute: pool.execute,
        });

        await lockB.release({ execute: pool.execute });

        assertTrue(acquiredA);
        assertTrue(renewedA);
        assertFalse(blockedBeforeBoundary);
        assertTrue(acquiredAfterBoundary);
      });

      void it('returns false when renewing a lock taken over by another instance', async () => {
        const processorId = 'processor_renew_taken_over';
        const clock = Clock.fixed('2026-12-14T10:00:00.000Z');
        const lockA = postgreSQLProcessorLock({
          lockKey: `lock_${processorId}`,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: 'instance_1',
          lockTimeoutSeconds: 30,
          clock,
        });
        const lockB = postgreSQLProcessorLock({
          lockKey: `lock_${processorId}`,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: 'instance_2',
          lockTimeoutSeconds: 30,
          clock,
        });

        const acquiredA = await lockA.tryAcquire({ execute: pool.execute });
        clock.advanceBy(35_000);
        const acquiredB = await lockB.tryAcquire({ execute: pool.execute });

        const renewed = await lockA.renew!({ execute: pool.execute });

        await lockB.release({ execute: pool.execute });

        assertTrue(acquiredA);
        assertTrue(acquiredB);
        assertFalse(renewed);
      });

      void it('advances last_updated during steady checkpoint writes so another replica cannot take over', async () => {
        const processorId = 'processor_steady_checkpoint_refresh';
        const clock = Clock.fixed('2026-12-14T10:00:00.000Z');
        const cp1 = bigIntProcessorCheckpoint(1n);
        const cp2 = bigIntProcessorCheckpoint(2n);

        const lockA = postgreSQLProcessorLock({
          lockKey: `lock_${processorId}`,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: 'instance_1',
          lockTimeoutSeconds: 30,
          clock,
        });
        const lockB = postgreSQLProcessorLock({
          lockKey: `lock_${processorId}`,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: 'instance_2',
          lockTimeoutSeconds: 30,
          clock,
        });

        const acquiredA = await lockA.tryAcquire({ execute: pool.execute });

        clock.advanceBy(20_000);
        const store1 = await storeProcessorCheckpoint(pool.execute, {
          processorId,
          ...defaultPartitionAndVersion1,
          lastProcessedCheckpoint: null,
          newCheckpoint: cp1,
          processorInstanceId: 'instance_1',
          clock,
        });

        clock.advanceBy(25_000);
        const blockedAfterCp1 = await lockB.tryAcquire({
          execute: pool.execute,
        });

        const store2 = await storeProcessorCheckpoint(pool.execute, {
          processorId,
          ...defaultPartitionAndVersion1,
          lastProcessedCheckpoint: cp1,
          newCheckpoint: cp2,
          processorInstanceId: 'instance_1',
          clock,
        });

        clock.advanceBy(25_000);
        const blockedAfterCp2 = await lockB.tryAcquire({
          execute: pool.execute,
        });

        clock.advanceBy(6_000);
        const acquiredAfterExpiry = await lockB.tryAcquire({
          execute: pool.execute,
        });

        await lockB.release({ execute: pool.execute });

        assertTrue(acquiredA);
        assertDeepEqual(store1, { success: true, newCheckpoint: cp1 });
        assertFalse(blockedAfterCp1);
        assertDeepEqual(store2, { success: true, newCheckpoint: cp2 });
        assertFalse(blockedAfterCp2);
        assertTrue(acquiredAfterExpiry);
      });
    });

    void describe('observability', () => {
      const given = ObservabilitySpec.for({ naming });
      const A = EmmettAttributes;
      const S = EmmettSpans.processor.lock;

      const lockFor = (
        processorId: string,
        overrides?: Partial<PostgreSQLProcessorLockOptions>,
      ) =>
        postgreSQLProcessorLock({
          lockKey: `lock_${processorId}`,
          processorId,
          ...defaultPartitionAndVersion1,
          processorInstanceId: 'instance_1',
          lockAcquisitionPolicy: { type: 'skip' },
          ...overrides,
        });

      const lockAttributes = (processorId: string) => ({
        [A.processor.id]: processorId,
        [A.processor.instanceId]: 'instance_1',
        [A.processor.lock.key]: `lock_${processorId}`,
      });

      const observedLock = (
        lock: PostgreSQLProcessorLock,
        config: ObservabilityTestConfig,
      ) => {
        const observability = ObservabilityScope({
          ...config,
          attributePrefix: 'emmett',
        });
        return {
          tryAcquire: (execute: SQLExecutor = pool.execute) =>
            observability.startScope(S.acquire, (observabilityScope) =>
              lock.tryAcquire({ execute, observabilityScope }),
            ),
          renew: (execute: SQLExecutor = pool.execute) =>
            observability.startScope(S.renew, (observabilityScope) =>
              lock.renew!({ execute, observabilityScope }),
            ),
          release: (execute: SQLExecutor = pool.execute) =>
            observability.startScope(S.release, (observabilityScope) =>
              lock.release({ execute, observabilityScope }),
            ),
        };
      };

      void it('acquiring the lock records the outcome on the acquire span with the lock key', async () => {
        const processorId = 'processor_observability_acquire';

        await given((config) => {
          const lock = lockFor(processorId);
          return {
            lock: observedLock(lock, config),
            close: () => lock.release({ execute: pool.execute }),
          };
        })
          .when(async ({ lock }) => {
            await lock.tryAcquire();
            await lock.tryAcquire();
          })
          .then(({ spans }) => {
            spans
              .hasSingleSpanNamed(S.acquire.operation, {
                attributes: { [A.processor.lock.acquire.result]: 'acquired' },
              })
              .hasAttributes(lockAttributes(processorId))
              .noLogs();
            spans
              .hasSingleSpanNamed(S.acquire.operation, {
                attributes: { [A.processor.lock.acquire.result]: 'reused' },
              })
              .hasAttributes(lockAttributes(processorId))
              .noLogs();
          });
      });

      void it('a lock held by another processor is recorded as not acquired on the acquire span', async () => {
        const processorId = 'processor_observability_not_acquired';

        await given((config) => ({
          holder: lockFor(processorId),
          contender: observedLock(lockFor(processorId), config),
        }))
          .when(({ holder, contender }) =>
            pool.withTransaction(async (tx) => {
              await holder.tryAcquire({ execute: tx.execute });
              await contender.tryAcquire();
              await holder.release({ execute: tx.execute });
            }),
          )
          .then(({ spans }) =>
            spans
              .hasSingleSpanNamed(S.acquire.operation)
              .hasAttributes({
                ...lockAttributes(processorId),
                [A.processor.lock.acquire.result]: 'not_acquired',
              })
              .noLogs(),
          );
      });

      void it('releasing the lock records the outcome on the release span', async () => {
        const processorId = 'processor_observability_release';

        await given(async (config) => {
          const lock = lockFor(processorId);
          await lock.tryAcquire({ execute: pool.execute });
          return observedLock(lock, config);
        })
          .when(async (lock) => {
            await lock.release();
            await lock.release();
          })
          .then(({ spans }) => {
            spans
              .hasSingleSpanNamed(S.release.operation, {
                attributes: { [A.processor.lock.release.result]: 'released' },
              })
              .hasAttributes(lockAttributes(processorId))
              .noLogs();
            spans
              .hasSingleSpanNamed(S.release.operation, {
                attributes: { [A.processor.lock.release.result]: 'not_held' },
              })
              .hasAttributes(lockAttributes(processorId))
              .noLogs();
          });
      });

      void it('releasing a lock whose processor another instance took over records that on the release span', async () => {
        const processorId = 'processor_observability_taken_over';

        await given(async (config) => {
          const lock = lockFor(processorId);
          await lock.tryAcquire({ execute: pool.execute });
          await pool.execute.command(
            SQL`UPDATE emt_processors SET processor_instance_id = 'instance_2' WHERE processor_id = ${processorId}`,
          );
          return observedLock(lock, config);
        })
          .when((lock) => lock.release())
          .then(({ spans }) =>
            spans
              .hasSingleSpanNamed(S.release.operation)
              .hasAttributes({
                ...lockAttributes(processorId),
                [A.processor.lock.release.result]: 'taken_over',
              })
              .noLogs(),
          );
      });

      void it('a lock used without an observability scope logs nothing', async () => {
        const processorId = 'processor_observability_no_scope';
        const consoleLog = vi
          .spyOn(console, 'log')
          .mockImplementation(() => {});
        let calls: number | undefined;

        try {
          const lock = lockFor(processorId);
          await lock.tryAcquire({ execute: pool.execute });
          await lock.tryAcquire({ execute: pool.execute });
          await lock.release({ execute: pool.execute });
          await lock.release({ execute: pool.execute });
          calls = consoleLog.mock.calls.length;
        } finally {
          consoleLog.mockRestore();
        }

        assertEqual(calls, 0);
      });

      void it('renewing an unacquired lock records not_held on the renew span', async () => {
        const processorId = 'processor_observability_renew_not_held';

        await given((config) =>
          observedLock(
            lockFor(processorId, { lockTimeoutSeconds: 30 }),
            config,
          ),
        )
          .when((lock) => lock.renew())
          .then(({ spans }) =>
            spans
              .hasSingleSpanNamed(S.renew.operation)
              .hasKind('internal')
              .hasAttributes({
                ...lockAttributes(processorId),
                [A.processor.lock.renew.result]: 'not_held',
              })
              .hasNoAttributeStartingWith('messaging.')
              .noLogs(),
          );
      });

      void it('renewing an active lock records renewed on the renew span', async () => {
        const processorId = 'processor_observability_renew_active';
        const clock = Clock.fixed('2026-12-14T10:00:00.000Z');

        await given(async (config) => {
          const lock = lockFor(processorId, { lockTimeoutSeconds: 30, clock });
          await lock.tryAcquire({ execute: pool.execute });
          clock.advanceBy(20_000);
          return {
            lock: observedLock(lock, config),
            close: () => lock.release({ execute: pool.execute }),
          };
        })
          .when(({ lock }) => lock.renew())
          .then(({ spans }) =>
            spans
              .hasSingleSpanNamed(S.renew.operation)
              .hasKind('internal')
              .hasAttributes({
                ...lockAttributes(processorId),
                [A.processor.lock.renew.result]: 'renewed',
              })
              .hasNoAttributeStartingWith('messaging.')
              .noLogs(),
          );
      });

      void it('renewing a lock taken over by another instance records taken_over with zero logs', async () => {
        const processorId = 'processor_observability_renew_taken_over';
        const clock = Clock.fixed('2026-12-14T10:00:00.000Z');

        await given(async (config) => {
          const lockA = lockFor(processorId, { lockTimeoutSeconds: 30, clock });
          const lockB = lockFor(processorId, {
            processorInstanceId: 'instance_2',
            lockTimeoutSeconds: 30,
            clock,
          });
          await lockA.tryAcquire({ execute: pool.execute });
          clock.advanceBy(35_000);
          await lockB.tryAcquire({ execute: pool.execute });
          return {
            lock: observedLock(lockA, config),
            close: () => lockB.release({ execute: pool.execute }),
          };
        })
          .when(({ lock }) => lock.renew())
          .then(({ spans }) =>
            spans
              .hasSingleSpanNamed(S.renew.operation)
              .hasKind('internal')
              .hasAttributes({
                ...lockAttributes(processorId),
                [A.processor.lock.renew.result]: 'taken_over',
              })
              .hasNoAttributeStartingWith('messaging.')
              .noLogs(),
          );
      });
    });

    void it('releases PostgreSQL processor lock via v2 without calling pg_advisory_unlock while keeping v1 intact', async () => {
      const processorId = 'processor_no_advisory_unlock';
      const v2Prosrc = await pool.execute.query<{ prosrc: string }>(
        SQL`SELECT prosrc FROM pg_proc WHERE proname = 'emt_release_processor_lock_v2' AND pronamespace = current_schema()::regnamespace`,
      );
      const v1Prosrc = await pool.execute.query<{ prosrc: string }>(
        SQL`SELECT prosrc FROM pg_proc WHERE proname = 'emt_release_processor_lock' AND pronamespace = current_schema()::regnamespace`,
      );
      assertTrue(v2Prosrc.rows.length > 0);
      assertTrue(v1Prosrc.rows.length > 0);
      assertFalse(
        v2Prosrc.rows[0]!.prosrc.includes('pg_advisory_unlock'),
        'Expected emt_release_processor_lock_v2 not to call pg_advisory_unlock',
      );

      const lock = postgreSQLProcessorLock({
        processorId,
        ...defaultPartitionAndVersion1,
        processorInstanceId: 'instance_no_unlock',
      });
      const acquired = await lock.tryAcquire({ execute: pool.execute });
      assertTrue(acquired);
      await lock.release({ execute: pool.execute });

      const status = await getProcessorStatus(pool.execute, {
        processorId,
        ...defaultPartitionAndVersion1,
      });
      assertEqual(status?.status, 'stopped');
      assertEqual(status?.processor_instance_id, unknownTag);
      assertEqual(await countAdvisoryLocks(database.directConnectionString), 0);
    });

    void describe('schema-qualified lock keys', () => {
      beforeAll(async () => {
        await createEventStoreSchema({
          pool,
          schema: { databaseSchemaName: 'schema_a' },
        });
        await createEventStoreSchema({
          pool,
          schema: { databaseSchemaName: 'schema_b' },
        });
      });

      void it('keeps omitted schema unprefixed and appends explicit databaseSchemaName at the end', () => {
        const procKeyDefault = toProcessorLockKey({
          processorId: 'orders',
          partition: defaultTag,
          version: 1,
        });
        const procKeyPublic = toProcessorLockKey({
          databaseSchemaName: 'public',
          processorId: 'orders',
          partition: defaultTag,
          version: 1,
        });
        const procKeyA = toProcessorLockKey({
          databaseSchemaName: 'schema_a',
          processorId: 'orders',
          partition: defaultTag,
          version: 1,
        });
        const procKeyB = toProcessorLockKey({
          databaseSchemaName: 'schema_b',
          processorId: 'orders',
          partition: defaultTag,
          version: 1,
        });
        assertEqual(procKeyDefault, `${defaultTag}:orders:1`);
        assertEqual(procKeyPublic, `${defaultTag}:orders:1:public`);
        assertEqual(procKeyA, `${defaultTag}:orders:1:schema_a`);
        assertEqual(procKeyB, `${defaultTag}:orders:1:schema_b`);

        const projKeyDefault = toProjectionLockKey({
          projectionName: 'orders_summary',
          partition: defaultTag,
          version: 1,
        });
        const projKeyPublic = toProjectionLockKey({
          databaseSchemaName: 'public',
          projectionName: 'orders_summary',
          partition: defaultTag,
          version: 1,
        });
        const projKeyA = toProjectionLockKey({
          databaseSchemaName: 'schema_a',
          projectionName: 'orders_summary',
          partition: defaultTag,
          version: 1,
        });
        const projKeyB = toProjectionLockKey({
          databaseSchemaName: 'schema_b',
          projectionName: 'orders_summary',
          partition: defaultTag,
          version: 1,
        });
        assertEqual(projKeyDefault, `${defaultTag}:orders_summary:1`);
        assertEqual(projKeyPublic, `${defaultTag}:orders_summary:1:public`);
        assertEqual(projKeyA, `${defaultTag}:orders_summary:1:schema_a`);
        assertEqual(projKeyB, `${defaultTag}:orders_summary:1:schema_b`);

        const projection = {
          name: 'orders_summary',
          handlingType: 'async' as const,
          kind: 'async',
          version: 1,
        };
        assertEqual(
          toProcessorLockKey({
            processorId: 'orders',
            partition: defaultTag,
            version: 1,
            projection,
          }),
          projKeyDefault,
        );
        assertEqual(
          toProcessorLockKey({
            databaseSchemaName: 'schema_a',
            processorId: 'orders',
            partition: defaultTag,
            version: 1,
            projection,
          }),
          projKeyA,
        );
        assertEqual(
          toProcessorLockKey({
            databaseSchemaName: 'schema_b',
            processorId: 'orders',
            partition: defaultTag,
            version: 1,
            projection,
          }),
          projKeyB,
        );
      });

      void it('permits concurrent processor lock acquisition across custom schemas', async () => {
        const lockA = postgreSQLProcessorLock({
          databaseSchemaName: 'schema_a',
          processorId: 'orders',
          partition: defaultTag,
          version: 1,
          processorInstanceId: 'inst-a',
        });
        const lockB = postgreSQLProcessorLock({
          databaseSchemaName: 'schema_b',
          processorId: 'orders',
          partition: defaultTag,
          version: 1,
          processorInstanceId: 'inst-b',
        });

        const aHeld = asyncAwaiter();
        const bDone = asyncAwaiter();

        const [acquiredA, acquiredB] = await Promise.all([
          pool.withTransaction(async (tx) => {
            const ok = await lockA.tryAcquire({ execute: tx.execute });
            aHeld.resolve();
            await bDone.wait;
            return ok;
          }),
          (async () => {
            await aHeld.wait;
            const ok = await pool.withTransaction((tx) =>
              lockB.tryAcquire({ execute: tx.execute }),
            );
            bDone.resolve();
            return ok;
          })(),
        ]);

        assertTrue(acquiredA);
        assertTrue(acquiredB);

        await lockA.release({ execute: pool.execute });
        await lockB.release({ execute: pool.execute });
      });

      void it('permits concurrent inline projection execution and management across custom schemas', async () => {
        const projectionDef = {
          name: 'orders_summary',
          version: 1,
          canHandle: ['OrderPlaced'],
          handle: () => Promise.resolve(),
        };
        await registerProjection(pool.execute, {
          databaseSchemaName: 'schema_a',
          partition: defaultTag,
          status: 'active',
          registration: { type: 'inline', projection: projectionDef },
        });
        await registerProjection(pool.execute, {
          databaseSchemaName: 'schema_b',
          partition: defaultTag,
          status: 'active',
          registration: { type: 'inline', projection: projectionDef },
        });

        const projAHeld = asyncAwaiter();
        const projBDone = asyncAwaiter();

        const [inlineAOk, mgmtBOk] = await Promise.all([
          pool.withTransaction(async (tx) => {
            await handleProjections({
              ...transactionToPostgreSQLProjectionHandlerContext(
                { pool, driver: pgEventStoreDriver },
                tx,
              ),
              migrationOptions: { databaseSchemaName: 'schema_a' },
              projections: [
                {
                  ...projectionDef,
                  handle: async () => {
                    projAHeld.resolve();
                    await projBDone.wait;
                  },
                },
              ],
              partition: defaultTag,
              onInlineProjectionRefused: 'fail',
              events: [
                {
                  type: 'OrderPlaced',
                  kind: 'Event',
                  schemaVersion: 1,
                  data: {},
                  metadata: {
                    messageId: 'msg-1',
                    streamName: 'order-1',
                    streamPosition: 1n,
                    globalPosition: '1:1',
                    checkpoint:
                      '00000000000000000001:0000000000000000001' as never,
                  },
                },
              ],
            });
            return true;
          }),
          (async () => {
            await projAHeld.wait;
            const deactivated = await deactivateProjection(pool.execute, {
              databaseSchemaName: 'schema_b',
              name: 'orders_summary',
              partition: defaultTag,
              version: 1,
            });
            const activated = await activateProjection(pool.execute, {
              databaseSchemaName: 'schema_b',
              name: 'orders_summary',
              partition: defaultTag,
              version: 1,
            });
            projBDone.resolve();
            return deactivated.deactivated && activated.activated;
          })(),
        ]);

        assertTrue(inlineAOk);
        assertTrue(mgmtBOk);
      });
    });
  },
);

const insertProcessor = async (
  execute: SQLExecutor,
  {
    processorId,
    partition,
    version,
    processorInstanceId,
    status,
    lastProcessedCheckpoint,
  }: {
    processorId: string;
    partition?: string;
    version?: number;
    processorInstanceId?: string;
    status?: string;
    lastProcessedCheckpoint?: string;
  },
) => {
  await execute.command(
    SQL`
      INSERT INTO emt_processors (processor_id, partition, version, processor_instance_id, status, last_processed_checkpoint, last_processed_transaction_id)
       VALUES (${processorId}, ${partition ?? defaultTag}, ${version ?? 1}, ${processorInstanceId ?? unknownTag}, ${status ?? 'stopped'}, ${lastProcessedCheckpoint ?? '0'}, '0'::xid8)`,
  );
};

const insertProjection = async (
  execute: SQLExecutor,
  {
    name,
    partition,
    version,
    status,
  }: { name: string; status?: string; partition?: string; version?: number },
) => {
  await execute.command(
    SQL`
      INSERT INTO emt_projections (version, type, name, partition, kind, status, definition)
       VALUES (${version ?? 1}, 'a', ${name}, ${partition ?? defaultTag}, 'async', ${status ?? 'active'}, '{}')`,
  );
};

const getProcessorStatus = async (
  execute: SQLExecutor,
  {
    processorId,
    partition,
    version,
  }: { processorId: string; partition?: string; version?: number },
): Promise<{
  status: string;
  processor_instance_id: string;
  last_processed_checkpoint: string;
} | null> => {
  const result = await execute.query<{
    status: string;
    processor_instance_id: string;
    last_processed_checkpoint: string;
  }>(
    SQL`
      SELECT status, processor_instance_id, last_processed_checkpoint 
      FROM emt_processors 
      WHERE processor_id = ${processorId} AND partition = ${partition ?? defaultTag} AND version = ${version ?? 1}`,
  );
  return result.rows[0] ?? null;
};

const getProcessorCheckpoint = async (
  execute: SQLExecutor,
  {
    processorId,
    partition,
    version,
  }: { processorId: string; partition?: string; version?: number },
): Promise<string | null> => {
  const result = await execute.query<{ last_processed_checkpoint: string }>(
    SQL`
      SELECT last_processed_checkpoint 
      FROM emt_processors 
      WHERE processor_id = ${processorId} AND partition = ${partition ?? defaultTag} AND version = ${version ?? 1}`,
  );
  return result.rows[0]?.last_processed_checkpoint ?? null;
};

const getProjectionStatus = async (
  execute: SQLExecutor,
  {
    name,
    partition,
    version,
  }: { name: string; partition?: string; version?: number },
): Promise<{ status: string } | null> => {
  const result = await execute.query<{ status: string }>(
    SQL`
      SELECT status 
      FROM emt_projections 
      WHERE name = ${name} AND partition = ${partition ?? defaultTag} AND version = ${version ?? 1}`,
  );
  return result.rows[0] ?? null;
};

const setProcessorLastUpdated = async (
  execute: SQLExecutor,
  {
    processorId,
    partition,
    version,
    secondsAgo,
  }: {
    processorId: string;
    partition?: string;
    version?: number;
    secondsAgo: number;
  },
) => {
  await execute.command(
    SQL`
      UPDATE emt_processors
       SET last_updated = now() - interval '${SQL.plain(secondsAgo.toString())} seconds'
       WHERE processor_id = ${processorId} AND partition = ${partition ?? defaultTag} AND version = ${version ?? 1}`,
  );
};
