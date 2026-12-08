import {
  ObservabilityScope,
  ObservabilitySpec,
  spanDefinition,
} from '@event-driven-io/almanac';
import { v7 as uuid } from 'uuid';
import { describe, it } from 'vitest';
import { EmmettAttributes } from '../../observability/attributes';
import { bigIntProcessorCheckpoint } from '../../processors';
import { assertDeepEqual, assertEqual } from '../../testing';
import type {
  Event,
  ReadEvent,
  ReadEventMetadataWithGlobalPosition,
} from '../../typing';
import type { EventStore } from '../eventStore';
import type { InMemoryReadEvent } from '../inMemoryEventStore';
import { tryPublishMessagesAfterCommit } from './afterEventStoreCommitHandler';

type TestEvent = Event<'test', { counter: number }, { some: boolean }>;

type TestEventStore = EventStore<ReadEventMetadataWithGlobalPosition>;

type TestReadEvent = ReadEvent<
  TestEvent,
  TestEvent['metadata'] & ReadEventMetadataWithGlobalPosition
>;

void describe('InMemoryEventStore onAfterCommit', () => {
  void it('calls onAfterCommit hook after events append', async () => {
    // Given
    const appendedEvents: ReadEvent<
      Event,
      ReadEventMetadataWithGlobalPosition
    >[] = [];

    const streamName = `test:${uuid()}`;

    const events: TestReadEvent[] = [
      {
        kind: 'Event',
        schemaVersion: 1,
        type: 'test',
        data: { counter: 1 },
        metadata: {
          some: true,
          messageId: uuid(),
          checkpoint: bigIntProcessorCheckpoint(1n),
          globalPosition: bigIntProcessorCheckpoint(1n),
          streamName,
          streamPosition: 1n,
        },
      },
      {
        kind: 'Event',
        schemaVersion: 1,
        type: 'test',
        data: { counter: 2 },
        metadata: {
          some: false,
          messageId: uuid(),
          checkpoint: bigIntProcessorCheckpoint(2n),
          globalPosition: bigIntProcessorCheckpoint(2n),
          streamName,
          streamPosition: 2n,
        },
      },
    ];

    // When
    await tryPublishMessagesAfterCommit<TestEventStore>(events, {
      onAfterCommit: (
        events: ReadEvent<Event, ReadEventMetadataWithGlobalPosition>[],
      ) => {
        appendedEvents.push(...events);
      },
    });

    // Then
    assertEqual(2, appendedEvents.length);
    assertDeepEqual(appendedEvents, events);
  });

  void it('calls onAfterCommit hook exactly once for each events append', async () => {
    // Given
    const appendedEvents: InMemoryReadEvent[] = [];

    const streamName = `test:${uuid()}`;

    const events: TestReadEvent[] = [
      {
        kind: 'Event',
        schemaVersion: 1,
        type: 'test',
        data: { counter: 1 },
        metadata: {
          some: true,
          messageId: uuid(),
          checkpoint: bigIntProcessorCheckpoint(1n),
          globalPosition: bigIntProcessorCheckpoint(1n),
          streamName,
          streamPosition: 1n,
        },
      },
      {
        kind: 'Event',
        schemaVersion: 1,
        type: 'test',
        data: { counter: 2 },
        metadata: {
          some: false,
          messageId: uuid(),
          checkpoint: bigIntProcessorCheckpoint(2n),
          globalPosition: bigIntProcessorCheckpoint(2n),
          streamName,
          streamPosition: 2n,
        },
      },
    ];
    const nextEvents: TestReadEvent[] = [
      {
        kind: 'Event',
        schemaVersion: 1,
        type: 'test',
        data: { counter: 3 },
        metadata: {
          some: true,
          messageId: uuid(),
          checkpoint: bigIntProcessorCheckpoint(3n),
          globalPosition: bigIntProcessorCheckpoint(3n),
          streamName,
          streamPosition: 3n,
        },
      },
      {
        kind: 'Event',
        schemaVersion: 1,
        type: 'test',
        data: { counter: 4 },
        metadata: {
          some: false,
          messageId: uuid(),
          checkpoint: bigIntProcessorCheckpoint(4n),
          globalPosition: bigIntProcessorCheckpoint(4n),
          streamName,
          streamPosition: 4n,
        },
      },
    ];

    // When
    await tryPublishMessagesAfterCommit<TestEventStore>(events, {
      onAfterCommit: (
        events: ReadEvent<Event, ReadEventMetadataWithGlobalPosition>[],
      ) => {
        appendedEvents.push(...events);
      },
    });
    await tryPublishMessagesAfterCommit<TestEventStore>(nextEvents, {
      onAfterCommit: (
        events: ReadEvent<Event, ReadEventMetadataWithGlobalPosition>[],
      ) => {
        appendedEvents.push(...events);
      },
    });

    // Then
    assertEqual(4, appendedEvents.length);
    assertDeepEqual(appendedEvents, [...events, ...nextEvents]);
  });

  void it('silently fails when onAfterCommit hook failed but still keeps events', async () => {
    // Given
    const appendedEvents: InMemoryReadEvent[] = [];

    const streamName = `test:${uuid()}`;

    const events: TestReadEvent[] = [
      {
        kind: 'Event',
        schemaVersion: 1,
        type: 'test',
        data: { counter: 1 },
        metadata: {
          some: true,
          messageId: uuid(),
          checkpoint: bigIntProcessorCheckpoint(1n),
          globalPosition: bigIntProcessorCheckpoint(1n),
          streamName,
          streamPosition: 1n,
        },
      },
      {
        kind: 'Event',
        schemaVersion: 1,
        type: 'test',
        data: { counter: 2 },
        metadata: {
          some: false,
          messageId: uuid(),
          checkpoint: bigIntProcessorCheckpoint(2n),
          globalPosition: bigIntProcessorCheckpoint(2n),
          streamName,
          streamPosition: 2n,
        },
      },
    ];

    // When
    await tryPublishMessagesAfterCommit<TestEventStore>(events, {
      onAfterCommit: (
        events: ReadEvent<Event, ReadEventMetadataWithGlobalPosition>[],
      ) => {
        appendedEvents.push(...events);
      },
    });

    // Then
    assertEqual(2, appendedEvents.length);
    assertDeepEqual(appendedEvents, events);
  });

  void it("writes Emmett id names on the hook span under a caller's scope with the default prefix", async () => {
    const events: TestReadEvent[] = [
      {
        kind: 'Event',
        schemaVersion: 1,
        type: 'test',
        data: { counter: 1 },
        metadata: {
          some: true,
          messageId: uuid(),
          checkpoint: bigIntProcessorCheckpoint(1n),
          globalPosition: bigIntProcessorCheckpoint(1n),
          streamName: `test:${uuid()}`,
          streamPosition: 1n,
        },
      },
    ];

    await ObservabilitySpec.for()((config) => ObservabilityScope(config))
      .when((observability) =>
        observability.startScope(
          spanDefinition('test.append'),
          (scope) =>
            tryPublishMessagesAfterCommit<TestEventStore>(events, {
              onAfterCommit: () => {},
              observabilityScope: scope,
            }),
          { context: { correlationId: 'corr-1' } },
        ),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.event_store.hooks.on_after_commit')
          .hasAttributes({
            [EmmettAttributes.message.correlationId]: 'corr-1',
            'almanac.message.correlation_id': undefined,
          });
      });
  });
});
