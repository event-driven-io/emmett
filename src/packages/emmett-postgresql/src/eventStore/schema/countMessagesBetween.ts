import { single, SQL, type SQLExecutor } from '@event-driven-io/dumbo';
import type { PostgreSQLEventStoreCheckpoint } from './readMessagesBatch';
import { defaultTag, messagesTable, tableReference } from './typing';

export const countMessagesBetween = async (
  execute: SQLExecutor,
  options: {
    after: PostgreSQLEventStoreCheckpoint | null;
    upTo: PostgreSQLEventStoreCheckpoint;
    partition?: string;
    databaseSchemaName?: string;
  },
): Promise<number> => {
  const { after, upTo } = options;

  const afterCondition: SQL =
    after !== null
      ? SQL`AND (transaction_id, global_position) > (${after.transactionId}, ${after.globalPosition})`
      : SQL.EMPTY;

  const { count } = await single(
    execute.query<{ count: string }>(
      SQL`SELECT COUNT(*) AS count
           FROM ${tableReference(options.databaseSchemaName, messagesTable.name)}
           WHERE partition = ${options.partition ?? defaultTag}
             AND is_archived = FALSE
             AND transaction_id < pg_snapshot_xmin(pg_current_snapshot())
             ${afterCondition}
             AND (transaction_id, global_position) <= (${upTo.transactionId}, ${upTo.globalPosition})`,
    ),
  );

  return Number(count);
};
