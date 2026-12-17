import { assertThatMetrics, collectingMeter } from '@event-driven-io/almanac';
import { JSONSerializer } from '@event-driven-io/dumbo';
import { sqlite3Pool } from '@event-driven-io/dumbo/sqlite3';
import {
  assertDeepEqual,
  assertEqual,
  assertTrue,
  asyncAwaiter,
  Clock,
  CommandHandler,
  EmmettAttributes,
  EmmettError,
  EmmettMetrics,
  type Event,
  EventStoreBehaviours,
  isExpectedVersionConflictError,
  NoRetries,
  projections,
  WorkflowHandler,
  type WorkflowOptions,
  workflowStreamName,
  Scheduler,
} from '@event-driven-io/emmett';
import path from 'path';
import { fileURLToPath } from 'url';
import { v4 as uuid } from 'uuid';
import { beforeEach, describe, it, onTestFinished } from 'vitest';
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
    onTestFinished(async () => {
      await eventStore.close();
      deleteSQLiteDatabaseFiles(fileName);
    });
    return createEventStoreSchema({
      pool: sqlite3Pool({ fileName, serializer: JSONSerializer }),
    });
  });

  void it(
    'gives every processor a message store bound to its own transaction',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      // Given
      const groupCheckoutId = uuid();
      const guestStayAccountIds = [uuid()];
      const now = Clock.nowDate();

      await using consumer = sqliteEventStoreConsumer({
        scheduler,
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

      await scheduler.advanceUntil(consumer.start());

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
      const scheduler = Scheduler.fixed();
      // Given
      const id = uuid();
      const processorId = `failing-${id}`;
      const succeededStream = `succeeded-${id}`;
      const failedStream = `failed-${id}`;

      const pool = sqlite3Pool({ fileName, serializer: JSONSerializer });
      await using consumer = sqliteEventStoreConsumer({
        scheduler,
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

      await scheduler.advanceUntil(consumer.start());

      // Then
      onTestFinished(() => pool.close());

      const checkpoint = await readProcessorCheckpoint(pool.execute, {
        processorId,
      });
      assertEqual(null, checkpoint.lastProcessedCheckpoint);
      assertEqual(
        0,
        (await eventStore.readStream(succeededStream)).events.length,
      );
      assertEqual(0, (await eventStore.readStream(failedStream)).events.length);
    },
  );
  void it(
    'rolls back the appends of the batch when storing its checkpoint failed',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      // Given
      const id = uuid();
      const processorId = `checkpoint-failing-${id}`;
      const sideEffectStream = `side-effect-${id}`;
      const checkpointFailures =
        EventStoreBehaviours.failsOnTheNextCheckpoints();

      const pool = sqlite3Pool({ fileName, serializer: JSONSerializer });
      await using consumer = sqliteEventStoreConsumer({
        scheduler,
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

      await scheduler.advanceUntil(consumer.start());

      // Then
      onTestFinished(() => pool.close());

      const checkpoint = await readProcessorCheckpoint(pool.execute, {
        processorId,
      });
      assertEqual(null, checkpoint.lastProcessedCheckpoint);
      assertEqual(
        0,
        (await eventStore.readStream(sideEffectStream)).events.length,
      );
    },
  );

  void it(
    'retries a reactor whose append in the processing transaction conflicted',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      // Given
      const id = uuid();
      const sideEffectStream = `side-effect-${id}`;
      let attempts = 0;
      const conflicts = EventStoreBehaviours.conflictsOnTheNextAppends();

      await using consumer = sqliteEventStoreConsumer({
        scheduler,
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

      await scheduler.advanceUntil(consumer.start());

      // Then
      assertEqual(2, attempts);
      assertDeepEqual(
        [{ id }],
        (await eventStore.readStream(sideEffectStream)).events.map(
          ({ data }) => data,
        ),
      );
    },
  );

  void it(
    'retries a reactor whose command handler conflicted in the processing transaction',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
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

      await using consumer = sqliteEventStoreConsumer({
        scheduler,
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

      await scheduler.advanceUntil(consumer.start());

      // Then
      assertEqual(2, attempts);
      assertDeepEqual(
        [{ id }],
        (await eventStore.readStream(sideEffectStream)).events.map(
          ({ data }) => data,
        ),
      );
    },
  );

  void it(
    'handles the rolled back batch again when the consumer starts again',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      // Given
      const id = uuid();
      const reactionsStream = `reactions-${id}`;
      let failed = false;

      await using consumer = sqliteEventStoreConsumer({
        scheduler,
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

      await scheduler.advanceUntil(consumer.start());
      await scheduler.advanceUntil(consumer.start());

      // Then
      const { events } = await eventStore.readStream(reactionsStream);
      assertDeepEqual(
        [{ fail: false }, { fail: true }],
        events.map(({ data }) => data),
      );
    },
  );
  void it(
    'releases the database lock between the attempts of a retried batch',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      // Given
      const id = uuid();
      const sideEffectStream = `side-effect-${id}`;
      const concurrentStream = `concurrent-${id}`;
      let attempts = 0;
      const firstAttemptStarted = asyncAwaiter();

      await using consumer = sqliteEventStoreConsumer({
        scheduler,
        driver: sqlite3EventStoreDriver,
        fileName,
        processorDefaults: {
          retry: { retries: 2, minTimeout: 1000, factor: 1 },
        },
      });

      consumer.reactor<Event<'Triggered', { id: string }>>({
        processorId: `retried-${id}`,
        canHandle: ['Triggered'],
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

      void consumer.start();

      await eventStore.appendToStream(`trigger-${id}`, [
        { type: 'Triggered', data: { id } },
      ]);

      await scheduler.advanceUntil(firstAttemptStarted.wait);

      await eventStore.appendToStream(concurrentStream, [
        { type: 'Concurrent', data: {} },
      ]);
      const attemptsWhenConcurrentAppendFinished = attempts;

      await scheduler.advanceUntil(consumer.whenCaughtUp());

      // Then
      assertEqual(1, attemptsWhenConcurrentAppendFinished);
      assertEqual(2, attempts);
      assertDeepEqual(
        [{ attempt: 2 }],
        (await eventStore.readStream(sideEffectStream)).events.map(
          ({ data }) => data,
        ),
      );
    },
  );

  void it(
    'runs the inline projections and the commit hook of the store for appends through the handler context',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      // Given
      const id = uuid();
      const reactionStream = `reaction-${id}`;
      const projected: string[] = [];
      const hooked: string[] = [];

      await using store = getSQLiteEventStore({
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
      const consumer = store.consumer({ scheduler });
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

      await scheduler.advanceUntil(consumer.start());

      // Then
      assertDeepEqual([id], projected);
      assertTrue(hooked.includes('Reacted'));
    },
  );

  void it(
    'records the observability of the store for appends through the handler context',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      // Given
      const id = uuid();
      const meter = collectingMeter();
      await using store = getSQLiteEventStore({
        ...config,
        observability: { meter },
      });
      const consumer = store.consumer({ scheduler });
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

      await scheduler.advanceUntil(consumer.start());

      // Then
      assertThatMetrics(meter)
        .haveCounterNamed(EmmettMetrics.stream.append.messages.name)
        .recordedTimes(1)
        .hasAttribute(EmmettAttributes.message.type, 'Reacted');
    },
  );
});
