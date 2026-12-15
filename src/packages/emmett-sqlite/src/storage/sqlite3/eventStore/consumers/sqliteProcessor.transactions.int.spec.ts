import { assertThatMetrics, collectingMeter } from '@event-driven-io/almanac';
import { JSONSerializer } from '@event-driven-io/dumbo';
import { sqlite3Pool } from '@event-driven-io/dumbo/sqlite3';
import {
  CommandHandler,
  EmmettError,
  isExpectedVersionConflictError,
  NoRetries,
  type Event,
  assertDeepEqual,
  assertEqual,
  assertTrue,
  EmmettAttributes,
  EmmettMetrics,
  EventStoreBehaviours,
  projections,
  WorkflowHandler,
  workflowStreamName,
  type WorkflowOptions,
  asyncAwaiter,
} from '@event-driven-io/emmett';
import path from 'path';
import { fileURLToPath } from 'url';
import { v4 as uuid } from 'uuid';
import { afterEach, beforeEach, describe, it } from 'vitest';
import {
  sqlite3EventStoreDriver,
  type SQLite3EventStoreOptions,
} from '../../../../sqlite3';
import {
  GroupCheckoutWorkflow,
  type GroupCheckout,
  type GroupCheckoutInput,
  type GroupCheckoutOutput,
} from '../../../../testing/groupCheckout.domain';
import { deleteSQLiteDatabaseFiles } from '../../testing/sqliteTestDatabase';
import { createEventStoreSchema } from '../../../../eventStore/schema';
import {
  getSQLiteEventStore,
  type SQLiteEventStore,
} from '../../../../eventStore/SQLiteEventStore';
import { readProcessorCheckpoint } from '../../../../eventStore/schema/readProcessorCheckpoint';
import { sqliteProjection } from '../../../../eventStore/projections';
import { sqliteEventStoreConsumer } from '../../../../eventStore/consumers/sqliteEventStoreConsumer';

const withDeadline = { timeout: 30000 };

const workflowProcessorOptions: WorkflowOptions<
  GroupCheckoutInput,
  GroupCheckout,
  GroupCheckoutOutput
> = {
  workflow: GroupCheckoutWorkflow,
  getWorkflowId: (input) =>
    (input.data as { groupCheckoutId?: string }).groupCheckoutId ?? null,
  inputs: {
    commands: ['InitiateGroupCheckout', 'TimeoutGroupCheckout'],
    events: ['GuestCheckedOut', 'GuestCheckoutFailed'],
  },
  outputs: {
    commands: ['CheckOut'],
    events: [
      'GroupCheckoutCompleted',
      'GroupCheckoutFailed',
      'GroupCheckoutTimedOut',
    ],
  },
};

const handleWorkflowWithSeparateInbox = WorkflowHandler({
  ...workflowProcessorOptions,
  separateInputInboxFromProcessing: true,
});

void describe('SQLite processor transaction handling', () => {
  const testDatabasePath = path.dirname(fileURLToPath(import.meta.url));
  const fileName = path.resolve(testDatabasePath, `transactions_test.db`);

  const config: SQLite3EventStoreOptions = {
    driver: sqlite3EventStoreDriver,
    schema: { autoMigration: 'None' },
    fileName,
  };

  let eventStore: SQLiteEventStore;

  beforeEach(() => {
    eventStore = getSQLiteEventStore(config);
    return createEventStoreSchema({
      pool: sqlite3Pool({ fileName, serializer: JSONSerializer }),
    });
  });

  afterEach(async () => {
    await eventStore.close();
    deleteSQLiteDatabaseFiles(fileName);
  });

  void it(
    'gives every processor a message store bound to its own transaction',
    withDeadline,
    async () => {
      // Given
      const groupCheckoutId = uuid();
      const guestStayAccountIds = [uuid()];
      const now = new Date();

      const consumer = sqliteEventStoreConsumer({
        driver: sqlite3EventStoreDriver,
        fileName,
      });

      consumer.workflowProcessor<
        GroupCheckoutInput,
        GroupCheckout,
        GroupCheckoutOutput
      >({
        ...workflowProcessorOptions,
        separateInputInboxFromProcessing: true,
        stopAfter: (message) =>
          message.type === 'GroupCheckoutInitiated' &&
          message.data.groupCheckoutId === groupCheckoutId,
      });

      const reactionStream = `reaction-${groupCheckoutId}`;
      const reactorMessageStores: boolean[] = [];

      consumer.reactor({
        processorId: `reactor-${groupCheckoutId}`,
        canHandle: ['GroupCheckoutInitiated'],
        stopAfter: (message) => message.type === 'GroupCheckoutInitiated',
        eachMessage: async (_message, context) => {
          reactorMessageStores.push('messageStore' in context.session);

          await context.session.messageStore.appendToStream(reactionStream, [
            { type: 'GuestCheckedOut', data: { guestId: groupCheckoutId } },
          ]);
        },
      });

      // When
      try {
        const consumerPromise = consumer.start();

        await handleWorkflowWithSeparateInbox(eventStore, {
          type: 'InitiateGroupCheckout',
          kind: 'Command',
          data: {
            groupCheckoutId,
            clerkId: 'clerk-1',
            guestStayAccountIds,
            now,
          },
        });

        await consumerPromise;
      } finally {
        await consumer.close();
      }

      // Then
      assertEqual(1, reactorMessageStores.length);
      assertTrue(reactorMessageStores[0]!);

      const reaction = await eventStore.readStream(reactionStream);
      assertEqual(1, reaction.events.length);
      assertEqual('GuestCheckedOut', reaction.events[0]!.type);

      const { events } = await eventStore.readStream(
        workflowStreamName({
          workflowName: 'GroupCheckoutWorkflow',
          workflowId: groupCheckoutId,
        }),
      );
      assertEqual('GroupCheckoutInitiated', events[1]!.type);
    },
  );

  void it(
    'rolls back the whole batch and keeps the checkpoint before it when a handler throws',
    withDeadline,
    async () => {
      // Given
      const id = uuid();
      const processorId = `failing-${id}`;
      const succeededStream = `succeeded-${id}`;
      const failedStream = `failed-${id}`;

      const pool = sqlite3Pool({ fileName, serializer: JSONSerializer });
      const consumer = sqliteEventStoreConsumer({
        driver: sqlite3EventStoreDriver,
        fileName,
      });

      consumer.reactor<Event<'Triggered', { fail: boolean }>>({
        processorId,
        canHandle: ['Triggered'],
        eachMessage: async (message, context) => {
          const failing = message.data.fail;

          await context.session.messageStore.appendToStream(
            failing ? failedStream : succeededStream,
            [{ type: 'SideEffect', data: {} }],
          );

          if (failing) throw new EmmettError('handler failed');
        },
      });

      await eventStore.appendToStream(`trigger-${id}`, [
        { type: 'Triggered', data: { fail: false } },
        { type: 'Triggered', data: { fail: true } },
      ]);

      // When
      try {
        await consumer.start();
      } finally {
        await consumer.close();
      }

      // Then
      try {
        const checkpoint = await readProcessorCheckpoint(pool.execute, {
          processorId,
        });
        assertEqual(null, checkpoint.lastProcessedCheckpoint);
        assertEqual(
          0,
          (await eventStore.readStream(succeededStream)).events.length,
        );
        assertEqual(
          0,
          (await eventStore.readStream(failedStream)).events.length,
        );
      } finally {
        await pool.close();
      }
    },
  );
  void it(
    'rolls back the appends of the batch when storing its checkpoint failed',
    withDeadline,
    async () => {
      // Given
      const id = uuid();
      const processorId = `checkpoint-failing-${id}`;
      const sideEffectStream = `side-effect-${id}`;
      const checkpointFailures =
        EventStoreBehaviours.failsOnTheNextCheckpoints();

      const pool = sqlite3Pool({ fileName, serializer: JSONSerializer });
      const consumer = sqliteEventStoreConsumer({
        driver: sqlite3EventStoreDriver,
        fileName,
        behaviours: [checkpointFailures],
      });

      consumer.reactor<Event<'Triggered', { id: string }>>({
        processorId,
        canHandle: ['Triggered'],
        eachMessage: async (_message, context) => {
          await context.session.messageStore.appendToStream(sideEffectStream, [
            { type: 'SideEffect', data: {} },
          ]);
        },
      });

      await eventStore.appendToStream(`trigger-${id}`, [
        { type: 'Triggered', data: { id } },
      ]);

      checkpointFailures.times(
        1,
        new EmmettError('The process stopped before storing the checkpoint'),
      );

      // When
      try {
        await consumer.start();
      } finally {
        await consumer.close();
      }

      // Then
      try {
        const checkpoint = await readProcessorCheckpoint(pool.execute, {
          processorId,
        });
        assertEqual(null, checkpoint.lastProcessedCheckpoint);
        assertEqual(
          0,
          (await eventStore.readStream(sideEffectStream)).events.length,
        );
      } finally {
        await pool.close();
      }
    },
  );

  void it(
    'retries a reactor whose append in the processing transaction conflicted',
    withDeadline,
    async () => {
      // Given
      const id = uuid();
      const sideEffectStream = `side-effect-${id}`;
      let attempts = 0;
      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();

      const consumer = sqliteEventStoreConsumer({
        driver: sqlite3EventStoreDriver,
        fileName,
        behaviours: [conflicts],
      });

      consumer.reactor<Event<'Triggered', { id: string }>>({
        processorId: `conflicting-${id}`,
        canHandle: ['Triggered'],
        retry: {
          retries: 1,
          minTimeout: 100,
          shouldRetryError: isExpectedVersionConflictError,
        },
        stopAfter: (message) => message.data.id === id,
        eachMessage: async (message, context) => {
          attempts++;
          await context.session.messageStore.appendToStream(sideEffectStream, [
            { type: 'SideEffect', data: { id: message.data.id } },
          ]);
        },
      });

      await eventStore.appendToStream(`trigger-${id}`, [
        { type: 'Triggered', data: { id } },
      ]);

      conflicts.times(1);

      // When
      try {
        await consumer.start();
      } finally {
        await consumer.close();
      }

      // Then
      assertEqual(2, attempts);
      assertDeepEqual(
        (await eventStore.readStream(sideEffectStream)).events.map(
          ({ data }) => data,
        ),
        [{ id }],
      );
    },
  );

  void it(
    'retries a reactor whose command handler conflicted in the processing transaction',
    withDeadline,
    async () => {
      // Given
      const id = uuid();
      const sideEffectStream = `side-effect-${id}`;
      let attempts = 0;
      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();
      const handle = CommandHandler({
        evolve: (state: null) => state,
        initialState: () => null,
        retry: NoRetries,
      });

      const consumer = sqliteEventStoreConsumer({
        driver: sqlite3EventStoreDriver,
        fileName,
        behaviours: [conflicts],
      });

      consumer.reactor<Event<'Triggered', { id: string }>>({
        processorId: `conflicting-command-${id}`,
        canHandle: ['Triggered'],
        stopAfter: (message) => message.data.id === id,
        eachMessage: async (message, context) => {
          attempts++;
          await handle(context.session.messageStore, sideEffectStream, () => [
            { type: 'SideEffect', data: { id: message.data.id } },
          ]);
        },
      });

      await eventStore.appendToStream(`trigger-${id}`, [
        { type: 'Triggered', data: { id } },
      ]);

      conflicts.times(1);

      // When
      try {
        await consumer.start();
      } finally {
        await consumer.close();
      }

      // Then
      assertEqual(2, attempts);
      assertDeepEqual(
        (await eventStore.readStream(sideEffectStream)).events.map(
          ({ data }) => data,
        ),
        [{ id }],
      );
    },
  );

  void it(
    'handles the rolled back batch again when the consumer starts again',
    withDeadline,
    async () => {
      // Given
      const id = uuid();
      const reactionsStream = `reactions-${id}`;
      let failed = false;

      const consumer = sqliteEventStoreConsumer({
        driver: sqlite3EventStoreDriver,
        fileName,
      });

      consumer.reactor<Event<'Triggered', { id: string; fail: boolean }>>({
        processorId: `restarted-${id}`,
        canHandle: ['Triggered'],
        stopAfter: (message) => message.data.id === id && message.data.fail,
        eachMessage: async (message, context) => {
          if (message.data.id !== id) return;

          await context.session.messageStore.appendToStream(reactionsStream, [
            { type: 'Reacted', data: { fail: message.data.fail } },
          ]);

          if (message.data.fail && !failed) {
            failed = true;
            throw new EmmettError('handler failed');
          }
        },
      });

      await eventStore.appendToStream(`trigger-${id}`, [
        { type: 'Triggered', data: { id, fail: false } },
        { type: 'Triggered', data: { id, fail: true } },
      ]);

      // When
      try {
        await consumer.start();
        await consumer.start();
      } finally {
        await consumer.close();
      }

      // Then
      const { events } = await eventStore.readStream(reactionsStream);
      assertDeepEqual(
        events.map(({ data }) => data),
        [{ fail: false }, { fail: true }],
      );
    },
  );
  void it(
    'releases the database lock between the attempts of a retried batch',
    withDeadline,
    async () => {
      // Given
      const id = uuid();
      const sideEffectStream = `side-effect-${id}`;
      const concurrentStream = `concurrent-${id}`;
      let attempts = 0;
      const firstAttemptStarted = asyncAwaiter();
      let attemptsWhenConcurrentAppendFinished: number | undefined;

      const consumer = sqliteEventStoreConsumer({
        driver: sqlite3EventStoreDriver,
        fileName,
        processorDefaults: {
          retry: { retries: 2, minTimeout: 1000, factor: 1 },
        },
      });

      consumer.reactor<Event<'Triggered', { id: string }>>({
        processorId: `retried-${id}`,
        canHandle: ['Triggered'],
        stopAfter: (message) => message.data.id === id,
        eachMessage: async (message, context) => {
          if (message.data.id !== id) return;
          attempts++;
          firstAttemptStarted.resolve();

          await context.session.messageStore.appendToStream(sideEffectStream, [
            { type: 'SideEffect', data: { attempt: attempts } },
          ]);

          if (attempts === 1) throw new EmmettError('broker is down');
        },
      });

      // When
      try {
        const consuming = consumer.start();

        await eventStore.appendToStream(`trigger-${id}`, [
          { type: 'Triggered', data: { id } },
        ]);

        await firstAttemptStarted.wait;

        await eventStore.appendToStream(concurrentStream, [
          { type: 'Concurrent', data: {} },
        ]);
        attemptsWhenConcurrentAppendFinished = attempts;

        await consuming;
      } finally {
        await consumer.close();
      }

      // Then
      assertEqual(1, attemptsWhenConcurrentAppendFinished);
      assertEqual(2, attempts);
      assertDeepEqual(
        (await eventStore.readStream(sideEffectStream)).events.map(
          ({ data }) => data,
        ),
        [{ attempt: 2 }],
      );
    },
  );

  void it(
    'runs the inline projections and the commit hook of the store for appends through the handler context',
    withDeadline,
    async () => {
      // Given
      const id = uuid();
      const reactionStream = `reaction-${id}`;
      const projected: string[] = [];
      const hooked: string[] = [];

      const store = getSQLiteEventStore({
        ...config,
        projections: projections.inline([
          sqliteProjection<Event<'Reacted', { id: string }>>({
            name: `reactions-${id}`,
            canHandle: ['Reacted'],
            handle: (events) => {
              projected.push(...events.map((event) => event.data.id));
              return Promise.resolve();
            },
          }),
        ]),
        hooks: {
          onBeforeCommit: (messages) => {
            hooked.push(...messages.map((message) => message.type));
          },
        },
      });
      const consumer = store.consumer();
      consumer.reactor({
        processorId: `reacting-${id}`,
        canHandle: ['Triggered'],
        stopAfter: (message) => message.type === 'Triggered',
        eachMessage: async (_message, context) => {
          await context.session.messageStore.appendToStream(reactionStream, [
            { type: 'Reacted', data: { id } },
          ]);
        },
      });
      await eventStore.appendToStream(`trigger-${id}`, [
        { type: 'Triggered', data: {} },
      ]);

      // When
      try {
        await consumer.start();
      } finally {
        await consumer.close();
        await store.close();
      }

      // Then
      assertDeepEqual([id], projected);
      assertTrue(hooked.includes('Reacted'));
    },
  );

  void it(
    'records the observability of the store for appends through the handler context',
    withDeadline,
    async () => {
      // Given
      const id = uuid();
      const meter = collectingMeter();
      const store = getSQLiteEventStore({
        ...config,
        observability: { meter },
      });
      const consumer = store.consumer();
      consumer.reactor({
        processorId: `observed-${id}`,
        canHandle: ['Triggered'],
        stopAfter: (message) => message.type === 'Triggered',
        eachMessage: async (_message, context) => {
          await context.session.messageStore.appendToStream(`reaction-${id}`, [
            { type: 'Reacted', data: { id } },
          ]);
        },
      });
      await eventStore.appendToStream(`trigger-${id}`, [
        { type: 'Triggered', data: {} },
      ]);

      // When
      try {
        await consumer.start();
      } finally {
        await consumer.close();
        await store.close();
      }

      // Then
      assertThatMetrics(meter)
        .haveCounterNamed(EmmettMetrics.stream.append.messages.name)
        .recordedTimes(1)
        .hasAttribute(EmmettAttributes.message.type, 'Reacted');
    },
  );
});
