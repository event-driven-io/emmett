import {
  assertEqual,
  asyncRetry,
  bigIntProcessorCheckpoint,
  type Event,
} from '@event-driven-io/emmett';
import { BACKWARDS, END, type ResolvedEvent } from '@eventstore/db-client';
import { v4 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, it } from 'vitest';
import {
  getSharedEventStoreDB,
  type SharedEventStoreDB,
} from '../../testing/sharedEventStoreDB';
import {
  getEventStoreDBEventStore,
  mapFromESDBEvent,
  type EventStoreDBEventStore,
} from '../eventstoreDBEventStore';
import { $all } from './eventStoreDBEventStoreConsumer';

const withDeadline = { timeout: 30000 };

void describe('EventStoreDB checkpoint mapping', () => {
  let eventStoreDB: SharedEventStoreDB;
  let eventStore: EventStoreDBEventStore;

  beforeAll(() => {
    eventStoreDB = getSharedEventStoreDB();
    eventStore = getEventStoreDBEventStore(eventStoreDB.getClient());
  });

  afterAll(() => eventStore.close());

  const readLastFromAll = async (
    streamName: string,
  ): Promise<ResolvedEvent<GuestStayEvent>> => {
    const stream = eventStoreDB.getClient().readAll({
      direction: BACKWARDS,
      fromPosition: END,
      resolveLinkTos: false,
    });

    for await (const resolvedEvent of stream) {
      if (resolvedEvent.event?.streamId === streamName)
        return resolvedEvent as ResolvedEvent<GuestStayEvent>;
    }

    throw new Error(`Expected to read event from ${streamName} in $all`);
  };

  const readLastFromProjection = async (
    projectionStreamName: string,
    streamName: string,
  ): Promise<ResolvedEvent<GuestStayEvent>> =>
    asyncRetry(
      async () => {
        const stream = eventStoreDB
          .getClient()
          .readStream<GuestStayEvent>(projectionStreamName, {
            direction: BACKWARDS,
            fromRevision: END,
            resolveLinkTos: true,
          });

        for await (const resolvedEvent of stream) {
          if (resolvedEvent.event?.streamId === streamName)
            return resolvedEvent;
        }

        throw new Error(
          `Expected to read event from ${streamName} in ${projectionStreamName}`,
        );
      },
      {
        retries: 100,
        minTimeout: 50,
        factor: 1,
      },
    );

  void it(
    'maps $all checkpoint to resumable global commit position',
    withDeadline,
    async () => {
      const guestId = uuid();
      const streamName = `guestStay-${guestId}`;
      const events: GuestStayEvent[] = [
        { type: 'GuestCheckedIn', data: { guestId } },
        { type: 'GuestCheckedOut', data: { guestId } },
      ];
      const appendResult = await eventStore.appendToStream(streamName, events);

      const resolvedEvent = await readLastFromAll(streamName);
      const mapped = mapFromESDBEvent<GuestStayEvent>(resolvedEvent, {
        stream: $all,
      });

      assertEqual(
        appendResult.lastEventGlobalPosition,
        mapped.metadata.checkpoint,
      );
      assertEqual(
        appendResult.lastEventGlobalPosition,
        mapped.metadata.globalPosition,
      );
    },
  );

  void it(
    'maps category checkpoint to resumable category revision and keeps original global position',
    withDeadline,
    async () => {
      const guestId = uuid();
      const streamName = `guestStay-${guestId}`;
      const events: GuestStayEvent[] = [
        { type: 'GuestCheckedIn', data: { guestId } },
        { type: 'GuestCheckedOut', data: { guestId } },
      ];
      await eventStore.appendToStream(streamName, events);

      const resolvedEvent = await readLastFromProjection(
        '$ce-guestStay',
        streamName,
      );
      const mapped = mapFromESDBEvent<GuestStayEvent>(resolvedEvent, {
        stream: '$ce-guestStay',
        options: { resolveLinkTos: true },
      });

      assertEqual(
        bigIntProcessorCheckpoint(resolvedEvent.link!.revision),
        mapped.metadata.checkpoint,
      );
      assertEqual(
        bigIntProcessorCheckpoint(resolvedEvent.event!.position!.commit),
        mapped.metadata.globalPosition,
      );
      assertEqual(streamName, mapped.metadata.streamName);
    },
  );

  void it(
    'maps event type projection checkpoint to resumable projection revision and keeps original global position',
    withDeadline,
    async () => {
      const guestId = uuid();
      const streamName = `guestStay-${guestId}`;
      const events: GuestStayEvent[] = [
        { type: 'GuestCheckedIn', data: { guestId } },
        { type: 'GuestCheckedOut', data: { guestId } },
      ];
      await eventStore.appendToStream(streamName, events);

      const resolvedEvent = await readLastFromProjection(
        '$et-GuestCheckedOut',
        streamName,
      );
      const mapped = mapFromESDBEvent<GuestStayEvent>(resolvedEvent, {
        stream: '$et-GuestCheckedOut',
        options: { resolveLinkTos: true },
      });

      assertEqual(
        bigIntProcessorCheckpoint(resolvedEvent.link!.revision),
        mapped.metadata.checkpoint,
      );
      assertEqual(
        bigIntProcessorCheckpoint(resolvedEvent.event!.position!.commit),
        mapped.metadata.globalPosition,
      );
      assertEqual(streamName, mapped.metadata.streamName);
      assertEqual('GuestCheckedOut', mapped.type);
    },
  );

  void it(
    'maps regular stream checkpoint to resumable stream revision and keeps global position when available',
    withDeadline,
    async () => {
      const guestId = uuid();
      const streamName = `guestStay-${guestId}`;
      const events: GuestStayEvent[] = [
        { type: 'GuestCheckedIn', data: { guestId } },
        { type: 'GuestCheckedOut', data: { guestId } },
      ];
      const appendResult = await eventStore.appendToStream(streamName, events);

      const stream = eventStoreDB
        .getClient()
        .readStream<GuestStayEvent>(streamName, {
          direction: BACKWARDS,
          fromRevision: END,
          maxCount: 1,
        });

      for await (const resolvedEvent of stream) {
        const mapped = mapFromESDBEvent<GuestStayEvent>(resolvedEvent, {
          stream: streamName,
        });

        assertEqual(
          bigIntProcessorCheckpoint(appendResult.nextExpectedStreamVersion),
          mapped.metadata.checkpoint,
        );
        assertEqual(
          appendResult.lastEventGlobalPosition,
          mapped.metadata.globalPosition,
        );
        assertEqual(
          appendResult.nextExpectedStreamVersion,
          mapped.metadata.streamPosition,
        );
        return;
      }

      throw new Error(`Expected to read event from ${streamName}`);
    },
  );
});

type GuestCheckedIn = Event<'GuestCheckedIn', { guestId: string }>;
type GuestCheckedOut = Event<'GuestCheckedOut', { guestId: string }>;

type GuestStayEvent = GuestCheckedIn | GuestCheckedOut;
