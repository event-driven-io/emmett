import { EmmettTelemetryNaming, Scheduler } from '@event-driven-io/emmett';
import { ObservabilitySpec } from '@event-driven-io/almanac';
import {
  assertDeepEqual,
  assertEqual,
  assertFalse,
  asyncAwaiter,
  asyncRetry,
  bigIntProcessorCheckpoint,
  EmmettAttributes,
  EmmettMetrics,
  EmmettSpans,
  MessagingAttributes,
  parseBigIntProcessorCheckpoint,
  type Event,
  type ProcessorCheckpoint,
  type RecordedMessage,
  testObservabilityContextGenerator,
} from '@event-driven-io/emmett';
import { BACKWARDS, END, EventStoreDBClient } from '@eventstore/db-client';
import { v4 as uuid } from 'uuid';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  inject,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import {
  getSharedEventStoreDB,
  type SharedEventStoreDB,
} from '../../testing/sharedEventStoreDB';
import {
  getEventStoreDBEventStore,
  type EventStoreDBEventStore,
} from '../eventstoreDBEventStore';
import {
  $all,
  eventStoreDBEventStoreConsumer,
  type EventStoreDBEventStoreConsumerType,
  type EventStoreDBReactorFactoryOptions,
} from './eventStoreDBEventStoreConsumer';
import { eventStoreDBReactor } from './eventStoreDBProcessor';

const withDeadline = { timeout: 30000 };

const withoutSubscriptionCheckpoint = (events: Event[]) =>
  events.map((event) => {
    const {
      metadata: { checkpoint: _checkpoint, ...metadata },
      ...rest
    } = event as RecordedMessage;
    return { ...rest, metadata };
  });

void describe('EventStoreDB event store started consumer', () => {
  let eventStoreDB: SharedEventStoreDB;
  let connectionString: string;
  let eventStore: EventStoreDBEventStore;

  beforeAll(() => {
    eventStoreDB = getSharedEventStoreDB();
    connectionString = eventStoreDB.connectionString;
    eventStore = getEventStoreDBEventStore(eventStoreDB.getClient());
  });

  afterAll(() => eventStore.close());

  const consumeFrom: [
    string,
    (streamName: string) => EventStoreDBEventStoreConsumerType,
  ][] = [
    ['all', () => ({ stream: $all })],
    ['stream', (streamName) => ({ stream: streamName })],
    [
      'category',
      () => ({ stream: '$ce-guestStay', options: { resolveLinkTos: true } }),
    ],
  ];

  const waitForProjectionToCommit = async (
    from: EventStoreDBEventStoreConsumerType,
    expectedGlobalPosition: ProcessorCheckpoint,
  ): Promise<void> => {
    if (from.stream === $all || !from.options?.resolveLinkTos) return;

    const expected = parseBigIntProcessorCheckpoint(expectedGlobalPosition);

    await asyncRetry(
      async () => {
        const stream = eventStoreDB.getClient().readStream(from.stream, {
          direction: BACKWARDS,
          fromRevision: END,
          maxCount: 1,
          ...from.options,
        });

        for await (const resolvedEvent of stream) {
          const actual = resolvedEvent.event?.position?.commit;
          if (actual !== undefined && actual >= expected) return;
        }

        throw new Error(
          `Projection stream ${from.stream} has not reached global position ${expectedGlobalPosition}`,
        );
      },
      { retries: 300, minTimeout: 50, factor: 1 },
    );
  };

  const appendAndWaitForProjection = async (
    from: EventStoreDBEventStoreConsumerType,
    streamName: string,
    events: GuestStayEvent[],
  ): Promise<void> => {
    const result = await eventStore.appendToStream(streamName, events);
    await waitForProjectionToCommit(from, result.lastEventGlobalPosition);
  };

  const appendGuestCheckedIn = async () => {
    const streamName = `guestStay-${uuid()}`;
    const { lastEventGlobalPosition } = await eventStore.appendToStream(
      streamName,
      [{ type: 'GuestCheckedIn', data: { guestId: uuid() } }],
    );
    return { streamName, lastEventGlobalPosition };
  };

  void describe('observability', () => {
    const given = ObservabilitySpec.for({ naming: EmmettTelemetryNaming });

    void it(
      'processor lifecycle logs and spans reach the configured observability',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const processorId = uuid();
        const { streamName, lastEventGlobalPosition } =
          await appendGuestCheckedIn();

        await given((observability) => {
          const consumer = eventStoreDBEventStoreConsumer({
            scheduler,
            connectionString,
            from: { stream: streamName },
            observability,
          });
          consumer.reactor<GuestStayEvent>({
            processorId,
            stopAfter: (event) =>
              event.metadata.globalPosition === lastEventGlobalPosition,
            eachMessage: () => {},
          });
          return consumer;
        })
          .when((consumer) => scheduler.advanceUntil(consumer.start()))
          .then(({ spans }) => {
            spans
              .hasSingleSpanNamed(EmmettSpans.processor.start.operation)
              .hasParentSpanNamed(EmmettSpans.consumer.start.operation)
              .logged('info', 'emmett.processor.start.completed', {
                attributes: {
                  [EmmettAttributes.processor.id]: processorId,
                },
              });
            spans
              .hasSingleSpanNamed(EmmettSpans.processor.close.operation)
              .hasParentSpanNamed(EmmettSpans.consumer.stop.operation)
              .logged('info', 'emmett.processor.close.completed', {
                attributes: {
                  [EmmettAttributes.processor.id]: processorId,
                },
              });
          });
      },
    );

    void it(
      'reactor appending through the session message store uses the observability of the store that created the consumer',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const { streamName, lastEventGlobalPosition } =
          await appendGuestCheckedIn();
        const orderStreamName = `order-${uuid()}`;
        const storeMessageId = uuid();
        await using store = getEventStoreDBEventStore(
          eventStoreDB.getClient(),
          {
            observability: {
              contextGenerator: testObservabilityContextGenerator({
                traceIds: 'store-trace',
                spanIds: 'store-span',
                messageIds: storeMessageId,
              }),
            },
          },
        );

        const consumer = store.consumer({
          scheduler,
          from: { stream: streamName },
        });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          stopAfter: (event) =>
            event.metadata.globalPosition === lastEventGlobalPosition,
          eachMessage: async (event, context) => {
            await context.session.messageStore.appendToStream(orderStreamName, [
              { type: 'GuestCheckedOut', data: event.data },
            ]);
          },
        });

        await scheduler.advanceUntil(consumer.start());

        const { events } = await eventStore.readStream(orderStreamName);
        assertEqual(storeMessageId, events[0]?.metadata.messageId);
      },
    );

    void it(
      'reactor with its own client appends through its own store, not the store that created the consumer',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const { streamName, lastEventGlobalPosition } =
          await appendGuestCheckedIn();
        const orderStreamName = `order-${uuid()}`;
        const storeMessageId = uuid();
        const reactorClient = eventStoreDB.getClient();
        await using store = getEventStoreDBEventStore(
          eventStoreDB.getClient(),
          {
            observability: {
              contextGenerator: testObservabilityContextGenerator({
                traceIds: 'store-trace',
                spanIds: 'store-span',
                messageIds: storeMessageId,
              }),
            },
          },
        );

        const consumer = store.consumer({
          scheduler,
          from: { stream: streamName },
        });
        consumer.reactor(
          eventStoreDBReactor<GuestStayEvent>({
            processorId: uuid(),
            client: reactorClient,
            stopAfter: (event) =>
              event.metadata.globalPosition === lastEventGlobalPosition,
            eachMessage: async (event, context) => {
              await context.session.messageStore.appendToStream(
                orderStreamName,
                [{ type: 'GuestCheckedOut', data: event.data }],
              );
            },
          }),
        );

        onTestFinished(async () => {
          await reactorClient.dispose();
        });

        await scheduler.advanceUntil(consumer.start());

        const { events } = await eventStore.readStream(orderStreamName);
        assertEqual(1, events.length);
        assertFalse(events[0]?.metadata.messageId === storeMessageId);
      },
    );

    void it(
      'a consumer with no observability configured logs nothing',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const { streamName, lastEventGlobalPosition } =
          await appendGuestCheckedIn();
        const outputs = [
          vi.spyOn(console, 'log').mockImplementation(() => {}),
          vi.spyOn(console, 'info').mockImplementation(() => {}),
          vi.spyOn(console, 'warn').mockImplementation(() => {}),
          vi.spyOn(console, 'error').mockImplementation(() => {}),
          vi.spyOn(console, 'debug').mockImplementation(() => {}),
          vi.spyOn(process.stdout, 'write').mockImplementation(() => true),
          vi.spyOn(process.stderr, 'write').mockImplementation(() => true),
        ];

        onTestFinished(() => outputs.forEach((o) => o.mockRestore()));

        await using consumer = eventStoreDBEventStoreConsumer({
          scheduler,
          connectionString,
          from: { stream: streamName },
        });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          stopAfter: (event) =>
            event.metadata.globalPosition === lastEventGlobalPosition,
          eachMessage: () => {},
        });

        await scheduler.advanceUntil(consumer.start());

        const calls = outputs.reduce((sum, o) => sum + o.mock.calls.length, 0);

        assertEqual(0, calls);
      },
    );
  });

  void describe('messaging destination and lag', () => {
    const given = ObservabilitySpec.for({ naming: EmmettTelemetryNaming });
    const M = MessagingAttributes;
    const S = EmmettSpans;
    const lag = EmmettMetrics.processor.lag.count.name;
    const lagDuration = EmmettMetrics.processor.lag.duration.name;
    const appendedAt = new Date('2026-12-09T10:00:00Z');
    let processorId: string;

    beforeEach(() => {
      processorId = `guest-summary-${uuid()}`;
    });

    const appendGuests = async (
      streamName: string,
      count: number,
      store = eventStore,
    ) => {
      for (let i = 0; i < count; i++)
        await store.appendToStream(streamName, [
          { type: 'GuestCheckedIn', data: { guestId: uuid() } },
        ]);
    };

    const pausedAt = (revision: bigint) => {
      const reached = asyncAwaiter();
      const release = asyncAwaiter();
      return {
        reached: reached.wait,
        release: () => release.resolve(),
        eachMessage: async (event: RecordedMessage<GuestStayEvent>) => {
          if (event.metadata.streamPosition === revision) {
            reached.resolve();
            await release.wait;
          }
        },
      };
    };

    const handledFrom = (
      from: EventStoreDBEventStoreConsumerType,
      streamName: string,
      scheduler: Scheduler,
    ) =>
      given((observability) => {
        const consumer = eventStoreDBEventStoreConsumer({
          scheduler,
          connectionString,
          from,
          observability,
        });
        consumer.reactor<GuestStayEvent>({
          processorId,
          stopAfter: (event) => event.metadata.streamName === streamName,
          eachMessage: () => {},
        });
        return consumer;
      });

    void it(
      'records $all on the batch and message spans of a consumer subscribed to $all',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const { streamName } = await appendGuestCheckedIn();

        await handledFrom({ stream: $all }, streamName, scheduler)
          .when((consumer) => scheduler.advanceUntil(consumer.start()))
          .then(({ spans }) => {
            spans
              .haveSpansNamed(`${S.processor.handle.operation} ${processorId}`)
              .haveAttributes({
                [M.destination.name]: '$all',
                [M.destination.partition.id]: undefined,
              });
            spans
              .haveSpansNamed(
                `${S.processor.message.handle.operation} GuestCheckedIn`,
              )
              .haveAttributes({ [M.destination.name]: '$all' });
          });
      },
    );

    void it(
      'records the subscribed stream on the batch and message spans of a consumer subscribed to one stream',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const { streamName } = await appendGuestCheckedIn();

        await handledFrom({ stream: streamName }, streamName, scheduler)
          .when((consumer) => scheduler.advanceUntil(consumer.start()))
          .then(({ spans }) => {
            spans
              .hasSingleSpanNamed(
                `${S.processor.handle.operation} ${processorId}`,
              )
              .hasAttributes({ [M.destination.name]: streamName });
            spans
              .hasSingleSpanNamed(
                `${S.processor.message.handle.operation} GuestCheckedIn`,
              )
              .hasAttributes({ [M.destination.name]: streamName });
          });
      },
    );

    void it(
      'counts the revisions a consumer of one stream still has to handle when metrics are collected',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const streamName = `guestStay-${uuid()}`;
        const handling = pausedAt(2n);
        await appendGuests(streamName, 2);

        await given((observability) => {
          const consumer = eventStoreDBEventStoreConsumer({
            scheduler,
            connectionString,
            from: { stream: streamName },
            observability,
          });
          consumer.reactor<GuestStayEvent>({
            processorId,
            eachMessage: handling.eachMessage,
          });
          return consumer;
        })
          .when(async (consumer, { meter }) => {
            void consumer.start();
            await consumer.whenProcessed(bigIntProcessorCheckpoint(1n));
            await appendGuests(streamName, 3);
            await scheduler.advanceUntil(handling.reached);
            await meter.collect();
            handling.release();
            await consumer.stop();
          })
          .then(({ metrics }) =>
            metrics
              .haveGaugeNamed(lag)
              .recordedValues([3])
              .hasAttributes({
                [EmmettAttributes.processor.id]: processorId,
              })
              .hasUnit('{message}'),
          );
      },
    );

    void it(
      'counts every revision for a consumer of one stream that has not handled a message yet',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const streamName = `guestStay-${uuid()}`;
        const handling = pausedAt(0n);
        await appendGuests(streamName, 5);

        await given((observability) => {
          const consumer = eventStoreDBEventStoreConsumer({
            scheduler,
            connectionString,
            from: { stream: streamName },
            observability,
          });
          consumer.reactor<GuestStayEvent>({
            processorId,
            eachMessage: handling.eachMessage,
          });
          return consumer;
        })
          .when(async (consumer, { meter }) => {
            void consumer.start();
            await scheduler.advanceUntil(handling.reached);
            await meter.collect();
            handling.release();
            await consumer.stop();
          })
          .then(({ metrics }) =>
            metrics.haveGaugeNamed(lag).recordedValues([5]),
          );
      },
    );

    void it(
      'records how long ago the last handled message was appended, by the processor clock',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const streamName = `guestStay-${uuid()}`;
        const handling = pausedAt(1n);
        await appendGuests(
          streamName,
          1,
          getEventStoreDBEventStore(eventStoreDB.getClient(), {
            clock: { now: () => appendedAt.getTime() },
          }),
        );

        await given((observability) => {
          const consumer = eventStoreDBEventStoreConsumer({
            scheduler,
            connectionString,
            from: { stream: streamName },
            observability,
          });
          consumer.reactor<GuestStayEvent>({
            processorId,
            clock: { now: () => appendedAt.getTime() + 30_000 },
            eachMessage: handling.eachMessage,
          });
          return consumer;
        })
          .when(async (consumer, { meter }) => {
            void consumer.start();
            await consumer.whenProcessed(bigIntProcessorCheckpoint(0n));
            await appendGuests(streamName, 1);
            await scheduler.advanceUntil(handling.reached);
            await meter.collect();
            handling.release();
            await consumer.stop();
          })
          .then(({ metrics }) =>
            metrics
              .haveGaugeNamed(lagDuration)
              .recordedValues([30])
              .hasAttributes({
                [EmmettAttributes.processor.id]: processorId,
              })
              .hasUnit('s'),
          );
      },
    );

    void it(
      'forwards the store clock to consumers even when clock is undefined',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const streamName = `guestStay-${uuid()}`;
        const handling = pausedAt(1n);
        let storeNow = appendedAt.getTime();
        await using clockedStore = getEventStoreDBEventStore(
          eventStoreDB.getClient(),
          {
            clock: { now: () => storeNow },
          },
        );
        await appendGuests(streamName, 1, clockedStore);
        storeNow = appendedAt.getTime() + 30_000;

        await given((observability) => {
          const consumer = clockedStore.consumer({
            scheduler,
            from: { stream: streamName },
            observability,
            clock: undefined,
          });
          consumer.reactor<GuestStayEvent>({
            processorId,
            eachMessage: handling.eachMessage,
          });
          return consumer;
        })
          .when(async (consumer, { meter }) => {
            void consumer.start();
            await consumer.whenProcessed(bigIntProcessorCheckpoint(0n));
            await appendGuests(streamName, 1);
            await scheduler.advanceUntil(handling.reached);
            await meter.collect();
            handling.release();
            await consumer.stop();
          })
          .then(({ metrics }) =>
            metrics
              .haveGaugeNamed(lagDuration)
              .recordedValues([30])
              .hasAttributes({
                [EmmettAttributes.processor.id]: processorId,
              })
              .hasUnit('s'),
          );
      },
    );

    void it(
      'records no processor lag for a consumer of $all, because its positions are transaction log positions',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const streamName = `guestStay-${uuid()}`;
        await appendGuests(streamName, 1);
        const reached = asyncAwaiter();
        const release = asyncAwaiter();

        await given((observability) => {
          const consumer = eventStoreDBEventStoreConsumer({
            scheduler,
            connectionString,
            from: { stream: $all },
            observability,
          });
          consumer.reactor<GuestStayEvent>({
            processorId,
            stopAfter: (event) => event.metadata.streamName === streamName,
            eachMessage: async (event) => {
              if (event.metadata.streamName !== streamName) return;
              reached.resolve();
              await release.wait;
            },
          });
          return consumer;
        })
          .when(async (consumer, { meter }) => {
            const running = scheduler.advanceUntil(consumer.start());
            await reached.wait;
            await meter.collect();
            const gauges = meter.gauges.map((gauge) => gauge.name);
            release.resolve();
            await running;
            return gauges;
          })
          .then(({ result }) =>
            assertDeepEqual(
              [],
              result.filter((name) => name === lag || name === lagDuration),
            ),
          );
      },
    );
  });

  void describe('message store', () => {
    void it(
      'reactor connected to another server appends there, not to the server of the consumer',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const reactorClient = EventStoreDBClient.connectionString(
          inject('otherEventStoreDBServerConnectionString'),
        );
        await using reactorStore = getEventStoreDBEventStore(reactorClient);
        const { streamName, lastEventGlobalPosition } =
          await appendGuestCheckedIn();
        const orderStreamName = `order-${uuid()}`;

        onTestFinished(() => reactorClient.dispose());

        await using consumer = eventStoreDBEventStoreConsumer({
          scheduler,
          connectionString,
          from: { stream: streamName },
        });
        consumer.reactor(
          eventStoreDBReactor<GuestStayEvent>({
            processorId: uuid(),
            client: reactorClient,
            stopAfter: (event) =>
              event.metadata.globalPosition === lastEventGlobalPosition,
            eachMessage: async (event, context) => {
              await context.session.messageStore.appendToStream(
                orderStreamName,
                [{ type: 'GuestCheckedOut', data: event.data }],
              );
            },
          }),
        );

        await scheduler.advanceUntil(consumer.start());

        const { events: onConsumerServer } =
          await eventStore.readStream(orderStreamName);
        const { events: onReactorServer } =
          await reactorStore.readStream(orderStreamName);
        assertDeepEqual([], onConsumerServer);
        assertDeepEqual(
          ['GuestCheckedOut'],
          onReactorServer.map(({ type }) => type),
        );
      },
    );
  });

  void describe('eachMessage', () => {
    void it(
      `handles all events from $ce stream for subscription to stream`,
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const otherGuestId = uuid();
        const streamName = `guestStay-${otherGuestId}`;
        const otherStreamName = `guestStay-${guestId}`;
        const events: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ];
        await eventStore.appendToStream(streamName, events);
        const appendResult = await eventStore.appendToStream(
          otherStreamName,
          events,
        );

        const result: RecordedMessage<GuestStayEvent>[] = [];

        // When
        await using consumer = eventStoreDBEventStoreConsumer({
          scheduler,
          connectionString,
          from: { stream: '$ce-guestStay', options: { resolveLinkTos: true } },
        });

        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          stopAfter: (event) =>
            event.metadata.globalPosition ===
            appendResult.lastEventGlobalPosition,
          eachMessage: (event) => {
            if (
              event.metadata.streamName === streamName ||
              event.metadata.streamName === otherStreamName
            )
              result.push(event);
          },
        });

        await scheduler.advanceUntil(consumer.start());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        const { events: otherStored } =
          await eventStore.readStream<GuestStayEvent>(otherStreamName);
        assertDeepEqual(
          withoutSubscriptionCheckpoint([...stored, ...otherStored]),
          withoutSubscriptionCheckpoint(result),
        );
      },
    );

    void it(
      `handles ONLY events from single streams for subscription to stream`,
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const otherGuestId = uuid();
        const streamName = `guestStay-${otherGuestId}`;
        const otherStreamName = `guestStay-${guestId}`;
        const events: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ];
        const appendResult = await eventStore.appendToStream(
          streamName,
          events,
        );
        await eventStore.appendToStream(otherStreamName, events);

        const result: GuestStayEvent[] = [];

        // When
        await using consumer = eventStoreDBEventStoreConsumer({
          scheduler,
          connectionString,
          from: { stream: streamName },
        });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          stopAfter: (event) =>
            event.metadata.checkpoint ===
            bigIntProcessorCheckpoint(appendResult.nextExpectedStreamVersion),
          eachMessage: (event) => {
            result.push(event);
          },
        });

        await scheduler.advanceUntil(consumer.start());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(
          withoutSubscriptionCheckpoint(stored),
          withoutSubscriptionCheckpoint(result),
        );
      },
    );

    void it(`handles events SEQUENTIALLY`, { timeout: 15000 }, async () => {
      const scheduler = Scheduler.fixed();
      // Given
      const guestId = uuid();
      const otherGuestId = uuid();
      const streamName = `guestStay-${otherGuestId}`;
      const otherStreamName = `guestStay-${guestId}`;
      const events: NumberRecorded[] = [
        { type: 'NumberRecorded', data: { number: 1 } },
        { type: 'NumberRecorded', data: { number: 2 } },
        { type: 'NumberRecorded', data: { number: 3 } },
        { type: 'NumberRecorded', data: { number: 4 } },
        { type: 'NumberRecorded', data: { number: 5 } },
      ];
      const appendResult = await eventStore.appendToStream(streamName, events);
      await eventStore.appendToStream(otherStreamName, events);

      const result: NumberRecorded[] = [];

      // When
      await using consumer = eventStoreDBEventStoreConsumer({
        scheduler,
        connectionString,
        from: { stream: streamName },
      });
      consumer.reactor<NumberRecorded>({
        processorId: uuid(),
        stopAfter: (event) =>
          event.metadata.checkpoint ===
          bigIntProcessorCheckpoint(appendResult.nextExpectedStreamVersion),
        eachMessage: async (event) => {
          for (let turn = event.data.number; turn < events.length; turn++)
            await new Promise((resolve) => setImmediate(resolve));

          result.push(event);
        },
      });

      await scheduler.advanceUntil(consumer.start());

      const { events: stored } =
        await eventStore.readStream<NumberRecorded>(streamName);
      assertDeepEqual(
        withoutSubscriptionCheckpoint(stored),
        withoutSubscriptionCheckpoint(result),
      );
    });

    void it(
      `stops processing on unhandled error in handler`,
      { timeout: 1500000 },
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const otherGuestId = uuid();
        const streamName = `guestStay-${otherGuestId}`;
        const otherStreamName = `guestStay-${guestId}`;
        const events: NumberRecorded[] = [
          { type: 'NumberRecorded', data: { number: 1 } },
          { type: 'NumberRecorded', data: { number: 2 } },
          { type: 'NumberRecorded', data: { number: 3 } },
          { type: 'NumberRecorded', data: { number: 4 } },
          { type: 'NumberRecorded', data: { number: 5 } },
          { type: 'NumberRecorded', data: { number: 6 } },
          { type: 'NumberRecorded', data: { number: 7 } },
          { type: 'NumberRecorded', data: { number: 8 } },
          { type: 'NumberRecorded', data: { number: 9 } },
          { type: 'NumberRecorded', data: { number: 10 } },
        ];
        const appendResult = await eventStore.appendToStream(
          streamName,
          events,
        );
        await eventStore.appendToStream(otherStreamName, events);

        const result: NumberRecorded[] = [];

        let shouldThrowRandomError = false;

        // When
        await using consumer = eventStoreDBEventStoreConsumer({
          scheduler,
          connectionString,
          from: { stream: streamName },
        });
        consumer.reactor<NumberRecorded>({
          processorId: uuid(),
          stopAfter: (event) =>
            event.metadata.checkpoint ===
            bigIntProcessorCheckpoint(appendResult.nextExpectedStreamVersion),
          eachMessage: (event) => {
            if (shouldThrowRandomError) {
              return Promise.reject(new Error('Random error'));
            }

            result.push(event);

            shouldThrowRandomError = !shouldThrowRandomError;
            return Promise.resolve();
          },
        });

        await scheduler.advanceUntil(consumer.start());

        const { events: stored } =
          await eventStore.readStream<NumberRecorded>(streamName);
        assertDeepEqual(
          withoutSubscriptionCheckpoint(stored.slice(0, 1)),
          withoutSubscriptionCheckpoint(result),
        );
      },
    );

    void it(
      `handles all events from $all streams for subscription to stream`,
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const otherGuestId = uuid();
        const streamName = `guestStay-${otherGuestId}`;
        const otherStreamName = `guestStay-${guestId}`;
        const events: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ];
        await eventStore.appendToStream(streamName, events);
        const appendResult = await eventStore.appendToStream(
          otherStreamName,
          events,
        );

        const result: GuestStayEvent[] = [];

        // When
        await using consumer = eventStoreDBEventStoreConsumer({
          scheduler,
          connectionString,
          from: { stream: $all },
        });

        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          stopAfter: (event) =>
            event.metadata.globalPosition ===
            appendResult.lastEventGlobalPosition,
          eachMessage: (event) => {
            if (
              event.metadata.streamName === streamName ||
              event.metadata.streamName === otherStreamName
            )
              result.push(event);
          },
        });

        await scheduler.advanceUntil(consumer.start());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        const { events: otherStored } =
          await eventStore.readStream<GuestStayEvent>(otherStreamName);
        assertDeepEqual(
          withoutSubscriptionCheckpoint([...stored, ...otherStored]),
          withoutSubscriptionCheckpoint(result),
        );
      },
    );

    void it(
      `handles ONLY events from stream AFTER provided global position`,
      withDeadline,
      async () => {
        // Given
        const guestId = uuid();
        const otherGuestId = uuid();
        const streamName = `guestStay-${guestId}`;

        const initialEvents: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ];
        const { nextExpectedStreamVersion: startPosition } =
          await eventStore.appendToStream(streamName, initialEvents);

        const events: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
        ];

        const result: GuestStayEvent[] = [];

        // When
        await using consumer = eventStoreDBEventStoreConsumer({
          scheduler: Scheduler.fixed(),
          connectionString,
          from: { stream: streamName },
        });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          startFrom: {
            lastCheckpoint: bigIntProcessorCheckpoint(startPosition),
          },
          eachMessage: (event) => {
            result.push(event);
          },
        });

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await consumer.whenCaughtUp();

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(
          withoutSubscriptionCheckpoint(stored.slice(initialEvents.length)),
          withoutSubscriptionCheckpoint(result),
        );
      },
    );

    void it(
      `handles ONLY events from $all AFTER provided global position`,
      withDeadline,
      async () => {
        // Given
        const guestId = uuid();
        const otherGuestId = uuid();
        const streamName = `guestStay-${guestId}`;

        const initialEvents: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ];
        const { lastEventGlobalPosition: startPosition } =
          await eventStore.appendToStream(streamName, initialEvents);

        const events: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
        ];

        const result: GuestStayEvent[] = [];

        // When
        await using consumer = eventStoreDBEventStoreConsumer({
          scheduler: Scheduler.fixed(),
          connectionString,
          from: { stream: $all },
        });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          startFrom: {
            lastCheckpoint: startPosition,
          },
          eachMessage: (event) => {
            if (event.metadata.streamName === streamName) result.push(event);
          },
        });

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await consumer.whenCaughtUp();

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(
          withoutSubscriptionCheckpoint(stored.slice(initialEvents.length)),
          withoutSubscriptionCheckpoint(result),
        );
      },
    );

    const projectionStreams: [
      string,
      EventStoreDBEventStoreConsumerType,
      (events: GuestStayEvent[]) => GuestStayEvent[],
    ][] = [
      [
        'category projection',
        { stream: '$ce-guestStay', options: { resolveLinkTos: true } },
        (events: GuestStayEvent[]) => events,
      ],
      [
        'event type projection',
        { stream: '$et-GuestCheckedOut', options: { resolveLinkTos: true } },
        (events: GuestStayEvent[]) =>
          events.filter((event) => event.type === 'GuestCheckedOut'),
      ],
    ];

    projectionStreams.forEach(([displayName, from, expectedEvents]) => {
      void it(
        `handles only new events when starting from END for ${displayName}`,
        withDeadline,
        async () => {
          // Given
          const guestId = uuid();
          const otherGuestId = uuid();
          const streamName = `guestStay-${guestId}`;

          const initialEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId } },
            { type: 'GuestCheckedOut', data: { guestId } },
          ];
          await appendAndWaitForProjection(from, streamName, initialEvents);

          const events: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
            { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
          ];

          const result: GuestStayEvent[] = [];

          // When
          await using consumer = eventStoreDBEventStoreConsumer({
            scheduler: Scheduler.fixed(),
            connectionString,
            from,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: 'END',
            eachMessage: (event) => {
              if (event.metadata.streamName === streamName) result.push(event);
            },
          });

          void consumer.start();
          await consumer.whenStarted();

          await appendAndWaitForProjection(from, streamName, events);

          await consumer.whenCaughtUp();

          const { events: stored } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          assertDeepEqual(
            withoutSubscriptionCheckpoint(
              expectedEvents(stored.slice(initialEvents.length)),
            ),
            withoutSubscriptionCheckpoint(result),
          );
        },
      );
    });

    (
      [
        ['the same client', true],
        ['a different client', false],
      ] as const
    ).forEach(([clientUsage, reuseClient]) => {
      void it(
        `recreated END consumer resumes from its persisted checkpoint using ${clientUsage}`,
        withDeadline,
        async () => {
          const guestId = uuid();
          const secondGuestId = uuid();
          const thirdGuestId = uuid();
          const streamName = `guestStay-${guestId}`;
          const processorId = uuid();
          const from = { stream: streamName };
          const firstClient = eventStoreDB.getClient();

          const initialEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId } },
            { type: 'GuestCheckedOut', data: { guestId } },
          ];
          await eventStore.appendToStream(streamName, initialEvents);

          const firstBatch: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId: secondGuestId } },
            { type: 'GuestCheckedOut', data: { guestId: secondGuestId } },
          ];
          const firstResult: GuestStayEvent[] = [];
          await using firstConsumer = eventStoreDBEventStoreConsumer({
            scheduler: Scheduler.fixed(),
            client: firstClient,
            from,
          });
          firstConsumer.reactor<GuestStayEvent>({
            processorId,
            startFrom: 'END',
            eachMessage: (event) => {
              firstResult.push(event);
            },
          });

          void firstConsumer.start();
          await firstConsumer.whenStarted();

          await eventStore.appendToStream(streamName, firstBatch);
          await firstConsumer.whenCaughtUp();

          const { events: storedAfterFirstRun } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          assertDeepEqual(
            withoutSubscriptionCheckpoint(
              storedAfterFirstRun.slice(initialEvents.length),
            ),
            withoutSubscriptionCheckpoint(firstResult),
          );

          await firstConsumer.close();

          const secondBatch: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId: thirdGuestId } },
            { type: 'GuestCheckedOut', data: { guestId: thirdGuestId } },
          ];
          await eventStore.appendToStream(streamName, secondBatch);

          const secondResult: GuestStayEvent[] = [];
          await using recreatedConsumer = eventStoreDBEventStoreConsumer({
            scheduler: Scheduler.fixed(),
            client: reuseClient ? firstClient : eventStoreDB.getClient(),
            from,
            until: { caughtUp: true },
          });
          recreatedConsumer.reactor<GuestStayEvent>({
            processorId,
            eachMessage: (event) => {
              secondResult.push(event);
            },
          });

          const recreatedConsumerPromise = recreatedConsumer.start();
          onTestFinished(async () => {
            await recreatedConsumerPromise;
          });
          await recreatedConsumer.whenCaughtUp();
          await recreatedConsumerPromise;

          const { events: stored } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          assertDeepEqual(
            withoutSubscriptionCheckpoint(
              stored.slice(initialEvents.length + firstBatch.length),
            ),
            withoutSubscriptionCheckpoint(secondResult),
          );
        },
      );
    });

    (['BEGINNING', 'END'] as const).forEach((startFrom) => {
      void it(
        `does not persist a checkpoint across recreation when checkpoints are DISABLED (startFrom ${startFrom})`,
        withDeadline,
        async () => {
          const guestId = uuid();
          const otherGuestId = uuid();
          const thirdGuestId = uuid();
          const streamName = `guestStay-${guestId}`;
          const processorId = uuid();
          const from = { stream: streamName };

          const initialEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId } },
            { type: 'GuestCheckedOut', data: { guestId } },
          ];
          await eventStore.appendToStream(streamName, initialEvents);

          const firstNewEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
            { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
          ];
          const secondNewEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId: thirdGuestId } },
            { type: 'GuestCheckedOut', data: { guestId: thirdGuestId } },
          ];

          const firstRun: GuestStayEvent[] = [];
          const secondRun: GuestStayEvent[] = [];

          await using firstConsumer = eventStoreDBEventStoreConsumer({
            scheduler: Scheduler.fixed(),
            client: eventStoreDB.getClient(),
            from,
          });
          firstConsumer.reactor<GuestStayEvent>({
            processorId,
            startFrom,
            checkpoints: 'DISABLED',
            eachMessage: (event) => {
              firstRun.push(event);
            },
          });

          void firstConsumer.start();
          await firstConsumer.whenStarted();
          await eventStore.appendToStream(streamName, firstNewEvents);
          await firstConsumer.whenCaughtUp();

          await firstConsumer.close();

          await using secondConsumer = eventStoreDBEventStoreConsumer({
            scheduler: Scheduler.fixed(),
            client: eventStoreDB.getClient(),
            from,
          });
          secondConsumer.reactor<GuestStayEvent>({
            processorId,
            startFrom,
            checkpoints: 'DISABLED',
            eachMessage: (event) => {
              secondRun.push(event);
            },
          });

          void secondConsumer.start();
          await secondConsumer.whenStarted();
          await eventStore.appendToStream(streamName, secondNewEvents);
          await secondConsumer.whenCaughtUp();

          const { events: stored } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          const firstRunEnd = initialEvents.length + firstNewEvents.length;
          const expectedFirstRun =
            startFrom === 'BEGINNING'
              ? stored.slice(0, firstRunEnd)
              : stored.slice(initialEvents.length, firstRunEnd);
          const expectedSecondRun =
            startFrom === 'BEGINNING' ? stored : stored.slice(firstRunEnd);

          assertDeepEqual(
            withoutSubscriptionCheckpoint(expectedFirstRun),
            withoutSubscriptionCheckpoint(firstRun),
          );
          assertDeepEqual(
            withoutSubscriptionCheckpoint(expectedSecondRun),
            withoutSubscriptionCheckpoint(secondRun),
          );
        },
      );
    });

    void describe('startFrom END across processors in one consumer', () => {
      void it(
        'does not flood END processor when mixed with BEGINNING processor in one consumer',
        withDeadline,
        async () => {
          // Given
          const guestId = uuid();
          const otherGuestId = uuid();
          const streamName = `guestStay-${guestId}`;

          const initialEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId } },
            { type: 'GuestCheckedOut', data: { guestId } },
          ];
          await eventStore.appendToStream(streamName, initialEvents);

          const newEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
            { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
          ];

          const fromBeginning: GuestStayEvent[] = [];
          const fromEnd: GuestStayEvent[] = [];

          // When
          await using consumer = eventStoreDBEventStoreConsumer({
            scheduler: Scheduler.fixed(),
            connectionString,
            from: { stream: $all },
          });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: 'BEGINNING',
            eachMessage: (event) => {
              if (event.metadata.streamName === streamName)
                fromBeginning.push(event);
            },
          });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: 'END',
            eachMessage: (event) => {
              if (event.metadata.streamName === streamName) fromEnd.push(event);
            },
          });

          void consumer.start();
          await consumer.whenStarted();

          await eventStore.appendToStream(streamName, newEvents);

          await consumer.whenCaughtUp();

          const { events: stored } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          assertDeepEqual(
            withoutSubscriptionCheckpoint(stored),
            withoutSubscriptionCheckpoint(fromBeginning),
          );
          assertDeepEqual(
            withoutSubscriptionCheckpoint(stored.slice(initialEvents.length)),
            withoutSubscriptionCheckpoint(fromEnd),
          );
        },
      );
    });

    consumeFrom.forEach(([displayName, from]) => {
      void it(
        `handles all events from ${displayName} appended to event store BEFORE processor was started`,
        withDeadline,
        async () => {
          const scheduler = Scheduler.fixed();
          // Given
          const guestId = uuid();
          const streamName = `guestStay-${guestId}`;
          const events: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId } },
            { type: 'GuestCheckedOut', data: { guestId } },
          ];
          const appendResult = await eventStore.appendToStream(
            streamName,
            events,
          );

          const result: GuestStayEvent[] = [];

          // When
          await using consumer = eventStoreDBEventStoreConsumer({
            scheduler,
            connectionString,
            from: from(streamName),
          });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            stopAfter: (event) =>
              event.metadata.globalPosition ===
              appendResult.lastEventGlobalPosition,
            eachMessage: (event) => {
              if (event.metadata.streamName === streamName) result.push(event);
            },
          });

          await scheduler.advanceUntil(consumer.start());

          const { events: stored } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          assertDeepEqual(
            withoutSubscriptionCheckpoint(stored),
            withoutSubscriptionCheckpoint(result),
          );
        },
      );

      void it(
        `handles all events from ${displayName} appended to event store AFTER processor was started`,
        withDeadline,
        async () => {
          // Given

          const result: GuestStayEvent[] = [];

          const guestId = uuid();
          const streamName = `guestStay-${guestId}`;
          const subscription = from(streamName);

          // When
          await using consumer = eventStoreDBEventStoreConsumer({
            scheduler: Scheduler.fixed(),
            connectionString,
            from: subscription,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            eachMessage: (event) => {
              if (event.metadata.streamName === streamName) result.push(event);
            },
          });

          const events: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId } },
            { type: 'GuestCheckedOut', data: { guestId } },
          ];

          void consumer.start();
          await consumer.whenStarted();

          await appendAndWaitForProjection(subscription, streamName, events);

          await consumer.whenCaughtUp();

          const { events: stored } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          assertDeepEqual(
            withoutSubscriptionCheckpoint(stored),
            withoutSubscriptionCheckpoint(result),
          );
        },
      );

      void it(
        `handles all events from ${displayName} when CURRENT position is NOT stored`,
        withDeadline,
        async () => {
          // Given
          const guestId = uuid();
          const otherGuestId = uuid();
          const streamName = `guestStay-${guestId}`;

          const initialEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId } },
            { type: 'GuestCheckedOut', data: { guestId } },
          ];

          const subscription = from(streamName);
          await appendAndWaitForProjection(
            subscription,
            streamName,
            initialEvents,
          );

          const events: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
            { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
          ];

          const result: GuestStayEvent[] = [];

          // When
          await using consumer = eventStoreDBEventStoreConsumer({
            scheduler: Scheduler.fixed(),
            connectionString,
            from: subscription,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: 'CURRENT',
            eachMessage: (event) => {
              if (event.metadata.streamName === streamName) result.push(event);
            },
          });

          void consumer.start();
          await consumer.whenStarted();

          await appendAndWaitForProjection(subscription, streamName, events);

          await consumer.whenCaughtUp();

          const { events: stored } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          assertDeepEqual(
            withoutSubscriptionCheckpoint(stored),
            withoutSubscriptionCheckpoint(result),
          );
        },
      );

      void it(
        `handles only new events when CURRENT position is stored for restarted consumer from ${displayName}`,
        withDeadline,
        async () => {
          const scheduler = Scheduler.fixed();
          // Given
          const guestId = uuid();
          const otherGuestId = uuid();
          const streamName = `guestStay-${guestId}`;

          const initialEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId } },
            { type: 'GuestCheckedOut', data: { guestId } },
          ];
          const subscription = from(streamName);
          await appendAndWaitForProjection(
            subscription,
            streamName,
            initialEvents,
          );

          const events: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
            { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
          ];

          let result: GuestStayEvent[] = [];

          // When
          await using consumer = eventStoreDBEventStoreConsumer({
            scheduler,
            connectionString,
            from: subscription,
          });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: 'CURRENT',
            eachMessage: (event) => {
              if (event.metadata.streamName === streamName) result.push(event);
            },
          });

          let consumerPromise: Promise<void> | undefined =
            scheduler.advanceUntil(consumer.start());
          await consumer.whenCaughtUp();
          await consumer.stop();
          await consumerPromise;

          result = [];

          onTestFinished(async () => {
            await consumerPromise;
          });

          consumerPromise = scheduler.advanceUntil(consumer.start());
          await consumer.whenStarted();

          await appendAndWaitForProjection(subscription, streamName, events);

          await consumer.whenCaughtUp();

          const { events: stored } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          assertDeepEqual(
            withoutSubscriptionCheckpoint(stored.slice(initialEvents.length)),
            withoutSubscriptionCheckpoint(result),
          );
        },
      );

      void it(
        `handles only new events when CURRENT position is stored for a new consumer from ${displayName}`,
        withDeadline,
        async () => {
          // Given
          const guestId = uuid();
          const otherGuestId = uuid();
          const streamName = `guestStay-${guestId}`;

          const initialEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId } },
            { type: 'GuestCheckedOut', data: { guestId } },
          ];
          const subscription = from(streamName);
          await appendAndWaitForProjection(
            subscription,
            streamName,
            initialEvents,
          );

          const events: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
            { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
          ];

          let result: GuestStayEvent[] = [];

          const processorOptions: EventStoreDBReactorFactoryOptions<GuestStayEvent> =
            {
              processorId: uuid(),
              startFrom: 'CURRENT',
              eachMessage: (event) => {
                if (event.metadata.streamName === streamName)
                  result.push(event);
              },
            };

          // When
          await using consumer = eventStoreDBEventStoreConsumer({
            scheduler: Scheduler.fixed(),
            connectionString,
            from: subscription,
          });

          consumer.reactor<GuestStayEvent>(processorOptions);

          void consumer.start();
          await consumer.whenCaughtUp();

          await consumer.close();

          result = [];

          await using newConsumer = eventStoreDBEventStoreConsumer({
            scheduler: Scheduler.fixed(),
            client: eventStoreDB.getClient(),
            from: subscription,
          });
          newConsumer.reactor<GuestStayEvent>(processorOptions);

          void newConsumer.start();
          await newConsumer.whenStarted();

          await appendAndWaitForProjection(subscription, streamName, events);

          await newConsumer.whenCaughtUp();

          const { events: stored } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          assertDeepEqual(
            withoutSubscriptionCheckpoint(stored.slice(initialEvents.length)),
            withoutSubscriptionCheckpoint(result),
          );
        },
      );
    });
  });
});

type GuestCheckedIn = Event<'GuestCheckedIn', { guestId: string }>;
type GuestCheckedOut = Event<'GuestCheckedOut', { guestId: string }>;

type GuestStayEvent = GuestCheckedIn | GuestCheckedOut;

type NumberRecorded = Event<'NumberRecorded', { number: number }>;
