import type { Dumbo, SQLExecutor } from '@event-driven-io/dumbo';
import { asyncAwaiter } from '@event-driven-io/emmett';

export const inspectEveryPooledBackend = <Result>(
  pools: Dumbo[],
  inspect: (execute: SQLExecutor) => Promise<Result>,
): Promise<Result[]> => {
  const everyBackendInspected = asyncAwaiter<void>();
  let inspectedCount = 0;

  return Promise.all(
    pools.map((pool) =>
      pool.withTransaction(async ({ execute }) => {
        const result = await inspect(execute);
        if (++inspectedCount === pools.length) everyBackendInspected.resolve();
        await everyBackendInspected.wait;
        return result;
      }),
    ),
  );
};
