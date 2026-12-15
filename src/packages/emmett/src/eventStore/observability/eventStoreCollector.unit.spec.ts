import { counterDefinition } from '../../observability';
import { EmmettTelemetryNaming } from '../../observability/attributes';
import {
  collectingMeter,
  assertThatMetrics,
  ObservabilityScope,
  collectingTracer,
  defaultObservabilityContextGenerator,
  noopLogger,
  ObservabilitySpec,
  testObservabilityContextGenerator,
  spanDefinition,
} from '@event-driven-io/almanac';
import { afterEach, describe, expect, it } from 'vitest';
import { setupEmmettObservability } from '../../observability';
import {
  EmmettAttributes,
  EmmettMetrics,
} from '../../observability/attributes';
import { ExpectedVersionConflictError } from '../expectedVersion';
import type { AnyRecordedMessageMetadata } from '../../typing';
import { handleInlineProjections } from '../projections/handleInlineProjections';
import {
  eventStoreCollector,
  eventStoreObservability,
} from './eventStoreCollector';

const naming = {
  ...EmmettTelemetryNaming,
  externalNames: [
    'almanac.scope.main',
    'test.nested',
    'operation.work',
    'test.request',
  ],
};

const A = EmmettAttributes;

afterEach(() => setupEmmettObservability(undefined));

const makeEvents = (types: string[]) =>
  types.map((type) => ({
    type,
    data: {},
    kind: 'Event' as const,
    schemaVersion: 1 as const,
    metadata: {} as AnyRecordedMessageMetadata,
  }));

const given = ObservabilitySpec.for({ naming });

type EventStoreCollector = ReturnType<typeof eventStoreCollector>;

describe('eventStoreCollector', () => {
  for (const useSameMeter of [false, true]) {
    it(`keeps the configured meter through nested operation scopes when the parent has ${useSameMeter ? 'the same' : 'another'} meter`, async () => {
      const parentMeter = collectingMeter();
      await given((config) => eventStoreCollector(config))
        .when((collector, config) =>
          ObservabilityScope({
            tracer: config.tracer,
            meter: useSameMeter ? config.meter : parentMeter,
            attributePrefix: 'emmett',
          }).startScope(spanDefinition('test.request'), (parent) =>
            collector.instrumentAppend(
              'orders-1',
              makeEvents(['OrderPlaced']),
              async (scope) => {
                scope.meter
                  .counter(
                    counterDefinition('operation.work', { unit: '{item}' }),
                  )
                  .add(1);
                await scope.scope(
                  spanDefinition('test.nested'),
                  async (nested) => {
                    nested.meter
                      .counter(
                        counterDefinition('operation.work', { unit: '{item}' }),
                      )
                      .add(1);
                    await handleInlineProjections({
                      streamName: 'orders-1',
                      events: makeEvents(['OrderPlaced']),
                      projections: [
                        { name: 'orders', canHandle: ['OrderPlaced'] },
                      ],
                      observabilityScope: nested,
                      handle: (_projection, _events, scope) => {
                        scope.meter
                          .counter(
                            counterDefinition('operation.work', {
                              unit: '{item}',
                            }),
                          )
                          .add(1);
                      },
                    });
                  },
                );
                return {
                  nextExpectedStreamVersion: 1n,
                  createdNewStream: true,
                };
              },
              { scope: parent },
            ),
          ),
        )
        .then(({ spans, metrics }) => {
          metrics
            .haveCounterNamed('operation.work')
            .recordedTimes(3)
            .hasValue(3);
          assertThatMetrics(parentMeter).haveNoCounterNamed('operation.work');
          spans
            .hasSingleSpanNamed('test.request')
            .hasChildNamed('emmett.stream.append')
            .hasChildNamed('test.nested')
            .hasChildNamed('emmett.projection.handle orders')
            .hasNoError();
        });
    });
  }

  it.each([
    [
      'read',
      EmmettMetrics.stream.read.duration.name,
      (collector: EventStoreCollector, wait: () => void): Promise<unknown> =>
        collector.instrumentRead('orders-123', () => {
          wait();
          return Promise.resolve({
            events: makeEvents(['OrderPlaced']),
            currentStreamVersion: 1n,
            streamExists: true,
          });
        }),
    ],
    [
      'append',
      EmmettMetrics.stream.append.duration.name,
      (collector: EventStoreCollector, wait: () => void): Promise<unknown> =>
        collector.instrumentAppend(
          'orders-123',
          makeEvents(['OrderPlaced']),
          () => {
            wait();
            return Promise.resolve({
              nextExpectedStreamVersion: 1n,
              createdNewStream: true,
            });
          },
        ),
    ],
    [
      'aggregate',
      EmmettMetrics.stream.aggregate.duration.name,
      (collector: EventStoreCollector, wait: () => void): Promise<unknown> =>
        collector.instrumentAggregate('orders-123', () => {
          wait();
          return Promise.resolve({
            currentStreamVersion: 1n,
            state: {},
            streamExists: true,
          });
        }),
    ],
  ] as const)(
    'records the %s duration in seconds',
    async (_operation, metricName, instrument) => {
      // Given
      let now = 0;

      await given((config) => eventStoreCollector(config), {
        clock: { now: () => now },
      })
        // When
        .when((collector) =>
          instrument(collector, () => {
            now += 250;
          }),
        )
        .then(({ metrics }) => {
          // Then
          metrics.haveHistogramNamed(metricName).hasValue(0.25).hasUnit('s');
        });
    },
  );

  it('instrumentRead creates eventStore.readStream span with operation and messaging attributes', async () => {
    await given((config) => eventStoreCollector(config))
      .when((collector) =>
        collector.instrumentRead('orders-123', () =>
          Promise.resolve({
            events: makeEvents(['OrderPlaced']),
            currentStreamVersion: 1n,
            streamExists: true,
          }),
        ),
      )
      .then(({ spans }) =>
        spans.hasSingleSpanNamed('emmett.stream.read').hasAttributes({
          [A.scope.main]: true,
          [A.stream.operation]: 'read',
          [A.stream.name]: 'orders-123',
          [A.stream.read.message.count]: 1,
          [A.stream.read.message.types]: ['OrderPlaced'],
        }),
      );
  });

  it('instrumentAppend creates eventStore.appendToStream span with attributes', async () => {
    const events = makeEvents(['OrderPlaced']);
    await given((config) => eventStoreCollector(config))
      .when((collector) =>
        collector.instrumentAppend('orders-123', events, () =>
          Promise.resolve({
            nextExpectedStreamVersion: 1n,
            createdNewStream: true,
          }),
        ),
      )
      .then(({ spans }) =>
        spans.hasSingleSpanNamed('emmett.stream.append').hasAttributes({
          [A.scope.main]: true,
          [A.stream.operation]: 'append',
          [A.stream.name]: 'orders-123',
          [A.stream.append.message.count]: 1,
          [A.stream.version.after]: 1,
        }),
      );
  });

  it('instrumentAppend records stream.version.after', async () => {
    const events = makeEvents(['OrderPlaced']);
    await given((config) => eventStoreCollector(config))
      .when((collector) =>
        collector.instrumentAppend('test', events, () =>
          Promise.resolve({
            nextExpectedStreamVersion: 6n,
            createdNewStream: false,
          }),
        ),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.stream.append')
          .hasAttribute(A.stream.version.after, 6),
      );
  });

  it('instrumentAggregate creates eventStore.aggregateStream span with attributes', async () => {
    await given((config) => eventStoreCollector(config))
      .when((collector) =>
        collector.instrumentAggregate('orders-123', () =>
          Promise.resolve({
            currentStreamVersion: 3n,
            state: { total: 42 },
            streamExists: true,
          }),
        ),
      )
      .then(({ spans, metrics }) => {
        spans.hasSingleSpanNamed('emmett.stream.aggregate').hasAttributes({
          [A.scope.main]: true,
          [A.stream.operation]: 'aggregate',
          [A.stream.name]: 'orders-123',
          [A.stream.version.after]: 3,
        });
        metrics
          .haveHistogramNamed(EmmettMetrics.stream.aggregate.duration.name)
          .hasValueAtLeast(0)
          .hasUnit('s');
      });
  });

  it('nests inline projection execution beneath the append scope', async () => {
    const events = makeEvents(['OrderPlaced']);

    await given((config) => eventStoreCollector(config))
      .when((collector) =>
        collector.instrumentAppend('orders-123', events, async (scope) => {
          await handleInlineProjections({
            streamName: 'orders-123',
            events,
            projections: [{ name: 'orders', canHandle: ['OrderPlaced'] }],
            observabilityScope: scope,
            handle: () => undefined,
          });

          return {
            nextExpectedStreamVersion: 1n,
            createdNewStream: true,
          };
        }),
      )
      .then(({ spans }) => {
        const appendSpan = spans
          .hasSingleSpanNamed('emmett.stream.append')
          .hasAttributes({
            [A.scope.main]: true,
            [A.stream.operation]: 'append',
            [A.stream.name]: 'orders-123',
            [A.stream.append.message.count]: 1,
            [A.stream.version.after]: 1,
          });

        appendSpan
          .hasChildNamed('emmett.projection.handle orders')
          .hasAttributes({
            [A.scope.main]: undefined,
            [A.stream.name]: 'orders-123',
          });
      });
  });

  it('instrumentRead can create a child span under aggregate', async () => {
    await given((config) => eventStoreCollector(config))
      .when((collector) =>
        collector.instrumentAggregate('orders-123', async (scope) => {
          const result = await collector.instrumentRead(
            'orders-123',
            () =>
              Promise.resolve({
                events: makeEvents(['OrderPlaced']),
                currentStreamVersion: 1n,
                streamExists: true,
              }),
            { scope },
          );

          return {
            currentStreamVersion: result.currentStreamVersion,
            state: { total: 42 },
            streamExists: result.streamExists,
          };
        }),
      )
      .then(({ spans }) => {
        const aggregateSpan = spans
          .hasSingleSpanNamed('emmett.stream.aggregate')
          .hasAttributes({
            [A.scope.main]: true,
            [A.stream.operation]: 'aggregate',
            [A.stream.name]: 'orders-123',
            [A.stream.version.after]: 1,
          });

        aggregateSpan.hasChildNamed('emmett.stream.read').hasAttributes({
          [A.scope.main]: undefined,
          [A.stream.operation]: 'read',
          [A.stream.name]: 'orders-123',
          [A.stream.read.message.count]: 1,
          [A.stream.read.message.types]: ['OrderPlaced'],
        });
      });
  });

  it('instrumentRead records stream.reading.duration histogram on success', async () => {
    const meter = collectingMeter();
    const obs = {
      tracer: collectingTracer(),
      meter,
      logger: noopLogger,
      contextGenerator: defaultObservabilityContextGenerator,
      attributeTarget: 'both' as const,
    };
    await eventStoreCollector(obs).instrumentRead('test', () =>
      Promise.resolve({
        events: [],
        currentStreamVersion: 0n,
        streamExists: false,
      }),
    );
    assertThatMetrics(meter)
      .haveHistogramNamed(EmmettMetrics.stream.read.duration.name)
      .recordedTimes(1)
      .hasValueAtLeast(0)
      .hasUnit('s')
      .hasAttribute('error.type', undefined);
  });

  it('instrumentRead records stream.reading.duration histogram on failure', async () => {
    const meter = collectingMeter();
    const obs = {
      tracer: collectingTracer(),
      meter,
      logger: noopLogger,
      contextGenerator: defaultObservabilityContextGenerator,
      attributeTarget: 'both' as const,
    };
    await expect(
      eventStoreCollector(obs).instrumentRead('test', () =>
        Promise.reject(new Error('read failed')),
      ),
    ).rejects.toThrow('read failed');
    assertThatMetrics(meter)
      .haveHistogramNamed(EmmettMetrics.stream.read.duration.name)
      .recordedTimes(1)
      .hasAttributes({
        'error.type': 'Error',
        'emmett.stream.read.status': undefined,
      });
  });

  it('instrumentRead records event.reading.count counter per event type', async () => {
    const meter = collectingMeter();
    const obs = {
      tracer: collectingTracer(),
      meter,
      logger: noopLogger,
      contextGenerator: defaultObservabilityContextGenerator,
      attributeTarget: 'both' as const,
    };
    await eventStoreCollector(obs).instrumentRead('test', () =>
      Promise.resolve({
        events: makeEvents(['OrderPlaced', 'ItemAdded', 'OrderPlaced']),
        currentStreamVersion: 3n,
        streamExists: true,
      }),
    );
    assertThatMetrics(meter)
      .haveCounterNamed(EmmettMetrics.stream.read.messages.name)
      .recordedTimes(3)
      .hasValue(3)
      .hasUnit('{message}');
  });

  it('instrumentRead records stream.reading.size histogram', async () => {
    const meter = collectingMeter();
    const obs = {
      tracer: collectingTracer(),
      meter,
      logger: noopLogger,
      contextGenerator: defaultObservabilityContextGenerator,
      attributeTarget: 'both' as const,
    };
    await eventStoreCollector(obs).instrumentRead('test', () =>
      Promise.resolve({
        events: makeEvents(['A', 'B']),
        currentStreamVersion: 2n,
        streamExists: true,
      }),
    );
    assertThatMetrics(meter)
      .haveHistogramNamed(EmmettMetrics.stream.read.messageCount.name)
      .recordedTimes(1)
      .hasValue(2)
      .hasUnit('{message}');
  });

  it('instrumentAppend records appending.duration, appending.size, event.appending.count', async () => {
    const meter = collectingMeter();
    const obs = {
      tracer: collectingTracer(),
      meter,
      logger: noopLogger,
      contextGenerator: defaultObservabilityContextGenerator,
      attributeTarget: 'both' as const,
    };
    const events = makeEvents(['OrderPlaced', 'ItemAdded']);
    await eventStoreCollector(obs).instrumentAppend('test', events, () =>
      Promise.resolve({
        nextExpectedStreamVersion: 2n,
        createdNewStream: true,
      }),
    );
    const metrics = assertThatMetrics(meter);
    metrics
      .haveHistogramNamed(EmmettMetrics.stream.append.duration.name)
      .recordedTimes(1)
      .hasUnit('s');
    metrics
      .haveHistogramNamed(EmmettMetrics.stream.append.messageCount.name)
      .recordedTimes(1)
      .hasValue(2)
      .hasUnit('{message}');
    metrics
      .haveCounterNamed(EmmettMetrics.stream.append.messages.name)
      .recordedTimes(2)
      .hasValue(2)
      .hasUnit('{message}');
  });

  describe('names', () => {
    it('records an append under Emmett names only, with status unset', async () => {
      await given((config) => eventStoreCollector(config))
        .when((collector) =>
          collector.instrumentAppend(
            'shopping_cart-123',
            makeEvents(['ProductItemAdded', 'ProductItemAdded']),
            () =>
              Promise.resolve({
                nextExpectedStreamVersion: 6n,
                createdNewStream: false,
              }),
          ),
        )
        .then(({ spans }) =>
          spans
            .hasSingleSpanNamed('emmett.stream.append')
            .hasAttributes({
              [A.stream.name]: 'shopping_cart-123',
              [A.stream.operation]: 'append',
              [A.stream.append.message.count]: 2,
              [A.stream.version.after]: 6,
            })
            .hasStatus('unset')
            .hasNoAttributeStartingWith('messaging.'),
        );
    });

    it('records the message count and types of a read under Emmett names only', async () => {
      await given((config) => eventStoreCollector(config))
        .when((collector) =>
          collector.instrumentRead('shopping_cart-123', () =>
            Promise.resolve({
              events: makeEvents([
                'ProductItemAdded',
                'ProductItemAdded',
                'ShoppingCartConfirmed',
              ]),
              currentStreamVersion: 3n,
              streamExists: true,
            }),
          ),
        )
        .then(({ spans }) =>
          spans
            .hasSingleSpanNamed('emmett.stream.read')
            .hasAttributes({
              [A.stream.name]: 'shopping_cart-123',
              [A.stream.operation]: 'read',
              [A.stream.read.message.count]: 3,
              [A.stream.read.message.types]: [
                'ProductItemAdded',
                'ShoppingCartConfirmed',
              ],
            })
            .hasNoAttributeStartingWith('messaging.'),
        );
    });

    it('records an aggregation under Emmett names only', async () => {
      await given((config) => eventStoreCollector(config))
        .when((collector) =>
          collector.instrumentAggregate('shopping_cart-123', () =>
            Promise.resolve({
              currentStreamVersion: 3n,
              state: {},
              streamExists: true,
            }),
          ),
        )
        .then(({ spans }) =>
          spans
            .hasSingleSpanNamed('emmett.stream.aggregate')
            .hasAttribute(A.stream.operation, 'aggregate')
            .hasNoAttributeStartingWith('messaging.'),
        );
    });

    it('marks a failed aggregation with status error and error.type', async () => {
      await given((config) => eventStoreCollector(config))
        .when((collector) =>
          collector.instrumentAggregate('shopping_cart-123', () =>
            Promise.reject(new Error('boom')),
          ),
        )
        .thenThrows(({ spans, metrics }) => {
          spans
            .hasSingleSpanNamed('emmett.stream.aggregate')
            .hasStatus('error')
            .hasAttribute('error.type', 'Error');
          metrics
            .haveHistogramNamed(EmmettMetrics.stream.aggregate.duration.name)
            .hasAttributes({
              'error.type': 'Error',
              'emmett.stream.aggregate.status': undefined,
            });
        });
    });
  });

  describe('metrics', () => {
    it('counts appended messages per message type', async () => {
      await given((config) => eventStoreCollector(config))
        .when((collector) =>
          collector.instrumentAppend(
            'shopping_cart-123',
            makeEvents(['ProductItemAdded', 'ProductItemAdded']),
            () =>
              Promise.resolve({
                nextExpectedStreamVersion: 2n,
                createdNewStream: true,
              }),
          ),
        )
        .then(({ metrics }) =>
          metrics
            .haveCounterNamed('emmett.stream.append.messages')
            .hasValue(2)
            .hasUnit('{message}')
            .hasAttribute(A.message.type, 'ProductItemAdded'),
        );
    });

    it('counts read messages, one per message with its type', async () => {
      await given((config) => eventStoreCollector(config))
        .when((collector) =>
          collector.instrumentRead('shopping_cart-123', () =>
            Promise.resolve({
              events: makeEvents([
                'ProductItemAdded',
                'ProductItemAdded',
                'ShoppingCartConfirmed',
              ]),
              currentStreamVersion: 3n,
              streamExists: true,
            }),
          ),
        )
        .then(({ metrics }) => {
          metrics
            .haveCounterNamed('emmett.stream.read.messages')
            .recordedTimes(3)
            .hasValue(3)
            .hasUnit('{message}');
          metrics
            .haveCounterNamed('emmett.stream.read.messages', {
              attributes: { [A.message.type]: 'ShoppingCartConfirmed' },
            })
            .hasValue(1);
        });
    });

    it('records the message counts of an append and a read', async () => {
      await given((config) => eventStoreCollector(config))
        .when(async (collector) => {
          await collector.instrumentAppend(
            'shopping_cart-123',
            makeEvents(['A', 'B']),
            () =>
              Promise.resolve({
                nextExpectedStreamVersion: 2n,
                createdNewStream: true,
              }),
          );
          await collector.instrumentRead('shopping_cart-123', () =>
            Promise.resolve({
              events: makeEvents(['A', 'B', 'C']),
              currentStreamVersion: 3n,
              streamExists: true,
            }),
          );
        })
        .then(({ metrics }) => {
          metrics
            .haveHistogramNamed('emmett.stream.append.message.count')
            .recordedValues([2])
            .hasUnit('{message}');
          metrics
            .haveHistogramNamed('emmett.stream.read.message.count')
            .recordedValues([3])
            .hasUnit('{message}');
        });
    });

    it('records error.type and no status on the duration of a failed append', async () => {
      await given((config) => eventStoreCollector(config))
        .when((collector) =>
          collector.instrumentAppend(
            'shopping_cart-123',
            makeEvents(['ProductItemAdded']),
            () => Promise.reject(new ExpectedVersionConflictError(1n, 2n)),
          ),
        )
        .thenThrows(({ metrics }) =>
          metrics
            .haveHistogramNamed('emmett.stream.append.duration')
            .hasAttribute('error.type', 'ExpectedVersionConflictError')
            .hasAttribute('emmett.stream.append.status', undefined),
        );
    });

    it('records no error.type on the duration of a successful append', async () => {
      await given((config) => eventStoreCollector(config))
        .when((collector) =>
          collector.instrumentAppend(
            'shopping_cart-123',
            makeEvents(['ProductItemAdded']),
            () =>
              Promise.resolve({
                nextExpectedStreamVersion: 1n,
                createdNewStream: true,
              }),
          ),
        )
        .then(({ metrics }) =>
          metrics
            .haveHistogramNamed('emmett.stream.append.duration')
            .hasAttribute('error.type', undefined),
        );
    });
  });

  describe('exception logs', () => {
    it('logs a version conflict of an append called directly once, at debug', async () => {
      await given((config) => eventStoreCollector(config))
        .when((collector) =>
          collector.instrumentAppend(
            'shopping_cart-123',
            makeEvents(['ProductItemAdded']),
            () => Promise.reject(new ExpectedVersionConflictError(1n, 2n)),
          ),
        )
        .thenThrows(({ spans }) =>
          spans
            .loggedCount(1)
            .logged('debug', 'emmett.stream.append.exception', {
              attributes: { [A.stream.name]: 'shopping_cart-123' },
            }),
        );
    });

    it('logs a failed read called directly once, at error', async () => {
      const error = new Error('boom');
      await given((config) => eventStoreCollector(config))
        .when((collector) =>
          collector.instrumentRead('shopping_cart-123', () =>
            Promise.reject(error),
          ),
        )
        .thenThrows(({ spans }) =>
          spans.loggedCount(1).logged('error', 'emmett.stream.read.exception', {
            error,
            attributes: { [A.stream.name]: 'shopping_cart-123' },
          }),
        );
    });

    it('logs a failed aggregation called directly once, at error', async () => {
      const error = new Error('boom');
      await given((config) => eventStoreCollector(config))
        .when((collector) =>
          collector.instrumentAggregate('shopping_cart-123', () =>
            Promise.reject(error),
          ),
        )
        .thenThrows(({ spans }) =>
          spans
            .loggedCount(1)
            .logged('error', 'emmett.stream.aggregate.exception', {
              error,
              attributes: { [A.stream.name]: 'shopping_cart-123' },
            }),
        );
    });

    it('does not log a failed read that runs inside a scope its caller passed in', async () => {
      await given((config) => eventStoreCollector(config))
        .when((collector) =>
          collector.instrumentAggregate('shopping_cart-123', async (scope) => {
            await collector.instrumentRead(
              'shopping_cart-123',
              () => Promise.reject(new Error('boom')),
              { scope },
            );
            return { currentStreamVersion: 0n, state: {}, streamExists: false };
          }),
        )
        .thenThrows(({ spans }) =>
          spans
            .loggedCount(1)
            .logged('error', 'emmett.stream.aggregate.exception'),
        );
    });
  });

  it('works with noop observability', async () => {
    const o11y = eventStoreObservability(undefined);
    const collector = eventStoreCollector(o11y);
    await collector.instrumentRead('test', () =>
      Promise.resolve({
        events: [],
        currentStreamVersion: 0n,
        streamExists: false,
      }),
    );
  });
});

describe('eventStoreObservability', () => {
  it('uses default observability when reading a stream', async () => {
    await given((observability) => {
      setupEmmettObservability(observability);
      return eventStoreCollector(eventStoreObservability(undefined));
    })
      .when((collector) =>
        collector.instrumentRead('orders-1', () =>
          Promise.resolve({
            events: [],
            currentStreamVersion: 0n,
            streamExists: false,
          }),
        ),
      )
      .then(({ spans, metrics }) => {
        spans.hasSingleSpanNamed('emmett.stream.read').hasAttributes({
          [A.stream.operation]: 'read',
          [A.stream.name]: 'orders-1',
          [A.stream.read.message.count]: 0,
          [A.stream.read.message.types]: [],
        });
        metrics
          .haveHistogramNamed(EmmettMetrics.stream.read.duration.name)
          .hasValueAtLeast(0);
      });
  });

  it('uses event store fields after broader observability is merged', () => {
    const tracer = collectingTracer();
    const meter = collectingMeter();
    const contextGenerator = testObservabilityContextGenerator({
      traceIds: 'trace',
      spanIds: 'span',
    });
    const resolved = eventStoreObservability(
      { observability: { attributeTarget: 'currentSpan' } },
      {
        tracer,
        meter,
        contextGenerator,
        pollTracing: 'verbose',
        propagation: 'propagate',
      },
    );

    expect(resolved.tracer).toBe(tracer);
    expect(resolved.meter).toBe(meter);
    expect(resolved.contextGenerator).toBe(contextGenerator);
    expect(resolved.attributeTarget).toBe('currentSpan');
    expect('pollTracing' in resolved).toBe(false);
    expect('propagation' in resolved).toBe(false);
  });

  it('records create spans and no message data by default', () => {
    const resolved = eventStoreObservability(undefined);

    expect({
      spanPerAppendedMessage: resolved.spanPerAppendedMessage,
      includeMessagePayloads: resolved.includeMessagePayloads,
      messageAttributes: resolved.messageAttributes,
    }).toEqual({
      spanPerAppendedMessage: true,
      includeMessagePayloads: false,
      messageAttributes: undefined,
    });
  });

  it('takes the create span and payload options from the store setup over the broader one', () => {
    const storeAttributes = () => ({ 'shop.message.kind': 'store' });
    const resolved = eventStoreObservability(
      {
        observability: {
          spanPerAppendedMessage: false,
          includeMessagePayloads: { ProductItemAdded: ['productId'] },
          messageAttributes: storeAttributes,
        },
      },
      {
        spanPerAppendedMessage: true,
        includeMessagePayloads: true,
        messageAttributes: () => ({ 'shop.message.kind': 'instrumentation' }),
      },
    );

    expect({
      spanPerAppendedMessage: resolved.spanPerAppendedMessage,
      includeMessagePayloads: resolved.includeMessagePayloads,
      messageAttributes: resolved.messageAttributes,
    }).toEqual({
      spanPerAppendedMessage: false,
      includeMessagePayloads: { ProductItemAdded: ['productId'] },
      messageAttributes: storeAttributes,
    });
  });
});

describe('eventStoreCollector recordMessages', () => {
  const appendWith = (
    collector: EventStoreCollector,
    message: {
      type: string;
      data: Record<string, unknown>;
      metadata?: Record<string, unknown>;
    },
  ) =>
    collector.instrumentAppend('shopping_cart-123', [], async (scope) => {
      const [creation] = await scope.recordMessages([
        {
          ...message,
          metadata: { messageId: 'msg-1', ...message.metadata },
        },
      ]);
      return {
        nextExpectedStreamVersion: 1n,
        createdNewStream: true,
        creation: { traceId: creation!.traceId, spanId: creation!.spanId },
        append: {
          traceId: scope.context.traceId,
          spanId: scope.context.spanId,
        },
      };
    });

  it('records a create span under the append span and returns its context', () =>
    given((config) => eventStoreCollector(config))
      .when(async (collector, { tracer }) => ({
        appended: await appendWith(collector, {
          type: 'ProductItemAdded',
          data: { productId: 'p-1' },
        }),
        spans: tracer.spans,
      }))
      .then(({ spans, result: { appended, spans: collected } }) => {
        spans
          .hasSingleSpanNamed('emmett.stream.message.append ProductItemAdded')
          .hasParentSpanNamed('emmett.stream.append')
          .hasKind('producer');
        expect(appended.creation).toEqual(
          collected.find(
            (span) =>
              span.name === 'emmett.stream.message.append ProductItemAdded',
          )!.ownContext,
        );
      }));

  it('returns the append span context and records no create span when create spans are off', () =>
    given((config) =>
      eventStoreCollector({ ...config, spanPerAppendedMessage: false }),
    )
      .when((collector) =>
        appendWith(collector, {
          type: 'ProductItemAdded',
          data: { productId: 'p-1' },
        }),
      )
      .then(({ spans, result }) => {
        spans
          .haveSpansNamed('emmett.stream.message.append ProductItemAdded')
          .hasCount(0);
        expect(result.creation).toEqual(result.append);
      }));

  it('returns the trace context the message already holds and records no create span', () =>
    given((config) => eventStoreCollector(config))
      .when((collector) =>
        appendWith(collector, {
          type: 'ProductItemAdded',
          data: { productId: 'p-1' },
          metadata: { traceId: 'user-trace', spanId: 'user-span' },
        }),
      )
      .then(({ spans, result }) => {
        spans
          .haveSpansNamed('emmett.stream.message.append ProductItemAdded')
          .hasCount(0);
        expect(result.creation).toEqual({
          traceId: 'user-trace',
          spanId: 'user-span',
        });
      }));
});

describe('store operation observability options', () => {
  it('do not take a recordIf check', async () => {
    const collector = eventStoreCollector(eventStoreObservability(undefined));

    await collector.instrumentAggregate(
      'shopping_cart-123',
      () =>
        Promise.resolve({
          currentStreamVersion: 0n,
          state: {},
          streamExists: false,
        }),
      // @ts-expect-error a store operation is always recorded
      { recordIf: () => false },
    );
  });
});

describe('eventStoreCollector instrumentClose', () => {
  it('records closing the store as an event store close span', async () => {
    await given((config) => eventStoreCollector(config))
      .when((collector) => collector.instrumentClose(() => Promise.resolve()))
      .then(({ spans }) =>
        spans.hasSingleSpanNamed('emmett.event_store.close').hasStatus('unset'),
      );
  });

  it('marks a failed close with status error and error.type', async () => {
    await given((config) => eventStoreCollector(config))
      .when((collector) =>
        collector.instrumentClose(() =>
          Promise.reject(new Error('pool close failed')),
        ),
      )
      .thenThrows(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.event_store.close')
          .hasStatus('error')
          .hasAttribute('error.type', 'Error'),
      );
  });
});
