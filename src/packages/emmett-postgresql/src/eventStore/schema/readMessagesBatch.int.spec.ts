import { dumbo, runSQLMigrations, SQL } from '@event-driven-io/dumbo';
import { pgDumboDriver, type PgPool } from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertEqual,
  assertTrue,
  asyncRetry,
  defaultTag,
  type AnyRecordedMessageMetadata,
  type Event,
  type RecordedMessage,
} from '@event-driven-io/emmett';
import { v4 as uuid } from 'uuid';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  it,
} from 'vitest';
import { createEventStoreSchema } from '.';
import {
  isolatedPostgreSQLDatabase,
  sharedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../../testing/postgreSQLTestDatabase';
import { appendToStream, appentToStreamRaw } from './appendToStream';
import { migrations_0_36_0 } from './migrations/0_36_0';
import { migrations_0_38_7 } from './migrations/0_38_7';
import { migrations_0_42_0 } from './migrations/0_42_0';
import { migrations_0_43_0_rc_2 } from './migrations/0_43_0/legacyApi';
import {
  PostgreSQLEventStoreCheckpoint,
  readMessagesBatch,
} from './readMessagesBatch';

export type TestEvent = Event<'TestEvent', { meta: string }>;

void describe('reading messages in batches', () => {
  let database: PostgreSQLTestDatabase;
  let pool: PgPool;

  beforeAll(async () => {
    database = await isolatedPostgreSQLDatabase();
    const connectionString = database.connectionString;
    pool = dumbo({
      driver: pgDumboDriver,
      connectionString,
      transactionOptions: {
        allowNestedTransactions: true,
      },
      pooled: false,
    });

    await createEventStoreSchema({ pool });
  });

  beforeEach(async () => {
    await pool.execute.command(
      SQL`TRUNCATE TABLE emt_messages, emt_streams RESTART IDENTITY`,
    );
  });

  afterAll(async () => {
    await pool?.close();
    await database?.close();
  });

  const createTestEvent = (
    streamName: string,
    meta: string,
    streamPosition: bigint,
  ): RecordedMessage => ({
    type: 'TestEvent',
    kind: 'Event',
    schemaVersion: 1,
    data: { meta },
    metadata: {
      messageId: uuid(),
      streamName,
      streamPosition: streamPosition.toString() as unknown as bigint,
    } satisfies AnyRecordedMessageMetadata,
  });

  void it('reads events in the order transactions began', async () => {
    const streamId1 = uuid();
    const streamId2 = uuid();

    const connection1 = await pool.connection({ readonly: false });
    const connection2 = await pool.connection({ readonly: false });

    try {
      const tx1 = connection1.transaction();
      await tx1.begin();
      await tx1.execute.query(SQL`SELECT pg_current_xact_id()`);

      const tx2 = connection2.transaction();
      await tx2.begin();
      await tx2.execute.query(SQL`SELECT pg_current_xact_id()`);

      // Let's shuffle append order, so 2nd transaction (tx2) writes before the 1st one (tx1), even though tx1 began first. The read batcher must return them in the order of transaction start, not write order.
      await appentToStreamRaw(tx2.execute, streamId2, 'shopping_cart', [
        createTestEvent(streamId2, 'evt2', 1n),
      ]);
      await tx2.commit();

      await appentToStreamRaw(tx1.execute, streamId1, 'shopping_cart', [
        createTestEvent(streamId1, 'evt1', 1n),
      ]);
      await tx1.commit();

      const poll = await readMessagesBatch<TestEvent>(pool.execute, {
        after: PostgreSQLEventStoreCheckpoint.default,
        batchSize: 10,
      });

      assertEqual(2, poll.messages.length);
      assertEqual('evt1', poll.messages[0]!.data.meta);
      assertEqual('evt2', poll.messages[1]!.data.meta);
    } finally {
      await connection1.close();
      await connection2.close();
    }
  });

  void it('waits for older transactions before exposing newer commits', async () => {
    // "Usain Bolt" scenario: a high-xid transaction commits before a lower-xid one.
    // The xmin filter must prevent its events from being visible until the lower-xid
    // transaction also commits, preserving ordering guarantees.
    const streamId1 = uuid();
    const streamId2 = uuid();

    const connection1 = await pool.connection({ readonly: false }); // slow, low xid
    const connection2 = await pool.connection({ readonly: false }); // fast, high xid

    try {
      const tx1 = connection1.transaction();
      await tx1.begin();
      await tx1.execute.query(SQL`SELECT pg_current_xact_id()`);

      const tx2 = connection2.transaction();
      await tx2.begin();
      await tx2.execute.query(SQL`SELECT pg_current_xact_id()`);

      // tx2 (high xid) writes and commits immediately
      await appentToStreamRaw(tx2.execute, streamId2, 'shopping_cart', [
        createTestEvent(streamId2, 'evt_fast', 1n),
      ]);
      await tx2.commit();

      // tx1 (low xid) is still open: its xid is the pg_snapshot_xmin,
      // so tx2's committed event must not be visible yet
      const firstPoll = await readMessagesBatch<TestEvent>(pool.execute, {
        after: PostgreSQLEventStoreCheckpoint.default,
        batchSize: 10,
      });

      assertEqual(
        0,
        firstPoll.messages.length,
        'tx2 event must be invisible while tx1 (lower xid) is still open',
      );

      // tx1 commits: both events become visible
      await appentToStreamRaw(tx1.execute, streamId1, 'shopping_cart', [
        createTestEvent(streamId1, 'evt_slow', 1n),
      ]);
      await tx1.commit();

      const secondPoll = await readMessagesBatch<TestEvent>(pool.execute, {
        after: PostgreSQLEventStoreCheckpoint.default,
        batchSize: 10,
      });

      assertEqual(
        2,
        secondPoll.messages.length,
        'Both events visible after tx1 commits',
      );
      assertEqual(
        'evt_slow',
        secondPoll.messages[0]!.data.meta,
        'tx1 event first (lower xid)',
      );
      assertEqual(
        'evt_fast',
        secondPoll.messages[1]!.data.meta,
        'tx2 event second (higher xid)',
      );
    } finally {
      await connection1.close();
      await connection2.close();
    }
  });

  void it('does not skip events written by a slow transaction that began before a faster one', async () => {
    // Race condition: tx1 begins first (lower xid) but writes second (higher global_position).
    // tx2 begins second (higher xid) but writes first (lower global_position).
    // tx1 commits first: its event at position 2 becomes visible and the checkpoint advances.
    // tx2 commits later: its event at position 1 is now behind the checkpoint and is missed.
    const streamId1 = uuid();
    const streamId2 = uuid();

    const connection1 = await pool.connection({ readonly: false }); // tx2: long running
    const connection2 = await pool.connection({ readonly: false }); // tx1: quick commit

    try {
      const tx1 = connection2.transaction();
      await tx1.begin();
      // Force XID assignment now so tx1 gets the lower xid, even though tx2 writes first
      await tx1.execute.query(SQL`SELECT pg_current_xact_id()`);

      const tx2 = connection1.transaction();
      await tx2.begin();
      // Force XID assignment for tx2 so xids are assigned in begin order, not write order
      await tx2.execute.query(SQL`SELECT pg_current_xact_id()`);

      // tx2 writes first → gets global_position 1, but has the higher xid
      await appentToStreamRaw(tx2.execute, streamId1, 'shopping_cart', [
        createTestEvent(streamId1, 'evt1', 1n),
      ]);

      // tx1 writes second → gets global_position 2, but has the lower xid
      const { global_positions, transaction_id } = await appentToStreamRaw(
        tx1.execute,
        streamId2,
        'shopping_cart',
        [createTestEvent(streamId2, 'evt2', 1n)],
      );

      // tx1 commits: its event at position 2 is now visible (xid < xmin), position 1 is not
      await tx1.commit();

      const firstPoll = await readMessagesBatch<TestEvent>(pool.execute, {
        after: PostgreSQLEventStoreCheckpoint.default,
        batchSize: 10,
      });

      assertEqual(
        1,
        firstPoll.messages.length,
        'Should only see the committed event (evt2)',
      );
      assertEqual('evt2', firstPoll.messages[0]!.data.meta, 'Should see evt2');
      // Safe checkpoint must not advance past the gap left by the in-flight tx2
      assertDeepEqual(
        {
          transactionId: BigInt(transaction_id!),
          globalPosition: BigInt(global_positions![0]!),
        },
        firstPoll.currentCheckpoint,
      );

      // tx2 commits: evt1 at position 1 is now visible in the DB
      await tx2.commit();

      // Poller reads from the safe checkpoint: evt1 must not be missed
      const secondPoll = await readMessagesBatch<TestEvent>(pool.execute, {
        after: firstPoll.currentCheckpoint,
        batchSize: 10,
      });

      assertEqual(1, secondPoll.messages.length, 'Should see both events');
      assertEqual(
        'evt1',
        secondPoll.messages[0]!.data.meta,
        'evt1 comes first by global_position',
      );
    } finally {
      await connection1.close();
      await connection2.close();
    }
  });

  void it('does not skip multiple events from a slow transaction that began before a faster one', async () => {
    // Same race condition as above, but the slow transaction wrote multiple events.
    // All of them must appear after it commits: not just the first one.
    const streamId1 = uuid();
    const streamId2 = uuid();

    const connection1 = await pool.connection({ readonly: false }); // tx1: quick commit, low xid
    const connection2 = await pool.connection({ readonly: false }); // tx2: slow, high xid

    try {
      const tx1 = connection1.transaction();
      await tx1.begin();
      await tx1.execute.query(SQL`SELECT pg_current_xact_id()`);

      const tx2 = connection2.transaction();
      await tx2.begin();
      await tx2.execute.query(SQL`SELECT pg_current_xact_id()`);

      // tx2 writes two events first → positions 1 and 2, but has the higher xid
      await appentToStreamRaw(tx2.execute, streamId2, 'shopping_cart', [
        createTestEvent(streamId2, 'evt1', 1n),
        createTestEvent(streamId2, 'evt2', 2n),
      ]);

      // tx1 writes one event → position 3, but has the lower xid
      const { global_positions, transaction_id } = await appentToStreamRaw(
        tx1.execute,
        streamId1,
        'shopping_cart',
        [createTestEvent(streamId1, 'evt3', 1n)],
      );

      await tx1.commit();

      const firstPoll = await readMessagesBatch<TestEvent>(pool.execute, {
        after: PostgreSQLEventStoreCheckpoint.default,
        batchSize: 10,
      });

      assertEqual(
        1,
        firstPoll.messages.length,
        'Only the committed event at position 3 is visible',
      );
      assertEqual('evt3', firstPoll.messages[0]!.data.meta);
      assertDeepEqual(
        {
          transactionId: BigInt(transaction_id!),
          globalPosition: BigInt(global_positions![0]!),
        },
        firstPoll.currentCheckpoint,
        'Checkpoint must not advance past the gap',
      );

      await tx2.commit();

      const secondPoll = await readMessagesBatch<TestEvent>(pool.execute, {
        after: firstPoll.currentCheckpoint,
        batchSize: 10,
      });

      assertEqual(
        2,
        secondPoll.messages.length,
        'All three events must be visible',
      );
      assertEqual('evt1', secondPoll.messages[0]!.data.meta);
      assertEqual('evt2', secondPoll.messages[1]!.data.meta);
    } finally {
      await connection1.close();
      await connection2.close();
    }
  });

  void it('does not skip events from multiple concurrent slow transactions that each began before the fast one', async () => {
    // Two slow transactions both write at lower positions than the fast one.
    // After the fast transaction commits and advances the checkpoint, both slow
    // transactions must still be readable when they eventually commit.
    const streamId1 = uuid();
    const streamId2 = uuid();
    const streamId3 = uuid();

    const connection1 = await pool.connection({ readonly: false }); // tx1: lowest xid, commits first
    const connection2 = await pool.connection({ readonly: false }); // tx2: mid xid
    const connection3 = await pool.connection({ readonly: false }); // tx3: highest xid

    try {
      const tx1 = connection1.transaction();
      await tx1.begin();
      await tx1.execute.query(SQL`SELECT pg_current_xact_id()`);

      const tx2 = connection2.transaction();
      await tx2.begin();
      await tx2.execute.query(SQL`SELECT pg_current_xact_id()`);

      const tx3 = connection3.transaction();
      await tx3.begin();
      await tx3.execute.query(SQL`SELECT pg_current_xact_id()`);

      // highest xid writes first → position 1
      await appentToStreamRaw(tx3.execute, streamId3, 'shopping_cart', [
        createTestEvent(streamId3, 'evt1', 1n),
      ]);

      // mid xid writes second → position 2
      await appentToStreamRaw(tx2.execute, streamId2, 'shopping_cart', [
        createTestEvent(streamId2, 'evt2', 1n),
      ]);

      // lowest xid writes last → position 3, commits first
      const { global_positions, transaction_id } = await appentToStreamRaw(
        tx1.execute,
        streamId1,
        'shopping_cart',
        [createTestEvent(streamId1, 'evt3', 1n)],
      );
      await tx1.commit();

      const firstPoll = await readMessagesBatch<TestEvent>(pool.execute, {
        after: PostgreSQLEventStoreCheckpoint.default,
        batchSize: 10,
      });

      assertEqual(1, firstPoll.messages.length, 'Only tx1 event visible');
      assertEqual('evt3', firstPoll.messages[0]!.data.meta);
      assertDeepEqual(
        {
          transactionId: BigInt(transaction_id!),
          globalPosition: BigInt(global_positions![0]!),
        },
        firstPoll.currentCheckpoint,
        'Checkpoint must not advance past either in-flight gap',
      );

      await tx2.commit();
      await tx3.commit();

      const secondPoll = await readMessagesBatch<TestEvent>(pool.execute, {
        after: firstPoll.currentCheckpoint,
        batchSize: 10,
      });

      assertEqual(
        2,
        secondPoll.messages.length,
        'All events from all three transactions must be visible',
      );
      assertEqual('evt2', secondPoll.messages[0]!.data.meta);
      assertEqual('evt1', secondPoll.messages[1]!.data.meta);
    } finally {
      await connection1.close();
      await connection2.close();
      await connection3.close();
    }
  });

  void it('reads committed events even when earlier positions were rolled back', async () => {
    // A transaction acquires a sequence slot then rolls back, leaving a gap in
    // global_position. The poller must not get confused and must return subsequent
    // committed events correctly.
    const streamId1 = uuid();
    const streamId2 = uuid();

    const connection1 = await pool.connection({ readonly: false });
    const connection2 = await pool.connection({ readonly: false });

    try {
      const tx1 = connection1.transaction();
      await tx1.begin();

      // tx1 writes to claim a global_position slot, then rolls back: the slot is lost
      await appentToStreamRaw(tx1.execute, streamId1, 'shopping_cart', [
        createTestEvent(streamId1, 'evt_lost', 1n),
      ]);
      await tx1.execute.command(SQL`ROLLBACK`);

      // tx2 writes and commits: gets the next global_position after the gap
      const tx2 = connection2.transaction();
      await tx2.begin();
      await appentToStreamRaw(tx2.execute, streamId2, 'shopping_cart', [
        createTestEvent(streamId2, 'evt_committed', 1n),
      ]);
      await tx2.commit();

      const poll = await readMessagesBatch<TestEvent>(pool.execute, {
        after: PostgreSQLEventStoreCheckpoint.default,
        batchSize: 10,
      });

      assertEqual(
        1,
        poll.messages.length,
        'Only the committed event is returned',
      );
      assertEqual('evt_committed', poll.messages[0]!.data.meta);
    } finally {
      await connection1.close();
      await connection2.close();
    }
  });

  void it('reads all messages from one transaction and does not repeat them after the checkpoint advances', async () => {
    // A single transaction appending multiple messages must expose all of them in one
    // batch. Advancing the checkpoint to the last returned position must not re-emit
    // any messages from the same transaction on the next poll.
    const streamId = uuid();

    const connection = await pool.connection({ readonly: false });

    try {
      const tx = connection.transaction();
      await tx.begin();

      await appentToStreamRaw(tx.execute, streamId, 'shopping_cart', [
        createTestEvent(streamId, 'evt1', 1n),
        createTestEvent(streamId, 'evt2', 2n),
      ]);
      await tx.commit();

      const firstPoll = await readMessagesBatch<TestEvent>(pool.execute, {
        after: PostgreSQLEventStoreCheckpoint.default,
        batchSize: 10,
      });

      assertEqual(
        2,
        firstPoll.messages.length,
        'Both messages from the transaction are returned',
      );
      assertEqual('evt1', firstPoll.messages[0]!.data.meta);
      assertEqual('evt2', firstPoll.messages[1]!.data.meta);

      const secondPoll = await readMessagesBatch<TestEvent>(pool.execute, {
        after: firstPoll.currentCheckpoint,
        batchSize: 10,
      });

      assertEqual(
        0,
        secondPoll.messages.length,
        'No messages re-emitted after checkpoint advances',
      );
    } finally {
      await connection.close();
    }
  });

  void it('blocks visibility of new commits while an older open transaction is pending', async () => {
    // A long-running transaction with a low xid holds pg_snapshot_xmin in place.
    // Any events committed by higher-xid transactions remain invisible until the
    // long-running transaction finally closes, demonstrating the operational risk of
    // holding open transactions for extended periods.
    const streamId1 = uuid();
    const streamId2 = uuid();

    const connection1 = await pool.connection({ readonly: false }); // long-running, low xid
    const connection2 = await pool.connection({ readonly: false }); // short-lived, high xid

    try {
      // Open tx1 and force xid assignment without writing any events
      const tx1 = connection1.transaction();
      await tx1.begin();
      await tx1.execute.query(SQL`SELECT pg_current_xact_id()`);

      // tx2 commits its event: but tx1's xid is still the pg_snapshot_xmin
      const tx2 = connection2.transaction();
      await tx2.begin();
      await appentToStreamRaw(tx2.execute, streamId2, 'shopping_cart', [
        createTestEvent(streamId2, 'evt_blocked', 1n),
      ]);
      await tx2.commit();

      const firstPoll = await readMessagesBatch<TestEvent>(pool.execute, {
        after: PostgreSQLEventStoreCheckpoint.default,
        batchSize: 10,
      });

      assertEqual(
        0,
        firstPoll.messages.length,
        'tx2 event is invisible while tx1 (lower xid) is still open',
      );

      // tx1 eventually commits: the visibility window advances and tx2's event appears
      await appentToStreamRaw(tx1.execute, streamId1, 'shopping_cart', [
        createTestEvent(streamId1, 'evt_unblocked', 1n),
      ]);
      await tx1.commit();

      const secondPoll = await readMessagesBatch<TestEvent>(pool.execute, {
        after: PostgreSQLEventStoreCheckpoint.default,
        batchSize: 10,
      });

      assertEqual(
        2,
        secondPoll.messages.length,
        'Both events visible once tx1 commits',
      );
    } finally {
      await connection1.close();
      await connection2.close();
    }
  });

  const checkpointOf = (row: {
    global_position: string;
    transaction_id: string;
  }) =>
    PostgreSQLEventStoreCheckpoint.toProcessorCheckpoint({
      transactionId: BigInt(row.transaction_id),
      globalPosition: BigInt(row.global_position),
    });

  void it('reads the timestamp stored in the metadata instead of the created time', async () => {
    const streamId = uuid();
    const stored = new Date('2026-12-01T08:00:00.000Z');
    await pool.execute.command(
      SQL`INSERT INTO emt_messages
        (stream_id, stream_position, message_data, message_metadata, message_schema_version, message_type, message_id, transaction_id, created)
      VALUES
        (${streamId}, 1, '{}'::jsonb, ${JSON.stringify({ timestamp: stored.toISOString() })}::jsonb, 1, 'TestEvent', ${uuid()}, pg_current_xact_id(), '2026-12-09T10:00:00Z')`,
    );

    const { messages } = await readMessagesBatch(pool.execute, {
      after: PostgreSQLEventStoreCheckpoint.default,
      batchSize: 10,
    });

    assertDeepEqual(
      messages.map((message) => message.metadata.timestamp),
      [stored],
    );
  });

  void it('reads the kind of appended commands and events', async () => {
    const streamId = uuid();
    const command = {
      kind: 'Command' as const,
      type: 'AddProductItem',
      data: { meta: 'command' },
    };
    const event = {
      kind: 'Event' as const,
      type: 'TestEvent',
      data: { meta: 'event' },
    };
    const messageIds = [uuid(), uuid()];
    let next = 0;
    const appended = await pool.withConnection((connection) =>
      appendToStream(connection, streamId, 'shopping_cart', [command, event], {
        messageIdGenerator: () => messageIds[next++]!,
      }),
    );
    assertTrue(appended.success);
    const timestamps = (
      await pool.execute.query<{ created: Date }>(
        SQL`SELECT created FROM emt_messages WHERE stream_id = ${streamId} ORDER BY stream_position`,
      )
    ).rows.map(({ created }) => new Date(created));

    const { messages: read } = await readMessagesBatch(pool.execute, {
      after: PostgreSQLEventStoreCheckpoint.default,
      batchSize: 10,
    });

    const recordedMetadata = (index: number) => {
      const globalPosition =
        PostgreSQLEventStoreCheckpoint.toProcessorCheckpoint(
          appended.checkpoints[index]!,
        );
      return {
        messageId: messageIds[index]!,
        streamName: streamId,
        streamPosition: BigInt(index + 1),
        globalPosition,
        checkpoint: globalPosition,
        timestamp: timestamps[index],
      };
    };
    assertDeepEqual<unknown[]>(read, [
      { ...command, schemaVersion: 1, metadata: recordedMetadata(0) },
      { ...event, schemaVersion: 1, metadata: recordedMetadata(1) },
    ]);
  });

  void describe('on a 0.43.0-rc.2 store', () => {
    let database_0_43_0_rc_2: PostgreSQLTestDatabase;
    let pool_0_43_0_rc_2: PgPool;

    beforeEach(async () => {
      database_0_43_0_rc_2 = await sharedPostgreSQLDatabase();
      pool_0_43_0_rc_2 = dumbo({
        driver: pgDumboDriver,
        connectionString: database_0_43_0_rc_2.connectionString,
      });
      await runSQLMigrations(pool_0_43_0_rc_2, [
        ...migrations_0_36_0,
        ...migrations_0_38_7,
        ...migrations_0_42_0,
        ...migrations_0_43_0_rc_2,
      ]);
    });

    afterEach(async () => {
      await pool_0_43_0_rc_2?.close();
      await database_0_43_0_rc_2?.close();
    });

    const insertMessage = async (
      metadata: Record<string, unknown>,
      schemaVersion: string,
    ) => {
      const streamId = uuid();
      const messageId = uuid();
      const [inserted] = (
        await pool_0_43_0_rc_2.execute.command<{
          global_position: string;
          transaction_id: string;
          created: Date;
        }>(
          SQL`INSERT INTO "emt_messages"
            (stream_id, stream_position, partition, message_data, message_metadata, message_schema_version, message_type, message_kind, message_id, transaction_id)
          VALUES
            (${streamId}, 1, ${defaultTag}, ${JSON.stringify({ meta: 'evt1' })}::jsonb, ${JSON.stringify(metadata)}::jsonb, ${schemaVersion}, 'TestEvent', 'E', ${messageId}, pg_current_xact_id())
          RETURNING global_position, transaction_id, created`,
        )
      ).rows;
      const globalPosition = checkpointOf(inserted!);

      return {
        type: 'TestEvent',
        kind: 'Event',
        data: { meta: 'evt1' },
        metadata: {
          tenantId: 'acme',
          messageId,
          streamName: streamId,
          streamPosition: 1n,
          globalPosition,
          checkpoint: globalPosition,
          timestamp: new Date(inserted!.created),
        },
      } as const;
    };

    const readMessages = () =>
      asyncRetry(
        async () =>
          (
            await readMessagesBatch<
              Event<'TestEvent', { meta: string }, { tenantId: string }, number>
            >(pool_0_43_0_rc_2.execute, {
              after: PostgreSQLEventStoreCheckpoint.default,
              batchSize: 10,
            })
          ).messages,
        {
          retries: 20,
          minTimeout: 50,
          factor: 1,
          shouldRetryResult: (messages) => messages.length < 1,
        },
      );

    void it('reads the schema version from message metadata', async () => {
      const expected = await insertMessage(
        { tenantId: 'acme', schemaVersion: '2' },
        'v1',
      );

      const messages = await readMessages();

      assertDeepEqual(messages, [{ ...expected, schemaVersion: 2 }]);
    });

    void it('reads schema version 1 when message metadata has no schema version', async () => {
      const expected = await insertMessage({ tenantId: 'acme' }, 'v1');

      const messages = await readMessages();

      assertDeepEqual(messages, [{ ...expected, schemaVersion: 1 }]);
    });

    void it('reads version 1 when the metadata version is not numeric', async () => {
      const expected = await insertMessage(
        { tenantId: 'acme', schemaVersion: 'v2' },
        'v1',
      );

      const messages = await readMessages();

      assertDeepEqual(messages, [{ ...expected, schemaVersion: 1 }]);
    });

    void it('reads the metadata schema version when the stored schema version is not numeric', async () => {
      const expected = await insertMessage(
        { tenantId: 'acme', schemaVersion: '3' },
        'v2',
      );

      const messages = await readMessages();

      assertDeepEqual(messages, [{ ...expected, schemaVersion: 3 }]);
    });
  });
});
