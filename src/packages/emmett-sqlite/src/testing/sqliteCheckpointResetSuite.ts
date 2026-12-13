import {
  ObservabilityScope,
  ObservabilitySpec,
} from '@event-driven-io/almanac';
import { SQL } from '@event-driven-io/dumbo';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertTrue,
  asyncAwaiter,
  bigIntProcessorCheckpoint,
  defaultTag,
  EmmettAttributes,
  EmmettSpans,
  EmmettTelemetryNaming,
  pollingMessageSource,
  type Event,
  type EventStoreBehaviour,
  type ProcessorCheckpoint,
  type ReadEventMetadataWithGlobalPosition,
  type RecordedMessage,
  type StoreProcessorCheckpointResult,
} from '@event-driven-io/emmett';
import { it } from 'vitest';
import type {
  AnySQLiteEventStoreDriver,
  InferPoolFromEventStoreDriver,
} from '../eventStore/eventStoreDriver';
import type { SQLiteEventStore } from '../eventStore/SQLiteEventStore';
import { sqliteCheckpointer } from '../eventStore/consumers/sqliteCheckpointer';
import { sqliteEventStoreConsumer } from '../eventStore/consumers/sqliteEventStoreConsumer';
import {
  sqliteProcessorLock,
  type SQLiteProcessorHandlerContext,
} from '../eventStore/consumers/sqliteProcessor';

type OrderPlaced = Event<'OrderPlaced', { seq: number }>;

const naming = {
  ...EmmettTelemetryNaming,
  externalNames: ['almanac.scope.main'],
};

export type SQLiteCheckpointResetFixture<
  Driver extends AnySQLiteEventStoreDriver,
> = {
  getDriver: () => Driver;
  getPool: () => InferPoolFromEventStoreDriver<Driver>;
  getEventStore: () => SQLiteEventStore<Driver>;
  getConsumerConnectionOptions: () => Record<string, unknown>;
  supportsTransactionRollback: boolean;
};

export const registerSQLiteCheckpointResetTests = <
  Driver extends AnySQLiteEventStoreDriver,
>(
  fixture: SQLiteCheckpointResetFixture<Driver>,
) => {
  void it('resets stored checkpoint to an explicit position and to BEGINNING while preserving lock ownership', async () => {
    const pool = fixture.getPool();
    const checkpointer = sqliteCheckpointer<OrderPlaced, Driver>();
    const context = {
      execute: pool.execute,
    } as unknown as SQLiteProcessorHandlerContext<Driver>;
    const processorId = 'sqlite-reset-explicit-and-beginning';
    const instanceId = `${processorId}:inst-1`;
    const cp1 = bigIntProcessorCheckpoint(1n);
    const cp2 = bigIntProcessorCheckpoint(2n);
    const cp3 = bigIntProcessorCheckpoint(3n);

    const lock = sqliteProcessorLock({
      processorId,
      partition: defaultTag,
      version: 1,
      processorInstanceId: instanceId,
      lockTimeoutSeconds: 30,
    });
    assertTrue(await lock.tryAcquire({ execute: pool.execute }));

    const makeMessage = (
      checkpoint: ProcessorCheckpoint,
    ): RecordedMessage<OrderPlaced, ReadEventMetadataWithGlobalPosition> => ({
      type: 'OrderPlaced',
      kind: 'Event',
      schemaVersion: 1,
      data: { seq: Number(checkpoint) },
      metadata: {
        messageId: `msg-${checkpoint}`,
        streamName: 'test-stream',
        streamPosition: 1n,
        globalPosition: checkpoint,
        checkpoint,
      },
    });

    const stored = await checkpointer.store(
      {
        processorId,
        version: 1,
        message: makeMessage(cp3),
        lastCheckpoint: null,
        processorInstanceId: instanceId,
      },
      context,
    );
    assertDeepEqual(stored, { success: true, newCheckpoint: cp3 });

    const resetExplicit = await checkpointer.reset(
      { processorId, toPosition: cp1 },
      context,
    );
    assertDeepEqual(resetExplicit, { lastCheckpoint: cp1 });
    assertDeepEqual(await checkpointer.read({ processorId }, context), {
      lastCheckpoint: cp1,
    });

    const rowAfterExplicit = await pool.execute.query<{
      processor_instance_id: string;
      status: string;
    }>(
      SQL`SELECT processor_instance_id, status FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${defaultTag} AND version = 1`,
    );
    assertEqual(rowAfterExplicit.rows[0]?.processor_instance_id, instanceId);
    assertEqual(rowAfterExplicit.rows[0]?.status, 'running');

    const mismatchAfterReset = await checkpointer.store(
      {
        processorId,
        version: 1,
        message: makeMessage(cp2),
        lastCheckpoint: cp3,
        processorInstanceId: instanceId,
      },
      context,
    );
    assertDeepEqual(mismatchAfterReset, {
      success: false,
      reason: 'MISMATCH',
    });

    const resetDefault = await checkpointer.reset({ processorId }, context);
    assertDeepEqual(resetDefault, { lastCheckpoint: null });
    assertDeepEqual(await checkpointer.read({ processorId }, context), {
      lastCheckpoint: null,
    });

    await checkpointer.reset({ processorId, toPosition: cp1 }, context);

    const resetBeginning = await checkpointer.reset(
      { processorId, toPosition: 'BEGINNING' },
      context,
    );
    assertDeepEqual(resetBeginning, { lastCheckpoint: null });
    assertDeepEqual(await checkpointer.read({ processorId }, context), {
      lastCheckpoint: null,
    });

    const rowAfterBeginning = await pool.execute.query<{
      processor_instance_id: string;
      status: string;
    }>(
      SQL`SELECT processor_instance_id, status FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${defaultTag} AND version = 1`,
    );
    assertEqual(rowAfterBeginning.rows[0]?.processor_instance_id, instanceId);
    assertEqual(rowAfterBeginning.rows[0]?.status, 'running');
  });

  void it('handles reset idempotently when no checkpoint row exists yet and emits INTERNAL reset span', async () => {
    const pool = fixture.getPool();
    const checkpointer = sqliteCheckpointer<OrderPlaced, Driver>();
    const baseContext = {
      execute: pool.execute,
    } as unknown as SQLiteProcessorHandlerContext<Driver>;
    const unknownBeginning = 'sqlite-reset-unknown-beginning';
    const unknownExplicit = 'sqlite-reset-unknown-explicit';
    const cp1 = bigIntProcessorCheckpoint(1n);

    assertDeepEqual(
      await checkpointer.reset({ processorId: unknownBeginning }, baseContext),
      { lastCheckpoint: null },
    );
    assertDeepEqual(
      await checkpointer.read({ processorId: unknownBeginning }, baseContext),
      { lastCheckpoint: null },
    );

    await ObservabilitySpec.for({ naming })((config) =>
      ObservabilityScope({
        ...config,
        attributePrefix: 'emmett',
      }),
    )
      .when((observability) =>
        observability.startScope(EmmettSpans.processor.start, (scope) =>
          checkpointer.reset(
            { processorId: unknownExplicit, toPosition: cp1 },
            {
              ...baseContext,
              observabilityScope: scope,
            },
          ),
        ),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed(EmmettSpans.processor.checkpoint.reset.operation)
          .hasKind('internal')
          .hasAttributes({
            [EmmettAttributes.processor.id]: unknownExplicit,
            [EmmettAttributes.processor.checkpoint.last]: cp1,
          })
          .hasNoAttributeStartingWith('messaging.');
      });

    assertDeepEqual(
      await checkpointer.read({ processorId: unknownExplicit }, baseContext),
      { lastCheckpoint: cp1 },
    );
  });

  void it('rolls back batch transaction on transactional stores and stops without retrying or advancing checkpoint on live MISMATCH, then replays from reset position on restart', async () => {
    const pool = fixture.getPool();
    const driver = fixture.getDriver();
    const eventStore = fixture.getEventStore();
    const checkpointer = sqliteCheckpointer<OrderPlaced, Driver>();
    const context = {
      execute: pool.execute,
    } as unknown as SQLiteProcessorHandlerContext<Driver>;
    const processorId = 'sqlite-live-mismatch-reset';

    await pool.execute.command(
      SQL`CREATE TABLE IF NOT EXISTS test_reset_mismatch_projections (id INTEGER PRIMARY KEY AUTOINCREMENT, seq INTEGER NOT NULL)`,
    );
    await pool.execute.command(
      SQL`DELETE FROM test_reset_mismatch_projections`,
    );

    await eventStore.appendToStream<OrderPlaced>('orders-reset-1', [
      { type: 'OrderPlaced', data: { seq: 1 } },
      { type: 'OrderPlaced', data: { seq: 2 } },
      { type: 'OrderPlaced', data: { seq: 3 } },
    ]);

    const firstBatchRead =
      await eventStore.readStream<OrderPlaced>('orders-reset-1');
    const firstThree = firstBatchRead.events;
    assertEqual(firstThree.length, 3);
    const checkpointOfMessage1 = firstThree[0]!.metadata.checkpoint!;
    const checkpointOfMessage3 = firstThree[2]!.metadata.checkpoint!;

    const secondBatchReady = asyncAwaiter<void>();
    const releaseSecondBatch = asyncAwaiter<void>();
    let secondBatchEvents: typeof firstThree = [];
    let pollStep = 0;

    const source = pollingMessageSource<OrderPlaced>({
      pullingFrequencyInMs: 1,
      backoff: { initialInMs: 1, maxInMs: 1 },
      readBatch: async () => {
        if (pollStep === 0) {
          pollStep = 1;
          return {
            messages: firstThree,
            currentCheckpoint: checkpointOfMessage3,
            areMessagesLeft: false,
          };
        }
        if (pollStep === 1) {
          pollStep = 2;
          await secondBatchReady.wait;
          await releaseSecondBatch.wait;
          return {
            messages: secondBatchEvents,
            currentCheckpoint:
              secondBatchEvents[secondBatchEvents.length - 1]!.metadata
                .checkpoint ?? null,
            areMessagesLeft: false,
          };
        }
        return {
          messages: [],
          currentCheckpoint: null,
          areMessagesLeft: false,
        };
      },
      readLastMessageCheckpoint: () =>
        secondBatchEvents[secondBatchEvents.length - 1]?.metadata.checkpoint ??
        checkpointOfMessage3,
    });

    let secondBatchAttempts = 0;
    const storeResults: StoreProcessorCheckpointResult[] = [];
    const recordStoreResults: EventStoreBehaviour = {
      decorateCheckpoints: (checkpoints) => ({
        ...checkpoints,
        store: async (options, ctx) => {
          const result = await checkpoints.store(options, ctx);
          storeResults.push(result);
          return result;
        },
      }),
    };

    const consumer1 = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      driver,
      pool,
      ...fixture.getConsumerConnectionOptions(),
      source,
      behaviours: [recordStoreResults],
      pulling: { batchSize: 10, batchDeadlineInMs: 0 },
      schema: { autoMigration: 'None' },
    } as never);

    const processor1 = consumer1.reactor({
      processorId,
      lock: { timeoutSeconds: 30 },
      retry: { retries: 3, minTimeout: 1, maxTimeout: 5 },
      eachMessage: async (message, ctx) => {
        if (message.data.seq === 4) {
          secondBatchAttempts++;
        }
        await ctx.execute.command(
          SQL`INSERT INTO test_reset_mismatch_projections (seq) VALUES (${message.data.seq})`,
        );
      },
    });

    const consumer1Run = consumer1.start();
    await consumer1.whenStarted();
    await processor1.whenProcessed(checkpointOfMessage3, { timeout: 5_000 });

    assertDeepEqual(await checkpointer.read({ processorId }, context), {
      lastCheckpoint: checkpointOfMessage3,
    });

    await eventStore.appendToStream<OrderPlaced>('orders-reset-1', [
      { type: 'OrderPlaced', data: { seq: 4 } },
      { type: 'OrderPlaced', data: { seq: 5 } },
    ]);

    const secondRead = await eventStore.readStream<OrderPlaced>(
      'orders-reset-1',
      { from: 4n },
    );
    secondBatchEvents = secondRead.events;
    assertEqual(secondBatchEvents.length, 2);
    const checkpointOfMessage5 = secondBatchEvents[1]!.metadata.checkpoint!;

    secondBatchReady.resolve();

    await checkpointer.reset(
      { processorId, toPosition: checkpointOfMessage1 },
      context,
    );

    const processorRowAfterReset = await pool.execute.query<{
      processor_instance_id: string;
      status: string;
    }>(
      SQL`SELECT processor_instance_id, status FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${defaultTag} AND version = 1`,
    );
    assertEqual(
      processorRowAfterReset.rows[0]?.processor_instance_id,
      processor1.instanceId,
    );
    assertEqual(processorRowAfterReset.rows[0]?.status, 'running');

    releaseSecondBatch.resolve();
    await consumer1Run;
    await consumer1.close();

    assertDeepEqual(storeResults[storeResults.length - 1], {
      success: false,
      reason: 'MISMATCH',
    });
    assertEqual(secondBatchAttempts, 1);
    assertFalse(processor1.isActive);
    assertDeepEqual(await checkpointer.read({ processorId }, context), {
      lastCheckpoint: checkpointOfMessage1,
    });

    if (fixture.supportsTransactionRollback) {
      const rowsAfterRollback = await pool.execute.query<{ seq: number }>(
        SQL`SELECT seq FROM test_reset_mismatch_projections ORDER BY id ASC`,
      );
      assertDeepEqual(
        rowsAfterRollback.rows.map((r) => r.seq),
        [1, 2, 3],
      );
    }

    const replayed: number[] = [];
    const consumer2 = sqliteEventStoreConsumer<OrderPlaced, Driver>({
      driver,
      pool,
      ...fixture.getConsumerConnectionOptions(),
      pulling: { batchSize: 10, batchDeadlineInMs: 0 },
      until: { noMessagesLeft: true },
      schema: { autoMigration: 'None' },
    } as never);

    consumer2.reactor({
      processorId,
      lock: { timeoutSeconds: 30 },
      eachMessage: async (message, ctx) => {
        replayed.push(message.data.seq);
        await ctx.execute.command(
          SQL`INSERT INTO test_reset_mismatch_projections (seq) VALUES (${message.data.seq})`,
        );
      },
    });

    await consumer2.start();
    await consumer2.close();

    assertDeepEqual(replayed, [2, 3, 4, 5]);
    assertDeepEqual(await checkpointer.read({ processorId }, context), {
      lastCheckpoint: checkpointOfMessage5,
    });

    if (fixture.supportsTransactionRollback) {
      const rowsAfterReplay = await pool.execute.query<{ seq: number }>(
        SQL`SELECT seq FROM test_reset_mismatch_projections ORDER BY id ASC`,
      );
      assertDeepEqual(
        rowsAfterReplay.rows.map((r) => r.seq),
        [1, 2, 3, 2, 3, 4, 5],
      );
    }
  });
};
