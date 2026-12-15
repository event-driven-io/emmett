import { ObservabilitySpec } from '@event-driven-io/almanac';
import { dumbo, single, SQL } from '@event-driven-io/dumbo';
import { pgDumboDriver, type PgPool } from '@event-driven-io/dumbo/pg';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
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

    const sourceWithoutMessages = () =>
      pollingMessageSource<
        OrderPlaced,
        RecordedMessageMetadataWithGlobalPosition
      >({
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
      source?: ReturnType<typeof sourceWithoutMessages>;
    }) => {
      const replicaB = postgreSQLEventStoreConsumer<OrderPlaced>({
        driver: pgEventStoreDriver,
        connectionString: database.connectionString,
        pool,
        clock: options.clock,
        source: options.source,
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
          source: sourceWithoutMessages(),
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
            source: sourceWithoutMessages(),
          });
          await schedulerA.advanceBy((lockTimeoutSeconds * 1000) / 3);

          await run;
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
      const checkpointPaused =
        EventStoreBehaviours.pausesBeforeTheNextCheckpoint();

      const { lastEventGlobalPosition } =
        await eventStore.appendToStream<OrderPlaced>(`order-${orderId}`, [
          { type: 'OrderPlaced', data: { orderId } },
        ]);

      const replicaA = postgreSQLEventStoreConsumer<OrderPlaced>({
        driver: pgEventStoreDriver,
        connectionString: database.connectionString,
        pool,
        clock,
        behaviours: [checkpointPaused],
      });
      onTestFinished(() => replicaA.close());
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
      await checkpointPaused.reached;

      // When
      clock.advanceBy(lockTimeoutSeconds * 1000 + 1);
      const replicaB = await startReplicaB({
        processorId,
        lockTimeoutSeconds,
        clock,
      });
      await replicaB.whenProcessed(lastEventGlobalPosition);

      checkpointPaused.resume();
      await runA;

      // Then
      const projected = await pool.execute.query<{ order_id: string }>(
        SQL`SELECT order_id FROM projected_orders WHERE order_id = ${orderId}`,
      );
      assertFalse(processorA.isActive);
      assertDeepEqual(projected.rows, []);
      assertDeepEqual(
        await readProcessorCheckpoint(pool.execute, { processorId }),
        { lastProcessedCheckpoint: lastEventGlobalPosition },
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

      const consumer = postgreSQLEventStoreConsumer<OrderPlaced>({
        driver: pgEventStoreDriver,
        connectionString: database.connectionString,
        pool,
      });
      onTestFinished(() => consumer.close());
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
      const owner = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: database.connectionString,
      });
      const competitor = postgreSQLEventStoreConsumer<OrderPlaced>({
        connectionString: database.connectionString,
      });
      onTestFinished(async () => {
        await owner.close();
        await competitor.close();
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
  },
);
