import { counterDefinition } from '../../observability';
import { EmmettTelemetryNaming } from '../../observability/attributes';
import {
  collectingMeter,
  assertThatMetrics,
  ObservabilityScope,
  collectingTracer,
  defaultObservabilityContextGenerator,
  MessagingAttributes,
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
  MessagingSystemName,
} from '../../observability/attributes';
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
const M = MessagingAttributes;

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
      EmmettMetrics.stream.readingDuration.name,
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
      EmmettMetrics.stream.appendingDuration.name,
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
      EmmettMetrics.stream.aggregatingDuration.name,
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
          [A.stream.read.status]: 'success',
          [A.stream.read.event.count]: 1,
          [A.stream.read.event.types]: ['OrderPlaced'],
          [M.operation.type]: 'receive',
          [M.destination.name]: 'orders-123',
          [M.system.name]: MessagingSystemName,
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
          [A.stream.append.batchSize]: 1,
          [A.stream.append.status]: 'success',
          [A.stream.version.after]: 1,
          [M.operation.type]: 'send',
          [M.batch.messageCount]: 1,
          [M.destination.name]: 'orders-123',
          [M.system.name]: MessagingSystemName,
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
          [A.stream.aggregate.status]: 'success',
          [A.stream.version.after]: 3,
          [M.operation.type]: 'process',
          [M.destination.name]: 'orders-123',
          [M.system.name]: MessagingSystemName,
        });
        metrics
          .haveHistogramNamed(EmmettMetrics.stream.aggregatingDuration.name)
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
            [A.stream.append.batchSize]: 1,
            [A.stream.append.status]: 'success',
            [A.stream.version.after]: 1,
            [M.operation.type]: 'send',
            [M.batch.messageCount]: 1,
            [M.destination.name]: 'orders-123',
            [M.system.name]: MessagingSystemName,
          });

        appendSpan
          .hasChildNamed('emmett.projection.handle orders')
          .hasAttributes({
            [A.scope.main]: undefined,
            [A.stream.name]: 'orders-123',
            [M.operation.type]: 'process',
            [M.destination.name]: 'orders-123',
            [M.system.name]: MessagingSystemName,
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
            [M.operation.type]: 'process',
            [M.destination.name]: 'orders-123',
            [M.system.name]: MessagingSystemName,
            [A.stream.aggregate.status]: 'success',
            [A.stream.version.after]: 1,
          });

        aggregateSpan.hasChildNamed('emmett.stream.read').hasAttributes({
          [A.scope.main]: undefined,
          [A.stream.operation]: 'read',
          [A.stream.name]: 'orders-123',
          [A.stream.read.status]: 'success',
          [A.stream.read.event.count]: 1,
          [A.stream.read.event.types]: ['OrderPlaced'],
          [M.operation.type]: 'receive',
          [M.destination.name]: 'orders-123',
          [M.system.name]: MessagingSystemName,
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
      .haveHistogramNamed(EmmettMetrics.stream.readingDuration.name)
      .recordedTimes(1)
      .hasValueAtLeast(0)
      .hasUnit('s')
      .hasAttribute(A.stream.read.status, 'success');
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
      .haveHistogramNamed(EmmettMetrics.stream.readingDuration.name)
      .recordedTimes(1)
      .hasAttribute(A.stream.read.status, 'failure');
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
      .haveCounterNamed(EmmettMetrics.event.read.name)
      .recordedTimes(3)
      .hasValue(3)
      .hasUnit('{event}');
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
      .haveHistogramNamed(EmmettMetrics.stream.readingSize.name)
      .recordedTimes(1)
      .hasValue(2)
      .hasUnit('{event}');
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
      .haveHistogramNamed(EmmettMetrics.stream.appendingDuration.name)
      .recordedTimes(1)
      .hasUnit('s');
    metrics
      .haveHistogramNamed(EmmettMetrics.stream.appendingSize.name)
      .recordedTimes(1)
      .hasValue(2)
      .hasUnit('{event}');
    metrics
      .haveCounterNamed(EmmettMetrics.event.appended.name)
      .recordedTimes(2)
      .hasValue(2)
      .hasUnit('{event}');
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
          [A.stream.read.status]: 'success',
          [A.stream.read.event.count]: 0,
          [A.stream.read.event.types]: [],
          [M.operation.type]: 'receive',
          [M.destination.name]: 'orders-1',
          [M.system.name]: MessagingSystemName,
        });
        metrics
          .haveHistogramNamed(EmmettMetrics.stream.readingDuration.name)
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
});
