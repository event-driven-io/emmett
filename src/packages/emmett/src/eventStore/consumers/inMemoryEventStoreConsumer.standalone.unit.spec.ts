import {
  noopTracer,
  testObservabilityContextGenerator,
} from '@event-driven-io/almanac';
import { v4 as uuid } from 'uuid';
import { describe, expectTypeOf, it } from 'vitest';
import { inMemoryMessageSource } from '../../consumers';
import type { MessageSource } from '../../consumers';
import { getInMemoryDatabase, type InMemoryDatabase } from '../../database';
import {
  bigIntProcessorCheckpoint,
  inMemoryReactor,
  reactor,
} from '../../processors';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  assertOk,
} from '../../testing';
import type {
  AnyMessage,
  Event,
  ReadEventMetadataWithGlobalPosition,
  RecordedMessage,
} from '../../typing';
import { workflowStreamName } from '../../workflows';
import {
  GroupCheckoutWorkflow,
  type GroupCheckout,
  type GroupCheckoutInput,
  type GroupCheckoutOutput,
  type InitiateGroupCheckout,
  workflowOptions,
} from '../../workflows/workflow.testHelpers';
import type { EventStore } from '../eventStore';
import { getInMemoryEventStore } from '../inMemoryEventStore';
import { inMemorySingleStreamProjection } from '../projections';
import { inMemoryEventStoreConsumer } from './inMemoryEventStoreConsumer';
import { Clock, Scheduler } from '../../utils';

type GuestCheckedIn = Event<'GuestCheckedIn', { guestId: string }>;
type GuestCheckedOut = Event<'GuestCheckedOut', { guestId: string }>;
type GuestStayEvent = GuestCheckedIn | GuestCheckedOut;

type CheckpointDocument = {
  _id: string;
  lastCheckpoint: string | null;
  _version?: bigint;
};

const recorded = <MessageType extends AnyMessage>(
  message: MessageType,
  streamName: string,
  globalPosition: bigint,
): RecordedMessage<MessageType, ReadEventMetadataWithGlobalPosition> =>
  ({
    ...message,
    kind: message.kind ?? 'Event',
    metadata: {
      checkpoint: bigIntProcessorCheckpoint(globalPosition),
      globalPosition: bigIntProcessorCheckpoint(globalPosition),
      streamName,
      streamPosition: globalPosition,
      messageId: uuid(),
    },
  }) as unknown as RecordedMessage<
    MessageType,
    ReadEventMetadataWithGlobalPosition
  >;

const checkpointIn = (database: InMemoryDatabase, processorId: string) =>
  database
    .collection<CheckpointDocument>('emt_processor_checkpoints')
    .findOne((d) => d._id === processorId);

void describe('In-memory event store consumer with injected message source', () => {
  const guestId = uuid();
  const streamName = `guestStay-${guestId}`;
  const events: GuestStayEvent[] = [
    { type: 'GuestCheckedIn', data: { guestId } },
    { type: 'GuestCheckedOut', data: { guestId } },
  ];
  const lastCheckpoint = bigIntProcessorCheckpoint(BigInt(events.length));

  const recordedEvents = () =>
    events.map((event, index) =>
      recorded(event, streamName, BigInt(index + 1)),
    );

  const injectedSource = (): {
    source: MessageSource<GuestStayEvent, ReadEventMetadataWithGlobalPosition>;
    closes: () => number;
    messages: RecordedMessage<
      GuestStayEvent,
      ReadEventMetadataWithGlobalPosition
    >[];
  } => {
    let closes = 0;
    const messages = recordedEvents();
    const source = inMemoryMessageSource<
      GuestStayEvent,
      ReadEventMetadataWithGlobalPosition
    >({ messages });

    return {
      source: {
        ...source,
        close: () => {
          closes++;
          return Promise.resolve();
        },
      },
      closes: () => closes,
      messages,
    };
  };

  const storeWithoutDatabase = (): EventStore => {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { database, ...store } = getInMemoryEventStore();
    return store;
  };

  void it('creates a not-started consumer', async () => {
    await using consumer = inMemoryEventStoreConsumer({
      source: injectedSource().source,
      messageStore: getInMemoryEventStore(),
    });

    assertFalse(consumer.isRunning);
  });

  void it('handles messages read from the injected source', async () => {
    const scheduler = Scheduler.fixed();
    const { source, messages } = injectedSource();
    const result: GuestStayEvent[] = [];

    await using consumer = inMemoryEventStoreConsumer<GuestStayEvent>({
      scheduler,
      source,
      messageStore: getInMemoryEventStore(),
    });
    consumer.reactor<GuestStayEvent>({
      processorId: uuid(),
      eachMessage: (event) => {
        result.push(event);
      },
    });

    void consumer.start();

    await scheduler.advanceUntil(consumer.whenCaughtUp());

    assertDeepEqual(messages, result);
  });

  void it('does NOT close the injected source when consumer is closed', async () => {
    const scheduler = Scheduler.fixed();
    const { source, closes } = injectedSource();

    await using consumer = inMemoryEventStoreConsumer<GuestStayEvent>({
      scheduler,
      source,
      messageStore: getInMemoryEventStore(),
    });
    consumer.reactor<GuestStayEvent>({
      processorId: uuid(),
      eachMessage: () => {},
    });

    void consumer.start();
    await scheduler.advanceUntil(consumer.whenCaughtUp());
    await consumer.close();

    assertEqual(0, closes());
  });

  void it('calls the onClose hook when the consumer is closed', async () => {
    const scheduler = Scheduler.fixed();
    const { source } = injectedSource();
    let hookCalls = 0;

    await using consumer = inMemoryEventStoreConsumer<GuestStayEvent>({
      scheduler,
      source,
      messageStore: getInMemoryEventStore(),
      hooks: {
        onClose: () => {
          hookCalls++;
          return Promise.resolve();
        },
      },
    });
    consumer.reactor<GuestStayEvent>({
      processorId: uuid(),
      eachMessage: () => {},
    });

    void consumer.start();
    await scheduler.advanceUntil(consumer.whenCaughtUp());
    await consumer.close();

    assertEqual(1, hookCalls);
  });

  void it('registers an existing processor through reactor', async () => {
    const { source } = injectedSource();
    const processor = reactor<GuestStayEvent>({
      processorId: uuid(),
      checkpoints: 'DISABLED',
      eachMessage: () => {},
    });
    await using consumer = inMemoryEventStoreConsumer<GuestStayEvent>({
      source,
      messageStore: getInMemoryEventStore(),
    });

    const registered = consumer.reactor(processor);

    assertEqual(processor, registered);
    assertEqual(processor, consumer.processors[0]);
    await consumer.close();
  });

  void it('requires source and messageStore', () => {
    const createWithoutRequiredOptions = () => {
      // @ts-expect-error source is required
      inMemoryEventStoreConsumer({ messageStore: getInMemoryEventStore() });
      // @ts-expect-error messageStore is required
      inMemoryEventStoreConsumer({ source: injectedSource().source });
    };

    expectTypeOf(createWithoutRequiredOptions).toBeFunction();
  });

  void it('projector uses the message store database for read model and checkpoint', async () => {
    const scheduler = Scheduler.fixed();
    const { source } = injectedSource();
    await using messageStore = getInMemoryEventStore();
    const processorId = uuid();

    await using consumer = inMemoryEventStoreConsumer<GuestStayEvent>({
      scheduler,
      source,
      messageStore,
    });
    consumer.projector<GuestStayEvent>({
      processorId,
      projection: inMemorySingleStreamProjection({
        collectionName: 'guestSummaries',
        canHandle: ['GuestCheckedIn', 'GuestCheckedOut'],
        initialState: () => ({ events: 0 }),
        evolve: (document: { events: number }) => ({
          events: document.events + 1,
        }),
      }),
    });

    void consumer.start();

    await scheduler.advanceUntil(consumer.whenCaughtUp());

    const summary = await messageStore.database
      .collection('guestSummaries')
      .findOne((d) => d._id === streamName);
    assertDeepEqual({ _id: streamName, _version: 2n, events: 2 }, summary);

    const checkpoint = await checkpointIn(messageStore.database, processorId);
    assertDeepEqual(
      {
        _id: processorId,
        lastCheckpoint,
        _version: 1n,
      },
      checkpoint,
    );
  });

  void it('reactor with its own database keeps it', async () => {
    const scheduler = Scheduler.fixed();
    const { source } = injectedSource();
    await using messageStore = getInMemoryEventStore();
    const ownDatabase = getInMemoryDatabase();
    const processorId = uuid();

    await using consumer = inMemoryEventStoreConsumer<GuestStayEvent>({
      scheduler,
      source,
      messageStore,
    });
    consumer.reactor<GuestStayEvent>({
      processorId,
      connectionOptions: { database: ownDatabase },
      eachMessage: () => {},
    });

    void consumer.start();

    await scheduler.advanceUntil(consumer.whenCaughtUp());

    assertDeepEqual(
      {
        _id: processorId,
        lastCheckpoint,
        _version: 1n,
      },
      await checkpointIn(ownDatabase, processorId),
    );
    assertEqual(null, await checkpointIn(messageStore.database, processorId));
  });

  void it('non in-memory messageStore leaves reactors on their own fresh database', async () => {
    const scheduler = Scheduler.fixed();
    const { source } = injectedSource();
    const processorId = uuid();

    await using consumer = inMemoryEventStoreConsumer<GuestStayEvent>({
      scheduler,
      source,
      messageStore: storeWithoutDatabase(),
    });
    const processor = consumer.reactor<GuestStayEvent>({
      processorId,
      eachMessage: () => {},
    });

    void consumer.start();

    await scheduler.advanceUntil(consumer.whenCaughtUp());

    assertDeepEqual(
      {
        _id: processorId,
        lastCheckpoint,
        _version: 1n,
      },
      await checkpointIn(processor.database, processorId),
    );
  });

  void it('built processor keeps its own storage and sees the session message store', async () => {
    const scheduler = Scheduler.fixed();
    const { source, messages } = injectedSource();
    const forwardedMessageIds = [uuid(), uuid()];
    const correlationId = uuid();
    const traceId = uuid();
    const spanId = uuid();
    const appendedAt = new Date('2026-12-09T10:00:00Z');
    await using messageStore = getInMemoryEventStore({
      observability: {
        tracer: noopTracer(),
        contextGenerator: testObservabilityContextGenerator({
          traceIds: uuid(),
          spanIds: uuid(),
          messageIds: forwardedMessageIds,
        }),
      },
      clock: { now: () => appendedAt.getTime() },
    });
    const processorId = uuid();
    const forwardedStreamName = `forwarded-${uuid()}`;

    const processor = inMemoryReactor<GuestStayEvent>({
      processorId,
      observability: {
        tracer: noopTracer(),
        contextGenerator: testObservabilityContextGenerator({
          traceIds: traceId,
          spanIds: spanId,
          correlationIds: correlationId,
        }),
      },
      eachMessage: async (event, context) => {
        await context.session.messageStore.appendToStream(forwardedStreamName, [
          { type: event.type, data: event.data },
        ]);
      },
    });
    await using consumer = inMemoryEventStoreConsumer<GuestStayEvent>({
      scheduler,
      source,
      messageStore,
    });
    consumer.reactor(processor);

    void consumer.start();

    await scheduler.advanceUntil(consumer.whenCaughtUp());

    assertDeepEqual(
      {
        _id: processorId,
        lastCheckpoint,
        _version: 1n,
      },
      await checkpointIn(processor.database, processorId),
    );
    assertEqual(null, await checkpointIn(messageStore.database, processorId));

    const { events: forwarded } =
      await messageStore.readStream<GuestStayEvent>(forwardedStreamName);
    assertDeepEqual(
      events.map((event, index) => {
        const position = BigInt(index + 1);
        return {
          ...event,
          kind: 'Event' as const,
          schemaVersion: 1 as const,
          metadata: {
            streamName: forwardedStreamName,
            messageId: forwardedMessageIds[index]!,
            streamPosition: position,
            globalPosition: bigIntProcessorCheckpoint(position),
            checkpoint: bigIntProcessorCheckpoint(position),
            correlationId,
            causationId: messages[index]!.metadata.messageId,
            traceId,
            spanId,
            timestamp: appendedAt,
          },
        };
      }),
      forwarded,
    );
  });

  void it('treats a message store with a database member as an in-memory store', async () => {
    const scheduler = Scheduler.fixed();
    const { source } = injectedSource();
    const database = getInMemoryDatabase();
    const processorId = uuid();

    await using consumer = inMemoryEventStoreConsumer<GuestStayEvent>({
      scheduler,
      source,
      messageStore: { ...storeWithoutDatabase(), database } as EventStore,
    });
    consumer.reactor<GuestStayEvent>({
      processorId,
      eachMessage: () => {},
    });

    void consumer.start();

    await scheduler.advanceUntil(consumer.whenCaughtUp());

    assertDeepEqual(
      {
        _id: processorId,
        lastCheckpoint,
        _version: 1n,
      },
      await checkpointIn(database, processorId),
    );
  });

  void describe('workflow processor', () => {
    const groupCheckoutId = uuid();
    const guestStayAccountId = uuid();
    const now = Clock.nowDate();
    const initiate: InitiateGroupCheckout = {
      type: 'InitiateGroupCheckout',
      kind: 'Command',
      data: {
        groupCheckoutId,
        clerkId: 'clerk-1',
        guestStayAccountIds: [guestStayAccountId],
        now,
      },
    };

    const workflowInput = () =>
      recorded(initiate, `groupCheckout-${groupCheckoutId}`, 1n);

    const workflowSource = (
      input: RecordedMessage<
        InitiateGroupCheckout,
        ReadEventMetadataWithGlobalPosition
      > = workflowInput(),
    ) =>
      inMemoryMessageSource<
        GroupCheckoutInput | GroupCheckoutOutput,
        ReadEventMetadataWithGlobalPosition
      >({ messages: [input] });

    void it('workflow output goes to the given message store', async () => {
      const scheduler = Scheduler.fixed();
      const outputMessageIds = [uuid(), uuid(), uuid()];
      const correlationId = uuid();
      const traceId = uuid();
      const spanId = uuid();
      const appendedAt = new Date('2026-12-09T10:00:00Z');
      await using messageStore = getInMemoryEventStore({
        observability: {
          tracer: noopTracer(),
          contextGenerator: testObservabilityContextGenerator({
            traceIds: uuid(),
            spanIds: uuid(),
            messageIds: outputMessageIds,
          }),
        },
        clock: { now: () => appendedAt.getTime() },
      });
      const input = workflowInput();
      await using consumer = inMemoryEventStoreConsumer({
        scheduler,
        source: workflowSource(input),
        messageStore,
      });
      consumer.workflowProcessor<
        GroupCheckoutInput,
        GroupCheckout,
        GroupCheckoutOutput
      >({
        ...workflowOptions,
        processorId: uuid(),
        observability: {
          tracer: noopTracer(),
          contextGenerator: testObservabilityContextGenerator({
            traceIds: traceId,
            spanIds: spanId,
            correlationIds: correlationId,
          }),
        },
      });

      void consumer.start();

      await scheduler.advanceUntil(consumer.whenCaughtUp());

      const workflowStream = workflowStreamName({
        workflowName: GroupCheckoutWorkflow.name,
        workflowId: groupCheckoutId,
      });
      const { events: output } = await messageStore.readStream(workflowStream);

      const stored = (
        index: number,
        type: string,
        kind: 'Command' | 'Event',
        data: unknown,
        metadata: Record<string, unknown>,
      ) => {
        const position = BigInt(index + 1);
        return {
          type,
          data,
          kind,
          schemaVersion: 1,
          metadata: {
            ...metadata,
            streamName: workflowStream,
            messageId: outputMessageIds[index],
            streamPosition: position,
            globalPosition: bigIntProcessorCheckpoint(position),
            checkpoint: bigIntProcessorCheckpoint(position),
            correlationId,
            causationId: input.metadata.messageId,
            traceId,
            spanId,
            timestamp: appendedAt,
          },
        };
      };

      assertDeepEqual<unknown>(
        [
          stored(
            0,
            'GroupCheckoutWorkflow:InitiateGroupCheckout',
            'Command',
            initiate.data,
            {
              originalMessageId: input.metadata.messageId,
              input: true,
              action: 'InitiatedBy',
            },
          ),
          stored(
            1,
            'GroupCheckoutInitiated',
            'Event',
            {
              groupCheckoutId,
              guestStayAccountIds: [guestStayAccountId],
              initiatedAt: now,
              clerkId: 'clerk-1',
            },
            { action: 'Published' },
          ),
          stored(
            2,
            'CheckOut',
            'Command',
            { guestStayAccountId, groupCheckoutId },
            { now, action: 'Sent' },
          ),
        ],
        output,
      );
    });

    void it('workflow checkpoint is in messageStore.database', async () => {
      const scheduler = Scheduler.fixed();
      await using messageStore = getInMemoryEventStore();
      const processorId = uuid();
      await using consumer = inMemoryEventStoreConsumer({
        scheduler,
        source: workflowSource(),
        messageStore,
      });
      consumer.workflowProcessor<
        GroupCheckoutInput,
        GroupCheckout,
        GroupCheckoutOutput
      >({ ...workflowOptions, processorId });

      void consumer.start();

      await scheduler.advanceUntil(consumer.whenCaughtUp());

      const checkpoint = await checkpointIn(messageStore.database, processorId);
      assertOk(checkpoint);
      assertDeepEqual(
        {
          _id: processorId,
          lastCheckpoint: bigIntProcessorCheckpoint(1n),
          _version: 1n,
        },
        checkpoint,
      );
    });
  });
});
