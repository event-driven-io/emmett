import {
  InMemorySQLiteDatabase,
  sqlite3Connection,
  sqlite3Pool,
  type SQLite3Connection,
  type Sqlite3Pool,
} from '@event-driven-io/dumbo/sqlite3';
import type { EmmettError } from '@event-driven-io/emmett';
import {
  assertEqual,
  assertFalse,
  assertThrowsAsync,
  assertTrue,
  JSONSerializer,
  MessageProcessorType,
} from '@event-driven-io/emmett';
import { v4 as uuid } from 'uuid';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, onTestFinished } from 'vitest';
import { sqlite3EventStoreDriver } from '../../../../sqlite3';
import { createEventStoreSchema } from '../../../../eventStore/schema';
import {
  sqliteEventStoreConsumer,
  type SQLiteEventStoreConsumer,
} from '../../../../eventStore/consumers/sqliteEventStoreConsumer';
import { DefaultConsumerReadRetryOptions } from '@event-driven-io/emmett';
import type { SQLiteProcessor } from '../../../../eventStore/consumers/sqliteProcessor';

void describe('SQLite event store consumer', () => {
  const dummyProcessor: SQLiteProcessor = {
    type: MessageProcessorType.REACTOR,
    id: uuid(),
    instanceId: uuid(),
    init: () => Promise.resolve(),
    start: () => Promise.resolve('BEGINNING'),
    close: () => Promise.resolve(),
    handle: () => Promise.resolve(),
    isActive: false,
    whenProcessed: () => Promise.resolve(),
  };

  let connection: SQLite3Connection;
  let pool: Sqlite3Pool;

  beforeEach(async () => {
    connection = sqlite3Connection({
      fileName: InMemorySQLiteDatabase,
      serializer: JSONSerializer,
    });
    pool = sqlite3Pool({
      fileName: InMemorySQLiteDatabase,
      singleton: true,
      connection,
    });
    await createEventStoreSchema({
      pool,
    });
  });

  afterEach(() => connection.close());

  void it('creates not-started consumer for the specified connection string', () => {
    const consumer = sqliteEventStoreConsumer({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      processors: [dummyProcessor],
    });

    assertFalse(consumer.isRunning);
  });

  void it('retries a failed read as its resilience says, then stops with the error', async () => {
    const retried: unknown[] = [];
    const consumer = sqliteEventStoreConsumer({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      schema: { autoMigration: 'None' },
      processors: [{ ...dummyProcessor, id: uuid(), isActive: true }],
      resilience: {
        retryOptions: {
          retries: 2,
          minTimeout: 0,
          onRetry: (error) => retried.push(error),
        },
      },
    });

    try {
      await assertThrowsAsync(() => consumer.start());
    } finally {
      await consumer.close();
    }

    assertEqual(2, retried.length);
  });

  void it('stops at once on a read that cannot succeed', async () => {
    const consumer = sqliteEventStoreConsumer({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      schema: { autoMigration: 'None' },
      processors: [{ ...dummyProcessor, id: uuid(), isActive: true }],
    });

    try {
      await assertThrowsAsync(() => consumer.start());
    } finally {
      await consumer.close();
    }
  });

  // TODO: Make it a regular test once dumbo stops mapping SQLITE_NOTADB as transient: https://github.com/event-driven-io/Pongo/issues/240
  void it.fails('stops at once when the file is not a database', async () => {
    const fileName = join(tmpdir(), `${uuid()}.db`);
    await writeFile(fileName, 'This file holds text, not a SQLite database.');
    onTestFinished(() => rm(fileName, { force: true }));

    const retried: unknown[] = [];
    const consumer = sqliteEventStoreConsumer({
      driver: sqlite3EventStoreDriver,
      fileName,
      schema: { autoMigration: 'None' },
      processors: [{ ...dummyProcessor, id: uuid(), isActive: true }],
      resilience: {
        retryOptions: {
          ...DefaultConsumerReadRetryOptions,
          forever: false,
          retries: 2,
          minTimeout: 0,
          onRetry: (error) => retried.push(error),
        },
      },
    });

    try {
      await assertThrowsAsync(() => consumer.start());
    } finally {
      await consumer.close();
    }

    assertEqual(0, retried.length);
  });

  void describe('created consumer', () => {
    let consumer: SQLiteEventStoreConsumer;

    beforeEach(() => {
      consumer = sqliteEventStoreConsumer({
        driver: sqlite3EventStoreDriver,
        fileName: InMemorySQLiteDatabase,
        processors: [dummyProcessor],
        connectionOptions: { connection },
      });
    });

    afterEach(() => consumer.stop());

    void it('fails to start if there are no processors', async () => {
      const consumerToNotExistingServer = sqliteEventStoreConsumer({
        driver: sqlite3EventStoreDriver,
        fileName: InMemorySQLiteDatabase,
        processors: [],
        connectionOptions: { connection },
      });
      await assertThrowsAsync<EmmettError>(
        () => consumerToNotExistingServer.start(),
        (error) => {
          return (
            error.message ===
            'Cannot start consumer without at least a single processor'
          );
        },
      );
    });

    void it('whenStarted resolves after successful start', async () => {
      const startedConsumer = sqliteEventStoreConsumer({
        driver: sqlite3EventStoreDriver,
        fileName: InMemorySQLiteDatabase,
        processors: [dummyProcessor],
        connectionOptions: { connection },
      });
      try {
        void startedConsumer.start();
        await startedConsumer.whenStarted();
        assertTrue(startedConsumer.isRunning);
      } finally {
        await startedConsumer.stop();
      }
    });

    void it('whenStarted rejects if there are no processors', async () => {
      const consumerWithoutProcessors = sqliteEventStoreConsumer({
        driver: sqlite3EventStoreDriver,
        fileName: InMemorySQLiteDatabase,
        processors: [],
        connectionOptions: { connection },
      });
      try {
        try {
          consumerWithoutProcessors.start().catch(() => {});
        } catch {
          // start() may throw synchronously on validation failure
        }
        await assertThrowsAsync<EmmettError>(
          () => consumerWithoutProcessors.whenStarted(),
          (error) =>
            error.message ===
            'Cannot start consumer without at least a single processor',
        );
      } finally {
        await consumerWithoutProcessors.stop();
      }
    });

    void it(`stopping not started consumer doesn't fail`, async () => {
      await consumer.stop();

      assertFalse(consumer.isRunning);
    });

    void it(`stopping not started consumer is idempotent`, async () => {
      await consumer.stop();
      await consumer.stop();

      assertFalse(consumer.isRunning);
    });
  });

  void describe('started consumer', () => {
    let consumer: SQLiteEventStoreConsumer;

    beforeEach(async () => {
      consumer = sqliteEventStoreConsumer({
        driver: sqlite3EventStoreDriver,
        fileName: InMemorySQLiteDatabase,
        processors: [dummyProcessor],
        connectionOptions: { connection },
      });
      void consumer.start();
      await consumer.whenStarted();
    });
    afterEach(() => consumer.stop());

    void it('stops started consumer', async () => {
      await consumer.stop();

      assertFalse(consumer.isRunning);
    });
  });
});
