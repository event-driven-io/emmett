import { EmmettTelemetryNaming } from '@event-driven-io/emmett';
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
import { beforeAll, beforeEach, describe, inject, it, vi } from 'vitest';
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
        const processorId = uuid();
        const { streamName, lastEventGlobalPosition } =
          await appendGuestCheckedIn();

        await given((observability) => {
          const consumer = eventStoreDBEventStoreConsumer({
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
          .when((consumer) => consumer.start())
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
        const { streamName, lastEventGlobalPosition } =
          await appendGuestCheckedIn();
        const orderStreamName = `order-${uuid()}`;
        const storeMessageId = uuid();
        const store = getEventStoreDBEventStore(eventStoreDB.getClient(), {
          observability: {
            contextGenerator: testObservabilityContextGenerator({
              traceIds: 'store-trace',
              spanIds: 'store-span',
              messageIds: storeMessageId,
            }),
          },
        });

        const consumer = store.consumer({ from: { stream: streamName } });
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

        try {
          await consumer.start();
        } finally {
          await consumer.close();
        }

        const { events } = await eventStore.readStream(orderStreamName);
        assertEqual(storeMessageId, events[0]?.metadata.messageId);
      },
    );

    void it(
      'reactor with its own client appends through its own store, not the store that created the consumer',
      withDeadline,
      async () => {
        const { streamName, lastEventGlobalPosition } =
          await appendGuestCheckedIn();
        const orderStreamName = `order-${uuid()}`;
        const storeMessageId = uuid();
        const reactorClient = eventStoreDB.getClient();
        const store = getEventStoreDBEventStore(eventStoreDB.getClient(), {
          observability: {
            contextGenerator: testObservabilityContextGenerator({
              traceIds: 'store-trace',
              spanIds: 'store-span',
              messageIds: storeMessageId,
            }),
          },
        });

        const consumer = store.consumer({ from: { stream: streamName } });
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

        try {
          await consumer.start();
        } finally {
          await consumer.close();
          await reactorClient.dispose();
        }

        const { events } = await eventStore.readStream(orderStreamName);
        assertEqual(1, events.length);
        assertFalse(events[0]?.metadata.messageId === storeMessageId);
      },
    );

    void it(
      'a consumer with no observability configured logs nothing',
      withDeadline,
      async () => {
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
        let calls: number | undefined;

        try {
          const consumer = eventStoreDBEventStoreConsumer({
            connectionString,
            from: { stream: streamName },
          });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            stopAfter: (event) =>
              event.metadata.globalPosition === lastEventGlobalPosition,
            eachMessage: () => {},
          });
          try {
            await consumer.start();
          } finally {
            await consumer.close();
          }
          calls = outputs.reduce((sum, o) => sum + o.mock.calls.length, 0);
        } finally {
          outputs.forEach((o) => o.mockRestore());
        }

        assertEqual(calls, 0);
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
    ) =>
      given((observability) => {
        const consumer = eventStoreDBEventStoreConsumer({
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
        const { streamName } = await appendGuestCheckedIn();

        await handledFrom({ stream: $all }, streamName)
          .when((consumer) => consumer.start())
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
        const { streamName } = await appendGuestCheckedIn();

        await handledFrom({ stream: streamName }, streamName)
          .when((consumer) => consumer.start())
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
        const streamName = `guestStay-${uuid()}`;
        const handling = pausedAt(2n);
        await appendGuests(streamName, 2);

        await given((observability) => {
          const consumer = eventStoreDBEventStoreConsumer({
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
            const running = consumer.start();
            await consumer.whenProcessed(bigIntProcessorCheckpoint(1n));
            await appendGuests(streamName, 3);
            await handling.reached;
            await meter.collect();
            handling.release();
            await consumer.stop();
            await running;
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
        const streamName = `guestStay-${uuid()}`;
        const handling = pausedAt(0n);
        await appendGuests(streamName, 5);

        await given((observability) => {
          const consumer = eventStoreDBEventStoreConsumer({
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
            const running = consumer.start();
            await handling.reached;
            await meter.collect();
            handling.release();
            await consumer.stop();
            await running;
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
            const running = consumer.start();
            await consumer.whenProcessed(bigIntProcessorCheckpoint(0n));
            await appendGuests(streamName, 1);
            await handling.reached;
            await meter.collect();
            handling.release();
            await consumer.stop();
            await running;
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
        const streamName = `guestStay-${uuid()}`;
        const handling = pausedAt(1n);
        let storeNow = appendedAt.getTime();
        const clockedStore = getEventStoreDBEventStore(
          eventStoreDB.getClient(),
          {
            clock: { now: () => storeNow },
          },
        );
        await appendGuests(streamName, 1, clockedStore);
        storeNow = appendedAt.getTime() + 30_000;

        await given((observability) => {
          const consumer = clockedStore.consumer({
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
            const running = consumer.start();
            await consumer.whenProcessed(bigIntProcessorCheckpoint(0n));
            await appendGuests(streamName, 1);
            await handling.reached;
            await meter.collect();
            handling.release();
            await consumer.stop();
            await running;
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
        const streamName = `guestStay-${uuid()}`;
        await appendGuests(streamName, 1);
        const reached = asyncAwaiter();
        const release = asyncAwaiter();

        await given((observability) => {
          const consumer = eventStoreDBEventStoreConsumer({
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
            const running = consumer.start();
            await reached.wait;
            await meter.collect();
            const gauges = meter.gauges.map((gauge) => gauge.name);
            release.resolve();
            await running;
            return gauges;
          })
          .then(({ result }) =>
            assertDeepEqual(
              result.filter((name) => name === lag || name === lagDuration),
              [],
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
        const reactorClient = EventStoreDBClient.connectionString(
          inject('otherEventStoreDBServerConnectionString'),
        );
        const reactorStore = getEventStoreDBEventStore(reactorClient);
        const { streamName, lastEventGlobalPosition } =
          await appendGuestCheckedIn();
        const orderStreamName = `order-${uuid()}`;

        try {
          const consumer = eventStoreDBEventStoreConsumer({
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

          try {
            await consumer.start();
          } finally {
            await consumer.close();
          }

          const { events: onConsumerServer } =
            await eventStore.readStream(orderStreamName);
          const { events: onReactorServer } =
            await reactorStore.readStream(orderStreamName);
          assertDeepEqual(onConsumerServer, []);
          assertDeepEqual(
            onReactorServer.map(({ type }) => type),
            ['GuestCheckedOut'],
          );
        } finally {
          await reactorClient.dispose();
        }
      },
    );
  });

  void describe('eachMessage', () => {
    void it(
      `handles all events from $ce stream for subscription to stream`,
      withDeadline,
      async () => {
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
        const consumer = eventStoreDBEventStoreConsumer({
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

        try {
          await consumer.start();

          const { events: stored } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          const { events: otherStored } =
            await eventStore.readStream<GuestStayEvent>(otherStreamName);
          assertDeepEqual(
            withoutSubscriptionCheckpoint(result),
            withoutSubscriptionCheckpoint([...stored, ...otherStored]),
          );
        } finally {
          await consumer.close();
        }
      },
    );

    void it(
      `handles ONLY events from single streams for subscription to stream`,
      withDeadline,
      async () => {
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
        const consumer = eventStoreDBEventStoreConsumer({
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

        try {
          await consumer.start();

          const { events: stored } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          assertDeepEqual(
            withoutSubscriptionCheckpoint(result),
            withoutSubscriptionCheckpoint(stored),
          );
        } finally {
          await consumer.close();
        }
      },
    );

    void it(`handles events SEQUENTIALLY`, { timeout: 15000 }, async () => {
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
      const consumer = eventStoreDBEventStoreConsumer({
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

      try {
        await consumer.start();

        const { events: stored } =
          await eventStore.readStream<NumberRecorded>(streamName);
        assertDeepEqual(
          withoutSubscriptionCheckpoint(result),
          withoutSubscriptionCheckpoint(stored),
        );
      } finally {
        await consumer.close();
      }
    });

    void it(
      `stops processing on unhandled error in handler`,
      { timeout: 1500000 },
      async () => {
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
        const consumer = eventStoreDBEventStoreConsumer({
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

        try {
          await consumer.start();

          const { events: stored } =
            await eventStore.readStream<NumberRecorded>(streamName);
          assertDeepEqual(
            withoutSubscriptionCheckpoint(result),
            withoutSubscriptionCheckpoint(stored.slice(0, 1)),
          );
        } finally {
          await consumer.close();
        }
      },
    );

    void it(
      `handles all events from $all streams for subscription to stream`,
      withDeadline,
      async () => {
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
        const consumer = eventStoreDBEventStoreConsumer({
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

        try {
          await consumer.start();

          const { events: stored } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          const { events: otherStored } =
            await eventStore.readStream<GuestStayEvent>(otherStreamName);
          assertDeepEqual(
            withoutSubscriptionCheckpoint(result),
            withoutSubscriptionCheckpoint([...stored, ...otherStored]),
          );
        } finally {
          await consumer.close();
        }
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
        const consumer = eventStoreDBEventStoreConsumer({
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

        let consumerPromise: Promise<void> | undefined;
        try {
          consumerPromise = consumer.start();
          await consumer.whenStarted();

          await eventStore.appendToStream(streamName, events);

          await consumer.whenCaughtUp();

          const { events: stored } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          assertDeepEqual(
            withoutSubscriptionCheckpoint(result),
            withoutSubscriptionCheckpoint(stored.slice(initialEvents.length)),
          );
        } finally {
          await consumer.close();
          await consumerPromise;
        }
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
        const consumer = eventStoreDBEventStoreConsumer({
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

        let consumerPromise: Promise<void> | undefined;
        try {
          consumerPromise = consumer.start();
          await consumer.whenStarted();

          await eventStore.appendToStream(streamName, events);

          await consumer.whenCaughtUp();

          const { events: stored } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          assertDeepEqual(
            withoutSubscriptionCheckpoint(result),
            withoutSubscriptionCheckpoint(stored.slice(initialEvents.length)),
          );
        } finally {
          await consumer.close();
          await consumerPromise;
        }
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
          const consumer = eventStoreDBEventStoreConsumer({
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

          let consumerPromise: Promise<void> | undefined;
          try {
            consumerPromise = consumer.start();
            await consumer.whenStarted();

            await appendAndWaitForProjection(from, streamName, events);

            await consumer.whenCaughtUp();

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(
              withoutSubscriptionCheckpoint(result),
              withoutSubscriptionCheckpoint(
                expectedEvents(stored.slice(initialEvents.length)),
              ),
            );
          } finally {
            await consumer.close();
            await consumerPromise;
          }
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
          const firstConsumer = eventStoreDBEventStoreConsumer({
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

          let firstConsumerPromise: Promise<void> | undefined;
          try {
            firstConsumerPromise = firstConsumer.start();
            await firstConsumer.whenStarted();

            await eventStore.appendToStream(streamName, firstBatch);
            await firstConsumer.whenCaughtUp();

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(
              withoutSubscriptionCheckpoint(firstResult),
              withoutSubscriptionCheckpoint(stored.slice(initialEvents.length)),
            );
          } finally {
            await firstConsumer.close();
            await firstConsumerPromise;
          }

          const secondBatch: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId: thirdGuestId } },
            { type: 'GuestCheckedOut', data: { guestId: thirdGuestId } },
          ];
          await eventStore.appendToStream(streamName, secondBatch);

          const secondResult: GuestStayEvent[] = [];
          const recreatedConsumer = eventStoreDBEventStoreConsumer({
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

          let recreatedConsumerPromise: Promise<void> | undefined;
          try {
            recreatedConsumerPromise = recreatedConsumer.start();
            await recreatedConsumer.whenCaughtUp();
            await recreatedConsumerPromise;

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(
              withoutSubscriptionCheckpoint(secondResult),
              withoutSubscriptionCheckpoint(
                stored.slice(initialEvents.length + firstBatch.length),
              ),
            );
          } finally {
            await recreatedConsumer.close();
            await recreatedConsumerPromise;
          }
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

          const firstConsumer = eventStoreDBEventStoreConsumer({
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

          let firstConsumerPromise: Promise<void> | undefined;
          try {
            firstConsumerPromise = firstConsumer.start();
            await firstConsumer.whenStarted();
            await eventStore.appendToStream(streamName, firstNewEvents);
            await firstConsumer.whenCaughtUp();
          } finally {
            await firstConsumer.close();
            await firstConsumerPromise;
          }

          const secondConsumer = eventStoreDBEventStoreConsumer({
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

          let secondConsumerPromise: Promise<void> | undefined;
          try {
            secondConsumerPromise = secondConsumer.start();
            await secondConsumer.whenStarted();
            await eventStore.appendToStream(streamName, secondNewEvents);
            await secondConsumer.whenCaughtUp();
          } finally {
            await secondConsumer.close();
            await secondConsumerPromise;
          }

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
            withoutSubscriptionCheckpoint(firstRun),
            withoutSubscriptionCheckpoint(expectedFirstRun),
          );
          assertDeepEqual(
            withoutSubscriptionCheckpoint(secondRun),
            withoutSubscriptionCheckpoint(expectedSecondRun),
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
          const consumer = eventStoreDBEventStoreConsumer({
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

          let consumerPromise: Promise<void> | undefined;
          try {
            consumerPromise = consumer.start();
            await consumer.whenStarted();

            await eventStore.appendToStream(streamName, newEvents);

            await consumer.whenCaughtUp();

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(
              withoutSubscriptionCheckpoint(fromBeginning),
              withoutSubscriptionCheckpoint(stored),
            );
            assertDeepEqual(
              withoutSubscriptionCheckpoint(fromEnd),
              withoutSubscriptionCheckpoint(stored.slice(initialEvents.length)),
            );
          } finally {
            await consumer.close();
            await consumerPromise;
          }
        },
      );
    });

    consumeFrom.forEach(([displayName, from]) => {
      void it(
        `handles all events from ${displayName} appended to event store BEFORE processor was started`,
        withDeadline,
        async () => {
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
          const consumer = eventStoreDBEventStoreConsumer({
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

          try {
            await consumer.start();

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(
              withoutSubscriptionCheckpoint(result),
              withoutSubscriptionCheckpoint(stored),
            );
          } finally {
            await consumer.close();
          }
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
          const consumer = eventStoreDBEventStoreConsumer({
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

          let consumerPromise: Promise<void> | undefined;
          try {
            consumerPromise = consumer.start();
            await consumer.whenStarted();

            await appendAndWaitForProjection(subscription, streamName, events);

            await consumer.whenCaughtUp();

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(
              withoutSubscriptionCheckpoint(result),
              withoutSubscriptionCheckpoint(stored),
            );
          } finally {
            await consumer.close();
            await consumerPromise;
          }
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
          const consumer = eventStoreDBEventStoreConsumer({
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

          let consumerPromise: Promise<void> | undefined;
          try {
            consumerPromise = consumer.start();
            await consumer.whenStarted();

            await appendAndWaitForProjection(subscription, streamName, events);

            await consumer.whenCaughtUp();

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(
              withoutSubscriptionCheckpoint(result),
              withoutSubscriptionCheckpoint(stored),
            );
          } finally {
            await consumer.close();
            await consumerPromise;
          }
        },
      );

      void it(
        `handles only new events when CURRENT position is stored for restarted consumer from ${displayName}`,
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

          // When
          const consumer = eventStoreDBEventStoreConsumer({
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

          let consumerPromise: Promise<void> | undefined = consumer.start();
          await consumer.whenCaughtUp();
          await consumer.stop();
          await consumerPromise;

          result = [];

          try {
            consumerPromise = consumer.start();
            await consumer.whenStarted();

            await appendAndWaitForProjection(subscription, streamName, events);

            await consumer.whenCaughtUp();

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(
              withoutSubscriptionCheckpoint(result),
              withoutSubscriptionCheckpoint(stored.slice(initialEvents.length)),
            );
          } finally {
            await consumer.close();
            await consumerPromise;
          }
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
          const consumer = eventStoreDBEventStoreConsumer({
            connectionString,
            from: subscription,
          });
          let consumerPromise: Promise<void> | undefined;
          try {
            consumer.reactor<GuestStayEvent>(processorOptions);

            consumerPromise = consumer.start();
            await consumer.whenCaughtUp();
          } finally {
            await consumer.close();
            await consumerPromise;
          }

          result = [];

          const newConsumer = eventStoreDBEventStoreConsumer({
            client: eventStoreDB.getClient(),
            from: subscription,
          });
          newConsumer.reactor<GuestStayEvent>(processorOptions);

          let newConsumerPromise: Promise<void> | undefined;
          try {
            newConsumerPromise = newConsumer.start();
            await newConsumer.whenStarted();

            await appendAndWaitForProjection(subscription, streamName, events);

            await newConsumer.whenCaughtUp();

            const { events: stored } =
              await eventStore.readStream<GuestStayEvent>(streamName);
            assertDeepEqual(
              withoutSubscriptionCheckpoint(result),
              withoutSubscriptionCheckpoint(stored.slice(initialEvents.length)),
            );
          } finally {
            await newConsumer.close();
            await newConsumerPromise;
          }
        },
      );
    });
  });
});

type GuestCheckedIn = Event<'GuestCheckedIn', { guestId: string }>;
type GuestCheckedOut = Event<'GuestCheckedOut', { guestId: string }>;

type GuestStayEvent = GuestCheckedIn | GuestCheckedOut;

type NumberRecorded = Event<'NumberRecorded', { number: number }>;
