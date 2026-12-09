import type { SQLMigration } from '@event-driven-io/dumbo';
import {
  migration_0_43_0_addMessageTimestampsAppend,
  migration_0_43_0_addNumericSchemaVersionAppend,
  migration_0_43_0_cleanupLegacySubscription,
  migration_0_43_0_enforceStreamExistence,
  migration_0_43_0_addMessagesPollIndex,
  migration_0_43_0_storeFirstCheckpointOverLockPlaceholder,
  migration_0_43_0_updateStoreProcessorCheckpoint,
  migration_0_43_0_upgradeCheckpointFormat,
} from './0_43_0.migration';

export const migrations_0_43_0: SQLMigration[] = [
  migration_0_43_0_cleanupLegacySubscription,
  migration_0_43_0_updateStoreProcessorCheckpoint,
  migration_0_43_0_storeFirstCheckpointOverLockPlaceholder,
  migration_0_43_0_upgradeCheckpointFormat,
  migration_0_43_0_addMessagesPollIndex,
  migration_0_43_0_enforceStreamExistence,
  migration_0_43_0_addNumericSchemaVersionAppend,
  migration_0_43_0_addMessageTimestampsAppend,
];
