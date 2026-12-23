import { ObservabilitySpec } from '@event-driven-io/almanac';
import { describe, expectTypeOf, it, onTestFinished } from 'vitest';
import { EmmettError, TransientError } from '../errors';
import { getInMemoryEventStore } from '../eventStore';
import { EmmettTelemetryNaming } from '../observability';
import { NoRetries } from '../resiliency';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertRejects,
  assertThrows,
  assertTrue,
} from '../testing';
import type {
  BatchMessageHandlerResult,
  Command,
  Event,
  QueueBatchMessageHandlerResult,
} from '../typing';
import { asyncAwaiter, Clock, Scheduler } from '../utils';
import {
  getInMemoryMessageQueue,
  inMemoryQueueConsumer,
  type MessageQueue,
  type QueueConsumer,
  type QueueConsumerHandlerContext,
} from './index';

type OrderPlaced = Command<'OrderPlaced', { orderId: string }>;
type OrderConfirmed = Event<'OrderConfirmed', { orderId: string }>;
type SendEmail = Command<'SendEmail', { to: string }>;

const orderPlaced = (orderId: string): OrderPlaced => ({
  type: 'OrderPlaced',
  kind: 'Command',
  data: { orderId },
});

const sendEmail = (to: string): SendEmail => ({
  type: 'SendEmail',
  kind: 'Command',
  data: { to },
});

const givenObservability = ObservabilitySpec.for({
  naming: { ...EmmettTelemetryNaming, externalNames: ['almanac.scope.main'] },
});

const flushMicrotasks = async (turns = 10): Promise<void> => {
  for (let i = 0; i < turns; i++) await Promise.resolve();
};

const wrapQueue = (
  inner: MessageQueue,
  overrides: Partial<MessageQueue>,
): MessageQueue => ({
  enqueue: overrides.enqueue ?? ((...args) => inner.enqueue(...args)),
  claim: overrides.claim ?? ((...args) => inner.claim(...args)),
  ack: overrides.ack ?? ((...args) => inner.ack(...args)),
  nack: overrides.nack ?? ((...args) => inner.nack(...args)),
  renewLease: overrides.renewLease ?? ((...args) => inner.renewLease(...args)),
  peek: overrides.peek ?? ((...args) => inner.peek(...args)),
  delete: overrides.delete ?? ((...args) => inner.delete(...args)),
  move: overrides.move ?? ((...args) => inner.move(...args)),
  getStats: overrides.getStats ?? ((...args) => inner.getStats(...args)),
  close: overrides.close ?? (() => inner.close()),
});

describe('inMemoryQueueConsumer', () => {
  describe('competing consumers, drain, polling backoff, and caughtUp', () => {
    it('drains 200 messages concurrently across 4 consumers in disjoint batches with stopWhen noMessagesLeft', async () => {
      // Given
      await using queue = getInMemoryMessageQueue();
      const messages = Array.from({ length: 200 }, (_, i) =>
        orderPlaced(`order-${i}`),
      );
      await queue.enqueue('orders-outbox', messages);

      const seenMessageIds: string[] = [];
      const consumers = Array.from({ length: 4 }, (_, i) => {
        const consumer = inMemoryQueueConsumer({
          queue,
          queueName: 'orders-outbox',
          batchSize: 50,
          stopWhen: { noMessagesLeft: true },
        });
        onTestFinished(() => consumer.close());
        consumer.reactor<OrderPlaced>({
          processorId: `worker-${i}`,
          eachMessage: (msg) => {
            seenMessageIds.push(msg.metadata.messageId);
          },
        });
        return consumer;
      });

      // When
      await Promise.all(consumers.map((c) => c.start()));
      const remaining = await queue.peek('orders-outbox');

      // Then
      assertEqual(200, seenMessageIds.length);
      assertEqual(200, new Set(seenMessageIds).size);
      assertEqual(0, remaining.length);
    });

    it('backs off empty-queue polling 50 -> 100 -> 200 -> 250 ms, processes a newly enqueued message, and stops cleanly', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      const scheduler = Scheduler.fixed(clock);
      await using baseQueue = getInMemoryMessageQueue({ clock });
      const claimTimes: number[] = [];
      const queue = wrapQueue(baseQueue, {
        claim: (name, opts) => {
          claimTimes.push(clock.now());
          return baseQueue.claim(name, opts);
        },
      });
      const handled: string[] = [];
      const handledOne = asyncAwaiter<void>();

      await using consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'emails',
        clock,
        scheduler,
      });
      consumer.reactor<SendEmail>({
        processorId: 'email-sender',
        eachMessage: (msg) => {
          handled.push(msg.data.to);
          handledOne.resolve();
        },
      });

      // When
      void consumer.start();
      await consumer.whenStarted();
      const wasRunning = consumer.isRunning;

      for (let i = 0; i < 4; i++) {
        await scheduler.whenPending();
        await scheduler.advanceToNext();
      }

      await baseQueue.enqueue('emails', [sendEmail('late@b.com')]);
      await scheduler.whenPending();
      await scheduler.advanceToNext();
      await handledOne.wait;

      await consumer.stop();
      const remaining = await baseQueue.peek('emails');

      // Then
      const intervals = claimTimes
        .slice(1, 5)
        .map((t, i) => t - claimTimes[i]!);
      assertTrue(wasRunning);
      assertDeepEqual([50, 100, 200, 250], intervals);
      assertDeepEqual(['late@b.com'], handled);
      assertEqual(0, remaining.length);
      assertFalse(consumer.isRunning);
    });

    it('resolves whenCaughtUp after all queued messages are handled and settled', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      const scheduler = Scheduler.fixed(clock);
      await using queue = getInMemoryMessageQueue({ clock });
      await queue.enqueue('orders', [
        orderPlaced('1'),
        orderPlaced('2'),
        orderPlaced('3'),
      ]);
      const handled: string[] = [];

      await using consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'orders',
        batchSize: 2,
        clock,
        scheduler,
      });
      consumer.reactor<OrderPlaced>({
        processorId: 'order-handler',
        eachMessage: (msg) => {
          handled.push(msg.data.orderId);
        },
      });

      // When
      void consumer.start();
      await consumer.whenCaughtUp();
      const remaining = await queue.peek('orders');
      await consumer.stop();

      // Then
      assertDeepEqual(['1', '2', '3'], handled);
      assertEqual(0, remaining.length);
    });

    it('resolves whenCaughtUp immediately when already running and caught up, and waits again after a new batch is claimed', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      const scheduler = Scheduler.fixed(clock);
      await using queue = getInMemoryMessageQueue({ clock });
      const enteredSecond = asyncAwaiter<void>();
      const releaseSecond = asyncAwaiter<void>();

      await using consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'orders',
        clock,
        scheduler,
      });
      consumer.reactor<OrderPlaced>({
        processorId: 'p1',
        eachMessage: async (msg) => {
          if (msg.data.orderId === 'later') {
            enteredSecond.resolve();
            await releaseSecond.wait;
          }
        },
      });

      // When
      void consumer.start();
      await consumer.whenCaughtUp();

      await consumer.whenCaughtUp({ timeout: 10 });

      await queue.enqueue('orders', [orderPlaced('later')]);
      await scheduler.whenPending();
      await scheduler.advanceToNext();
      await enteredSecond.wait;

      let resolvedDuringSecondBatch = false;
      const secondWait = consumer.whenCaughtUp().then(() => {
        resolvedDuringSecondBatch = true;
      });
      await flushMicrotasks();
      const settledBeforeRelease = resolvedDuringSecondBatch;

      releaseSecond.resolve();
      await secondWait;
      await consumer.stop();

      // Then
      assertFalse(settledBeforeRelease);
      assertTrue(resolvedDuringSecondBatch);
    });

    it('rejects whenCaughtUp when the timeout elapses before the queue drains', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      const scheduler = Scheduler.fixed(clock);
      await using queue = getInMemoryMessageQueue({ clock });
      await queue.enqueue('orders', [orderPlaced('slow')]);
      const entered = asyncAwaiter<void>();
      const release = asyncAwaiter<void>();

      await using consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'orders',
        clock,
        scheduler,
      });
      consumer.reactor<OrderPlaced>({
        processorId: 'p1',
        eachMessage: async () => {
          entered.resolve();
          await release.wait;
        },
      });

      // When
      void consumer.start();
      await entered.wait;
      const rejection = assertRejects(
        consumer.whenCaughtUp({ timeout: 500 }),
        (err) => err instanceof EmmettError && err.message.includes('500ms'),
      );
      await scheduler.advanceBy(500);

      // Then
      await rejection;
      release.resolve();
      await consumer.stop();
    });

    it('rejects a pending whenCaughtUp when the consumer stops before catching up', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      const scheduler = Scheduler.fixed(clock);
      await using queue = getInMemoryMessageQueue({ clock });
      await queue.enqueue('orders', [orderPlaced('slow')]);
      const entered = asyncAwaiter<void>();
      const release = asyncAwaiter<void>();

      await using consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'orders',
        clock,
        scheduler,
      });
      consumer.reactor<OrderPlaced>({
        processorId: 'p1',
        eachMessage: async () => {
          entered.resolve();
          await release.wait;
        },
      });

      // When
      void consumer.start();
      await entered.wait;
      const rejection = assertRejects(
        consumer.whenCaughtUp(),
        (err) => err instanceof EmmettError && err.message.includes('stopped'),
      );
      const stopping = consumer.stop();
      release.resolve();
      await stopping;

      // Then
      await rejection;
    });

    it('rejects whenCaughtUp immediately when the consumer is already closed', async () => {
      // Given
      await using queue = getInMemoryMessageQueue();
      const consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'orders',
      });
      consumer.reactor({ processorId: 'p1', eachMessage: () => {} });
      await consumer.close();

      // When / Then
      await assertRejects(
        consumer.whenCaughtUp(),
        (err) => err instanceof EmmettError && err.message.includes('closed'),
      );
    });

    it('keeps the caller queue usable after consumer.close()', async () => {
      // Given
      await using queue = getInMemoryMessageQueue();
      await using consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'orders',
        stopWhen: { noMessagesLeft: true },
      });
      consumer.reactor({
        processorId: 'p1',
        eachMessage: () => {},
      });
      await consumer.start();

      // When
      await consumer.close();
      const { positions } = await queue.enqueue('orders', [
        orderPlaced('after-consumer-close'),
      ]);

      // Then
      assertEqual(1, positions.length);
    });
  });

  describe('signal abort and graceful shutdown', () => {
    it('finishes and settles the in-flight batch of 50 on signal abort while leaving the remaining 50 untouched', async () => {
      // Given
      await using queue = getInMemoryMessageQueue();
      await queue.enqueue(
        'orders',
        Array.from({ length: 100 }, (_, i) => orderPlaced(`order-${i}`)),
      );
      const controller = new AbortController();
      const batchEntered = asyncAwaiter<void>();
      const releaseBatch = asyncAwaiter<void>();
      const handled: string[] = [];
      let signalSeenBeforeAbort: boolean | undefined;
      let signalSeenAfterAbort: boolean | undefined;

      await using consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'orders',
        batchSize: 50,
        stopWhen: { noMessagesLeft: true },
        signal: controller.signal,
      });
      consumer.reactor<OrderPlaced>({
        processorId: 'batch-worker',
        eachBatch: async (messages, context) => {
          signalSeenBeforeAbort = context.signal?.aborted;
          batchEntered.resolve();
          await releaseBatch.wait;
          signalSeenAfterAbort = context.signal?.aborted;
          for (const msg of messages) handled.push(msg.data.orderId);
        },
      });

      // When
      const run = consumer.start();
      await batchEntered.wait;
      controller.abort();
      await flushMicrotasks();
      releaseBatch.resolve();
      await run;
      const remaining = await queue.peek('orders', { limit: 100 });

      // Then
      assertEqual(false, signalSeenBeforeAbort);
      assertEqual(true, signalSeenAfterAbort);
      assertEqual(50, handled.length);
      assertEqual(50, remaining.length);
    });

    it('resolves start without claiming, rejects whenStarted, and runs hooks.onStop during stopping when signal is already aborted', async () => {
      // Given
      await using baseQueue = getInMemoryMessageQueue();
      await baseQueue.enqueue('orders', [orderPlaced('1')]);
      let claimCalls = 0;
      const queue = wrapQueue(baseQueue, {
        claim: (name, opts) => {
          claimCalls++;
          return baseQueue.claim(name, opts);
        },
      });

      const controller = new AbortController();
      controller.abort();

      let onStopCalls = 0;
      let statusDuringOnStop: string | undefined;
      let runningDuringOnStop: boolean | undefined;

      await using consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'orders',
        signal: controller.signal,
        hooks: {
          onStop: () => {
            onStopCalls++;
            statusDuringOnStop = consumer.status;
            runningDuringOnStop = consumer.isRunning;
            return Promise.resolve();
          },
        },
      });
      consumer.reactor({
        processorId: 'p1',
        eachMessage: () => {},
      });

      // When
      const run = consumer.start();
      const started = consumer.whenStarted();
      await assertRejects(started, (err) => err instanceof EmmettError);
      await run;
      const remaining = await baseQueue.peek('orders');

      // Then
      assertEqual(0, claimCalls);
      assertEqual(1, onStopCalls);
      assertEqual('stopping', statusDuringOnStop);
      assertEqual(true, runningDuringOnStop);
      assertEqual('stopped', consumer.status);
      assertEqual(false, consumer.isRunning);
      assertEqual(1, remaining.length);
    });
  });

  describe('workflowProcessor, projector, reactor session.queue, and missing messageStore', () => {
    it('runs workflowProcessor appending to messageStore alongside reactor enqueueing via context.session.queue', async () => {
      // Given
      await using eventStore = getInMemoryEventStore();
      await using queue = getInMemoryMessageQueue({
        database: eventStore.database,
      });
      await queue.enqueue('orders-intake', [orderPlaced('ord-42')]);

      await using consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'orders-intake',
        messageStore: eventStore,
        stopWhen: { noMessagesLeft: true },
      });

      consumer.workflowProcessor<
        OrderPlaced,
        { confirmed: boolean },
        OrderConfirmed
      >({
        processorId: 'order-workflow',
        workflow: {
          name: 'OrderIntake',
          initialState: () => ({ confirmed: false }),
          decide: (input): OrderConfirmed => ({
            type: 'OrderConfirmed',
            data: { orderId: input.data.orderId },
          }),
          evolve: (state, event) =>
            event.type === 'OrderConfirmed' ? { confirmed: true } : state,
        },
        getWorkflowId: (input) => input.data.orderId,
        inputs: { commands: ['OrderPlaced'], events: [] },
        outputs: { commands: [], events: ['OrderConfirmed'] },
      });

      consumer.reactor<OrderPlaced>({
        processorId: 'email-notifier',
        eachMessage: async (msg, context) => {
          await context.session.queue.enqueue('emails', [
            sendEmail(`${msg.data.orderId}@example.com`),
          ]);
        },
      });

      // When
      await consumer.start();
      const workflowStream = await eventStore.readStream(
        'emt:workflow:OrderIntake:ord-42',
      );
      const emails = await queue.peek('emails');
      const remainingIntake = await queue.peek('orders-intake');

      // Then
      assertTrue(
        workflowStream.events.some(
          (e) =>
            e.type === 'OrderConfirmed' &&
            (e.data as { orderId: string }).orderId === 'ord-42',
        ),
      );
      assertEqual(1, emails.length);
      assertEqual('ord-42@example.com', emails[0]!.data.to);
      assertEqual(0, remainingIntake.length);
    });

    it('runs workflowProcessor outputHandler on a queue consumer', async () => {
      // Given
      await using eventStore = getInMemoryEventStore();
      await using queue = getInMemoryMessageQueue({
        database: eventStore.database,
      });
      await queue.enqueue('orders-intake', [
        orderPlaced('ord-77'),
        { type: 'OrderConfirmed', kind: 'Event', data: { orderId: 'ord-77' } },
      ]);
      const forwardedOutputs: string[] = [];

      await using consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'orders-intake',
        messageStore: eventStore,
        stopWhen: { noMessagesLeft: true },
      });

      consumer.workflowProcessor<
        OrderPlaced,
        { confirmed: boolean },
        OrderConfirmed
      >({
        processorId: 'order-workflow-output',
        workflow: {
          name: 'OrderIntakeOutput',
          initialState: () => ({ confirmed: false }),
          decide: (input): OrderConfirmed => ({
            type: 'OrderConfirmed',
            data: { orderId: input.data.orderId },
          }),
          evolve: (state, event) =>
            event.type === 'OrderConfirmed' ? { confirmed: true } : state,
        },
        getWorkflowId: (input) => input.data.orderId,
        inputs: { commands: ['OrderPlaced'], events: [] },
        outputs: { commands: [], events: ['OrderConfirmed'] },
        outputHandler: {
          canHandle: ['OrderConfirmed'],
          eachMessage: (msg) => {
            forwardedOutputs.push(msg.data.orderId);
          },
        },
      });

      // When
      await consumer.start();

      // Then
      assertDeepEqual(['ord-77'], forwardedOutputs);
    });

    it('runs projector truncateOnStart and hooks.onStart on a queue consumer', async () => {
      // Given
      await using queue = getInMemoryMessageQueue();
      await queue.enqueue('order-events', [
        { type: 'OrderConfirmed', kind: 'Event', data: { orderId: 'o1' } },
      ]);
      const calls: string[] = [];

      await using consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'order-events',
        stopWhen: { noMessagesLeft: true },
      });
      consumer.projector<OrderConfirmed>({
        truncateOnStart: true,
        hooks: {
          onStart: () => {
            calls.push('onStart');
            return Promise.resolve();
          },
        },
        projection: {
          name: 'order-summary',
          canHandle: ['OrderConfirmed'],
          truncate: () => {
            calls.push('truncate');
            return Promise.resolve();
          },
          handle: (events) => {
            calls.push(`handle:${events[0]!.data.orderId}`);
          },
        },
      });

      // When
      await consumer.start();

      // Then
      assertDeepEqual(['truncate', 'onStart', 'handle:o1'], calls);
    });

    it('throws EmmettError immediately when registering workflowProcessor without messageStore', async () => {
      // Given
      await using queue = getInMemoryMessageQueue();
      await using consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'orders-intake',
      });

      // When / Then
      assertThrows(
        () =>
          consumer.workflowProcessor<
            OrderPlaced,
            Record<string, never>,
            OrderConfirmed
          >({
            workflow: {
              name: 'OrderIntake',
              initialState: () => ({}),
              decide: () => [],
              evolve: (s) => s,
            },
            getWorkflowId: (input) => input.data.orderId,
            inputs: { commands: ['OrderPlaced'], events: [] },
            outputs: { commands: [], events: ['OrderConfirmed'] },
          }),
        (err) =>
          err instanceof EmmettError && err.message.includes('messageStore'),
      );
    });
  });

  describe('PARTIAL, STOP, SKIP, in-process retries, and unhandled throw settlement', () => {
    it('deletes accepted messages and nacks failed messages with nackBackoff on PARTIAL batch result', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      await using queue = getInMemoryMessageQueue({ clock });
      await queue.enqueue('orders', [
        orderPlaced('m1'),
        orderPlaced('m2'),
        orderPlaced('m3'),
      ]);

      await using consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'orders',
        clock,
        stopWhen: { noMessagesLeft: true },
        nackBackoff: {
          initialDelayInMs: 1_000,
          factor: 2,
          maxDelayInMs: 60_000,
          randomize: false,
        },
      });
      consumer.reactor<OrderPlaced>({
        processorId: 'batch-reactor',
        eachBatch: (messages) => {
          const second = messages.find((m) => m.data.orderId === 'm2')!;
          return {
            type: 'PARTIAL',
            failedMessages: [
              { message: second, error: new TransientError('retry m2') },
            ],
          };
        },
      });

      // When
      await consumer.start();
      const remaining = await queue.peek('orders');

      clock.advanceBy(999);
      const beforeBackoff = await queue.claim('orders');

      clock.advanceBy(1);
      const redelivered = await queue.claim('orders');

      // Then
      assertEqual(1, remaining.length);
      assertEqual('m2', remaining[0]!.data.orderId);
      assertEqual(0, beforeBackoff.length);
      assertEqual(1, redelivered.length);
      assertEqual('m2', redelivered[0]!.message.data.orderId);
    });

    it('nacks unhandled throws and STOP-with-error without stopping the processor, and acks SKIP', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      const scheduler = Scheduler.fixed(clock);
      await using queue = getInMemoryMessageQueue({ clock });
      await queue.enqueue('orders', [
        orderPlaced('throw-me'),
        orderPlaced('stop-err'),
        orderPlaced('skip-me'),
      ]);

      const processed: string[] = [];
      const handledFollowUp = asyncAwaiter<void>();

      await using consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'orders',
        clock,
        scheduler,
        processorDefaults: { retry: NoRetries },
        nackBackoff: {
          initialDelayInMs: 2_000,
          factor: 2,
          maxDelayInMs: 60_000,
          randomize: false,
        },
      });
      const proc = consumer.reactor<OrderPlaced>({
        processorId: 'p1',
        eachMessage: (msg) => {
          processed.push(msg.data.orderId);
          if (msg.data.orderId === 'throw-me') {
            throw new EmmettError('non-transient throw');
          }
          if (msg.data.orderId === 'stop-err') {
            return { type: 'STOP', error: new EmmettError('returned error') };
          }
          if (msg.data.orderId === 'follow-up') {
            handledFollowUp.resolve();
            return;
          }
          return { type: 'SKIP', reason: 'not needed' };
        },
      });

      // When
      void consumer.start();
      await consumer.whenCaughtUp();
      const activeAfterFailureBatch = proc.isActive;

      await queue.enqueue('orders', [orderPlaced('follow-up')]);
      await scheduler.whenPending();
      await scheduler.advanceToNext();
      await handledFollowUp.wait;

      await consumer.stop();
      const remaining = await queue.peek('orders');
      clock.advanceBy(2_000);
      const redelivered = await queue.claim('orders');

      // Then
      assertEqual(true, activeAfterFailureBatch);
      assertDeepEqual(
        ['throw-me', 'stop-err', 'skip-me', 'follow-up'],
        processed,
      );
      assertDeepEqual(
        ['throw-me', 'stop-err'],
        remaining.map((m) => m.data.orderId),
      );
      assertEqual(2, redelivered.length);
    });

    it('retries transient eachMessage errors in-process and acks when a retry succeeds', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      const scheduler = Scheduler.fixed(clock);
      await using queue = getInMemoryMessageQueue({ clock });
      await queue.enqueue('orders', [orderPlaced('flaky')]);
      let attempts = 0;

      await using consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'orders',
        clock,
        scheduler,
        stopWhen: { noMessagesLeft: true },
        processorDefaults: {
          retry: {
            retries: 2,
            minTimeout: 100,
            maxTimeout: 100,
            randomize: false,
          },
        },
      });
      consumer.reactor<OrderPlaced>({
        processorId: 'p1',
        eachMessage: () => {
          attempts++;
          if (attempts < 2) throw new TransientError('try again');
        },
      });

      // When
      const run = consumer.start();
      await scheduler.whenPending();
      await scheduler.advanceToNext();
      await run;
      const remaining = await queue.peek('orders');

      // Then
      assertEqual(2, attempts);
      assertEqual(0, remaining.length);
    });

    it('nacks the message when eachMessage exhausts in-process retries without stopping the processor', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      const scheduler = Scheduler.fixed(clock);
      await using queue = getInMemoryMessageQueue({ clock });
      await queue.enqueue('orders', [orderPlaced('always-fails')]);
      let attempts = 0;

      await using consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'orders',
        clock,
        scheduler,
        stopWhen: { noMessagesLeft: true },
        processorDefaults: {
          retry: {
            retries: 1,
            minTimeout: 100,
            maxTimeout: 100,
            randomize: false,
          },
        },
        nackBackoff: { initialDelayInMs: 5_000, randomize: false },
      });
      const proc = consumer.reactor<OrderPlaced>({
        processorId: 'p1',
        eachMessage: () => {
          attempts++;
          throw new TransientError('still failing');
        },
      });

      // When
      const run = consumer.start();
      await scheduler.whenPending();
      await scheduler.advanceToNext();
      await run;
      const remaining = await queue.peek('orders');

      // Then
      assertEqual(2, attempts);
      assertEqual(1, remaining.length);
      assertEqual('always-fails', remaining[0]!.data.orderId);
      assertEqual(false, proc.isActive);
    });

    it('nacks trailing unhandled messages with delayInMs 0 when the sole processor returns plain STOP mid-batch', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      await using queue = getInMemoryMessageQueue({ clock });
      await queue.enqueue('orders', [orderPlaced('m1'), orderPlaced('m2')]);

      await using consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'orders',
        clock,
        nackBackoff: { initialDelayInMs: 60_000, randomize: false },
      });
      const proc = consumer.reactor<OrderPlaced>({
        processorId: 'sole',
        eachMessage: (msg) => {
          if (msg.data.orderId === 'm1') return { type: 'STOP' };
          return;
        },
      });

      // When
      await consumer.start();
      const immediatelyClaimable = await queue.claim('orders');

      // Then
      assertFalse(proc.isActive);
      assertEqual(1, immediatelyClaimable.length);
      assertEqual('m2', immediatelyClaimable[0]!.message.data.orderId);
    });

    it('nacks an earlier failed message and nacks trailing unhandled messages when a later message returns plain STOP', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      await using queue = getInMemoryMessageQueue({ clock });
      await queue.enqueue('orders', [
        orderPlaced('m1'),
        orderPlaced('m2'),
        orderPlaced('m3'),
      ]);

      await using consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'orders',
        clock,
        processorDefaults: { retry: NoRetries },
        nackBackoff: { initialDelayInMs: 5_000, randomize: false },
      });
      const proc = consumer.reactor<OrderPlaced>({
        processorId: 'p1',
        eachMessage: (msg) => {
          if (msg.data.orderId === 'm1') throw new EmmettError('m1 failed');
          if (msg.data.orderId === 'm2') return { type: 'STOP' };
          return;
        },
      });

      // When
      await consumer.start();
      const immediate = await queue.claim('orders');
      clock.advanceBy(5_000);
      const afterBackoff = await queue.claim('orders');

      // Then
      assertFalse(proc.isActive);
      assertDeepEqual(
        ['m3'],
        immediate.map((c) => c.message.data.orderId),
      );
      assertDeepEqual(
        ['m1'],
        afterBackoff.map((c) => c.message.data.orderId),
      );
    });

    it('nacks an earlier failed message when a later message triggers stopAfter', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      await using queue = getInMemoryMessageQueue({ clock });
      await queue.enqueue('orders', [
        orderPlaced('m1'),
        orderPlaced('m2'),
        orderPlaced('m3'),
      ]);

      await using consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'orders',
        clock,
        processorDefaults: { retry: NoRetries },
        nackBackoff: { initialDelayInMs: 5_000, randomize: false },
      });
      const proc = consumer.reactor<OrderPlaced>({
        processorId: 'p1',
        stopAfter: (msg) => msg.data.orderId === 'm2',
        eachMessage: (msg) => {
          if (msg.data.orderId === 'm1') throw new EmmettError('m1 failed');
        },
      });

      // When
      await consumer.start();
      const immediate = await queue.claim('orders');
      clock.advanceBy(5_000);
      const afterBackoff = await queue.claim('orders');

      // Then
      assertFalse(proc.isActive);
      assertDeepEqual(
        ['m3'],
        immediate.map((c) => c.message.data.orderId),
      );
      assertDeepEqual(
        ['m1'],
        afterBackoff.map((c) => c.message.data.orderId),
      );
    });

    it('runs a projector on a queue consumer and supports PARTIAL batch settlement', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      await using queue = getInMemoryMessageQueue({ clock });
      await queue.enqueue('order-events', [
        { type: 'OrderConfirmed', kind: 'Event', data: { orderId: 'o1' } },
        { type: 'OrderConfirmed', kind: 'Event', data: { orderId: 'o2' } },
      ]);

      const projected: string[] = [];
      await using consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'order-events',
        clock,
        stopWhen: { noMessagesLeft: true },
        nackBackoff: { initialDelayInMs: 5_000, randomize: false },
      });
      consumer.projector<OrderConfirmed>({
        projection: {
          name: 'order-summary',
          canHandle: ['OrderConfirmed'],
          handle: (events) => {
            projected.push(events[0]!.data.orderId);
            return {
              type: 'PARTIAL',
              failedMessages: [
                {
                  message: events[1]!,
                  error: new TransientError('retry o2'),
                },
              ],
            };
          },
        },
      });

      // When
      await consumer.start();
      const remaining = await queue.peek('order-events');

      // Then
      assertDeepEqual(['o1'], projected);
      assertEqual(1, remaining.length);
      assertEqual('o2', remaining[0]!.data.orderId);
    });

    it('keeps consumer running when one of two processors returns plain STOP and ends the run once all processors stop', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      const scheduler = Scheduler.fixed(clock);
      await using queue = getInMemoryMessageQueue({ clock });
      await queue.enqueue('orders', [
        orderPlaced('m1'),
        orderPlaced('m2'),
        orderPlaced('m3'),
      ]);

      const p1Handled: string[] = [];
      const p2Handled: string[] = [];
      let stopP2 = false;
      const p2DoneFirstBatch = asyncAwaiter<void>();

      await using consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'orders',
        clock,
        scheduler,
      });

      const p1 = consumer.reactor<OrderPlaced>({
        processorId: 'p1',
        eachMessage: (msg) => {
          p1Handled.push(msg.data.orderId);
          if (msg.data.orderId === 'm1') return { type: 'STOP' };
          return;
        },
      });

      consumer.reactor<OrderPlaced>({
        processorId: 'p2',
        eachMessage: (msg) => {
          p2Handled.push(msg.data.orderId);
          if (msg.data.orderId === 'm3') p2DoneFirstBatch.resolve();
          if (stopP2) return { type: 'STOP' };
          return;
        },
      });

      // When
      const run = consumer.start();
      await p2DoneFirstBatch.wait;
      await scheduler.whenPending();
      const p1ActiveAfterFirstBatch = p1.isActive;
      const consumerRunningAfterFirstBatch = consumer.isRunning;
      const remainingAfterFirstBatch = await queue.peek('orders');

      stopP2 = true;
      await queue.enqueue('orders', [orderPlaced('m4')]);
      await scheduler.advanceToNext();
      await run;
      const remainingAfterStop = await queue.peek('orders');

      // Then
      assertFalse(p1ActiveAfterFirstBatch);
      assertTrue(consumerRunningAfterFirstBatch);
      assertEqual(0, remainingAfterFirstBatch.length);
      assertDeepEqual(['m1'], p1Handled);
      assertDeepEqual(['m1', 'm2', 'm3', 'm4'], p2Handled);
      assertEqual(0, remainingAfterStop.length);
      assertEqual('stopped', consumer.status);
    });
  });

  describe('claim retries and failures', () => {
    it('retries transient claim errors twice with warn logs and delivers on the third claim', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      const scheduler = Scheduler.fixed(clock);
      await using baseQueue = getInMemoryMessageQueue({ clock });
      await baseQueue.enqueue('orders', [orderPlaced('m1')]);
      let claimAttempts = 0;
      let deliveredOnAttempt: number | undefined;
      let runningAfterDelivery = false;
      const delivered = asyncAwaiter<void>();

      const flakyQueue = wrapQueue(baseQueue, {
        claim: (name, opts) => {
          claimAttempts++;
          if (claimAttempts <= 2) {
            return Promise.reject(
              new EmmettError({
                status: EmmettError.Codes.ServiceUnavailable,
                message: 'transient claim error',
              }),
            );
          }
          return baseQueue.claim(name, opts);
        },
      });

      await givenObservability((observability) => {
        const consumer = inMemoryQueueConsumer({
          queue: flakyQueue,
          queueName: 'orders',
          clock,
          scheduler,
          observability,
        });
        onTestFinished(() => consumer.close());
        consumer.reactor<OrderPlaced>({
          processorId: 'p1',
          eachMessage: () => {
            deliveredOnAttempt = claimAttempts;
            delivered.resolve();
          },
        });
        return consumer;
      })
        .when(async (consumer) => {
          void consumer.start();
          await consumer.whenStarted();
          for (let i = 0; i < 2; i++) {
            await scheduler.whenPending();
            await scheduler.advanceToNext();
          }
          await delivered.wait;
          runningAfterDelivery = consumer.isRunning;
          await consumer.stop();
        })
        .then(({ spans }) => {
          assertTrue(runningAfterDelivery);
          assertEqual(3, deliveredOnAttempt);
          assertTrue(claimAttempts >= 3);
          spans.logged('warn', 'emmett.consumer.read.retry');
          spans.loggedCount(2, 'warn');
          spans.loggedCount(0, 'error');
        });
    });

    it('ends the run, rejects start, logs emmett.queue.claim.exception, and calls onStop during stopping on a non-transient claim error', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      const scheduler = Scheduler.fixed(clock);
      await using baseQueue = getInMemoryMessageQueue({ clock });
      const fatalError = new EmmettError('fatal claim failure');
      const brokenQueue = wrapQueue(baseQueue, {
        claim: () => Promise.reject(fatalError),
      });

      let onStopCalls = 0;
      let statusDuringOnStop: string | undefined;
      let runningDuringOnStop: boolean | undefined;
      let finalStatus: string | undefined;

      await givenObservability((observability) => {
        const consumer = inMemoryQueueConsumer({
          queue: brokenQueue,
          queueName: 'orders',
          clock,
          scheduler,
          observability,
          hooks: {
            onStop: () => {
              onStopCalls++;
              statusDuringOnStop = consumer.status;
              runningDuringOnStop = consumer.isRunning;
              return Promise.resolve();
            },
          },
        });
        onTestFinished(() => consumer.close());
        consumer.reactor({ processorId: 'p1', eachMessage: () => {} });
        return consumer;
      })
        .when(async (consumer) => {
          try {
            await consumer.start();
          } finally {
            finalStatus = consumer.status;
          }
        })
        .thenThrows(({ error, spans }) => {
          assertEqual(fatalError, error);
          assertEqual(1, onStopCalls);
          assertEqual('stopping', statusDuringOnStop);
          assertEqual(true, runningDuringOnStop);
          assertEqual('stopped', finalStatus);
          spans.logged('error', 'emmett.queue.claim.exception');
        });
    });

    it('rejects start on a transient claim error when resilience retryOptions is NoRetries', async () => {
      // Given
      await using baseQueue = getInMemoryMessageQueue();
      const transientError = new EmmettError({
        status: EmmettError.Codes.ServiceUnavailable,
        message: 'db unavailable',
      });
      const brokenQueue = wrapQueue(baseQueue, {
        claim: () => Promise.reject(transientError),
      });

      await using consumer = inMemoryQueueConsumer({
        queue: brokenQueue,
        queueName: 'orders',
        resilience: { retryOptions: NoRetries },
      });
      consumer.reactor({ processorId: 'p1', eachMessage: () => {} });

      // When / Then
      await assertRejects(consumer.start(), (err) => err === transientError);
      assertEqual('stopped', consumer.status);
    });

    it('ends a claim retry wait quietly on stop without logging emmett.queue.claim.exception', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      const scheduler = Scheduler.fixed(clock);
      await using baseQueue = getInMemoryMessageQueue({ clock });
      const firstFailed = asyncAwaiter<void>();
      const flakyQueue = wrapQueue(baseQueue, {
        claim: () => {
          firstFailed.resolve();
          return Promise.reject(
            new EmmettError({
              status: EmmettError.Codes.ServiceUnavailable,
              message: 'temporary blip',
            }),
          );
        },
      });

      let onStopCalls = 0;
      let statusDuringOnStop: string | undefined;
      let runningDuringOnStop: boolean | undefined;
      let finalStatus: string | undefined;

      await givenObservability((observability) => {
        const consumer = inMemoryQueueConsumer({
          queue: flakyQueue,
          queueName: 'orders',
          clock,
          scheduler,
          observability,
          hooks: {
            onStop: () => {
              onStopCalls++;
              statusDuringOnStop = consumer.status;
              runningDuringOnStop = consumer.isRunning;
              return Promise.resolve();
            },
          },
        });
        onTestFinished(() => consumer.close());
        consumer.reactor({ processorId: 'p1', eachMessage: () => {} });
        return consumer;
      })
        .when(async (consumer) => {
          const run = consumer.start();
          await firstFailed.wait;
          await scheduler.whenPending();
          await consumer.stop();
          await run;
          finalStatus = consumer.status;
        })
        .then(({ spans }) => {
          assertEqual(1, onStopCalls);
          assertEqual('stopping', statusDuringOnStop);
          assertEqual(true, runningDuringOnStop);
          assertEqual('stopped', finalStatus);
          spans.loggedCount(0, 'error');
        });
    });
  });

  describe('autoRenewLease and lease controls absence', () => {
    it('omits lease from handler context and issues zero renewLease calls when autoRenewLease is false', async () => {
      // Given
      await using baseQueue = getInMemoryMessageQueue();
      await baseQueue.enqueue('orders', [orderPlaced('m1')]);
      let renewCalls = 0;
      const queue = wrapQueue(baseQueue, {
        renewLease: (name, items, opts) => {
          renewCalls++;
          return baseQueue.renewLease(name, items, opts);
        },
      });
      let hasLeaseProp: boolean | undefined;

      await using consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'orders',
        stopWhen: { noMessagesLeft: true },
      });
      consumer.reactor<OrderPlaced>({
        processorId: 'p1',
        eachMessage: (_msg, context) => {
          hasLeaseProp = 'lease' in context;
        },
      });

      // When
      await consumer.start();

      // Then
      assertEqual(false, hasLeaseProp);
      assertEqual(0, renewCalls);
      expectTypeOf<QueueConsumerHandlerContext>().not.toHaveProperty('lease');
    });

    it('renews leases every 10_000 ms and stops renewing once elapsed time reaches maxLeaseDurationInMs', async () => {
      // Given
      const startTime = 1_700_000_000_000;
      const clock = Clock.fixed(startTime);
      const scheduler = Scheduler.fixed(clock);
      await using baseQueue = getInMemoryMessageQueue({ clock });
      await baseQueue.enqueue('orders', [orderPlaced('slow-1')]);

      const renewalOffsets: number[] = [];
      const queue = wrapQueue(baseQueue, {
        renewLease: (name, items, opts) => {
          renewalOffsets.push(clock.now() - startTime);
          return baseQueue.renewLease(name, items, opts);
        },
      });

      const entered = asyncAwaiter<void>();
      const release = asyncAwaiter<void>();

      await using consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'orders',
        clock,
        scheduler,
        leaseTimeoutInMs: 30_000,
        autoRenewLease: true,
        maxLeaseDurationInMs: 75_000,
        stopWhen: { noMessagesLeft: true },
      });
      consumer.reactor<OrderPlaced>({
        processorId: 'slow-worker',
        eachMessage: async () => {
          entered.resolve();
          await release.wait;
        },
      });

      // When
      const run = consumer.start();
      await entered.wait;

      await scheduler.advanceBy(35_000);
      const claimAt35s = await baseQueue.claim('orders');

      await scheduler.advanceBy(45_000);
      await scheduler.advanceBy(30_001);
      const claimAfterCapAndExpiry = await baseQueue.claim('orders');

      release.resolve();
      await run;

      // Then
      assertDeepEqual(
        [10_000, 20_000, 30_000, 40_000, 50_000, 60_000, 70_000],
        renewalOffsets,
      );
      assertEqual(0, claimAt35s.length);
      assertEqual(1, claimAfterCapAndExpiry.length);
    });

    it('keeps renewing leases after stop() until the in-flight batch settles', async () => {
      // Given
      const startTime = 1_700_000_000_000;
      const clock = Clock.fixed(startTime);
      const scheduler = Scheduler.fixed(clock);
      await using baseQueue = getInMemoryMessageQueue({ clock });
      await baseQueue.enqueue('orders', [orderPlaced('stop-during-handler')]);

      const renewalOffsets: number[] = [];
      const queue = wrapQueue(baseQueue, {
        renewLease: (name, items, opts) => {
          renewalOffsets.push(clock.now() - startTime);
          return baseQueue.renewLease(name, items, opts);
        },
      });

      const entered = asyncAwaiter<void>();
      const release = asyncAwaiter<void>();

      await using consumer = inMemoryQueueConsumer({
        queue,
        queueName: 'orders',
        clock,
        scheduler,
        leaseTimeoutInMs: 30_000,
        autoRenewLease: true,
      });
      consumer.reactor<OrderPlaced>({
        processorId: 'slow-worker',
        eachMessage: async () => {
          entered.resolve();
          await release.wait;
        },
      });

      // When
      const run = consumer.start();
      await entered.wait;

      await scheduler.advanceBy(20_000);
      const stopping = consumer.stop();

      await scheduler.advanceBy(35_000);
      const worker2AfterPreStopExpiry = await baseQueue.claim('orders');

      release.resolve();
      await Promise.all([stopping, run]);
      const remaining = await baseQueue.peek('orders');

      // Then
      assertDeepEqual([10_000, 20_000, 30_000, 40_000, 50_000], renewalOffsets);
      assertEqual(0, worker2AfterPreStopExpiry.length);
      assertEqual(0, remaining.length);
    });

    it('retries transient renewLease errors with warn logs, logs exception when retries exhaust, and tries again next interval', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      const scheduler = Scheduler.fixed(clock);
      await using baseQueue = getInMemoryMessageQueue({ clock });
      await baseQueue.enqueue('orders', [orderPlaced('m1')]);

      let renewAttempts = 0;
      const transientQueue = wrapQueue(baseQueue, {
        renewLease: (name, items, opts) => {
          renewAttempts++;
          if (renewAttempts <= 2) {
            return Promise.reject(new TransientError('renew blip'));
          }
          return baseQueue.renewLease(name, items, opts);
        },
      });

      const entered = asyncAwaiter<void>();
      const release = asyncAwaiter<void>();

      await givenObservability((observability) => {
        const consumer = inMemoryQueueConsumer({
          queue: transientQueue,
          queueName: 'orders',
          clock,
          scheduler,
          leaseTimeoutInMs: 30_000,
          autoRenewLease: true,
          renewRetry: {
            retries: 1,
            minTimeout: 100,
            maxTimeout: 100,
            randomize: false,
          },
          observability,
        });
        onTestFinished(() => consumer.close());
        consumer.reactor({
          processorId: 'p1',
          eachMessage: async () => {
            entered.resolve();
            await release.wait;
          },
        });
        return consumer;
      })
        .when(async (consumer) => {
          void consumer.start();
          await entered.wait;
          await scheduler.advanceBy(10_200);
          await scheduler.advanceBy(10_000);
          release.resolve();
          await consumer.stop();
        })
        .then(({ spans }) => {
          assertEqual(3, renewAttempts);
          spans.logged('warn', 'emmett.queue.lease.renew.retry');
          spans.logged('error', 'emmett.queue.lease.renew.exception');
        });
    });

    it('stops renewing and logs exception on a non-transient renewLease error while the handler keeps running', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      const scheduler = Scheduler.fixed(clock);
      await using baseQueue = getInMemoryMessageQueue({ clock });
      await baseQueue.enqueue('orders', [orderPlaced('m2')]);

      let fatalRenewCalls = 0;
      const fatalRenewQueue = wrapQueue(baseQueue, {
        renewLease: () => {
          fatalRenewCalls++;
          return Promise.reject(new EmmettError('fatal renew'));
        },
      });
      const entered = asyncAwaiter<void>();
      const release = asyncAwaiter<void>();

      await givenObservability((observability) => {
        const consumer = inMemoryQueueConsumer({
          queue: fatalRenewQueue,
          queueName: 'orders',
          clock,
          scheduler,
          leaseTimeoutInMs: 30_000,
          autoRenewLease: true,
          observability,
        });
        onTestFinished(() => consumer.close());
        consumer.reactor({
          processorId: 'p1',
          eachMessage: async () => {
            entered.resolve();
            await release.wait;
          },
        });
        return consumer;
      })
        .when(async (consumer) => {
          void consumer.start();
          await entered.wait;
          await scheduler.advanceBy(25_000);
          release.resolve();
          await consumer.stop();
        })
        .then(({ spans }) => {
          assertEqual(1, fatalRenewCalls);
          spans.logged('error', 'emmett.queue.lease.renew.exception');
        });
    });

    it('stops renewing silently with zero logs when renewLease returns 0 rows', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      const scheduler = Scheduler.fixed(clock);
      await using baseQueue = getInMemoryMessageQueue({ clock });
      await baseQueue.enqueue('orders', [orderPlaced('m3')]);

      let expiredRenewCalls = 0;
      const expiredQueue = wrapQueue(baseQueue, {
        renewLease: () => {
          expiredRenewCalls++;
          return Promise.resolve(0);
        },
      });
      const entered = asyncAwaiter<void>();
      const release = asyncAwaiter<void>();

      await givenObservability((observability) => {
        const consumer = inMemoryQueueConsumer({
          queue: expiredQueue,
          queueName: 'orders',
          clock,
          scheduler,
          leaseTimeoutInMs: 30_000,
          autoRenewLease: true,
          observability,
        });
        onTestFinished(() => consumer.close());
        consumer.reactor({
          processorId: 'p1',
          eachMessage: async () => {
            entered.resolve();
            await release.wait;
          },
        });
        return consumer;
      })
        .when(async (consumer) => {
          void consumer.start();
          await entered.wait;
          await scheduler.advanceBy(25_000);
          release.resolve();
          await consumer.stop();
        })
        .then(({ spans }) => {
          assertEqual(1, expiredRenewCalls);
          spans.loggedCount(0, 'warn');
          spans.loggedCount(0, 'error');
        });
    });
  });

  describe('settle retries and failures', () => {
    it('retries transient ack errors twice without re-running handlers and deletes rows when ack succeeds', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      const scheduler = Scheduler.fixed(clock);
      await using baseQueue = getInMemoryMessageQueue({ clock });
      await baseQueue.enqueue('orders', [orderPlaced('m1')]);
      let handlerCalls = 0;
      let ackAttempts = 0;
      let remainingAfterRun = -1;

      const flakyAckQueue = wrapQueue(baseQueue, {
        ack: (name, items, opts) => {
          ackAttempts++;
          if (ackAttempts <= 2) {
            return Promise.reject(
              new EmmettError({
                status: EmmettError.Codes.ServiceUnavailable,
                message: 'ack blip',
              }),
            );
          }
          return baseQueue.ack(name, items, opts);
        },
      });

      await givenObservability((observability) => {
        const consumer = inMemoryQueueConsumer({
          queue: flakyAckQueue,
          queueName: 'orders',
          clock,
          scheduler,
          stopWhen: { noMessagesLeft: true },
          observability,
        });
        onTestFinished(() => consumer.close());
        consumer.reactor({
          processorId: 'p1',
          eachMessage: () => {
            handlerCalls++;
          },
        });
        return consumer;
      })
        .when(async (consumer) => {
          const run = consumer.start();
          for (let i = 0; i < 2; i++) {
            await scheduler.whenPending();
            await scheduler.advanceToNext();
          }
          await run;
          remainingAfterRun = (await baseQueue.peek('orders')).length;
        })
        .then(({ spans }) => {
          assertEqual(1, handlerCalls);
          assertEqual(3, ackAttempts);
          assertEqual(0, remainingAfterRun);
          spans.logged('warn', 'emmett.queue.ack.retry');
          spans.loggedCount(2, 'warn');
          spans.loggedCount(0, 'error');
        });
    });

    it('ends the run, rejects start, and logs emmett.queue.ack.exception on a non-transient ack error', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      const scheduler = Scheduler.fixed(clock);
      await using baseQueue = getInMemoryMessageQueue({ clock });
      await baseQueue.enqueue('orders', [orderPlaced('m2')]);
      const fatalAckError = new EmmettError('fatal ack');

      const brokenAckQueue = wrapQueue(baseQueue, {
        ack: () => Promise.reject(fatalAckError),
      });

      await givenObservability((observability) => {
        const consumer = inMemoryQueueConsumer({
          queue: brokenAckQueue,
          queueName: 'orders',
          clock,
          scheduler,
          leaseTimeoutInMs: 30_000,
          observability,
        });
        onTestFinished(() => consumer.close());
        consumer.reactor({ processorId: 'p1', eachMessage: () => {} });
        return consumer;
      })
        .when(async (consumer) => {
          await consumer.start();
        })
        .thenThrows(({ error, spans }) => {
          assertEqual(fatalAckError, error);
          spans.logged('error', 'emmett.queue.ack.exception');
        });

      clock.advanceBy(30_001);
      const reclaimed = await baseQueue.claim('orders');
      assertEqual(1, reclaimed.length);
      assertEqual('m2', reclaimed[0]!.message.data.orderId);
    });

    it('aborts an in-flight ack retry wait on stop() and stops renewing leases so another worker can reclaim after expiry', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      const scheduler = Scheduler.fixed(clock);
      await using baseQueue = getInMemoryMessageQueue({ clock });
      await baseQueue.enqueue('orders', [orderPlaced('m3')]);
      const ackFailed = asyncAwaiter<void>();
      let renewCallsAfterStop = 0;
      let stopped = false;

      const waitAckQueue = wrapQueue(baseQueue, {
        ack: () => {
          ackFailed.resolve();
          return Promise.reject(
            new EmmettError({
              status: EmmettError.Codes.ServiceUnavailable,
              message: 'ack down',
            }),
          );
        },
        renewLease: (name, items, opts) => {
          if (stopped) renewCallsAfterStop++;
          return baseQueue.renewLease(name, items, opts);
        },
      });

      await using consumer = inMemoryQueueConsumer({
        queue: waitAckQueue,
        queueName: 'orders',
        clock,
        scheduler,
        leaseTimeoutInMs: 30_000,
        autoRenewLease: true,
      });
      consumer.reactor({ processorId: 'p1', eachMessage: () => {} });

      // When
      const run = consumer.start();
      await ackFailed.wait;
      await scheduler.whenPending();

      await consumer.stop();
      await run;
      stopped = true;

      await scheduler.advanceBy(30_001);
      const reclaimed = await baseQueue.claim('orders');

      // Then
      assertEqual(0, renewCallsAfterStop);
      assertEqual(1, reclaimed.length);
      assertEqual('m3', reclaimed[0]!.message.data.orderId);
    });

    it('continues quietly with zero logs when a late ack updates 0 rows', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      const scheduler = Scheduler.fixed(clock);
      await using baseQueue = getInMemoryMessageQueue({ clock });
      await baseQueue.enqueue('orders', [orderPlaced('m4')]);

      const lateAckQueue = wrapQueue(baseQueue, {
        ack: () => Promise.resolve(0),
      });

      await givenObservability((observability) => {
        const consumer = inMemoryQueueConsumer({
          queue: lateAckQueue,
          queueName: 'orders',
          clock,
          scheduler,
          stopWhen: { noMessagesLeft: true },
          observability,
        });
        onTestFinished(() => consumer.close());
        consumer.reactor({ processorId: 'p1', eachMessage: () => {} });
        return consumer;
      })
        .when(async (consumer) => {
          await consumer.start();
        })
        .then(({ spans }) => {
          spans.loggedCount(0, 'warn');
          spans.loggedCount(0, 'error');
        });
    });

    it('retries transient nack errors with warn logs and succeeds on retry', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      const scheduler = Scheduler.fixed(clock);
      await using baseQueue = getInMemoryMessageQueue({ clock });
      await baseQueue.enqueue('orders', [orderPlaced('m1')]);
      let nackAttempts = 0;

      const flakyNackQueue = wrapQueue(baseQueue, {
        nack: (name, items, opts) => {
          nackAttempts++;
          if (nackAttempts === 1) {
            return Promise.reject(new TransientError('nack blip'));
          }
          return baseQueue.nack(name, items, opts);
        },
      });

      await givenObservability((observability) => {
        const consumer = inMemoryQueueConsumer({
          queue: flakyNackQueue,
          queueName: 'orders',
          clock,
          scheduler,
          stopWhen: { noMessagesLeft: true },
          processorDefaults: { retry: NoRetries },
          nackBackoff: { initialDelayInMs: 5_000, randomize: false },
          observability,
        });
        onTestFinished(() => consumer.close());
        consumer.reactor({
          processorId: 'p1',
          eachMessage: () => {
            throw new EmmettError('fail m1');
          },
        });
        return consumer;
      })
        .when(async (consumer) => {
          const run = consumer.start();
          await scheduler.whenPending();
          await scheduler.advanceToNext();
          await run;
        })
        .then(({ spans }) => {
          assertEqual(2, nackAttempts);
          spans.logged('warn', 'emmett.queue.nack.retry');
        });
    });

    it('ends the run, rejects start, and logs emmett.queue.nack.exception on a non-transient nack error', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      await using baseQueue = getInMemoryMessageQueue({ clock });
      await baseQueue.enqueue('orders', [orderPlaced('m2')]);
      const fatalNackError = new EmmettError('fatal nack');

      const brokenNackQueue = wrapQueue(baseQueue, {
        nack: () => Promise.reject(fatalNackError),
      });

      await givenObservability((observability) => {
        const consumer = inMemoryQueueConsumer({
          queue: brokenNackQueue,
          queueName: 'orders',
          clock,
          processorDefaults: { retry: NoRetries },
          observability,
        });
        onTestFinished(() => consumer.close());
        consumer.reactor({
          processorId: 'p1',
          eachMessage: () => {
            throw new EmmettError('fail m2');
          },
        });
        return consumer;
      })
        .when(async (consumer) => {
          await consumer.start();
        })
        .thenThrows(({ error, spans }) => {
          assertEqual(fatalNackError, error);
          spans.logged('error', 'emmett.queue.nack.exception');
        });
    });

    it('aborts an in-flight nack retry wait on stop() quietly without logging emmett.queue.nack.exception', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      const scheduler = Scheduler.fixed(clock);
      await using baseQueue = getInMemoryMessageQueue({ clock });
      await baseQueue.enqueue('orders', [orderPlaced('m3')]);
      const nackFailed = asyncAwaiter<void>();

      const waitNackQueue = wrapQueue(baseQueue, {
        nack: () => {
          nackFailed.resolve();
          return Promise.reject(new TransientError('nack down'));
        },
      });

      await givenObservability((observability) => {
        const consumer = inMemoryQueueConsumer({
          queue: waitNackQueue,
          queueName: 'orders',
          clock,
          scheduler,
          leaseTimeoutInMs: 30_000,
          processorDefaults: { retry: NoRetries },
          observability,
        });
        onTestFinished(() => consumer.close());
        consumer.reactor<OrderPlaced>({
          processorId: 'p1',
          eachBatch: (messages) => ({
            type: 'PARTIAL',
            failedMessages: [
              { message: messages[0]!, error: new TransientError('fail m3') },
            ],
          }),
        });
        return consumer;
      })
        .when(async (consumer) => {
          const run = consumer.start();
          await nackFailed.wait;
          await scheduler.whenPending();
          await consumer.stop();
          await run;
          clock.advanceBy(30_001);
          return baseQueue.claim('orders');
        })
        .then(({ result: reclaimed, spans }) => {
          spans.loggedCount(0, 'error');
          assertEqual(1, reclaimed.length);
          assertEqual('m3', reclaimed[0]!.message.data.orderId);
        });
    });
  });

  describe('compile-time PARTIAL batch result enforcement', () => {
    it('allows PARTIAL on QueueConsumer<queue> and QueueBatchMessageHandlerResult while forbidding it on QueueConsumer<stream> and BatchMessageHandlerResult', () => {
      const partialResult: QueueBatchMessageHandlerResult = {
        type: 'PARTIAL',
        failedMessages: [],
      };
      assertEqual('PARTIAL', partialResult.type);

      // @ts-expect-error PARTIAL is not assignable to offset BatchMessageHandlerResult
      const invalidOffsetResult: BatchMessageHandlerResult = partialResult;
      assertTrue(invalidOffsetResult !== undefined);

      type QueueConsumerReactorBatch = Parameters<
        QueueConsumer<'queue'>['reactor']
      >[0];
      type StreamConsumerReactorBatch = Parameters<
        QueueConsumer<'stream'>['reactor']
      >[0];

      const validQueueReactor: QueueConsumerReactorBatch = {
        processorId: 'q',
        eachBatch: () => ({ type: 'PARTIAL', failedMessages: [] }),
      };
      assertEqual('q', validQueueReactor.processorId);

      const invalidStreamReactor: StreamConsumerReactorBatch = {
        processorId: 's',
        // @ts-expect-error PARTIAL is forbidden on QueueConsumer<'stream'>
        eachBatch: () => ({ type: 'PARTIAL', failedMessages: [] }),
      };
      assertEqual('s', invalidStreamReactor.processorId);
    });
  });
});
