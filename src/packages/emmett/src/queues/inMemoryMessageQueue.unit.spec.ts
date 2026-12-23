import { describe, expectTypeOf, it } from 'vitest';
import { EmmettError } from '../errors';
import { getInMemoryEventStore } from '../eventStore';
import { bigIntProcessorCheckpoint } from '../processors';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertNotEqual,
  assertRejects,
  assertTrue,
} from '../testing';
import type {
  Command,
  Event,
  GlobalPosition,
  QueueMessageMetadata,
  ReadEvent,
} from '../typing';
import { Clock } from '../utils';
import {
  getInMemoryMessageQueue,
  inMemoryQueueConsumer,
  type EnqueueQueueMessagesOptions,
  type MoveQueueMessagesOptions,
} from './index';
import { calculateNackBackoff } from './nackBackoff';

type SendEmail = Command<'SendEmail', { to: string }>;
type OrderPlaced = Event<'OrderPlaced', { total: number }>;

const sendEmail = (to: string): SendEmail => ({
  type: 'SendEmail',
  kind: 'Command',
  data: { to },
});

const orderPlaced = (total: number): OrderPlaced => ({
  type: 'OrderPlaced',
  kind: 'Event',
  data: { total },
});

describe('InMemoryMessageQueue', () => {
  describe('enqueue, defaults, and metadata', () => {
    it('enqueues standalone commands with explicit streamId, preserves metadata.streamName, and falls back to queueName', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      await using queue = getInMemoryMessageQueue({ clock });

      // When
      const explicitResult = await queue.enqueue(
        'emails',
        [sendEmail('a@b.com')],
        { streamId: 'user-7' },
      );
      const fromMetadataResult = await queue.enqueue('emails', [
        {
          type: 'SendEmail',
          kind: 'Command',
          data: { to: 'b@c.com' },
          metadata: { streamName: 'order-99' },
        },
      ]);
      const fallbackResult = await queue.enqueue('emails', [
        sendEmail('c@d.com'),
      ]);

      const peeked = await queue.peek('emails');

      // Then
      assertDeepEqual(['0000000000000000001'], explicitResult.positions);
      assertDeepEqual(['0000000000000000002'], fromMetadataResult.positions);
      assertDeepEqual(['0000000000000000003'], fallbackResult.positions);
      assertEqual(3, peeked.length);

      const [first, second, third] = peeked;
      assertEqual('Command', first!.kind);
      assertEqual('SendEmail', first!.type);
      assertEqual('user-7', first!.metadata.streamName);
      assertEqual(undefined, first!.metadata.streamPosition);
      assertEqual(undefined, first!.metadata.globalPosition);
      assertEqual('emails', first!.metadata.channel.name);
      assertEqual('0000000000000000001', first!.metadata.channel.position);
      assertEqual(0, first!.metadata.channel.attempt);
      assertDeepEqual(
        new Date(clock.now()),
        first!.metadata.channel.enqueuedAt,
      );
      assertTrue(first!.metadata.messageId.length > 0);
      assertFalse('leaseToken' in first!.metadata);

      assertEqual('order-99', second!.metadata.streamName);
      assertEqual('emails', third!.metadata.streamName);
    });

    it('preserves source event streamPosition and streamName alongside SQLChannelMetadata without exposing leaseToken', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      await using queue = getInMemoryMessageQueue({ clock });

      // When
      await queue.enqueue('orders-outbox', [
        {
          ...orderPlaced(42),
          metadata: {
            messageId: 'msg-order-4',
            streamName: 'order-123',
            streamPosition: 4n,
            globalPosition: bigIntProcessorCheckpoint(10n),
          },
        },
      ]);

      const claimed = await queue.claim('orders-outbox');

      // Then
      assertEqual(1, claimed.length);
      const { message, leaseToken } = claimed[0]!;
      assertTrue(leaseToken.length > 0);
      assertEqual('msg-order-4', message.metadata.messageId);
      assertEqual('order-123', message.metadata.streamName);
      assertEqual(4n, message.metadata.streamPosition);
      assertEqual('orders-outbox', message.metadata.channel.name);
      assertEqual('0000000000000000001', message.metadata.channel.position);
      assertEqual(1, message.metadata.channel.attempt);
      assertDeepEqual(
        new Date(clock.now()),
        message.metadata.channel.enqueuedAt,
      );
      assertFalse('leaseToken' in message.metadata);
    });

    it('exposes the provided InMemoryDatabase instance', async () => {
      // Given
      await using eventStore = getInMemoryEventStore();

      // When
      await using queue = getInMemoryMessageQueue({
        database: eventStore.database,
      });

      // Then
      assertEqual(eventStore.database, queue.database);
    });

    it('keeps working after close()', async () => {
      // Given
      const queue = getInMemoryMessageQueue();

      // When
      await queue.close();
      const { positions } = await queue.enqueue('emails', [
        sendEmail('after@close.com'),
      ]);
      const claimed = await queue.claim('emails');

      // Then
      assertEqual(1, positions.length);
      assertEqual(1, claimed.length);
      assertEqual('after@close.com', claimed[0]!.message.data.to);
    });

    it('handles empty batch inputs cleanly without errors', async () => {
      // Given
      await using queue = getInMemoryMessageQueue();

      // When
      const enqueued = await queue.enqueue('emails', []);
      const acked = await queue.ack('emails', []);
      const nacked = await queue.nack('emails', []);
      const renewed = await queue.renewLease('emails', []);
      const deleted = await queue.delete('emails', []);
      const moved = await queue.move('emails', 'other', { positions: [] });

      // Then
      assertDeepEqual({ positions: [] }, enqueued);
      assertEqual(0, acked);
      assertEqual(0, nacked);
      assertEqual(0, renewed);
      assertEqual(0, deleted);
      assertDeepEqual({ movedCount: 0, positions: [] }, moved);
    });

    it('rejects mutually exclusive enqueue delay options at runtime', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      await using queue = getInMemoryMessageQueue({ clock });

      // When / Then
      await assertRejects(
        queue.enqueue('emails', [sendEmail('a@b.com')], {
          delayInMs: 1_000,
          deliverAt: new Date(clock.now() + 2_000),
        } as unknown as EnqueueQueueMessagesOptions),
        (err) => err instanceof EmmettError,
      );
    });
    it('rejects delayInMs and deliverAt at runtime when type is stream', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      await using queue = getInMemoryMessageQueue({ clock });

      // When / Then
      await assertRejects(
        queue.enqueue('emails', [sendEmail('a@b.com')], {
          type: 'stream',
          delayInMs: 1_000,
        } as unknown as EnqueueQueueMessagesOptions),
        (err) => err instanceof EmmettError,
      );
      await assertRejects(
        queue.enqueue('emails', [sendEmail('b@c.com')], {
          type: 'stream',
          deliverAt: new Date(clock.now() + 2_000),
        } as unknown as EnqueueQueueMessagesOptions),
        (err) => err instanceof EmmettError,
      );
    });
  });

  describe('delayInMs and deliverAt scheduling', () => {
    it('hides messages enqueued with delayInMs until the target timestamp is reached', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      await using queue = getInMemoryMessageQueue({ clock });
      await queue.enqueue('emails', [sendEmail('delayed@b.com')], {
        delayInMs: 15_000,
      });

      const earlyDelivered: string[] = [];
      const readyDelivered: string[] = [];

      await using earlyConsumer = inMemoryQueueConsumer({
        queue,
        queueName: 'emails',
        clock,
        stopWhen: { noMessagesLeft: true },
      });
      earlyConsumer.reactor<SendEmail>({
        processorId: 'early-worker',
        eachMessage: (msg) => {
          earlyDelivered.push(msg.data.to);
        },
      });

      await using readyConsumer = inMemoryQueueConsumer({
        queue,
        queueName: 'emails',
        clock,
        stopWhen: { noMessagesLeft: true },
      });
      readyConsumer.reactor<SendEmail>({
        processorId: 'ready-worker',
        eachMessage: (msg) => {
          readyDelivered.push(msg.data.to);
        },
      });

      // When
      clock.advanceBy(5_000);
      await earlyConsumer.start();

      clock.advanceBy(10_000);
      await readyConsumer.start();
      const remaining = await queue.peek('emails');

      // Then
      assertDeepEqual([], earlyDelivered);
      assertDeepEqual(['delayed@b.com'], readyDelivered);
      assertEqual(0, remaining.length);
    });

    it('hides messages enqueued with deliverAt until the scheduled timestamp is reached', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      await using queue = getInMemoryMessageQueue({ clock });
      await queue.enqueue('emails', [sendEmail('scheduled@b.com')], {
        deliverAt: new Date(clock.now() + 20_000),
      });

      const earlyDelivered: string[] = [];
      const readyDelivered: string[] = [];

      await using earlyConsumer = inMemoryQueueConsumer({
        queue,
        queueName: 'emails',
        clock,
        stopWhen: { noMessagesLeft: true },
      });
      earlyConsumer.reactor<SendEmail>({
        processorId: 'early-worker',
        eachMessage: (msg) => {
          earlyDelivered.push(msg.data.to);
        },
      });

      await using readyConsumer = inMemoryQueueConsumer({
        queue,
        queueName: 'emails',
        clock,
        stopWhen: { noMessagesLeft: true },
      });
      readyConsumer.reactor<SendEmail>({
        processorId: 'ready-worker',
        eachMessage: (msg) => {
          readyDelivered.push(msg.data.to);
        },
      });

      // When
      clock.advanceBy(19_999);
      await earlyConsumer.start();

      clock.advanceBy(1);
      await readyConsumer.start();
      const remaining = await queue.peek('emails');

      // Then
      assertDeepEqual([], earlyDelivered);
      assertDeepEqual(['scheduled@b.com'], readyDelivered);
      assertEqual(0, remaining.length);
    });
  });

  describe('peek, delete, and move', () => {
    it('peeks messages in ascending padded position order without mutating leases and deletes selected positions', async () => {
      // Given
      await using queue = getInMemoryMessageQueue();
      await queue.enqueue('emails', [
        sendEmail('1@b.com'),
        sendEmail('2@b.com'),
        sendEmail('3@b.com'),
      ]);

      // When
      const firstPage = await queue.peek('emails', { limit: 2 });
      const secondPage = await queue.peek('emails', {
        afterPosition: '0000000000000000002',
        limit: 2,
      });
      const deletedCount = await queue.delete('emails', [
        '0000000000000000001',
      ]);
      const remaining = await queue.peek('emails');

      // Then
      assertDeepEqual(
        ['0000000000000000001', '0000000000000000002'],
        firstPage.map((m) => m.metadata.channel.position),
      );
      assertDeepEqual(
        [0, 0],
        firstPage.map((m) => m.metadata.channel.attempt),
      );
      assertDeepEqual(
        ['0000000000000000003'],
        secondPage.map((m) => m.metadata.channel.position),
      );
      assertEqual(1, deletedCount);
      assertDeepEqual(
        ['0000000000000000002', '0000000000000000003'],
        remaining.map((m) => m.metadata.channel.position),
      );
    });

    it('defaults peek limit to 100', async () => {
      // Given
      await using queue = getInMemoryMessageQueue();
      const messages = Array.from({ length: 120 }, (_, i) =>
        sendEmail(`user-${i}@b.com`),
      );
      await queue.enqueue('emails', messages);

      // When
      const peeked = await queue.peek('emails');

      // Then
      assertEqual(100, peeked.length);
    });

    it('treats moving within the same queue as a no-op leaving rows unchanged', async () => {
      // Given
      await using queue = getInMemoryMessageQueue();
      await queue.enqueue('emails', [
        sendEmail('1@b.com'),
        sendEmail('2@b.com'),
      ]);

      // When
      const result = await queue.move('emails', 'emails');
      const remaining = await queue.peek('emails');

      // Then
      assertDeepEqual({ movedCount: 0, positions: [] }, result);
      assertEqual(2, remaining.length);
      assertDeepEqual(
        ['0000000000000000001', '0000000000000000002'],
        remaining.map((m) => m.metadata.channel.position),
      );
    });

    it('moves messages by positions and by limit while skipping actively leased rows', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      await using queue = getInMemoryMessageQueue({ clock });
      const { positions } = await queue.enqueue('dlq:orders-outbox', [
        orderPlaced(1),
        orderPlaced(2),
        orderPlaced(3),
      ]);
      const [pos1, pos2, pos3] = positions as [string, string, string];

      const claimed = await queue.claim('dlq:orders-outbox', {
        batchSize: 2,
        leaseTimeoutInMs: 30_000,
      });
      await queue.nack('dlq:orders-outbox', [
        { position: pos1, leaseToken: claimed[0]!.leaseToken, delayInMs: 0 },
      ]);

      // When
      const movedByPos = await queue.move(
        'dlq:orders-outbox',
        'orders-outbox',
        { positions: [pos1] },
      );
      const movedByLimit = await queue.move(
        'dlq:orders-outbox',
        'orders-outbox',
        { limit: 1 },
      );

      // Then
      assertEqual(1, movedByPos.movedCount);
      assertEqual(1, movedByLimit.movedCount);

      const leftInDlq = await queue.peek('dlq:orders-outbox');
      assertDeepEqual(
        [pos2],
        leftInDlq.map((m) => m.metadata.channel.position),
      );

      const movedRows = await queue.peek('orders-outbox');
      assertEqual(2, movedRows.length);
      assertDeepEqual(
        [1, 3],
        movedRows.map((m) => m.data.total),
      );
      assertDeepEqual(
        [0, 0],
        movedRows.map((m) => m.metadata.channel.attempt),
      );
      assertNotEqual(pos3, movedRows[1]!.metadata.channel.position);
    });

    it('returns movedCount 0 when moving from an empty queue or when all matching rows are actively leased', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      await using queue = getInMemoryMessageQueue({ clock });
      await queue.enqueue('leased-only', [orderPlaced(1)]);
      await queue.claim('leased-only', { leaseTimeoutInMs: 30_000 });

      // When
      const fromEmpty = await queue.move('empty-source', 'target');
      const fromAllLeased = await queue.move('leased-only', 'target');

      // Then
      assertDeepEqual({ movedCount: 0, positions: [] }, fromEmpty);
      assertDeepEqual({ movedCount: 0, positions: [] }, fromAllLeased);
    });

    it('rejects mutually exclusive move options at runtime', async () => {
      // Given
      await using queue = getInMemoryMessageQueue();

      // When / Then
      await assertRejects(
        queue.move('a', 'b', {
          positions: ['0000000000000000001'],
          limit: 10,
        } as unknown as MoveQueueMessagesOptions),
        (err) => err instanceof EmmettError,
      );
    });
  });

  describe('leases, fencing tokens, and renewal', () => {
    it('enforces lease timeouts and reclaims with incremented receive_count and a new leaseToken', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      await using queue = getInMemoryMessageQueue({ clock });
      await queue.enqueue('orders-outbox', [orderPlaced(10)]);

      // When
      const firstClaim = await queue.claim('orders-outbox', {
        leaseTimeoutInMs: 30_000,
      });

      clock.advanceBy(10_000);
      const duringLease = await queue.claim('orders-outbox', {
        leaseTimeoutInMs: 30_000,
      });

      clock.advanceBy(20_001);
      const reclaimed = await queue.claim('orders-outbox', {
        leaseTimeoutInMs: 30_000,
      });

      // Then
      assertEqual(1, firstClaim.length);
      assertEqual(1, firstClaim[0]!.message.metadata.channel.attempt);
      assertEqual(0, duringLease.length);
      assertEqual(1, reclaimed.length);
      assertEqual(
        firstClaim[0]!.message.metadata.channel.position,
        reclaimed[0]!.message.metadata.channel.position,
      );
      assertEqual(2, reclaimed[0]!.message.metadata.channel.attempt);
      assertNotEqual(firstClaim[0]!.leaseToken, reclaimed[0]!.leaseToken);
    });

    it('rejects stale leaseToken on ack, nack, and renewLease without disturbing the current owner', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      await using queue = getInMemoryMessageQueue({ clock });
      await queue.enqueue('orders-outbox', [orderPlaced(10)]);

      const [worker1] = await queue.claim('orders-outbox', {
        leaseTimeoutInMs: 30_000,
      });
      clock.advanceBy(30_001);
      const [worker2] = await queue.claim('orders-outbox', {
        leaseTimeoutInMs: 30_000,
      });
      const position = worker1!.message.metadata.channel.position;
      const staleToken = worker1!.leaseToken;

      // When
      const acked = await queue.ack('orders-outbox', [
        { position, leaseToken: staleToken },
      ]);
      const nacked = await queue.nack('orders-outbox', [
        { position, leaseToken: staleToken, delayInMs: 5_000 },
      ]);
      const renewed = await queue.renewLease('orders-outbox', [
        { position, leaseToken: staleToken, leaseTimeoutInMs: 30_000 },
      ]);
      const worker2Acked = await queue.ack('orders-outbox', [
        { position, leaseToken: worker2!.leaseToken },
      ]);

      // Then
      assertEqual(0, acked);
      assertEqual(0, nacked);
      assertEqual(0, renewed);
      assertEqual(1, worker2Acked);
    });

    it('extends lease visibility via renewLease so another worker cannot reclaim early', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      await using queue = getInMemoryMessageQueue({ clock });
      await queue.enqueue('orders-outbox', [orderPlaced(10)]);

      const [worker1] = await queue.claim('orders-outbox', {
        leaseTimeoutInMs: 30_000,
      });

      // When
      clock.advanceBy(20_000);
      const renewed = await queue.renewLease('orders-outbox', [
        {
          position: worker1!.message.metadata.channel.position,
          leaseToken: worker1!.leaseToken,
          leaseTimeoutInMs: 30_000,
        },
      ]);

      clock.advanceBy(15_000);
      const earlyWorker2 = await queue.claim('orders-outbox');

      clock.advanceBy(15_001);
      const afterRenewalWorker2 = await queue.claim('orders-outbox');

      // Then
      assertEqual(1, renewed);
      assertEqual(0, earlyWorker2.length);
      assertEqual(1, afterRenewalWorker2.length);
    });
  });

  describe('fifo ordering', () => {
    it('claims disjoint stream heads in parallel and blocks later messages of the same stream while the head is in-flight or nacked', async () => {
      // Given
      const clock = Clock.fixed(1_700_000_000_000);
      await using queue = getInMemoryMessageQueue({ clock });
      await queue.enqueue('orders-fifo', [orderPlaced(11), orderPlaced(12)], {
        streamId: 'order-1',
      });
      await queue.enqueue('orders-fifo', [orderPlaced(21), orderPlaced(22)], {
        streamId: 'order-2',
      });

      // When
      const [claim1] = await queue.claim('orders-fifo', {
        batchSize: 1,
        ordering: 'fifo',
        leaseTimeoutInMs: 30_000,
      });
      const [claim2] = await queue.claim('orders-fifo', {
        batchSize: 1,
        ordering: 'fifo',
        leaseTimeoutInMs: 30_000,
      });
      const blockedWhileInFlight = await queue.claim('orders-fifo', {
        batchSize: 2,
        ordering: 'fifo',
      });

      await queue.nack('orders-fifo', [
        {
          position: claim1!.message.metadata.channel.position,
          leaseToken: claim1!.leaseToken,
          delayInMs: 10_000,
        },
      ]);
      const blockedWhileNacked = await queue.claim('orders-fifo', {
        batchSize: 2,
        ordering: 'fifo',
      });

      await queue.ack('orders-fifo', [
        {
          position: claim2!.message.metadata.channel.position,
          leaseToken: claim2!.leaseToken,
        },
      ]);
      const nextOrder2 = await queue.claim('orders-fifo', {
        batchSize: 2,
        ordering: 'fifo',
      });

      clock.advanceBy(10_000);
      const [reclaimedOrder1] = await queue.claim('orders-fifo', {
        batchSize: 1,
        ordering: 'fifo',
      });
      await queue.ack('orders-fifo', [
        {
          position: reclaimedOrder1!.message.metadata.channel.position,
          leaseToken: reclaimedOrder1!.leaseToken,
        },
      ]);
      const [nextOrder1] = await queue.claim('orders-fifo', {
        batchSize: 1,
        ordering: 'fifo',
      });

      // Then
      assertEqual(11, claim1!.message.data.total);
      assertEqual(21, claim2!.message.data.total);
      assertEqual(0, blockedWhileInFlight.length);
      assertEqual(0, blockedWhileNacked.length);
      assertEqual(1, nextOrder2.length);
      assertEqual(22, nextOrder2[0]!.message.data.total);
      assertEqual(11, reclaimedOrder1!.message.data.total);
      assertEqual(12, nextOrder1!.message.data.total);
    });
  });

  describe('nack backoff calculation', () => {
    it('grows exponentially by receiveCount and clamps at maxDelayInMs', () => {
      // Given
      const options = {
        initialDelayInMs: 1_000,
        factor: 2,
        maxDelayInMs: 3_500,
        randomize: false,
      };

      // When
      const first = calculateNackBackoff(1, options);
      const second = calculateNackBackoff(2, options);
      const third = calculateNackBackoff(3, options);

      // Then
      assertEqual(1_000, first);
      assertEqual(2_000, second);
      assertEqual(3_500, third);
    });

    it('scales the delay within [0.5, 1.0] when randomize is enabled', () => {
      // Given
      const options = {
        initialDelayInMs: 1_000,
        factor: 2,
        maxDelayInMs: 60_000,
        randomize: true,
      };

      // When
      const lower = calculateNackBackoff(2, options, () => 0);
      const upper = calculateNackBackoff(2, options, () => 1);

      // Then
      assertEqual(1_000, lower);
      assertEqual(2_000, upper);
    });
  });

  describe('type contracts', () => {
    it('keeps streamPosition required on ReadEvent and globalPosition optional on QueueMessageMetadata', () => {
      expectTypeOf<
        ReadEvent<OrderPlaced>['metadata']['streamPosition']
      >().toEqualTypeOf<bigint>();
      expectTypeOf<QueueMessageMetadata['globalPosition']>().toEqualTypeOf<
        GlobalPosition | undefined
      >();
      expectTypeOf<QueueMessageMetadata['streamPosition']>().toEqualTypeOf<
        bigint | undefined
      >();
    });

    it('forbids mutually exclusive MoveQueueMessagesOptions and EnqueueQueueMessagesOptions at compile time', () => {
      // @ts-expect-error positions and limit are mutually exclusive
      const invalidMove: MoveQueueMessagesOptions = {
        positions: ['0000000000000000001'],
        limit: 10,
      };
      // @ts-expect-error delayInMs and deliverAt are mutually exclusive
      const invalidEnqueue: EnqueueQueueMessagesOptions = {
        delayInMs: 1_000,
        deliverAt: new Date(1_700_000_000_000),
      };
      // @ts-expect-error delayInMs is forbidden on type: 'stream'
      const invalidStreamDelay: EnqueueQueueMessagesOptions = {
        type: 'stream',
        delayInMs: 1_000,
      };
      assertTrue(invalidMove !== undefined);
      assertTrue(invalidEnqueue !== undefined);
      assertTrue(invalidStreamDelay !== undefined);
    });
  });
});
