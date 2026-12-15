import { EmmettTelemetryNaming } from '@event-driven-io/emmett';
import {
  ObservabilitySpec,
  testObservabilityContextGenerator,
} from '@event-driven-io/almanac';
import {
  assertDeepEqual,
  EmmettAttributes,
  MessagingAttributes,
  setupEmmettObservability,
  type EmmettObservabilityConfig,
  type Event,
  type ReadEvent,
} from '@event-driven-io/emmett';
import { jsonEvent } from '@eventstore/db-client';
import { v4 as uuid } from 'uuid';
import { afterEach, beforeAll, describe, it } from 'vitest';
import {
  getSharedEventStoreDB,
  type SharedEventStoreDB,
} from '../testing/sharedEventStoreDB';
import {
  getEventStoreDBEventStore,
  type EventStoreDBEventStore,
} from './eventstoreDBEventStore';

type ProductItemAdded = Event<
  'ProductItemAdded',
  { productItem: { productId: string; quantity: number; price: number } }
>;

void describe('EventStoreDBEventStore observability', () => {
  const given = ObservabilitySpec.for({ naming: EmmettTelemetryNaming });
  const withDeadline = { timeout: 30000 };
  let eventStoreDB: SharedEventStoreDB;

  beforeAll(() => {
    eventStoreDB = getSharedEventStoreDB();
  });

  const productItem = {
    productId: '123',
    quantity: 10,
    price: 3,
  };

  void it(
    'should record observability while appending',
    withDeadline,
    async () => {
      const streamName = `shopping_cart-${uuid()}`;

      await given((observability) => ({
        eventStore: getEventStoreDBEventStore(eventStoreDB.getClient(), {
          observability,
        }),
      }))
        .when(({ eventStore }) =>
          eventStore.appendToStream<ProductItemAdded>(streamName, [
            { type: 'ProductItemAdded', data: { productItem } },
          ]),
        )
        .then(({ spans }) => {
          spans.hasSingleSpanNamed('emmett.stream.append').hasAttributes({
            [EmmettAttributes.scope.main]: true,
            [EmmettAttributes.stream.operation]: 'append',
            [EmmettAttributes.stream.name]: streamName,
            [EmmettAttributes.stream.append.message.count]: 1,
            [EmmettAttributes.stream.version.after]: 0,
          });
        });
    },
  );

  void it(
    'persists the observability id set onto appended events',
    withDeadline,
    async () => {
      const streamName = `shopping_cart-${uuid()}`;
      const appendedMessageId = uuid();

      await given(
        async (observability) => {
          const eventStore = getEventStoreDBEventStore(
            eventStoreDB.getClient(),
            { observability },
          );
          await eventStore.appendToStream<ProductItemAdded>(streamName, [
            { type: 'ProductItemAdded', data: { productItem } },
          ]);
          return eventStore;
        },
        {
          contextGenerator: testObservabilityContextGenerator({
            traceIds: 'append-trace',
            spanIds: 'append-span',
            // EventStoreDB rejects an event id that isn't a UUID
            messageIds: appendedMessageId,
            correlationIds: 'generated-correlation',
          }),
        },
      )
        .when((eventStore) =>
          eventStore.readStream<ProductItemAdded>(streamName),
        )
        .then(({ result }) => {
          const { messageId, correlationId, causationId, traceId, spanId } =
            result.events[0]!.metadata;

          assertDeepEqual(
            {
              messageId: appendedMessageId,
              correlationId: 'generated-correlation',
              // an unseeded causation roots itself on the correlation
              causationId: 'generated-correlation',
              traceId: 'append-trace',
              spanId: 'append-span',
            },
            { messageId, correlationId, causationId, traceId, spanId },
          );
        });
    },
  );

  void it(
    'persists the triggering messageId as causationId when seeded',
    withDeadline,
    async () => {
      const streamName = `shopping_cart-${uuid()}`;

      await given(async (observability) => {
        const eventStore = getEventStoreDBEventStore(eventStoreDB.getClient(), {
          observability,
        });
        await eventStore.appendToStream<ProductItemAdded>(
          streamName,
          [{ type: 'ProductItemAdded', data: { productItem } }],
          {
            observability: {
              context: {
                correlationId: 'seeded-correlation',
                causationId: 'triggering-message',
              },
            },
          },
        );
        return eventStore;
      })
        .when((eventStore) =>
          eventStore.readStream<ProductItemAdded>(streamName),
        )
        .then(({ result }) => {
          const { correlationId, causationId } = result.events[0]!.metadata;

          assertDeepEqual(
            {
              correlationId: 'seeded-correlation',
              causationId: 'triggering-message',
            },
            { correlationId, causationId },
          );
        });
    },
  );

  void it(
    'should record observability while reading',
    withDeadline,
    async () => {
      const streamName = `shopping_cart-${uuid()}`;

      await given(async (observability) => {
        const eventStore = getEventStoreDBEventStore(eventStoreDB.getClient(), {
          observability,
        });
        await eventStore.appendToStream<ProductItemAdded>(streamName, [
          { type: 'ProductItemAdded', data: { productItem } },
        ]);
        return eventStore;
      })
        .when((eventStore) =>
          eventStore.readStream<ProductItemAdded>(streamName),
        )
        .then(({ spans }) => {
          spans
            .hasSingleSpanNamed('emmett.stream.read', { noParent: true })
            .hasAttributes({
              [EmmettAttributes.scope.main]: true,
              [EmmettAttributes.stream.operation]: 'read',
              [EmmettAttributes.stream.name]: streamName,
              [EmmettAttributes.stream.read.message.count]: 1,
              [EmmettAttributes.stream.read.message.types]: [
                'ProductItemAdded',
              ],
            });
        });
    },
  );

  void it(
    'should record observability while aggregating stream',
    withDeadline,
    async () => {
      const streamName = `shopping_cart-${uuid()}`;

      await given(async (observability) => {
        const eventStore = getEventStoreDBEventStore(eventStoreDB.getClient(), {
          observability,
        });
        await eventStore.appendToStream<ProductItemAdded>(streamName, [
          { type: 'ProductItemAdded', data: { productItem } },
        ]);
        return eventStore;
      })
        .when((eventStore) =>
          eventStore.aggregateStream<
            { productItemsCount: number },
            ProductItemAdded
          >(streamName, {
            initialState: () => ({ productItemsCount: 0 }),
            evolve: (state: { productItemsCount: number }) => ({
              productItemsCount: state.productItemsCount + 1,
            }),
          }),
        )
        .then(({ spans }) => {
          const aggregateSpan = spans
            .hasSingleSpanNamed('emmett.stream.aggregate', {
              noParent: true,
            })
            .hasAttributes({
              [EmmettAttributes.scope.main]: true,
              [EmmettAttributes.stream.operation]: 'aggregate',
              [EmmettAttributes.stream.name]: streamName,
              [EmmettAttributes.stream.version.after]: 0,
            });

          aggregateSpan.hasChildNamed('emmett.stream.read').hasAttributes({
            [EmmettAttributes.scope.main]: undefined,
            [EmmettAttributes.stream.operation]: 'read',
            [EmmettAttributes.stream.name]: streamName,
            [EmmettAttributes.stream.read.message.count]: 1,
            [EmmettAttributes.stream.read.message.types]: ['ProductItemAdded'],
          });
        });
    },
  );

  void describe('create spans', () => {
    type CatalogItemAdded = Event<'CatalogItemAdded', { productId: string }>;
    type CatalogItemRemoved = Event<
      'CatalogItemRemoved',
      { productId: string }
    >;
    const A = EmmettAttributes;
    const M = MessagingAttributes;

    const givenCreateSpans = ObservabilitySpec.for({
      naming: {
        ...EmmettTelemetryNaming,
        externalNames: ['shop.message.kind'],
      },
    });

    afterEach(() => setupEmmettObservability(undefined));

    const storeWith = (observability: EmmettObservabilityConfig) => ({
      eventStore: getEventStoreDBEventStore(eventStoreDB.getClient(), {
        observability,
      }),
    });

    const appendTwo = (store: EventStoreDBEventStore, streamName: string) =>
      store.appendToStream<CatalogItemAdded | CatalogItemRemoved>(streamName, [
        { type: 'CatalogItemAdded', data: { productId: 'p-1' } },
        { type: 'CatalogItemRemoved', data: { productId: 'p-1' } },
      ]);

    const traceContextsOf = (events: ReadEvent<Event>[]) =>
      events.map(({ metadata: { traceId, spanId } }) => ({ traceId, spanId }));

    void it(
      'records a PRODUCER create span for each appended message, with $all as its destination',
      withDeadline,
      async () => {
        const streamName = `shopping_cart-${uuid()}`;
        const [first, second] = [uuid(), uuid()];

        await givenCreateSpans((observability) =>
          storeWith({
            ...observability,
            contextGenerator: testObservabilityContextGenerator({
              traceIds: 'unused-trace',
              spanIds: 'unused-span',
              messageIds: [first, second],
            }),
          }),
        )
          .when(({ eventStore }) =>
            eventStore.appendToStream<CatalogItemAdded | CatalogItemRemoved>(
              streamName,
              [
                { type: 'CatalogItemAdded', data: { productId: 'p-1' } },
                { type: 'CatalogItemRemoved', data: { productId: 'p-1' } },
              ],
              {
                observability: {
                  context: { correlationId: 'corr-1', causationId: 'cmd-1' },
                },
              },
            ),
          )
          .then(({ spans }) => {
            for (const [type, messageId] of [
              ['CatalogItemAdded', first],
              ['CatalogItemRemoved', second],
            ] as const)
              spans
                .hasSingleSpanNamed(`emmett.stream.message.append ${type}`)
                .hasParentSpanNamed('emmett.stream.append')
                .hasKind('producer')
                .hasAttributes({
                  [A.message.id]: messageId,
                  [A.message.type]: type,
                  [A.stream.name]: streamName,
                  [A.message.correlationId]: 'corr-1',
                  [A.message.causationId]: 'cmd-1',
                  [M.system.name]: 'emmett',
                  [M.operation.name]: 'append',
                  [M.operation.type]: 'create',
                  [M.message.id]: messageId,
                  [M.destination.name]: '$all',
                  [M.destination.partition.id]: undefined,
                })
                .hasNoAttributeStartingWith('emmett.message.data.');
          });
      },
    );

    void it(
      'stores the trace and span id of its own create span in each message',
      withDeadline,
      async () => {
        const streamName = `shopping_cart-${uuid()}`;

        await givenCreateSpans((observability) => storeWith(observability))
          .when(async ({ eventStore }, { tracer }) => {
            await appendTwo(eventStore, streamName);
            const { events } = await eventStore.readStream(streamName);
            return { events, spans: tracer.spans };
          })
          .then(({ result: { events, spans } }) => {
            const createSpanOf = (type: string) =>
              spans.find(
                (span) => span.name === `emmett.stream.message.append ${type}`,
              )!.ownContext;
            assertDeepEqual(
              [
                createSpanOf('CatalogItemAdded'),
                createSpanOf('CatalogItemRemoved'),
              ],
              traceContextsOf(events),
            );
          });
      },
    );

    void it(
      'keeps the trace context a message already holds and records no create span for it',
      withDeadline,
      async () => {
        const streamName = `shopping_cart-${uuid()}`;

        await givenCreateSpans((observability) => storeWith(observability))
          .when(async ({ eventStore }) => {
            await eventStore.appendToStream<
              Event<
                'CatalogItemAdded',
                { productId: string },
                { traceId: string; spanId: string }
              >
            >(streamName, [
              {
                type: 'CatalogItemAdded',
                data: { productId: 'p-1' },
                metadata: { traceId: 'user-trace', spanId: 'user-span' },
              },
            ]);
            return eventStore.readStream(streamName);
          })
          .then(({ spans, result: { events } }) => {
            spans
              .haveSpansNamed('emmett.stream.message.append CatalogItemAdded')
              .hasCount(0);
            assertDeepEqual(
              [{ traceId: 'user-trace', spanId: 'user-span' }],
              traceContextsOf(events),
            );
          });
      },
    );

    void it(
      "records no create spans and stores the append span's ids when the store setup turns them off, whatever the instrumentation says",
      withDeadline,
      async () => {
        const streamName = `shopping_cart-${uuid()}`;

        await givenCreateSpans((observability) => {
          setupEmmettObservability({ spanPerAppendedMessage: true });
          return storeWith({ ...observability, spanPerAppendedMessage: false });
        })
          .when(async ({ eventStore }, { tracer }) => {
            await appendTwo(eventStore, streamName);
            const { events } = await eventStore.readStream(streamName);
            return { events, spans: tracer.spans };
          })
          .then(({ spans, result }) => {
            for (const type of ['CatalogItemAdded', 'CatalogItemRemoved'])
              spans
                .haveSpansNamed(`emmett.stream.message.append ${type}`)
                .hasCount(0);
            const append = result.spans.find(
              (span) => span.name === 'emmett.stream.append',
            )!.ownContext;
            assertDeepEqual([append, append], traceContextsOf(result.events));
          });
      },
    );

    void it(
      "puts the message fields and the messageAttributes output on its create span from the store's setup, with the instrumentation's off",
      withDeadline,
      async () => {
        const streamName = `shopping_cart-${uuid()}`;

        await givenCreateSpans((observability) => {
          setupEmmettObservability({ includeMessagePayloads: false });
          return storeWith({
            ...observability,
            includeMessagePayloads: true,
            messageAttributes: (message) => ({
              'shop.message.kind': message.type,
            }),
          });
        })
          .when(({ eventStore }) =>
            eventStore.appendToStream<CatalogItemAdded>(streamName, [
              { type: 'CatalogItemAdded', data: { productId: 'p-1' } },
            ]),
          )
          .then(({ spans }) => {
            spans
              .hasSingleSpanNamed(
                'emmett.stream.message.append CatalogItemAdded',
              )
              .hasAttributes({
                'emmett.message.data.productId': 'p-1',
                'shop.message.kind': 'CatalogItemAdded',
              });
          });
      },
    );

    void it(
      'records the stored form of a downcast message on its create span, running downcast once',
      withDeadline,
      async () => {
        const streamName = `shopping_cart-${uuid()}`;
        const downcastMessageId = uuid();
        const downcastTimestamp = new Date('2026-12-01T08:00:00Z');
        let calls = 0;

        await givenCreateSpans((observability) => ({
          eventStore: getEventStoreDBEventStore(eventStoreDB.getClient(), {
            clock: { now: () => new Date('2026-12-09T10:00:00Z').getTime() },
            observability: { ...observability, includeMessagePayloads: true },
          }),
        }))
          .when(async ({ eventStore }) => {
            await eventStore.appendToStream<CatalogItemAdded>(
              streamName,
              [{ type: 'CatalogItemAdded', data: { productId: 'p-1' } }],
              {
                schema: {
                  versioning: {
                    downcast: (event: CatalogItemAdded) => {
                      calls += 1;
                      event.data.productId = `stored-${event.data.productId}`;
                      return {
                        ...event,
                        metadata: {
                          messageId: downcastMessageId,
                          timestamp: downcastTimestamp,
                        },
                      };
                    },
                  },
                },
              },
            );
            return eventStore.readStream<CatalogItemAdded>(streamName);
          })
          .then(({ spans, result: { events } }) => {
            assertDeepEqual(1, calls);
            assertDeepEqual(
              [
                {
                  productId: 'stored-p-1',
                  messageId: downcastMessageId,
                  timestamp: downcastTimestamp,
                },
              ],
              events.map((event) => ({
                productId: event.data.productId,
                messageId: event.metadata.messageId,
                timestamp: event.metadata.timestamp,
              })),
            );
            spans
              .hasSingleSpanNamed(
                'emmett.stream.message.append CatalogItemAdded',
              )
              .hasAttributes({
                [A.message.id]: downcastMessageId,
                [M.message.id]: downcastMessageId,
                'emmett.message.data.productId': 'stored-p-1',
              });
          });
      },
    );
  });

  void describe('timestamp', () => {
    const appendedAt = new Date('2026-12-09T10:00:00Z');

    const appendAndRead = async (
      metadata: Record<string, unknown> | undefined,
    ) => {
      await using eventStore = getEventStoreDBEventStore(
        eventStoreDB.getClient(),
        {
          clock: { now: () => appendedAt.getTime() },
        },
      );
      const streamName = `shopping_cart-${uuid()}`;
      await eventStore.appendToStream(streamName, [
        {
          type: 'ProductItemAdded',
          data: { productItem },
          ...(metadata ? { metadata } : {}),
        },
      ]);
      const { events } = await eventStore.readStream(streamName);
      return events.map((event) => event.metadata.timestamp);
    };

    void it(
      'stores the store clock time in the event metadata',
      withDeadline,
      async () => {
        assertDeepEqual([appendedAt], await appendAndRead(undefined));
      },
    );

    void it(
      'keeps the timestamp passed in the message metadata',
      withDeadline,
      async () => {
        const passedIn = new Date('2026-12-01T08:00:00Z');

        assertDeepEqual(
          [passedIn],
          await appendAndRead({ timestamp: passedIn }),
        );
      },
    );

    void it(
      'stores an ISO 8601 string timestamp passed in the message metadata as a date',
      withDeadline,
      async () => {
        assertDeepEqual(
          [new Date('2026-12-01T08:00:00Z')],
          await appendAndRead({ timestamp: '2026-12-01T08:00:00.000Z' }),
        );
      },
    );

    void it(
      'stores the store clock time when the timestamp passed in the message metadata is not a date',
      withDeadline,
      async () => {
        assertDeepEqual(
          [appendedAt],
          await appendAndRead({ timestamp: 'not a date' }),
        );
      },
    );

    void it(
      'reads the created time of a recorded event whose metadata has no timestamp',
      withDeadline,
      async () => {
        const client = eventStoreDB.getClient();
        const streamName = `shopping_cart-${uuid()}`;
        await client.appendToStream(
          streamName,
          jsonEvent({
            type: 'ProductItemAdded',
            data: { productItem },
            metadata: {},
          }),
        );
        const recorded: Date[] = [];
        for await (const { event } of client.readStream(streamName))
          if (event) recorded.push(event.created);

        const { events } =
          await getEventStoreDBEventStore(client).readStream(streamName);

        assertDeepEqual(
          recorded,
          events.map((event) => event.metadata.timestamp),
        );
      },
    );
  });
});
