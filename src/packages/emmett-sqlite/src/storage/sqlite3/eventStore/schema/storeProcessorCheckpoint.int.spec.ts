import { JSONSerializer } from '@event-driven-io/dumbo';
import {
  InMemorySQLiteDatabase,
  sqlite3Connection,
  sqlite3Pool,
  type SQLite3Connection,
  type Sqlite3Pool,
} from '@event-driven-io/dumbo/sqlite3';
import {
  assertThrowsAsync,
  bigIntProcessorCheckpoint,
} from '@event-driven-io/emmett';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { storeProcessorCheckpoint } from '../../../../eventStore/schema/storeProcessorCheckpoint';

void describe('storeProcessorCheckpoint', () => {
  let connection: SQLite3Connection;
  let pool: Sqlite3Pool;

  beforeAll(() => {
    connection = sqlite3Connection({
      fileName: InMemorySQLiteDatabase,
      serializer: JSONSerializer,
    });
    pool = sqlite3Pool({
      fileName: InMemorySQLiteDatabase,
      singleton: true,
      connection,
    });
  });

  afterAll(async () => {
    await pool.close();
  });

  void it('rethrows the database error when storing a checkpoint before the processors table exists', async () => {
    await assertThrowsAsync(() =>
      storeProcessorCheckpoint(pool.execute, {
        processorId: 'processor-failing-store',
        lastProcessedCheckpoint: null,
        newCheckpoint: bigIntProcessorCheckpoint(1n),
        version: 1,
      }),
    );
  });
});
