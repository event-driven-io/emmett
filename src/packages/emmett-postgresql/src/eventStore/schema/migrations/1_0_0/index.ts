import type { SQLMigration } from '@event-driven-io/dumbo';
import {
  migration_1_0_0_processorLockFencing,
  migration_1_0_0_processorLockFencingFor,
  migration_1_0_0_projectionTimestampsFromClock,
  migration_1_0_0_projectionTimestampsFromClockFor,
} from './1_0_0.migration';

export {
  migration_1_0_0_processorLockFencing,
  migration_1_0_0_processorLockFencingFor,
  migration_1_0_0_projectionTimestampsFromClock,
  migration_1_0_0_projectionTimestampsFromClockFor,
};

export const migrations_1_0_0: SQLMigration[] = [
  migration_1_0_0_processorLockFencing,
  migration_1_0_0_projectionTimestampsFromClock,
];
