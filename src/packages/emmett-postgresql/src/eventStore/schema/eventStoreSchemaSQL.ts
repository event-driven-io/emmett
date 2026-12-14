import {
  SQL,
  SQLCreateSchema,
  type SQL as SQLStatement,
} from '@event-driven-io/dumbo';
import {
  appendToStreamSQLFor,
  appendToStreamWithNumericSchemaVersionSQLFor,
} from './appendToStream';
import {
  releaseProcessorLockSQLFor,
  releaseProcessorLockV2SQLFor,
  tryAcquireProcessorLockSQLFor,
  tryAcquireProcessorLockV2SQLFor,
} from './processors';
import {
  activateProjectionSQLFor,
  deactivateProjectionSQLFor,
  registerProjectionSQLFor,
  tryAcquireProjectionLockSQLFor,
} from './projections';
import {
  storeSubscriptionCheckpointSQLFor,
  storeSubscriptionCheckpointV2SQLFor,
} from './storeProcessorCheckpoint';
import {
  addDefaultPartitionSQLFor,
  addPartitionSQLFor,
  addTablePartitionsFor,
  messagesTableSQLFor,
  processorsTableSQLFor,
  projectionsTableSQLFor,
  sanitizeNameSQLFor,
  streamsTableSQLFor,
} from './tables';
import type { EventStoreDatabaseSchemaOptions } from './eventStoreDatabaseSchema';

export const eventStoreSchemaSQL = (
  options?: EventStoreDatabaseSchemaOptions,
): SQLStatement[] => {
  const databaseSchemaName = options?.databaseSchemaName;
  const createSchemaSQL =
    databaseSchemaName === undefined
      ? []
      : [SQL`${SQLCreateSchema.from({ databaseSchemaName })}`];

  return [
    ...createSchemaSQL,
    streamsTableSQLFor(databaseSchemaName),
    messagesTableSQLFor(databaseSchemaName),
    projectionsTableSQLFor(databaseSchemaName),
    processorsTableSQLFor(databaseSchemaName),
    sanitizeNameSQLFor(databaseSchemaName),
    addTablePartitionsFor(databaseSchemaName),
    addPartitionSQLFor(databaseSchemaName),
    appendToStreamSQLFor(databaseSchemaName),
    appendToStreamWithNumericSchemaVersionSQLFor(databaseSchemaName),
    addDefaultPartitionSQLFor(databaseSchemaName),
    storeSubscriptionCheckpointSQLFor(databaseSchemaName),
    storeSubscriptionCheckpointV2SQLFor(databaseSchemaName),
    tryAcquireProcessorLockSQLFor(databaseSchemaName),
    tryAcquireProcessorLockV2SQLFor(databaseSchemaName),
    releaseProcessorLockSQLFor(databaseSchemaName),
    releaseProcessorLockV2SQLFor(databaseSchemaName),
    tryAcquireProjectionLockSQLFor(databaseSchemaName),
    registerProjectionSQLFor(databaseSchemaName),
    activateProjectionSQLFor(databaseSchemaName),
    deactivateProjectionSQLFor(databaseSchemaName),
  ];
};

export const schemaSQL: SQLStatement[] = eventStoreSchemaSQL();
