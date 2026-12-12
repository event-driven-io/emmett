import type { SQLMigration } from '@event-driven-io/dumbo';
import {
  migration_1_1_0_cleanupObsoleteCheckpointCompat,
  migration_1_1_0_numericMessageSchemaVersion,
} from './1_1_0.migration';

export const migrations_1_1_0: SQLMigration[] = [
  migration_1_1_0_cleanupObsoleteCheckpointCompat,
  // Double-check before the 1.1.0 release.
  migration_1_1_0_numericMessageSchemaVersion,
];
