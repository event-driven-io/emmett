import { single, SQL, type SQLExecutor } from '@event-driven-io/dumbo';
import { defaultTag, messagesTable, tableReference } from './typing';

export const countMessagesBetween = async (
  execute: SQLExecutor,
  options: {
    after: bigint | null;
    upTo: bigint;
    partition?: string;
    databaseSchemaName?: string;
  },
): Promise<number> => {
  const afterCondition: SQL =
    options.after !== null
      ? SQL`AND global_position > ${options.after}`
      : SQL.EMPTY;

  const { count } = await single(
    execute.query<{ count: number | string }>(
      SQL`SELECT COUNT(*) AS count
           FROM ${tableReference(options.databaseSchemaName, messagesTable.name)}
           WHERE partition = ${options.partition ?? defaultTag}
             AND is_archived = FALSE
             ${afterCondition}
             AND global_position <= ${options.upTo}`,
    ),
  );

  return Number(count);
};
