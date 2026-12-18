import { ObservabilitySpec } from '@event-driven-io/almanac';
import { dumbo, single, SQL } from '@event-driven-io/dumbo';
import { pgDumboDriver, type PgPool } from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  asyncAwaiter,
  assertRejects,
  Clock,
  defaultTag,
  EmmettAttributes,
  EmmettSpans,
  EmmettTelemetryNaming,
  EventStoreBehaviours,
  pollingMessageSource,
  Scheduler,
  unknownTag,
  type EmmettError,
  type Event,
  type FixedClock,
  type ProcessorLock,
  type RecordedMessageMetadataWithGlobalPosition,
} from '@event-driven-io/emmett';
import { v4 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, it, onTestFinished } from 'vitest';
import { pgEventStoreDriver } from '../../pg';
import {
  countAdvisoryLocks,
  postgreSQLConnectionModes,
  sharedPostgreSQLDatabase,
  type PostgreSQLTestDatabase,
} from '../../testing/postgreSQLTestDatabase';
import {
  getPostgreSQLEventStore,
  type PostgresEventStore,
} from '../postgreSQLEventStore';
import { readProcessorCheckpoint } from '../schema/readProcessorCheckpoint';
import { postgreSQLEventStoreConsumer } from './postgreSQLEventStoreConsumer';

type OrderPlaced = Event<'OrderPlaced', { orderId: string }>;

const givenObservability = ObservabilitySpec.for({
  naming: { ...EmmettTelemetryNaming, externalNames: ['almanac.scope.main'] },
});

void describe.each(postgreSQLConnectionModes)(
  'PostgreSQL consumer processor lock fencing (%s)',
  (mode) => {
    let database: PostgreSQLTestDatabase;
    let pool: PgPool;
    let eventStore: PostgresEventStore;

    beforeAll(async () => {
      database = await sharedPostgreSQLDatabase(mode);
      pool = dumbo({
        driver: pgDumboDriver,
        connectionString: database.connectionString,
        transactionOptions: { allowNestedTransactions: true },
      });
      eventStore = getPostgreSQLEventStore({
        driver: pgEventStoreDriver,
        connectionString: database.connectionString,
        pool,
        schema: { autoMigration: 'CreateOrUpdate' },
      });
      await eventStore.schema.migrate();
      await pool.execute.command(
        SQL`CREATE TABLE IF NOT EXISTS projected_orders (order_id TEXT PRIMARY KEY)`,
      );
    });

    afterAll(async () => {
      await eventStore?.close();
      await pool?.close();
      await database?.close();
    });

    const sourceWithoutMessages = (scheduler: Scheduler) =>
      pollingMessageSource<
        OrderPlaced,
        RecordedMessageMetadataWithGlobalPosition
      >({
        scheduler,
        readBatch: () => ({
          messages: [],
          currentCheckpoint: null,
          areMessagesLeft: false,
        }),
        readLastMessageCheckpoint: () => null,
      });

    const startReplicaB = async (options: {
      processorId: string;
      lockTimeoutSeconds: number;
      clock: FixedClock;
      source?: typeof sourceWithoutMessages;
    }) => {
      const scheduler = Scheduler.fixed();
      const replicaB = postgreSQLEventStoreConsumer<OrderPlaced>({
        driver: pgEventStoreDriver,
        connectionString: database.connectionString,
        pool,
        clock: options.clock,
        scheduler,
        source: options.source?.(scheduler),
      });
      onTestFinished(() => replicaB.close());
      replicaB.reactor({
        processorId: options.processorId,
        lock: { timeoutSeconds: options.lockTimeoutSeconds },
        eachMessage: () => {},
      });
      void replicaB.start();
      await replicaB.whenStarted();
      return replicaB;
    };

    const startReplicaBWaitingForTheLock = async (processorId: string) => {
      const scheduler = Scheduler.fixed();
      const replicaB = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: database.connectionString,
        scheduler,
        source: sourceWithoutMessages(scheduler),
      });
      replicaB.reactor({
        processorId,
        scheduler,
        lock: {
          acquisitionPolicy: { type: 'retry', retries: 2, minTimeout: 1000 },
        },
        eachMessage: () => {},
      });
      const started = replicaB.start();
      onTestFinished(async () => {
        const settled = started.catch(() => {});
        await scheduler.advanceBy(2000);
        await replicaB.close();
        await settled;
      });
      await scheduler.whenPending();
      return { replicaB, scheduler, started };
    };

    void it('stops the processor of Replica A when Replica B took over its expired lock, recording taken_over on the renew span without logs', async () => {
      // Given
      const processorId = `taken-over-${uuid()}`;
      const lockTimeoutSeconds = 30;
      const clockA = Clock.fixed('2026-12-14T10:00:00.000Z');
      const clockB = Clock.fixed('2026-12-14T10:00:00.000Z');
      const schedulerA = Scheduler.fixed(clockA);

      await givenObservability((observability) => {
        const replicaA = postgreSQLEventStoreConsumer<OrderPlaced>({
          driver: pgEventStoreDriver,
          connectionString: database.connectionString,
          pool,
          scheduler: schedulerA,
          source: sourceWithoutMessages(schedulerA),
          clock: clockA,
          observability,
        });
        const processor = replicaA.reactor({
          processorId,
          scheduler: schedulerA,
          lock: { timeoutSeconds: lockTimeoutSeconds },
          eachMessage: () => {},
        });
        return { replicaA, processor };
      })
        // When
        .when(async ({ replicaA, processor }) => {
          const run = replicaA.start();
          await replicaA.whenStarted();

          clockB.advanceBy(lockTimeoutSeconds * 1000 + 1);
          await startReplicaB({
            processorId,
            lockTimeoutSeconds,
            clock: clockB,
            source: sourceWithoutMessages,
          });
          await schedulerA.advanceBy((lockTimeoutSeconds * 1000) / 3);

          await schedulerA.advanceUntil(run);
          return processor.isActive;
        })
        // Then
        .then(({ result: isActive, spans }) => {
          assertFalse(isActive);
          spans
            .hasSingleSpanNamed(EmmettSpans.processor.lock.renew.operation, {
              attributes: {
                [EmmettAttributes.processor.lock.renew.result]: 'taken_over',
              },
            })
            .hasKind('internal')
            .noLogs();
        });
    });

    void it('rolls back the batch of Replica A when Replica B took over its lock before Replica A stored its checkpoint', async () => {
      // Given
      const processorId = `fencing-${uuid()}`;
      const orderId = uuid();
      const lockTimeoutSeconds = 30;
      const clock = Clock.fixed();
      const schedulerA = Scheduler.fixed();
      const checkpointPaused =
        EventStoreBehaviours.pausesBeforeTheNextCheckpoint();

      const { lastEventGlobalPosition } =
        await eventStore.appendToStream<OrderPlaced>(`order-${orderId}`, [
          { type: 'OrderPlaced', data: { orderId } },
        ]);

      await using replicaA = postgreSQLEventStoreConsumer<OrderPlaced>({
        driver: pgEventStoreDriver,
        connectionString: database.connectionString,
        pool,
        clock,
        scheduler: schedulerA,
        behaviours: [checkpointPaused],
      });
      const processorA = replicaA.reactor({
        processorId,
        lock: { timeoutSeconds: lockTimeoutSeconds },
        eachMessage: async (event, { execute }) => {
          if (event.data.orderId !== orderId) return;
          await execute.command(
            SQL`INSERT INTO projected_orders (order_id) VALUES (${orderId})`,
          );
        },
      });

      const runA = replicaA.start();
      await schedulerA.advanceUntil(checkpointPaused.reached);

      // When
      clock.advanceBy(lockTimeoutSeconds * 1000 + 1);
      const replicaB = await startReplicaB({
        processorId,
        lockTimeoutSeconds,
        clock,
      });
      await replicaB.whenProcessed(lastEventGlobalPosition);

      checkpointPaused.resume();
      await schedulerA.advanceUntil(runA);

      // Then
      const projected = await pool.execute.query<{ order_id: string }>(
        SQL`SELECT order_id FROM projected_orders WHERE order_id = ${orderId}`,
      );
      assertFalse(processorA.isActive);
      assertDeepEqual([], projected.rows);
      assertDeepEqual(
        { lastProcessedCheckpoint: lastEventGlobalPosition },
        await readProcessorCheckpoint(pool.execute, { processorId }),
      );
    });

    void it('stores unknownTag as the processor instance when the processor uses a custom lock', async () => {
      // Given
      const processorId = `custom-lock-${uuid()}`;
      const customLock: ProcessorLock = {
        tryAcquire: () => Promise.resolve(true),
        release: () => Promise.resolve(),
      };

      const { lastEventGlobalPosition } =
        await eventStore.appendToStream<OrderPlaced>(`order-${uuid()}`, [
          { type: 'OrderPlaced', data: { orderId: 'order-1' } },
        ]);

      await using consumer = postgreSQLEventStoreConsumer<OrderPlaced>({
        driver: pgEventStoreDriver,
        connectionString: database.connectionString,
        pool,
        scheduler: Scheduler.fixed(),
      });
      consumer.reactor({
        processorId,
        processorInstanceId: 'custom-lock-instance',
        lock: { lock: customLock },
        eachMessage: () => {},
      });

      // When
      void consumer.start();
      await consumer.whenProcessed(lastEventGlobalPosition);

      // Then
      const { processor_instance_id } = await single(
        pool.execute.query<{ processor_instance_id: string }>(
          SQL`SELECT processor_instance_id FROM emt_processors WHERE processor_id = ${processorId} AND partition = ${defaultTag} AND version = 1`,
        ),
      );
      assertEqual(unknownTag, processor_instance_id);
    });

    void it('rejects Replica B while Replica A holds the processor lock, leaving no advisory locks', async () => {
      // Given
      const processorId = `competing-${uuid()}`;
      await using owner = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: database.connectionString,
        scheduler: Scheduler.fixed(),
      });
      await using competitor = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: database.connectionString,
        scheduler: Scheduler.fixed(),
      });
      owner.reactor({ processorId, eachMessage: () => {} });
      competitor.reactor({
        processorId,
        lock: { acquisitionPolicy: { type: 'fail' } },
        eachMessage: () => {},
      });

      void owner.start();
      await owner.whenStarted();

      // When
      await assertRejects(competitor.start(), (error: EmmettError) =>
        error.message.includes(processorId),
      );

      // Then
      assertEqual(0, await countAdvisoryLocks(database.directConnectionString));
    });

    void it('holds no advisory locks while Replica B waits to retry the processor lock Replica A holds', async () => {
      // Given
      const processorId = `waiting-${uuid()}`;
      const schedulerA = Scheduler.fixed();
      const replicaA = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: database.connectionString,
        scheduler: schedulerA,
        source: sourceWithoutMessages(schedulerA),
      });
      onTestFinished(() => replicaA.close());
      replicaA.reactor({ processorId, eachMessage: () => {} });
      void replicaA.start();
      await replicaA.whenStarted();

      // When
      const waiting = await startReplicaBWaitingForTheLock(processorId);

      // Then
      assertEqual(0, await countAdvisoryLocks(database.directConnectionString));

      const failed = assertRejects(waiting.started, (error: EmmettError) =>
        error.message.includes(processorId),
      );
      await waiting.scheduler.advanceBy(2000);
      await failed;
    });

    void it('lets Replica A process a message appended while Replica B waits to retry the processor lock', async () => {
      // Given
      const processorId = `waiting-${uuid()}`;
      const orderId = uuid();
      const replicaA = postgreSQLEventStoreConsumer<OrderPlaced>({
        driver: pgEventStoreDriver,
        connectionString: database.connectionString,
        pool,
        scheduler: Scheduler.fixed(),
      });
      onTestFinished(() => replicaA.close());
      replicaA.reactor({ processorId, eachMessage: () => {} });
      void replicaA.start();
      await replicaA.whenStarted();
      await startReplicaBWaitingForTheLock(processorId);

      // When
      const { lastEventGlobalPosition } =
        await eventStore.appendToStream<OrderPlaced>(`order-${orderId}`, [
          { type: 'OrderPlaced', data: { orderId } },
        ]);
      await replicaA.whenProcessed(lastEventGlobalPosition);

      // Then
      assertDeepEqual(
        { lastProcessedCheckpoint: lastEventGlobalPosition },
        await readProcessorCheckpoint(pool.execute, { processorId }),
      );
    });

    void it('lets Replica A renew the processor lock while Replica B waits to retry it', async () => {
      // Given
      const processorId = `waiting-${uuid()}`;
      const lockTimeoutSeconds = 30;
      const schedulerA = Scheduler.fixed();
      const renewals: string[] = [];
      const renewed = asyncAwaiter();
      const replicaA = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: database.connectionString,
        scheduler: schedulerA,
        source: sourceWithoutMessages(schedulerA),
      });
      onTestFinished(() => replicaA.close());
      const processorA = replicaA.reactor({
        processorId,
        scheduler: schedulerA,
        lock: { timeoutSeconds: lockTimeoutSeconds },
        hooks: {
          onLockRenewed: (owner) => {
            renewals.push(owner.processorId);
            renewed.resolve();
            return Promise.resolve();
          },
        },
        eachMessage: () => {},
      });
      void replicaA.start();
      await replicaA.whenStarted();
      await startReplicaBWaitingForTheLock(processorId);

      // When
      await schedulerA.advanceBy((lockTimeoutSeconds * 1000) / 3);
      await renewed.wait;

      // Then
      assertDeepEqual([processorId], renewals);
      assertEqual(true, processorA.isActive);
    });

    void it('lets Replica B acquire the processor lock on its next attempt after Replica A released it while Replica B waited', async () => {
      // Given
      const processorId = `waiting-${uuid()}`;
      const schedulerA = Scheduler.fixed();
      const replicaA = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: database.connectionString,
        scheduler: schedulerA,
        source: sourceWithoutMessages(schedulerA),
      });
      replicaA.reactor({ processorId, eachMessage: () => {} });
      void replicaA.start();
      await replicaA.whenStarted();
      const waiting = await startReplicaBWaitingForTheLock(processorId);

      // When
      await replicaA.close();
      await waiting.scheduler.advanceBy(2000);

      // Then
      await waiting.replicaB.whenStarted();
      assertEqual(true, waiting.replicaB.isRunning);
    });
  },
);
