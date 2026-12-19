import { EmmettTelemetryNaming } from '../../observability/attributes';
import {
  collectingTracer,
  MessagingAttributes,
  ObservabilitySpec,
  type CollectingMeter,
  type LogEvent,
} from '@event-driven-io/almanac';
import { v4 as uuid } from 'uuid';
import { beforeEach, describe, it, vi, onTestFinished } from 'vitest';
import type { MessageSource } from '../../consumers';
import { EmmettError } from '../../errors';
import {
  EmmettAttributes,
  EmmettMetrics,
  EmmettSpans,
} from '../../observability';
import type { Clock } from '../../utils/clock';
import {
  bigIntProcessorCheckpoint,
  getCheckpoint,
  reactor,
  type InMemoryProjectorOptions,
  type InMemoryReactorOptions,
} from '../../processors';
import {
  assertDeepEqual,
  assertEqual,
  assertNotEqual,
  assertThatArray,
} from '../../testing';
import type { Event, RecordedMessage } from '../../typing';
import { asyncAwaiter, Scheduler } from '../../utils';
import { NoRetries } from '../../resiliency';
import {
  getInMemoryEventStore,
  type InMemoryEventStore,
} from '../inMemoryEventStore';

const withDeadline = { timeout: 30000 };

void describe('In-memory event store started consumer', () => {
  let eventStore: InMemoryEventStore;

  const collectingProjection = (
    collected: GuestStayEvent[],
    projectionName: string,
  ): InMemoryProjectorOptions<GuestStayEvent>['projection'] => ({
    name: projectionName,
    canHandle: ['GuestCheckedIn', 'GuestCheckedOut'],
    handle: (events) => {
      collected.push(...events);
    },
  });

  beforeEach(() => {
    eventStore = getInMemoryEventStore();
    onTestFinished(() => eventStore.close());
  });

  void describe('starting and closing resilience', () => {
    void it(
      'handles close being called while start is initializing without race condition',
      withDeadline,
      async () => {
        const iterations = 10;

        await eventStore.appendToStream(`testStream-${uuid()}`, [
          { type: 'TestEvent', data: {} },
        ]);

        await Promise.all(
          Array.from({ length: iterations }, async () => {
            const consumer = eventStore.consumer();

            consumer.reactor<GuestStayEvent>({
              processorId: uuid(),
              eachMessage: () => {},
            });

            void consumer.start();
            await consumer.close();
          }),
        );
      },
    );
  });

  void describe('consumer created by the event store', () => {
    void it(
      'catches up with events appended before it was created',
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
        await eventStore.appendToStream(streamName, events);

        const projected: GuestStayEvent[] = [];

        // When
        await using consumer = eventStore.consumer({ scheduler });
        consumer.projector<GuestStayEvent>({
          processorId: uuid(),
          projection: collectingProjection(projected, `guestStays-${uuid()}`),
        });

        void consumer.start();
        await scheduler.advanceUntil(consumer.whenCaughtUp());

        // Then
        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored, projected);
      },
    );

    void it(
      'leaves the event store usable after the consumer was closed',
      withDeadline,
      async () => {
        // Given
        await using ownedStore = getInMemoryEventStore();

        const guestId = uuid();
        const streamName = `guestStay-${guestId}`;

        const consumer = ownedStore.consumer();
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          eachMessage: () => {},
        });

        void consumer.start();
        await consumer.whenStarted();

        // When
        await ownedStore.appendToStream(streamName, [
          { type: 'GuestCheckedIn', data: { guestId } },
        ]);

        // Then
        const { events: read } =
          await ownedStore.readStream<GuestStayEvent>(streamName);
        assertThatArray(read).hasSize(1);
      },
    );

    void it(
      'returns distinct consumers with separate checkpoints',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const first = eventStore.consumer({ scheduler });
        const second = eventStore.consumer({ scheduler });

        assertNotEqual(first.consumerId, second.consumerId);

        const firstResult: GuestStayEvent[] = [];
        const secondResult: GuestStayEvent[] = [];

        first.reactor<GuestStayEvent>({
          processorId: uuid(),
          eachMessage: (event) => {
            firstResult.push(event);
          },
        });
        second.reactor<GuestStayEvent>({
          processorId: uuid(),
          eachMessage: (event) => {
            secondResult.push(event);
          },
        });

        const guestId = uuid();
        const streamName = `guestStay-${guestId}`;
        const events: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ];

        let firstPromise: Promise<void> | undefined;
        onTestFinished(async () => {
          await first.close();
          await firstPromise;
          await second.close();
        });

        // When
        firstPromise = first.start();
        void second.start();
        await Promise.all([first.whenStarted(), second.whenStarted()]);

        await eventStore.appendToStream(streamName, events);

        await scheduler.advanceUntil(
          Promise.all([first.whenCaughtUp(), second.whenCaughtUp()]),
        );

        // Then
        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored, firstResult);
        assertDeepEqual(stored, secondResult);

        // And closing the first one keeps the second one consuming
        await first.close();
        await firstPromise;
        firstPromise = undefined;

        const otherGuestId = uuid();
        const newEvents: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
        ];
        await eventStore.appendToStream(`guestStay-${otherGuestId}`, newEvents);

        await scheduler.advanceUntil(second.whenCaughtUp());

        const { events: newStored } =
          await eventStore.readStream<GuestStayEvent>(
            `guestStay-${otherGuestId}`,
          );
        assertDeepEqual([...stored, ...newStored], secondResult);
      },
    );
  });

  void describe('observability', () => {
    const given = ObservabilitySpec.for({ naming: EmmettTelemetryNaming });

    const appendGuestCheckedIn = () => {
      const guestId = uuid();
      return eventStore.appendToStream(`guestStay-${guestId}`, [
        { type: 'GuestCheckedIn', data: { guestId } },
      ]);
    };

    void it(
      'processor lifecycle logs and spans reach the configured observability',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const processorId = uuid();
        const { lastEventGlobalPosition } = await appendGuestCheckedIn();

        await given((observability) => {
          const consumer = eventStore.consumer({ scheduler, observability });
          consumer.reactor<GuestStayEvent>({
            processorId,
            eachMessage: () => {},
          });
          return consumer;
        })
          .when(async (consumer) => {
            const run = consumer.start();
            await scheduler.advanceUntil(
              consumer.whenProcessed(lastEventGlobalPosition),
            );
            await consumer.stop();
            await run;
          })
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
              .hasSingleSpanNamed(EmmettSpans.processor.stop.operation)
              .hasParentSpanNamed(EmmettSpans.consumer.stop.operation);
            spans
              .hasSingleSpanNamed(EmmettSpans.processor.close.operation)
              .hasParentSpanNamed(EmmettSpans.consumer.close.operation)
              .logged('info', 'emmett.processor.close.completed', {
                attributes: {
                  [EmmettAttributes.processor.id]: processorId,
                },
              });
          });
      },
    );

    void it(
      'a processor that stops itself via stopAfter records its stop span immediately and still closes under consumer.close',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const processorId = uuid();
        const { lastEventGlobalPosition } = await appendGuestCheckedIn();

        await given((observability) => {
          const consumer = eventStore.consumer({ scheduler, observability });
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
              .hasParentSpanNamed(EmmettSpans.consumer.start.operation);
            spans.hasSingleSpanNamed(EmmettSpans.processor.stop.operation);
            spans
              .hasSingleSpanNamed(EmmettSpans.processor.close.operation)
              .hasParentSpanNamed(EmmettSpans.consumer.close.operation);
          });
      },
    );

    void it(
      "a consumer created from an event store logs through the store's observability",
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const processorId = uuid();

        await given(async (observability) => {
          const storeWithOwnLogger = getInMemoryEventStore({ observability });
          const guestId = uuid();
          const { lastEventGlobalPosition } =
            await storeWithOwnLogger.appendToStream(`guestStay-${guestId}`, [
              { type: 'GuestCheckedIn', data: { guestId } },
            ]);
          const consumer = storeWithOwnLogger.consumer({ scheduler });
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
              .logged('info', 'emmett.processor.start.completed', {
                attributes: {
                  [EmmettAttributes.processor.id]: processorId,
                },
              });
            spans
              .hasSingleSpanNamed(EmmettSpans.processor.close.operation)
              .logged('info', 'emmett.processor.close.completed', {
                attributes: {
                  [EmmettAttributes.processor.id]: processorId,
                },
              });
          });
      },
    );

    void it(
      "a consumer's own observability wins over the store's",
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const processorId = uuid();
        const storeLogs: LogEvent[] = [];
        const storeTracer = collectingTracer();
        let storeSpanNamesBeforeStart: string[] = [];

        await given(async (observability) => {
          const storeWithOwnLogger = getInMemoryEventStore({
            observability: {
              tracer: storeTracer,
              logger: (log) => storeLogs.push(log),
            },
          });
          const guestId = uuid();
          const { lastEventGlobalPosition } =
            await storeWithOwnLogger.appendToStream(`guestStay-${guestId}`, [
              { type: 'GuestCheckedIn', data: { guestId } },
            ]);
          storeSpanNamesBeforeStart = storeTracer.spans.map((s) => s.name);
          const consumer = storeWithOwnLogger.consumer({
            scheduler,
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
              .logged('info', 'emmett.processor.start.completed', {
                attributes: {
                  [EmmettAttributes.processor.id]: processorId,
                },
              });
            spans
              .hasSingleSpanNamed(EmmettSpans.processor.close.operation)
              .logged('info', 'emmett.processor.close.completed', {
                attributes: {
                  [EmmettAttributes.processor.id]: processorId,
                },
              });
          });

        assertDeepEqual(
          storeSpanNamesBeforeStart,
          storeTracer.spans.map((s) => s.name),
        );
        assertDeepEqual([], storeLogs);
      },
    );

    void it(
      'never puts the in-memory table or partition into a span name or a metric attribute',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        await given((observability) => getInMemoryEventStore({ observability }))
          .when(async (store, { tracer, meter }) => {
            const { lastEventGlobalPosition } =
              await store.appendToStream<GuestStayEvent>(
                `guestStay-${uuid()}`,
                [
                  { type: 'GuestCheckedIn', data: { guestId: uuid() } },
                  { type: 'GuestCheckedIn', data: { guestId: uuid() } },
                ],
              );
            const consumer = store.consumer({
              scheduler,
              observability: { pollTracing: 'verbose' },
            });
            consumer.reactor<GuestStayEvent>({
              processorId: 'cart-summary',
              stopAfter: (event) =>
                event.metadata.globalPosition === lastEventGlobalPosition,
              eachMessage: () => {},
            });
            await scheduler.advanceUntil(consumer.start());
            await meter.collect();
            await consumer.close();
            return {
              spanNames: tracer.spans.map(({ name }) => name),
              metricAttributeKeys: [
                ...meter.counters,
                ...meter.histograms,
                ...meter.gauges,
              ].flatMap(({ attributes }) => Object.keys(attributes ?? {})),
            };
          })
          .then(({ result: { spanNames, metricAttributeKeys }, spans }) => {
            spans
              .hasSingleSpanNamed(
                `${EmmettSpans.processor.handle.operation} cart-summary`,
              )
              .hasAttribute(
                MessagingAttributes.destination.name,
                'emt:in_memory',
              );
            spans
              .haveSpansNamed('emmett.stream.message.append GuestCheckedIn')
              .hasCount(2)
              .haveAttribute(
                MessagingAttributes.destination.name,
                'emt:in_memory',
              );
            assertDeepEqual(
              [],
              spanNames.filter(
                (name) =>
                  name.includes('emt:in_memory') ||
                  name.includes('emt:default'),
              ),
            );
            assertDeepEqual(
              [],
              metricAttributeKeys.filter((key) =>
                key.startsWith('messaging.destination.'),
              ),
            );
          });
      },
    );

    void it(
      'records processor spans with the in-memory table and partition',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const processorId = uuid();
        const { lastEventGlobalPosition } = await appendGuestCheckedIn();

        await given((observability) => {
          const consumer = eventStore.consumer({ scheduler, observability });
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
              .hasSingleSpanNamed(
                `${EmmettSpans.processor.handle.operation} ${processorId}`,
              )
              .hasAttributes({
                [MessagingAttributes.destination.name]: 'emt:in_memory',
                [MessagingAttributes.destination.partition.id]: 'emt:default',
              });
            spans
              .hasSingleSpanNamed(
                `${EmmettSpans.processor.message.handle.operation} GuestCheckedIn`,
              )
              .hasAttributes({
                [MessagingAttributes.destination.name]: 'emt:in_memory',
                [MessagingAttributes.destination.partition.id]: 'emt:default',
              });
          });
      },
    );

    void describe('processor lag', () => {
      const lag = EmmettMetrics.processor.lag.count.name;
      const lagDuration = EmmettMetrics.processor.lag.duration.name;

      const appendGuests = async (count: number) => {
        let last = bigIntProcessorCheckpoint(0n);
        for (let i = 0; i < count; i++)
          ({ lastEventGlobalPosition: last } = await appendGuestCheckedIn());
        return last;
      };

      const isAt = (event: RecordedMessage, position: bigint) =>
        getCheckpoint(event) === bigIntProcessorCheckpoint(position);

      const lagValues = (meter: CollectingMeter, processorId: string) =>
        meter.gauges
          .filter(
            (gauge) =>
              gauge.name === lag &&
              gauge.attributes?.[EmmettAttributes.processor.id] === processorId,
          )
          .map((gauge) => gauge.value);

      const pausedAt = (position: bigint) => {
        const reached = asyncAwaiter();
        const release = asyncAwaiter();
        return {
          reached: reached.wait,
          release: () => release.resolve(),
          eachMessage: async (event: RecordedMessage) => {
            if (isAt(event, position)) {
              reached.resolve();
              await release.wait;
            }
          },
        };
      };

      void it(
        'counts the messages a processor still has to handle when metrics are collected',
        withDeadline,
        async () => {
          const scheduler = Scheduler.fixed();
          const handling = pausedAt(3n);
          const handledUpTo = await appendGuests(2);

          await given((observability) => {
            const consumer = eventStore.consumer({ scheduler, observability });
            consumer.reactor<GuestStayEvent>({
              processorId: 'guests',
              eachMessage: handling.eachMessage,
            });
            return consumer;
          })
            .when(async (consumer, { meter }) => {
              void consumer.start();
              await scheduler.advanceUntil(consumer.whenProcessed(handledUpTo));
              await appendGuests(4);
              await scheduler.advanceUntil(handling.reached);
              await meter.collect();
              handling.release();
              await consumer.close();
            })
            .then(({ metrics }) =>
              metrics
                .haveGaugeNamed(lag)
                .recordedValues([4])
                .hasAttributes({ [EmmettAttributes.processor.id]: 'guests' })
                .hasUnit('{message}'),
            );
        },
      );

      void it(
        'reads the append time from the store clock and records how long ago the last handled message was appended',
        withDeadline,
        async () => {
          const scheduler = Scheduler.fixed();
          const appendedAt = new Date('2026-12-09T10:00:00Z');
          await using store = getInMemoryEventStore({
            clock: { now: () => appendedAt.getTime() },
          });
          const guestId = uuid();
          const appendGuest = () =>
            store.appendToStream(`guestStay-${guestId}`, [
              { type: 'GuestCheckedIn', data: { guestId } },
            ]);
          const handling = pausedAt(2n);
          const { lastEventGlobalPosition: handledUpTo } = await appendGuest();

          await given((observability) => {
            const consumer = store.consumer({ scheduler, observability });
            consumer.reactor<GuestStayEvent>({
              processorId: 'guests',
              clock: { now: () => appendedAt.getTime() + 30_000 },
              eachMessage: handling.eachMessage,
            });
            return consumer;
          })
            .when(async (consumer, { meter }) => {
              void consumer.start();
              await scheduler.advanceUntil(consumer.whenProcessed(handledUpTo));
              await appendGuest();
              await scheduler.advanceUntil(handling.reached);
              await meter.collect();
              handling.release();
              await consumer.close();
              const { events } = await store.readStream(`guestStay-${guestId}`);
              return events.map((event) => event.metadata.timestamp);
            })
            .then(({ result, metrics }) => {
              assertDeepEqual([appendedAt, appendedAt], result);
              metrics
                .haveGaugeNamed(lagDuration)
                .recordedValues([30])
                .hasAttributes({ [EmmettAttributes.processor.id]: 'guests' })
                .hasUnit('s');
            });
        },
      );

      void it(
        'forwards the store clock to consumers and lets consumer options override it',
        withDeadline,
        async () => {
          const scheduler = Scheduler.fixed();
          const appendedAt = new Date('2026-12-09T10:00:00Z');
          const runWith = async (
            processorId: string,
            consumerClock: Clock | undefined,
            expectedLag: number,
          ) => {
            let storeNow = appendedAt.getTime();
            await using store = getInMemoryEventStore({
              clock: { now: () => storeNow },
            });
            const guestId = uuid();
            const appendGuest = () =>
              store.appendToStream(`guestStay-${guestId}`, [
                { type: 'GuestCheckedIn', data: { guestId } },
              ]);
            const handling = pausedAt(2n);
            const { lastEventGlobalPosition: handledUpTo } =
              await appendGuest();
            storeNow = appendedAt.getTime() + 30_000;

            await given((observability) => {
              const consumer = store.consumer({
                scheduler,
                observability,
                clock: consumerClock,
              });
              consumer.reactor<GuestStayEvent>({
                processorId,
                eachMessage: handling.eachMessage,
              });
              return consumer;
            })
              .when(async (consumer, { meter }) => {
                void consumer.start();
                await scheduler.advanceUntil(
                  consumer.whenProcessed(handledUpTo),
                );
                await appendGuest();
                await scheduler.advanceUntil(handling.reached);
                await meter.collect();
                handling.release();
                await consumer.close();
              })
              .then(({ metrics }) => {
                metrics
                  .haveGaugeNamed(lagDuration)
                  .recordedValues([expectedLag])
                  .hasAttributes({
                    [EmmettAttributes.processor.id]: processorId,
                  })
                  .hasUnit('s');
              });
          };

          await runWith('inherited-clock', undefined, 30);
          await runWith(
            'override-clock',
            { now: () => appendedAt.getTime() + 45_000 },
            45,
          );
        },
      );

      void it(
        'uses the store clock when the timestamp passed in the message metadata is not a date',
        withDeadline,
        async () => {
          const scheduler = Scheduler.fixed();
          const appendedAt = new Date('2026-12-09T10:00:00Z');
          await using store = getInMemoryEventStore({
            clock: { now: () => appendedAt.getTime() },
          });
          const guestId = uuid();
          const appendGuest = () =>
            store.appendToStream(`guestStay-${guestId}`, [
              {
                type: 'GuestCheckedIn',
                data: { guestId },
                metadata: { timestamp: 'not a date' },
              },
            ]);
          const handling = pausedAt(2n);
          const { lastEventGlobalPosition: handledUpTo } = await appendGuest();

          await given((observability) => {
            const consumer = store.consumer({ scheduler, observability });
            consumer.reactor<GuestStayEvent>({
              processorId: 'guests',
              clock: { now: () => appendedAt.getTime() + 30_000 },
              eachMessage: handling.eachMessage,
            });
            return consumer;
          })
            .when(async (consumer, { meter }) => {
              void consumer.start();
              await scheduler.advanceUntil(consumer.whenProcessed(handledUpTo));
              await appendGuest();
              await scheduler.advanceUntil(handling.reached);
              await meter.collect();
              handling.release();
              await consumer.close();
              const { events } = await store.readStream(`guestStay-${guestId}`);
              return events.map((event) => event.metadata.timestamp);
            })
            .then(({ result, metrics }) => {
              assertDeepEqual([appendedAt, appendedAt], result);
              metrics
                .haveGaugeNamed(lagDuration)
                .recordedValues([30])
                .hasAttributes({ [EmmettAttributes.processor.id]: 'guests' })
                .hasUnit('s');
            });
        },
      );

      void it('keeps the timestamp passed in the message metadata', async () => {
        const passedIn = new Date('2026-12-01T08:00:00Z');
        await using store = getInMemoryEventStore({
          clock: { now: () => new Date('2026-12-09T10:00:00Z').getTime() },
        });
        const guestId = uuid();
        await store.appendToStream(`guestStay-${guestId}`, [
          {
            type: 'GuestCheckedIn',
            data: { guestId },
            metadata: { timestamp: passedIn },
          },
        ]);

        const { events } = await store.readStream(`guestStay-${guestId}`);

        assertDeepEqual(
          [passedIn],
          events.map((event) => event.metadata.timestamp),
        );
      });

      void it(
        'counts the whole store for processors started from the beginning and from the end that have handled nothing',
        withDeadline,
        async () => {
          const release = asyncAwaiter();
          const waitBeforeHandling = () => release.wait;
          await appendGuests(14);

          await given((observability) => {
            const consumer = eventStore.consumer({ observability });
            consumer.reactor<GuestStayEvent>({
              processorId: 'from-beginning',
              startFrom: 'BEGINNING',
              eachMessage: waitBeforeHandling,
            });
            consumer.reactor<GuestStayEvent>({
              processorId: 'from-end',
              startFrom: 'END',
              eachMessage: waitBeforeHandling,
            });
            return consumer;
          })
            .when(async (consumer, { meter }) => {
              void consumer.start();
              await consumer.whenStarted();
              await meter.collect();
              release.resolve();
              await consumer.close();
              return {
                fromBeginning: lagValues(meter, 'from-beginning'),
                fromEnd: lagValues(meter, 'from-end'),
              };
            })
            .then(({ result }) =>
              assertDeepEqual({ fromBeginning: [14], fromEnd: [14] }, result),
            );
        },
      );

      void it(
        'records one value per processor, reading the last checkpoint of the store once per collection',
        withDeadline,
        async () => {
          const scheduler = Scheduler.fixed();
          let lastCheckpointReads = 0;
          const countsLastCheckpointReads = {
            decorateSource: <S extends MessageSource>(source: S): S => ({
              ...source,
              readLastMessageCheckpoint: () => {
                lastCheckpointReads++;
                return source.readLastMessageCheckpoint();
              },
            }),
          };
          const handledUpTo = await appendGuests(3);

          await given((observability) => {
            const consumer = eventStore.consumer({
              scheduler,
              observability,
              behaviours: [countsLastCheckpointReads],
            });
            consumer.reactor<GuestStayEvent>({
              processorId: 'first',
              eachMessage: () => {},
            });
            consumer.reactor<GuestStayEvent>({
              processorId: 'second',
              eachMessage: () => {},
            });
            return consumer;
          })
            .when(async (consumer, { meter }) => {
              void consumer.start();
              await scheduler.advanceUntil(consumer.whenProcessed(handledUpTo));
              const readsBefore = lastCheckpointReads;
              await meter.collect();
              const reads = lastCheckpointReads - readsBefore;
              await consumer.close();
              return {
                reads,
                first: lagValues(meter, 'first'),
                second: lagValues(meter, 'second'),
              };
            })
            .then(({ result }) =>
              assertDeepEqual({ reads: 1, first: [0], second: [0] }, result),
            );
        },
      );

      void it(
        'records no lag once the consumer stopped',
        withDeadline,
        async () => {
          const scheduler = Scheduler.fixed();
          const handledUpTo = await appendGuests(2);

          await given((observability) => {
            const consumer = eventStore.consumer({ scheduler, observability });
            consumer.reactor<GuestStayEvent>({
              processorId: 'guests',
              eachMessage: () => {},
            });
            return consumer;
          })
            .when(async (consumer, { meter }) => {
              void consumer.start();
              await scheduler.advanceUntil(consumer.whenProcessed(handledUpTo));
              await consumer.stop();
              await meter.collect();
              return lagValues(meter, 'guests');
            })
            .then(({ result }) => assertDeepEqual([], result));
        },
      );

      void it(
        'keeps counting from the last handled message after a batch failed',
        withDeadline,
        async () => {
          const scheduler = Scheduler.fixed();
          const handling = pausedAt(4n);
          const handledUpTo = await appendGuests(2);

          await given((observability) => {
            const consumer = eventStore.consumer({ scheduler, observability });
            consumer.reactor<GuestStayEvent>({
              processorId: 'failing',
              retry: NoRetries,
              eachMessage: (event) => {
                if (isAt(event, 3n)) throw new EmmettError('boom');
              },
            });
            consumer.reactor<GuestStayEvent>({
              processorId: 'running',
              eachMessage: handling.eachMessage,
            });
            return consumer;
          })
            .when(async (consumer, { meter }) => {
              void consumer.start();
              await scheduler.advanceUntil(consumer.whenProcessed(handledUpTo));
              await appendGuests(4);
              await scheduler.advanceUntil(handling.reached);
              await meter.collect();
              handling.release();
              await consumer.close();
              return lagValues(meter, 'failing');
            })
            .then(({ result }) => assertDeepEqual([4], result));
        },
      );

      void it(
        'counts from the checkpoint a processor resumed from before it handles a message',
        withDeadline,
        async () => {
          const release = asyncAwaiter();
          await appendGuests(6);

          await given((observability) =>
            eventStore.consumer({
              observability,
              processors: [
                reactor<GuestStayEvent>({
                  processorId: 'guests',
                  checkpoints: {
                    read: () =>
                      Promise.resolve({
                        lastCheckpoint: bigIntProcessorCheckpoint(2n),
                      }),
                    store: ({ message }) =>
                      Promise.resolve({
                        success: true,
                        newCheckpoint: getCheckpoint(message),
                      }),
                    reset: () =>
                      Promise.resolve({ success: true, newCheckpoint: null }),
                  },
                  eachMessage: () => release.wait,
                }),
              ],
            }),
          )
            .when(async (consumer, { meter }) => {
              void consumer.start();
              await consumer.whenStarted();
              await meter.collect();
              release.resolve();
              await consumer.close();
              return lagValues(meter, 'guests');
            })
            .then(({ result }) => assertDeepEqual([4], result));
        },
      );

      void it(
        'counts from an explicit start checkpoint before the processor handles a message',
        withDeadline,
        async () => {
          const release = asyncAwaiter();
          await appendGuests(6);

          await given((observability) => {
            const consumer = eventStore.consumer({ observability });
            consumer.reactor<GuestStayEvent>({
              processorId: 'guests',
              startFrom: { lastCheckpoint: bigIntProcessorCheckpoint(2n) },
              eachMessage: () => release.wait,
            });
            return consumer;
          })
            .when(async (consumer, { meter }) => {
              void consumer.start();
              await consumer.whenStarted();
              await meter.collect();
              release.resolve();
              await consumer.close();
              return lagValues(meter, 'guests');
            })
            .then(({ result }) => assertDeepEqual([4], result));
        },
      );

      void it(
        'counts no messages for an empty store',
        withDeadline,
        async () => {
          await given((observability) => {
            const consumer = eventStore.consumer({ observability });
            consumer.reactor<GuestStayEvent>({
              processorId: 'guests',
              eachMessage: () => {},
            });
            return consumer;
          })
            .when(async (consumer, { meter }) => {
              void consumer.start();
              await consumer.whenStarted();
              await meter.collect();
              await consumer.close();
              return lagValues(meter, 'guests');
            })
            .then(({ result }) => assertDeepEqual([0], result));
        },
      );

      void it(
        'never counts below zero when the processor handles a message while the last checkpoint is read',
        withDeadline,
        async () => {
          const scheduler = Scheduler.fixed();
          const handledUpTo = await appendGuests(2);
          let handleWhileReading: (() => Promise<void>) | undefined;
          const handlesWhileReadingLastCheckpoint = {
            decorateSource: <S extends MessageSource>(source: S): S => ({
              ...source,
              readLastMessageCheckpoint: async () => {
                const lastCheckpoint = await source.readLastMessageCheckpoint();
                await handleWhileReading?.();
                return lastCheckpoint;
              },
            }),
          };

          await given((observability) => {
            const consumer = eventStore.consumer({
              scheduler,
              observability,
              behaviours: [handlesWhileReadingLastCheckpoint],
            });
            consumer.reactor<GuestStayEvent>({
              processorId: 'guests',
              eachMessage: () => {},
            });
            return consumer;
          })
            .when(async (consumer, { meter }) => {
              void consumer.start();
              await scheduler.advanceUntil(consumer.whenProcessed(handledUpTo));
              handleWhileReading = async () => {
                handleWhileReading = undefined;
                await scheduler.advanceUntil(
                  consumer.whenProcessed(await appendGuests(1)),
                );
              };
              await meter.collect();
              await consumer.close();
              return lagValues(meter, 'guests');
            })
            .then(({ result }) => assertDeepEqual([0], result));
        },
      );

      void it(
        'follows the handled messages of a reactor without a checkpoint store, and of one whose checkpoint store does not store',
        withDeadline,
        async () => {
          const scheduler = Scheduler.fixed();
          const withoutStore = pausedAt(3n);
          const notStoring = pausedAt(3n);
          const handled = {
            withoutStore: asyncAwaiter(),
            notStoring: asyncAwaiter(),
          };
          await appendGuests(2);

          await given((observability) =>
            eventStore.consumer({
              observability,
              scheduler,
              processors: [
                reactor<GuestStayEvent>({
                  processorId: 'without-store',
                  eachMessage: async (event) => {
                    if (isAt(event, 2n)) handled.withoutStore.resolve();
                    await withoutStore.eachMessage(event);
                  },
                }),
                reactor<GuestStayEvent>({
                  processorId: 'not-storing',
                  checkpoints: {
                    read: () => Promise.resolve({ lastCheckpoint: null }),
                    store: () =>
                      Promise.resolve({ success: false, reason: 'IGNORED' }),
                    reset: () =>
                      Promise.resolve({ success: true, newCheckpoint: null }),
                  },
                  eachMessage: async (event) => {
                    if (isAt(event, 2n)) handled.notStoring.resolve();
                    await notStoring.eachMessage(event);
                  },
                }),
              ],
            }),
          )
            .when(async (consumer, { meter }) => {
              void consumer.start();
              await scheduler.advanceUntil(handled.withoutStore.wait);
              await scheduler.advanceUntil(handled.notStoring.wait);
              await appendGuests(4);
              await scheduler.advanceUntil(withoutStore.reached);
              await scheduler.advanceUntil(notStoring.reached);
              await meter.collect();
              withoutStore.release();
              notStoring.release();
              await consumer.close();
              return {
                withoutStore: lagValues(meter, 'without-store'),
                notStoring: lagValues(meter, 'not-storing'),
              };
            })
            .then(({ result }) =>
              assertDeepEqual({ withoutStore: [4], notStoring: [4] }, result),
            );
        },
      );
    });

    void it(
      'a consumer with no observability configured logs nothing',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const { lastEventGlobalPosition } = await appendGuestCheckedIn();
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

        await using consumer = eventStore.consumer({ scheduler });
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

  void describe('eachMessage', () => {
    void it(
      'handles all events appended to event store BEFORE processor was started',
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
        await using consumer = eventStore.consumer({ scheduler });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          stopAfter: (event) =>
            event.metadata.globalPosition ===
            appendResult.lastEventGlobalPosition,
          eachMessage: (event) => {
            result.push(event);
          },
        });

        await scheduler.advanceUntil(consumer.start());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored, result);
      },
    );

    void it(
      'handles all events appended to event store AFTER processor was started',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given

        const result: GuestStayEvent[] = [];

        // When
        await using consumer = eventStore.consumer({ scheduler });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          eachMessage: (event) => {
            result.push(event);
          },
        });

        const guestId = uuid();
        const streamName = `guestStay-${guestId}`;
        const events: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ];

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored, result);
      },
    );

    void it(
      'handles ONLY events AFTER provided global position',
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
        const { lastEventGlobalPosition: startPosition } =
          await eventStore.appendToStream(streamName, initialEvents);

        const events: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
        ];

        const result: GuestStayEvent[] = [];

        // When
        await using consumer = eventStore.consumer({ scheduler });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          startFrom: {
            lastCheckpoint: startPosition,
          },
          eachMessage: (event) => {
            result.push(event);
          },
        });

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored.slice(initialEvents.length), result);
      },
    );

    void it(
      'handles all events when CURRENT position is NOT stored',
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

        await eventStore.appendToStream(streamName, initialEvents);

        const events: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
        ];

        const result: GuestStayEvent[] = [];

        // When
        await using consumer = eventStore.consumer({ scheduler });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          startFrom: 'CURRENT',
          eachMessage: (event) => {
            result.push(event);
          },
        });

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored, result);
      },
    );

    void describe('startFrom END across processors in one consumer', () => {
      void it(
        'does not flood END processor when mixed with BEGINNING processor in one consumer',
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
          await eventStore.appendToStream(streamName, initialEvents);

          const newEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
            { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
          ];

          const fromBeginning: GuestStayEvent[] = [];
          const fromEnd: GuestStayEvent[] = [];

          // When
          await using consumer = eventStore.consumer({ scheduler });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: 'BEGINNING',
            eachMessage: (event) => {
              fromBeginning.push(event);
            },
          });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: 'END',
            eachMessage: (event) => {
              fromEnd.push(event);
            },
          });

          void consumer.start();
          await consumer.whenStarted();

          await eventStore.appendToStream(streamName, newEvents);

          await scheduler.advanceUntil(consumer.whenCaughtUp());

          // Then the BEGINNING processor sees the whole history,
          // while the END processor sees only messages appended after start
          const { events: stored } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          assertDeepEqual(stored, fromBeginning);
          assertDeepEqual(stored.slice(initialEvents.length), fromEnd);
        },
      );

      void it(
        'resumes a checkpointed projection from its checkpoint while an END reactor sees only new events',
        withDeadline,
        async () => {
          const scheduler = Scheduler.fixed();
          const guestId = uuid();
          const otherGuestId = uuid();
          const streamName = `guestStay-${guestId}`;

          const initialEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId } },
            { type: 'GuestCheckedOut', data: { guestId } },
          ];
          const { lastEventGlobalPosition: resumeCheckpoint } =
            await eventStore.appendToStream(streamName, initialEvents);

          const backlogEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
            { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
          ];
          await eventStore.appendToStream(streamName, backlogEvents);

          const newEvents: GuestStayEvent[] = [
            { type: 'GuestCheckedIn', data: { guestId } },
            { type: 'GuestCheckedOut', data: { guestId } },
          ];

          const fromResuming: GuestStayEvent[] = [];
          const fromEnd: GuestStayEvent[] = [];

          await using consumer = eventStore.consumer({ scheduler });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: { lastCheckpoint: resumeCheckpoint },
            eachMessage: (event) => {
              fromResuming.push(event);
            },
          });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: 'END',
            eachMessage: (event) => {
              fromEnd.push(event);
            },
          });

          void consumer.start();
          await consumer.whenStarted();

          await eventStore.appendToStream(streamName, newEvents);

          await scheduler.advanceUntil(consumer.whenCaughtUp());

          const { events: stored } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          assertDeepEqual(stored.slice(initialEvents.length), fromResuming);
          assertDeepEqual(
            stored.slice(initialEvents.length + backlogEvents.length),
            fromEnd,
          );
        },
      );

      void it(
        'multiple END reactors in one consumer each handle only new events',
        withDeadline,
        async () => {
          const scheduler = Scheduler.fixed();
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

          const firstEnd: GuestStayEvent[] = [];
          const secondEnd: GuestStayEvent[] = [];

          await using consumer = eventStore.consumer({ scheduler });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: 'END',
            eachMessage: (event) => {
              firstEnd.push(event);
            },
          });
          consumer.reactor<GuestStayEvent>({
            processorId: uuid(),
            startFrom: 'END',
            eachMessage: (event) => {
              secondEnd.push(event);
            },
          });

          void consumer.start();
          await consumer.whenStarted();

          await eventStore.appendToStream(streamName, newEvents);

          await scheduler.advanceUntil(consumer.whenCaughtUp());

          const { events: stored } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          assertDeepEqual(stored.slice(initialEvents.length), firstEnd);
          assertDeepEqual(stored.slice(initialEvents.length), secondEnd);
        },
      );
    });

    void it(
      'delivers all events appended after starting from END as the stream grows',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const guestId = uuid();
        const otherGuestId = uuid();
        const streamName = `guestStay-${guestId}`;

        const initialEvents: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ];
        await eventStore.appendToStream(streamName, initialEvents);

        const firstAppend: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
        ];
        const secondAppend: GuestStayEvent[] = [
          { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
        ];

        const fromEnd: GuestStayEvent[] = [];

        await using consumer = eventStore.consumer({ scheduler });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          startFrom: 'END',
          eachMessage: (event) => {
            fromEnd.push(event);
          },
        });

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, firstAppend);
        await eventStore.appendToStream(streamName, secondAppend);

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored.slice(initialEvents.length), fromEnd);
      },
    );

    (['BEGINNING', 'END'] as const).forEach((startFrom) => {
      void it(
        `does not persist a reactor checkpoint across a restart when checkpoints are DISABLED (startFrom ${startFrom})`,
        withDeadline,
        async () => {
          const scheduler = Scheduler.fixed();
          const guestId = uuid();
          const otherGuestId = uuid();
          const thirdGuestId = uuid();
          const streamName = `guestStay-${guestId}`;
          const processorId = uuid();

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

          await using firstConsumer = eventStore.consumer({ scheduler });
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
          await scheduler.advanceUntil(firstConsumer.whenCaughtUp());

          await firstConsumer.close();

          await using secondConsumer = eventStore.consumer({ scheduler });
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
          await scheduler.advanceUntil(secondConsumer.whenCaughtUp());

          const { events: stored } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          const firstRunEnd = initialEvents.length + firstNewEvents.length;
          const expectedFirstRun =
            startFrom === 'BEGINNING'
              ? stored.slice(0, firstRunEnd)
              : stored.slice(initialEvents.length, firstRunEnd);
          const expectedSecondRun =
            startFrom === 'BEGINNING' ? stored : stored.slice(firstRunEnd);

          assertDeepEqual(expectedFirstRun, firstRun);
          assertDeepEqual(expectedSecondRun, secondRun);
        },
      );

      void it(
        `does not persist a projector checkpoint across a restart when checkpoints are DISABLED (startFrom ${startFrom})`,
        withDeadline,
        async () => {
          const scheduler = Scheduler.fixed();
          const guestId = uuid();
          const otherGuestId = uuid();
          const thirdGuestId = uuid();
          const streamName = `guestStay-${guestId}`;
          const processorId = uuid();
          const projectionName = `guestStays-${uuid()}`;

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

          await using firstConsumer = eventStore.consumer({ scheduler });
          firstConsumer.projector<GuestStayEvent>({
            processorId,
            startFrom,
            checkpoints: 'DISABLED',
            projection: collectingProjection(firstRun, projectionName),
          });

          void firstConsumer.start();
          await firstConsumer.whenStarted();
          await eventStore.appendToStream(streamName, firstNewEvents);
          await scheduler.advanceUntil(firstConsumer.whenCaughtUp());

          await firstConsumer.close();

          await using secondConsumer = eventStore.consumer({ scheduler });
          secondConsumer.projector<GuestStayEvent>({
            processorId,
            startFrom,
            checkpoints: 'DISABLED',
            projection: collectingProjection(secondRun, projectionName),
          });

          void secondConsumer.start();
          await secondConsumer.whenStarted();
          await eventStore.appendToStream(streamName, secondNewEvents);
          await scheduler.advanceUntil(secondConsumer.whenCaughtUp());

          const { events: stored } =
            await eventStore.readStream<GuestStayEvent>(streamName);
          const firstRunEnd = initialEvents.length + firstNewEvents.length;
          const expectedFirstRun =
            startFrom === 'BEGINNING'
              ? stored.slice(0, firstRunEnd)
              : stored.slice(initialEvents.length, firstRunEnd);
          const expectedSecondRun =
            startFrom === 'BEGINNING' ? stored : stored.slice(firstRunEnd);

          assertDeepEqual(expectedFirstRun, firstRun);
          assertDeepEqual(expectedSecondRun, secondRun);
        },
      );
    });

    void it(
      'handles only new events when CURRENT position is stored for restarted consumer',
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
        const { lastEventGlobalPosition: startPosition } =
          await eventStore.appendToStream(streamName, initialEvents);

        const events: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
        ];

        let result: GuestStayEvent[] = [];

        // When
        await using consumer = eventStore.consumer({ scheduler });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          startFrom: 'CURRENT',
          stopAfter: (event) => event.metadata.globalPosition === startPosition,
          eachMessage: (event) => {
            result.push(event);
          },
        });

        await scheduler.advanceUntil(consumer.start());
        await consumer.stop();

        result = [];

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored.slice(initialEvents.length), result);
      },
    );

    void it(
      'handles only new events when CURRENT position is stored for a new consumer',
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
        const { lastEventGlobalPosition: startPosition } =
          await eventStore.appendToStream(streamName, initialEvents);

        const events: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
        ];

        let result: GuestStayEvent[] = [];

        const processorOptions: InMemoryReactorOptions<GuestStayEvent> = {
          processorId: uuid(),
          startFrom: 'CURRENT',
          stopAfter: (event) => event.metadata.globalPosition === startPosition,
          eachMessage: (event) => {
            result.push(event);
          },
        };

        // When
        await using consumer = eventStore.consumer({ scheduler });

        consumer.reactor<GuestStayEvent>(processorOptions);

        await scheduler.advanceUntil(consumer.start());

        await consumer.close();

        result = [];

        await using newConsumer = eventStore.consumer({ scheduler });
        newConsumer.reactor<GuestStayEvent>(processorOptions);

        void newConsumer.start();
        await newConsumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await scheduler.advanceUntil(newConsumer.whenCaughtUp());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored.slice(initialEvents.length), result);
      },
    );

    void it(
      'handles only new events when startFrom END is specified',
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
        await eventStore.appendToStream(streamName, initialEvents);

        const events: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
        ];

        const result: GuestStayEvent[] = [];

        // When
        await using consumer = eventStore.consumer({ scheduler });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          startFrom: 'END',
          eachMessage: (event) => {
            result.push(event);
          },
        });

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored.slice(initialEvents.length), result);
      },
    );

    void it(
      'handles events on empty store when startFrom END is specified',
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

        const result: GuestStayEvent[] = [];

        // When
        await using consumer = eventStore.consumer({ scheduler });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          startFrom: 'END',
          eachMessage: (event) => {
            result.push(event);
          },
        });

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, events);

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored, result);
      },
    );

    void it(
      'restarted END consumer resumes from last checkpoint',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const otherGuestId = uuid();
        const thirdGuestId = uuid();
        const streamName = `guestStay-${guestId}`;

        const initialEvents: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ];
        await eventStore.appendToStream(streamName, initialEvents);

        const firstBatch: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
        ];

        let result: GuestStayEvent[] = [];

        await using consumer = eventStore.consumer({ scheduler });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          startFrom: 'END',
          eachMessage: (event) => {
            result.push(event);
          },
        });

        // Run 1: process first batch appended after END start
        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, firstBatch);
        await scheduler.advanceUntil(consumer.whenCaughtUp());
        await consumer.stop();

        // Run 2: restart and process second batch only
        result = [];

        const secondBatch: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: thirdGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: thirdGuestId } },
        ];

        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, secondBatch);

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(
          stored.slice(initialEvents.length + firstBatch.length),
          result,
        );
      },
    );

    void it(
      'restarted END consumer handles events appended while stopped',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const otherGuestId = uuid();
        const thirdGuestId = uuid();
        const streamName = `guestStay-${guestId}`;

        const initialEvents: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ];
        await eventStore.appendToStream(streamName, initialEvents);

        const firstBatch: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
        ];

        let result: GuestStayEvent[] = [];

        await using consumer = eventStore.consumer({ scheduler });
        consumer.reactor<GuestStayEvent>({
          processorId: uuid(),
          startFrom: 'END',
          eachMessage: (event) => {
            result.push(event);
          },
        });

        // Run 1: process first batch appended after END start
        void consumer.start();
        await consumer.whenStarted();

        await eventStore.appendToStream(streamName, firstBatch);
        await scheduler.advanceUntil(consumer.whenCaughtUp());
        const { events: storedAfterFirstRun } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(
          storedAfterFirstRun.slice(initialEvents.length),
          result,
        );
        await consumer.stop();

        // Run 2: process events appended while stopped
        result = [];

        const secondBatch: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: thirdGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: thirdGuestId } },
        ];

        await eventStore.appendToStream(streamName, secondBatch);

        void consumer.start();
        await consumer.whenStarted();

        await scheduler.advanceUntil(consumer.whenCaughtUp());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(
          stored.slice(initialEvents.length + firstBatch.length),
          result,
        );
      },
    );

    void it.each([{ version: 1 }, { version: 2 }])(
      'recreated END consumer handles events appended while stopped and after restart (version $version)',
      withDeadline,
      async ({ version }) => {
        const scheduler = Scheduler.fixed();
        // Given
        const guestId = uuid();
        const otherGuestId = uuid();
        const thirdGuestId = uuid();
        const streamName = `guestStay-${guestId}`;

        const initialEvents: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId } },
          { type: 'GuestCheckedOut', data: { guestId } },
        ];
        await eventStore.appendToStream(streamName, initialEvents);

        const firstBatch: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: otherGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: otherGuestId } },
        ];

        let result: GuestStayEvent[] = [];

        const reactorDefinition: InMemoryReactorOptions<GuestStayEvent> = {
          processorId: uuid(),
          startFrom: 'END',
          version,
          eachMessage: (event) => {
            result.push(event);
          },
        };

        await using firstConsumer = eventStore.consumer({ scheduler });
        firstConsumer.reactor<GuestStayEvent>(reactorDefinition);

        // Run 1: process first batch appended after END start
        void firstConsumer.start();

        await firstConsumer.whenStarted();

        await eventStore.appendToStream(streamName, firstBatch);
        await scheduler.advanceUntil(firstConsumer.whenCaughtUp());
        const { events: storedAfterFirstRun } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(
          storedAfterFirstRun.slice(initialEvents.length),
          result,
        );

        await firstConsumer.close();

        // Run 2: process events appended while stopped
        await using secondConsumer = eventStore.consumer({ scheduler });
        secondConsumer.reactor<GuestStayEvent>(reactorDefinition);
        result = [];

        const secondBatch: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: thirdGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: thirdGuestId } },
        ];

        const liveGuestId = uuid();
        const liveBatch: GuestStayEvent[] = [
          { type: 'GuestCheckedIn', data: { guestId: liveGuestId } },
          { type: 'GuestCheckedOut', data: { guestId: liveGuestId } },
        ];

        await eventStore.appendToStream(streamName, secondBatch);

        void secondConsumer.start();
        await secondConsumer.whenStarted();

        await eventStore.appendToStream(streamName, liveBatch);
        await scheduler.advanceUntil(secondConsumer.whenCaughtUp());

        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(
          stored.slice(initialEvents.length + firstBatch.length),
          result,
        );
      },
    );

    void it(
      'new consumer with same processorId resumes despite startFrom BEGINNING after graceful stop',
      withDeadline,
      async () => {
        const scheduler = Scheduler.fixed();
        const processorId = uuid();
        const guestId = uuid();
        const streamName = `guestStay-${guestId}`;

        const { lastEventGlobalPosition } = await eventStore.appendToStream(
          streamName,
          [{ type: 'GuestCheckedIn', data: { guestId } }],
        );

        await using consumer1 = eventStore.consumer({ scheduler });
        consumer1.reactor<GuestStayEvent>({
          processorId,
          startFrom: 'BEGINNING',
          stopAfter: (event) =>
            event.metadata.globalPosition === lastEventGlobalPosition,
          eachMessage: () => {},
        });

        await scheduler.advanceUntil(consumer1.start());

        await consumer1.close();

        const nextEvent: GuestStayEvent = {
          type: 'GuestCheckedOut',
          data: { guestId },
        };
        const { lastEventGlobalPosition: nextPosition } =
          await eventStore.appendToStream(streamName, [nextEvent]);
        const result: GuestStayEvent[] = [];

        await using consumer2 = eventStore.consumer({ scheduler });
        consumer2.reactor<GuestStayEvent>({
          processorId,
          startFrom: 'BEGINNING',
          stopAfter: (event) => event.metadata.globalPosition === nextPosition,
          eachMessage: (event) => {
            result.push(event);
          },
        });

        await scheduler.advanceUntil(consumer2.start());
        const { events: stored } =
          await eventStore.readStream<GuestStayEvent>(streamName);
        assertDeepEqual(stored.slice(1), result);
      },
    );
  });
});

type GuestCheckedIn = Event<'GuestCheckedIn', { guestId: string }>;
type GuestCheckedOut = Event<'GuestCheckedOut', { guestId: string }>;

type GuestStayEvent = GuestCheckedIn | GuestCheckedOut;
