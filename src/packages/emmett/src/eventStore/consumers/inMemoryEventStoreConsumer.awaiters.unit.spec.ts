import { v4 as uuid } from 'uuid';
import { describe, it } from 'vitest';
import { bigIntProcessorCheckpoint } from '../../processors';
import { assertDeepEqual, assertRejects } from '../../testing';
import { asyncAwaiter } from '../../utils/promises';
import type { Event } from '../../typing';
import { getInMemoryEventStore } from '../inMemoryEventStore';
import { Scheduler } from '../../utils';

type GuestStayEvent = Event<
  'GuestCheckedIn' | 'GuestCheckedOut',
  { guestId: string }
>;

const withDeadline = { timeout: 30000 };

void describe('waiting for an in-memory consumer to catch up in a test', () => {
  void it(
    'lets a test append after start and assert once the consumer has caught up',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      await using eventStore = getInMemoryEventStore();

      // Given
      const processed: GuestStayEvent[] = [];
      await using consumer = eventStore.consumer({ scheduler });
      consumer.reactor<GuestStayEvent>({
        processorId: uuid(),
        eachMessage: (event) => {
          processed.push(event);
        },
      });

      const guestId = uuid();
      const events: GuestStayEvent[] = [
        { type: 'GuestCheckedIn', data: { guestId } },
        { type: 'GuestCheckedOut', data: { guestId } },
      ];

      // When
      void consumer.start();
      await consumer.whenStarted();

      await eventStore.appendToStream(`guestStay-${guestId}`, events);

      await scheduler.advanceUntil(consumer.whenCaughtUp());

      // Then
      const { events: stored } = await eventStore.readStream<GuestStayEvent>(
        `guestStay-${guestId}`,
      );
      assertDeepEqual(stored, processed);
    },
  );

  void it(
    'lets a test wait for a specific appended position',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      await using eventStore = getInMemoryEventStore();

      // Given
      const processed: GuestStayEvent[] = [];
      await using consumer = eventStore.consumer({ scheduler });
      consumer.reactor<GuestStayEvent>({
        processorId: uuid(),
        eachMessage: (event) => {
          processed.push(event);
        },
      });

      const guestId = uuid();
      const events: GuestStayEvent[] = [
        { type: 'GuestCheckedIn', data: { guestId } },
        { type: 'GuestCheckedOut', data: { guestId } },
      ];

      // When
      void consumer.start();
      await consumer.whenStarted();

      const appendResult = await eventStore.appendToStream(
        `guestStay-${guestId}`,
        events,
      );

      await scheduler.advanceUntil(
        consumer.whenProcessed(appendResult.lastEventGlobalPosition),
      );

      // Then
      const { events: stored } = await eventStore.readStream<GuestStayEvent>(
        `guestStay-${guestId}`,
      );
      assertDeepEqual(stored, processed);
    },
  );

  void it(
    'fails fast with a clear error instead of hanging when the point is never reached',
    withDeadline,
    async () => {
      await using eventStore = getInMemoryEventStore();

      // Given
      const scheduler = Scheduler.fixed();
      await using consumer = eventStore.consumer({ scheduler });
      consumer.reactor<GuestStayEvent>({
        processorId: uuid(),
        eachMessage: () => {},
      });

      const guestId = uuid();
      await eventStore.appendToStream(`guestStay-${guestId}`, [
        { type: 'GuestCheckedIn', data: { guestId } },
      ]);

      void consumer.start();
      await consumer.whenStarted();

      // When
      await assertRejects(
        // When
        scheduler.advanceUntil(
          consumer.whenProcessed(bigIntProcessorCheckpoint(9_999_999_999n), {
            timeout: 200,
          }),
        ),
      );
    },
  );
  void it(
    'catches up on a fixed scheduler without the test moving time',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      await using eventStore = getInMemoryEventStore();
      const processed: GuestStayEvent[] = [];
      await using consumer = eventStore.consumer({ scheduler });
      consumer.reactor<GuestStayEvent>({
        processorId: uuid(),
        eachMessage: (event) => {
          processed.push(event);
        },
      });
      const guestId = uuid();

      void consumer.start();
      await consumer.whenStarted();
      await eventStore.appendToStream(`guestStay-${guestId}`, [
        { type: 'GuestCheckedIn', data: { guestId } },
      ]);
      await consumer.whenCaughtUp();

      const { events: stored } = await eventStore.readStream<GuestStayEvent>(
        `guestStay-${guestId}`,
      );
      assertDeepEqual(stored, processed);
    },
  );

  void it(
    'runs until no messages are left on a fixed scheduler without the test moving time',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      await using eventStore = getInMemoryEventStore();
      const guestId = uuid();
      await eventStore.appendToStream(`guestStay-${guestId}`, [
        { type: 'GuestCheckedIn', data: { guestId } },
      ]);
      const processed: GuestStayEvent[] = [];
      await using consumer = eventStore.consumer({
        scheduler,
        stopWhen: { noMessagesLeft: true },
      });
      consumer.reactor<GuestStayEvent>({
        processorId: uuid(),
        eachMessage: (event) => {
          processed.push(event);
        },
      });

      await consumer.start();

      const { events: stored } = await eventStore.readStream<GuestStayEvent>(
        `guestStay-${guestId}`,
      );
      assertDeepEqual(stored, processed);
    },
  );

  void it(
    'does not time out a wait while the message is still being handled',
    withDeadline,
    async () => {
      const scheduler = Scheduler.fixed();
      await using eventStore = getInMemoryEventStore();
      const handling = asyncAwaiter<void>();
      const release = asyncAwaiter<void>();
      await using consumer = eventStore.consumer({ scheduler });
      consumer.reactor<GuestStayEvent>({
        processorId: uuid(),
        eachMessage: async () => {
          handling.resolve();
          await release.wait;
        },
      });
      const guestId = uuid();

      void consumer.start();
      await consumer.whenStarted();
      const { lastEventGlobalPosition } = await eventStore.appendToStream(
        `guestStay-${guestId}`,
        [{ type: 'GuestCheckedIn', data: { guestId } }],
      );
      await scheduler.advanceUntil(handling.wait);

      const processed = consumer.whenProcessed(lastEventGlobalPosition, {
        timeout: 100,
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
      release.resolve();

      await processed;
    },
  );
});
