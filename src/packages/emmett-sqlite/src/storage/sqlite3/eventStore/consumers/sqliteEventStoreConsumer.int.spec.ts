import { SQL, type Dumbo } from '@event-driven-io/dumbo';
import {
  InMemorySQLiteDatabase,
  sqlite3Connection,
  sqlite3Pool,
  type SQLite3Connection,
  type Sqlite3Pool,
} from '@event-driven-io/dumbo/sqlite3';
import type { EmmettError } from '@event-driven-io/emmett';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertRejects,
  assertThrowsAsync,
  assertTrue,
  JSONSerializer,
  MessageProcessorType,
} from '@event-driven-io/emmett';
import { v4 as uuid } from 'uuid';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it, onTestFinished } from 'vitest';
import { sqlite3EventStoreDriver } from '../../../../sqlite3';
import { getSQLiteEventStore } from '../../../../eventStore/SQLiteEventStore';
import { createEventStoreSchema } from '../../../../eventStore/schema';
import { sqliteEventStoreConsumer } from '../../../../eventStore/consumers/sqliteEventStoreConsumer';
import { DefaultConsumerReadRetryOptions } from '@event-driven-io/emmett';
import type { SQLiteProcessor } from '../../../../eventStore/consumers/sqliteProcessor';

void describe('SQLite event store consumer', () => {
  const dummyProcessor: SQLiteProcessor = {
    type: MessageProcessorType.REACTOR,
    id: uuid(),
    instanceId: uuid(),
    init: () => Promise.resolve(),
    start: () => Promise.resolve('BEGINNING'),
    stop: () => Promise.resolve(),
    [Symbol.asyncDispose]: () => Promise.resolve(),
    close: () => Promise.resolve(),
    handle: () => Promise.resolve(),
    isActive: false,
    lastHandledCheckpoint: null,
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

    onTestFinished(() => connection.close());
  });

  void it('creates not-started consumer for the specified connection string', async () => {
    await using consumer = sqliteEventStoreConsumer({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      processors: [dummyProcessor],
    });

    assertFalse(consumer.isRunning);
  });

  void it('runs the init, stop, and close hooks it was given', async () => {
    const calls: string[] = [];
    await using consumer = sqliteEventStoreConsumer({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      processors: [dummyProcessor],
      hooks: {
        onInit: () => {
          calls.push('init');
          return Promise.resolve();
        },
        onStop: () => {
          calls.push('stop');
          return Promise.resolve();
        },
        onClose: () => {
          calls.push('close');
          return Promise.resolve();
        },
      },
    });

    void consumer.start();
    await consumer.whenStarted();
    await consumer.stop();
    await consumer.close();

    assertDeepEqual(['init', 'stop', 'close'], calls);
  });

  void it('runs the init, stop, and close hooks given to a consumer created by the event store', async () => {
    const calls: string[] = [];
    await using store = getSQLiteEventStore({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
    });
    const consumer = store.consumer({
      processors: [dummyProcessor],
      hooks: {
        onInit: () => {
          calls.push('init');
          return Promise.resolve();
        },
        onStop: () => {
          calls.push('stop');
          return Promise.resolve();
        },
        onClose: () => {
          calls.push('close');
          return Promise.resolve();
        },
      },
    });

    void consumer.start();
    await consumer.whenStarted();
    await consumer.stop();
    await consumer.close();

    assertDeepEqual(['init', 'stop', 'close'], calls);
  });

  void it('closes the pool it created when hooks.onClose throws and rejects close with the hook error', async () => {
    // Given
    const hookError = new Error('sqlite consumer onClose failed');
    let ownedPool: Dumbo | undefined;
    const consumer = sqliteEventStoreConsumer({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      hooks: {
        onClose: () => Promise.reject(hookError),
      },
    });
    onTestFinished(() =>
      consumer.close().catch((error: unknown) => {
        if (error !== hookError) throw error;
      }),
    );
    consumer.reactor({
      processorId: `close-hook-err-${uuid()}`,
      eachMessage: () => {},
      hooks: {
        onInit: ({ session }) => {
          ownedPool = session.pool;
          return Promise.resolve();
        },
      },
    });
    await consumer.init();

    // When
    await assertRejects(consumer.close(), (error) => error === hookError);

    // Then
    assertTrue(ownedPool !== undefined);
    await assertThrowsAsync(() =>
      ownedPool!.execute.query(SQL`SELECT 1 AS one`),
    );
  });

  void it('retries a failed read as its resilience says, then stops with the error', async () => {
    const retried: unknown[] = [];
    await using consumer = sqliteEventStoreConsumer({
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

    await assertThrowsAsync(() => consumer.start());

    assertEqual(2, retried.length);
  });

  void it('stops at once on a read that cannot succeed', async () => {
    await using consumer = sqliteEventStoreConsumer({
      driver: sqlite3EventStoreDriver,
      fileName: InMemorySQLiteDatabase,
      schema: { autoMigration: 'None' },
      processors: [{ ...dummyProcessor, id: uuid(), isActive: true }],
    });

    await assertThrowsAsync(() => consumer.start());
  });

  void it('stops at once when the file is not a database', async () => {
    const fileName = join(tmpdir(), `${uuid()}.db`);
    await writeFile(fileName, 'This file holds text, not a SQLite database.');
    onTestFinished(() => rm(fileName, { force: true }));

    const retried: unknown[] = [];
    await using consumer = sqliteEventStoreConsumer({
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

    await assertThrowsAsync(() => consumer.start());

    assertEqual(0, retried.length);
  });

  void describe('created consumer', () => {
    void it('fails to start if there are no processors', async () => {
      await using consumerToNotExistingServer = sqliteEventStoreConsumer({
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
      await using startedConsumer = sqliteEventStoreConsumer({
        driver: sqlite3EventStoreDriver,
        fileName: InMemorySQLiteDatabase,
        processors: [dummyProcessor],
        connectionOptions: { connection },
      });

      void startedConsumer.start();
      await startedConsumer.whenStarted();
      assertTrue(startedConsumer.isRunning);
    });

    void it('whenStarted rejects if there are no processors', async () => {
      await using consumerWithoutProcessors = sqliteEventStoreConsumer({
        driver: sqlite3EventStoreDriver,
        fileName: InMemorySQLiteDatabase,
        processors: [],
        connectionOptions: { connection },
      });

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
    });

    void it(`stopping not started consumer doesn't fail`, async () => {
      await using consumer = sqliteEventStoreConsumer({
        driver: sqlite3EventStoreDriver,
        fileName: InMemorySQLiteDatabase,
        processors: [dummyProcessor],
        connectionOptions: { connection },
      });

      await consumer.stop();

      assertFalse(consumer.isRunning);
    });

    void it(`stopping not started consumer is idempotent`, async () => {
      await using consumer = sqliteEventStoreConsumer({
        driver: sqlite3EventStoreDriver,
        fileName: InMemorySQLiteDatabase,
        processors: [dummyProcessor],
        connectionOptions: { connection },
      });

      await consumer.stop();
      await consumer.stop();

      assertFalse(consumer.isRunning);
    });
  });

  void describe('started consumer', () => {
    void it('stops started consumer', async () => {
      await using consumer = sqliteEventStoreConsumer({
        driver: sqlite3EventStoreDriver,
        fileName: InMemorySQLiteDatabase,
        processors: [dummyProcessor],
        connectionOptions: { connection },
      });
      void consumer.start();
      await consumer.whenStarted();

      await consumer.stop();

      assertFalse(consumer.isRunning);
    });
  });
});
