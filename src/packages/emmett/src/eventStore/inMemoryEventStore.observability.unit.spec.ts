import { EmmettTelemetryNaming } from '../observability/attributes';
import { assertDeepEqual } from '../testing';
import {
  EmmettAttributes,
  MessagingAttributes,
  setupEmmettObservability,
} from '../observability';
import { projections, type ProjectionHandlerContext } from '../projections';
import type { Event, ReadEvent } from '../typing';
import { ObservabilitySpec, spanDefinition } from '@event-driven-io/almanac';
import {
  noopTracer,
  testObservabilityContextGenerator,
} from '@event-driven-io/almanac';
import { afterEach, describe, expect, it } from 'vitest';
import { getInMemoryEventStore } from './inMemoryEventStore';

const naming = {
  ...EmmettTelemetryNaming,
  externalNames: ['app.update'],
};

describe('inMemoryEventStore observability context', () => {
  it('creates individual projection scopes and preserves matching-only event delivery', async () => {
    // Given
    const handled: string[][] = [];
    await ObservabilitySpec.for({ naming })((config) =>
      getInMemoryEventStore({
        projections: projections.inline(
          ['ItemAdded', 'CartOpened'].map((type, index) => ({
            name: `projection_${index}`,
            version: 2,
            canHandle: [type],
            handle: async (
              events: ReadEvent<Event>[],
              { observabilityScope }: ProjectionHandlerContext,
            ) => {
              handled.push(events.map((event) => event.type));
              await observabilityScope.scope(spanDefinition('app.update'), () =>
                Promise.resolve(),
              );
            },
          })),
        ),
        observability: config,
      }),
    )
      .when((store) => {
        // When
        return store.appendToStream<Event>('shopping_cart-projection-spans', [
          { type: 'ItemAdded', data: {} },
          { type: 'CartOpened', data: {} },
        ]);
      })
      .then(({ spans }) => {
        // Then
        assertDeepEqual([['ItemAdded'], ['CartOpened']], handled);
        for (const index of [0, 1]) {
          spans
            .hasSingleSpanNamed('emmett.stream.append')
            .hasChildNamed(`emmett.projection.handle projection_${index}`)
            .hasNoError()
            .hasAttributes({
              [EmmettAttributes.projection.name]: `projection_${index}`,
              [EmmettAttributes.projection.version]: 2,
              [EmmettAttributes.projection.handlingType]: 'inline',
              [EmmettAttributes.projection.event.count]: 1,
            })
            .hasChildNamed('app.update')
            .hasNoError();
        }
      });
  });

  it('generates persisted message ids from the configured context generator', async () => {
    await using eventStore = getInMemoryEventStore({
      observability: {
        contextGenerator: testObservabilityContextGenerator({
          traceIds: 'trace',
          spanIds: 'span',
          messageIds: ['message-1', 'message-2'],
        }),
      },
    });

    await eventStore.appendToStream('shopping_cart-1', [
      {
        type: 'ProductItemAdded',
        kind: 'Event',
        data: { productId: 'product-1' },
      },
      {
        type: 'ProductItemAdded',
        kind: 'Event',
        data: { productId: 'product-2' },
      },
    ]);

    const { events } = await eventStore.readStream('shopping_cart-1');

    expect(events.map((event) => event.metadata.messageId)).toEqual([
      'message-1',
      'message-2',
    ]);
  });

  it('a direct append self-instruments the observability id set onto persisted events', async () => {
    await using eventStore = getInMemoryEventStore({
      observability: {
        tracer: noopTracer(),
        contextGenerator: testObservabilityContextGenerator({
          traceIds: 'trace-1',
          spanIds: 'span-1',
          correlationIds: 'corr-1',
          messageIds: ['message-1', 'message-2'],
        }),
      },
    });

    await eventStore.appendToStream('shopping_cart-1', [
      {
        type: 'ProductItemAdded',
        kind: 'Event',
        data: { productId: 'product-1' },
      },
      {
        type: 'ProductItemAdded',
        kind: 'Event',
        data: { productId: 'product-2' },
      },
    ]);

    const { events } = await eventStore.readStream('shopping_cart-1');

    expect(
      events.map((event) => ({
        messageId: event.metadata.messageId,
        correlationId: event.metadata.correlationId,
        causationId: event.metadata.causationId,
        traceId: event.metadata.traceId,
        spanId: event.metadata.spanId,
      })),
    ).toEqual([
      {
        messageId: 'message-1',
        correlationId: 'corr-1',
        causationId: 'corr-1',
        traceId: 'trace-1',
        spanId: 'span-1',
      },
      {
        messageId: 'message-2',
        correlationId: 'corr-1',
        causationId: 'corr-1',
        traceId: 'trace-1',
        spanId: 'span-1',
      },
    ]);
  });

  it('does not call generateMessageId when an appended event already carries a messageId', async () => {
    let generated = 0;
    const baseGenerator = testObservabilityContextGenerator({
      traceIds: 'trace-1',
      spanIds: 'span-1',
      correlationIds: 'corr-1',
      messageIds: ['generated-1'],
    });
    await using eventStore = getInMemoryEventStore({
      observability: {
        tracer: noopTracer(),
        contextGenerator: {
          ...baseGenerator,
          generateMessageId: (input) => {
            generated++;
            return baseGenerator.generateMessageId(input);
          },
        },
      },
    });

    await eventStore.appendToStream('shopping_cart-1', [
      {
        type: 'ProductItemAdded',
        kind: 'Event',
        data: { productId: 'product-1' },
        metadata: { messageId: 'caller-message-1' },
      },
    ]);

    const { events } = await eventStore.readStream('shopping_cart-1');

    expect(generated).toBe(0);
    expect(events[0]!.metadata.messageId).toBe('caller-message-1');
  });

  it('a raw append seeds correlation from observability.context', async () => {
    await using eventStore = getInMemoryEventStore({
      observability: {
        contextGenerator: testObservabilityContextGenerator({
          traceIds: 'trace-1',
          spanIds: 'span-1',
          messageIds: ['message-1'],
        }),
      },
    });

    await eventStore.appendToStream(
      'shopping_cart-1',
      [
        {
          type: 'ProductItemAdded',
          kind: 'Event',
          data: { productId: 'product-1' },
        },
      ],
      { observability: { context: { correlationId: 'seeded-correlation' } } },
    );

    const { events } = await eventStore.readStream('shopping_cart-1');

    expect(events[0]!.metadata.correlationId).toBe('seeded-correlation');
  });

  it('a raw append persists the triggering messageId as causationId when seeded', async () => {
    await using eventStore = getInMemoryEventStore({
      observability: {
        contextGenerator: testObservabilityContextGenerator({
          traceIds: 'trace-1',
          spanIds: 'span-1',
          messageIds: ['message-1'],
        }),
      },
    });

    await eventStore.appendToStream(
      'shopping_cart-1',
      [
        {
          type: 'ProductItemAdded',
          kind: 'Event',
          data: { productId: 'product-1' },
        },
      ],
      {
        observability: {
          context: {
            correlationId: 'seeded-correlation',
            causationId: 'triggering-message',
          },
        },
      },
    );

    const { events } = await eventStore.readStream('shopping_cart-1');

    expect(events[0]!.metadata.causationId).toBe('triggering-message');
  });
});

type ProductItemAdded = Event<
  'ProductItemAdded',
  { productId: string; quantity: number }
>;
type ProductItemRemoved = Event<'ProductItemRemoved', { productId: string }>;
type CartConfirmed = Event<'CartConfirmed', { confirmedBy: string }>;

const A = EmmettAttributes;
const M = MessagingAttributes;

const withMessageIds = (...messageIds: string[]) =>
  testObservabilityContextGenerator({
    traceIds: 'unused-trace',
    spanIds: 'unused-span',
    messageIds,
  });

describe('inMemoryEventStore create spans', () => {
  const given = ObservabilitySpec.for({
    naming: {
      ...EmmettTelemetryNaming,
      externalNames: ['shop.message.kind', 'shop.product.id'],
    },
  });

  afterEach(() => setupEmmettObservability(undefined));

  it('records a PRODUCER create span for each appended message, with the in-memory table and partition and, by default, no payload', () =>
    given(({ includeMessagePayloads: _, ...observability }) =>
      getInMemoryEventStore({
        observability: {
          ...observability,
          contextGenerator: withMessageIds('msg-1', 'msg-2'),
        },
      }),
    )
      .when((store) =>
        store.appendToStream<ProductItemAdded | ProductItemRemoved>(
          'shopping_cart-123',
          [
            {
              type: 'ProductItemAdded',
              data: { productId: 'p-1', quantity: 2 },
            },
            { type: 'ProductItemRemoved', data: { productId: 'p-1' } },
          ],
        ),
      )
      .then(({ spans }) => {
        for (const [type, messageId] of [
          ['ProductItemAdded', 'msg-1'],
          ['ProductItemRemoved', 'msg-2'],
        ] as const)
          spans
            .hasSingleSpanNamed(`emmett.stream.message.append ${type}`)
            .hasParentSpanNamed('emmett.stream.append')
            .hasKind('producer')
            .hasStatus('unset')
            .hasAttributes({
              [A.message.id]: messageId,
              [A.message.type]: type,
              [A.stream.name]: 'shopping_cart-123',
              [A.message.correlationId]: 'correlation-id',
              [A.message.causationId]: 'correlation-id',
              [M.system.name]: 'emmett',
              [M.operation.name]: 'append',
              [M.operation.type]: 'create',
              [M.message.id]: messageId,
              [M.destination.name]: 'emt:in_memory',
              [M.destination.partition.id]: 'emt:default',
            })
            .hasNoAttributeStartingWith('emmett.message.data.');
      }));

  it('writes no log for a successful append with create spans', () =>
    given((observability) => getInMemoryEventStore({ observability }))
      .when((store) =>
        store.appendToStream<ProductItemAdded>('shopping_cart-123', [
          { type: 'ProductItemAdded', data: { productId: 'p-1', quantity: 1 } },
          { type: 'ProductItemAdded', data: { productId: 'p-2', quantity: 1 } },
        ]),
      )
      .then(({ spans }) => {
        spans
          .haveSpansNamed('emmett.stream.message.append ProductItemAdded')
          .hasCount(2);
        spans.loggedCount(0);
      }));

  it('stores the trace and span id of its own create span in each message', () =>
    given((observability) => getInMemoryEventStore({ observability }))
      .when(async (store, { tracer }) => {
        await store.appendToStream<ProductItemAdded | ProductItemRemoved>(
          'shopping_cart-123',
          [
            {
              type: 'ProductItemAdded',
              data: { productId: 'p-1', quantity: 2 },
            },
            { type: 'ProductItemRemoved', data: { productId: 'p-1' } },
          ],
        );
        const { events } = await store.readStream('shopping_cart-123');
        return { events, spans: tracer.spans };
      })
      .then(({ result: { events, spans } }) => {
        const createSpanOf = (type: string) =>
          spans.find(
            (span) => span.name === `emmett.stream.message.append ${type}`,
          )!.ownContext;
        expect(
          events.map(({ metadata: { traceId, spanId } }) => ({
            traceId,
            spanId,
          })),
        ).toEqual([
          createSpanOf('ProductItemAdded'),
          createSpanOf('ProductItemRemoved'),
        ]);
        expect(createSpanOf('ProductItemAdded').spanId).not.toBe(
          createSpanOf('ProductItemRemoved').spanId,
        );
      }));

  it('keeps the trace context a message already holds and records no create span for it', () =>
    given((observability) => getInMemoryEventStore({ observability }))
      .when(async (store) => {
        await store.appendToStream<
          Event<
            'ProductItemAdded',
            { productId: string },
            { traceId: string; spanId: string }
          >
        >('shopping_cart-123', [
          {
            type: 'ProductItemAdded',
            data: { productId: 'p-1' },
            metadata: { traceId: 'user-trace', spanId: 'user-span' },
          },
        ]);
        return store.readStream('shopping_cart-123');
      })
      .then(({ spans, result: { events } }) => {
        spans
          .haveSpansNamed('emmett.stream.message.append ProductItemAdded')
          .hasCount(0);
        expect({
          traceId: events[0]!.metadata.traceId,
          spanId: events[0]!.metadata.spanId,
        }).toEqual({ traceId: 'user-trace', spanId: 'user-span' });
      }));

  it('records no create spans when the store setup turns them off, whatever the instrumentation says', () =>
    given((observability) => {
      setupEmmettObservability({ spanPerAppendedMessage: true });
      return getInMemoryEventStore({
        observability: { ...observability, spanPerAppendedMessage: false },
      });
    })
      .when(async (store, { tracer }) => {
        await store.appendToStream<ProductItemAdded>('shopping_cart-123', [
          { type: 'ProductItemAdded', data: { productId: 'p-1', quantity: 1 } },
          { type: 'ProductItemAdded', data: { productId: 'p-2', quantity: 1 } },
        ]);
        const { events } = await store.readStream('shopping_cart-123');
        return { events, spans: tracer.spans };
      })
      .then(({ spans, result }) => {
        spans
          .haveSpansNamed('emmett.stream.message.append ProductItemAdded')
          .hasCount(0);
        const append = result.spans.find(
          (span) => span.name === 'emmett.stream.append',
        )!.ownContext;
        expect(
          result.events.map(({ metadata: { traceId, spanId } }) => ({
            traceId,
            spanId,
          })),
        ).toEqual([append, append]);
      }));

  it('rejects the second of two concurrent appends that expect the same stream version', async () => {
    await using eventStore = getInMemoryEventStore();
    const append = (productId: string) =>
      eventStore.appendToStream<ProductItemAdded>(
        'shopping_cart-123',
        [{ type: 'ProductItemAdded', data: { productId, quantity: 1 } }],
        { expectedStreamVersion: 0n },
      );

    const results = await Promise.allSettled([append('p-1'), append('p-2')]);
    const { events } = await eventStore.readStream('shopping_cart-123');

    expect(results.map(({ status }) => status)).toEqual([
      'fulfilled',
      'rejected',
    ]);
    expect(
      events.map(({ data: { productId }, metadata: { streamPosition } }) => ({
        productId,
        streamPosition,
      })),
    ).toEqual([{ productId: 'p-1', streamPosition: 1n }]);
  });

  it('keeps the per-call attributes on the append span', () =>
    given((observability) => getInMemoryEventStore({ observability }))
      .when((store) =>
        store.appendToStream<ProductItemAdded>(
          'shopping_cart-123',
          [
            {
              type: 'ProductItemAdded',
              data: { productId: 'p-1', quantity: 1 },
            },
          ],
          { observability: { attributes: { 'shop.product.id': 'p-1' } } },
        ),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.stream.append')
          .hasAttribute('shop.product.id', 'p-1');
      }));
});

describe('inMemoryEventStore message payloads', () => {
  const given = ObservabilitySpec.for({
    naming: {
      ...EmmettTelemetryNaming,
      externalNames: ['shop.message.kind', 'shop.product.id'],
    },
  });

  afterEach(() => setupEmmettObservability(undefined));

  it('puts the message fields on its create span when the store setup turns payloads on', () =>
    given((observability) =>
      getInMemoryEventStore({
        observability: { ...observability, includeMessagePayloads: true },
      }),
    )
      .when((store) =>
        store.appendToStream<ProductItemAdded>('shopping_cart-123', [
          { type: 'ProductItemAdded', data: { productId: 'p-1', quantity: 2 } },
        ]),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.stream.message.append ProductItemAdded')
          .hasAttributes({
            'emmett.message.data.productId': 'p-1',
            'emmett.message.data.quantity': 2,
            'messaging.message.body.size': undefined,
          });
        spans
          .hasSingleSpanNamed('emmett.stream.append')
          .hasNoAttributeStartingWith('emmett.message.data.');
      }));

  it('keeps objects and arrays structured and writes dates as ISO strings', () =>
    given((observability) =>
      getInMemoryEventStore({
        observability: { ...observability, includeMessagePayloads: true },
      }),
    )
      .when((store) =>
        store.appendToStream<
          Event<
            'ProductItemAdded',
            {
              price: { amount: number; currency: string };
              lines: { productId: string }[];
              addedAt: Date;
            }
          >
        >('shopping_cart-123', [
          {
            type: 'ProductItemAdded',
            data: {
              price: { amount: 10, currency: 'EUR' },
              lines: [{ productId: 'p-1' }],
              addedAt: new Date('2026-12-06T10:00:00.000Z'),
            },
          },
        ]),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.stream.message.append ProductItemAdded')
          .hasAttributes({
            'emmett.message.data.price': { amount: 10, currency: 'EUR' },
            'emmett.message.data.lines': [{ productId: 'p-1' }],
            'emmett.message.data.addedAt': '2026-12-06T10:00:00.000Z',
          });
      }));

  it('records only the listed fields of the listed message types', () =>
    given((observability) =>
      getInMemoryEventStore({
        observability: {
          ...observability,
          includeMessagePayloads: { ProductItemAdded: ['productId'] },
        },
      }),
    )
      .when((store) =>
        store.appendToStream<ProductItemAdded | CartConfirmed>(
          'shopping_cart-123',
          [
            {
              type: 'ProductItemAdded',
              data: { productId: 'p-1', quantity: 2 },
            },
            { type: 'CartConfirmed', data: { confirmedBy: 'clerk-1' } },
          ],
        ),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.stream.message.append ProductItemAdded')
          .hasAttributes({
            'emmett.message.data.productId': 'p-1',
            'emmett.message.data.quantity': undefined,
          });
        spans
          .hasSingleSpanNamed('emmett.stream.message.append CartConfirmed')
          .hasNoAttributeStartingWith('emmett.message.data.');
      }));

  it('records no payload attributes for message data that is not an object', () =>
    given((observability) =>
      getInMemoryEventStore({
        observability: { ...observability, includeMessagePayloads: true },
      }),
    )
      .when((store) =>
        store.appendToStream('shopping_cart-123', [
          {
            type: 'ProductItemAdded',
            data: ['p-1', 'p-2'] as unknown as Record<string, unknown>,
          },
        ]),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.stream.message.append ProductItemAdded')
          .hasNoAttributeStartingWith('emmett.message.data.')
          .hasNoError();
      }));

  it('leaves out payload fields whose value is null, because OpenTelemetry has no null attribute value', () =>
    given((observability) =>
      getInMemoryEventStore({
        observability: { ...observability, includeMessagePayloads: true },
      }),
    )
      .when((store) =>
        store.appendToStream<
          Event<'ProductItemAdded', { productId: string; note: string | null }>
        >('shopping_cart-123', [
          { type: 'ProductItemAdded', data: { productId: 'p-1', note: null } },
        ]),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.stream.message.append ProductItemAdded')
          .hasAttributes({
            'emmett.message.data.productId': 'p-1',
          })
          .hasNoAttributeStartingWith('emmett.message.data.note');
      }));

  it('records no payload attributes and no warning for a message without data', () =>
    given((observability) =>
      getInMemoryEventStore({
        observability: { ...observability, includeMessagePayloads: true },
      }),
    )
      .when((store) =>
        store.appendToStream('shopping_cart-123', [
          {
            type: 'ProductItemAdded',
            data: undefined as unknown as Record<string, unknown>,
          },
        ]),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.stream.message.append ProductItemAdded')
          .hasNoAttributeStartingWith('emmett.message.data.');
        spans.loggedCount(0);
      }));

  it('puts the messageAttributes output on the create span', () =>
    given((observability) =>
      getInMemoryEventStore({
        observability: {
          ...observability,
          messageAttributes: (message) => ({
            'shop.message.kind': message.type,
          }),
        },
      }),
    )
      .when((store) =>
        store.appendToStream<ProductItemAdded>('shopping_cart-123', [
          { type: 'ProductItemAdded', data: { productId: 'p-1', quantity: 2 } },
        ]),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.stream.message.append ProductItemAdded')
          .hasAttribute('shop.message.kind', 'ProductItemAdded');
      }));

  it('appends the message, keeps its payload fields and logs a warning when messageAttributes throws', () => {
    const failure = new Error('attributes failed');
    return given((observability) =>
      getInMemoryEventStore({
        observability: {
          ...observability,
          includeMessagePayloads: true,
          messageAttributes: () => {
            throw failure;
          },
        },
      }),
    )
      .when(async (store) => {
        await store.appendToStream<ProductItemAdded>('shopping_cart-123', [
          { type: 'ProductItemAdded', data: { productId: 'p-1', quantity: 2 } },
        ]);
        return store.readStream('shopping_cart-123');
      })
      .then(({ spans, result }) => {
        expect(result.events.map((event) => event.type)).toEqual([
          'ProductItemAdded',
        ]);
        spans
          .hasSingleSpanNamed('emmett.stream.message.append ProductItemAdded')
          .hasNoAttributeStartingWith('shop.')
          .hasAttributes({
            'emmett.message.data.productId': 'p-1',
            'emmett.message.data.quantity': 2,
          })
          .logged('warn', 'emmett.stream.message.append.attributes.exception', {
            attributes: { [A.message.type]: 'ProductItemAdded' },
            error: failure,
          });
        spans.loggedCount(1);
      });
  });

  it('appends the message, records no payload fields and logs a warning when its data cannot be serialised', () => {
    const data: { productId: string; quantity: number; self?: unknown } = {
      productId: 'p-1',
      quantity: 2,
    };
    data.self = data;
    return given((observability) =>
      getInMemoryEventStore({
        observability: {
          ...observability,
          includeMessagePayloads: true,
          messageAttributes: (message) => ({
            'shop.message.kind': message.type,
          }),
        },
      }),
    )
      .when(async (store) => {
        await store.appendToStream<ProductItemAdded>('shopping_cart-123', [
          { type: 'ProductItemAdded', data },
        ]);
        return store.readStream('shopping_cart-123');
      })
      .then(({ spans, result }) => {
        expect(result.events.map((event) => event.type)).toEqual([
          'ProductItemAdded',
        ]);
        spans
          .hasSingleSpanNamed('emmett.stream.message.append ProductItemAdded')
          .hasNoAttributeStartingWith('emmett.message.data.')
          .hasAttribute('shop.message.kind', 'ProductItemAdded')
          .logged('warn', 'emmett.stream.message.append.attributes.exception', {
            body: 'Message payload could not be recorded',
            attributes: { [A.message.type]: 'ProductItemAdded' },
          });
        spans.loggedCount(1);
      });
  });

  it('fails the naming check when messageAttributes returns a name inside an OpenTelemetry namespace', async () => {
    await expect(
      given((observability) =>
        getInMemoryEventStore({
          observability: {
            ...observability,
            messageAttributes: () => ({ 'messaging.shop.kind': 'cart' }),
          },
        }),
      )
        .when((store) =>
          store.appendToStream<ProductItemAdded>('shopping_cart-123', [
            {
              type: 'ProductItemAdded',
              data: { productId: 'p-1', quantity: 2 },
            },
          ]),
        )
        .then(() => {}),
    ).rejects.toThrow(/messaging\.shop\.kind/);
  });

  it('records the stored form of a downcast message on its create span, running downcast once', () => {
    const downcastMessageId = 'downcast-msg-1';
    const downcastTimestamp = new Date('2026-12-01T08:00:00Z');
    let calls = 0;

    return given((observability) =>
      getInMemoryEventStore({
        clock: { now: () => new Date('2026-12-09T10:00:00Z').getTime() },
        observability: { ...observability, includeMessagePayloads: true },
      }),
    )
      .when(async (store) => {
        await store.appendToStream<ProductItemAdded>(
          'shopping_cart-123',
          [
            {
              type: 'ProductItemAdded',
              data: { productId: 'p-1', quantity: 2 },
            },
          ],
          {
            schema: {
              versioning: {
                downcast: (event) => {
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
        return store.readStream<ProductItemAdded>('shopping_cart-123');
      })
      .then(({ spans, result: { events } }) => {
        expect(calls).toBe(1);
        expect(
          events.map((event) => ({
            productId: event.data.productId,
            messageId: event.metadata.messageId,
            timestamp: event.metadata.timestamp,
          })),
        ).toEqual([
          {
            productId: 'stored-p-1',
            messageId: downcastMessageId,
            timestamp: downcastTimestamp,
          },
        ]);
        spans
          .hasSingleSpanNamed('emmett.stream.message.append ProductItemAdded')
          .hasAttributes({
            [A.message.id]: downcastMessageId,
            [M.message.id]: downcastMessageId,
            'emmett.message.data.productId': 'stored-p-1',
          });
      });
  });
});
