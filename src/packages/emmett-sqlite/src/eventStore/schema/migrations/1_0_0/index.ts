import type { SQLMigration } from '@event-driven-io/dumbo';
import {
  migration_1_0_0_processorLockTimestamps,
  migration_1_0_0_processorLockTimestampsFor,
} from './1_0_0.migration';

export {
  migration_1_0_0_processorLockTimestamps,
  migration_1_0_0_processorLockTimestampsFor,
};

export const migrations_1_0_0: SQLMigration[] = [
  migration_1_0_0_processorLockTimestamps,
];
