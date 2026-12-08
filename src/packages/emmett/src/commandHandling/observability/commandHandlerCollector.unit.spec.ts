import { counterDefinition } from '../../observability';
import { EmmettTelemetryNaming } from '../../observability/attributes';
import {
  assertThatMetrics,
  noopScope,
  collectingMeter,
  collectingTracer,
  LogEvent,
  ObservabilityScope,
  ObservabilitySpec,
  testObservabilityContextGenerator,
  spanDefinition,
} from '@event-driven-io/almanac';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ConcurrencyError,
  EmmettError,
  IllegalStateError,
  NotFoundError,
  ValidationError,
} from '../../errors';
import { setupEmmettObservability } from '../../observability';
import {
  EmmettAttributes,
  EmmettMetrics,
} from '../../observability/attributes';
import {
  commandHandlerCollector,
  commandObservability,
} from './commandHandlerCollector';

const naming = {
  ...EmmettTelemetryNaming,
  externalNames: [
    'almanac.scope.main',
    'command.work',
    'test.decide',
    'test.handling',
    'test.outer',
    'test.request',
    'test.using_global_observability',
  ],
};

const A = EmmettAttributes;

const given = ObservabilitySpec.for({ naming });

afterEach(() => setupEmmettObservability(undefined));

describe('commandHandlerCollector', () => {
  it('records the handling duration in seconds', async () => {
    // Given
    let now = 0;

    await given((config) => commandHandlerCollector(config), {
      clock: { now: () => now },
    })
      .when((collector) =>
        // When
        collector.startScope({ streamName: 'orders-1' }, () => {
          now += 1500;
          return Promise.resolve();
        }),
      )
      .then(({ metrics }) => {
        // Then
        metrics
          .haveHistogramNamed(EmmettMetrics.command.handle.duration.name)
          .hasValue(1.5)
          .hasUnit('s');
      });
  });

  for (const parentKind of ['noop', 'different meter'] as const) {
    it(`uses the configured meter with a ${parentKind} parent and preserves child inheritance`, async () => {
      // Given
      const parentMeter = collectingMeter();
      await given((config) => commandHandlerCollector(config))
        .when((collector, config) => {
          // When
          const handle = (scope: ObservabilityScope) =>
            collector.startScope(
              { streamName: 'orders-1' },
              async (child) => {
                child.meter
                  .counter(
                    counterDefinition('command.work', { unit: '{item}' }),
                  )
                  .add(1);
                child.log(LogEvent.info('test.handling', { body: 'handling' }));
                await child.scope(spanDefinition('command.work'), (nested) => {
                  nested.meter
                    .counter(
                      counterDefinition('command.work', { unit: '{item}' }),
                    )
                    .add(1);
                  return Promise.resolve();
                });
              },
              { scope },
            );
          if (parentKind === 'noop') return handle(noopScope);
          return ObservabilityScope({
            ...config,
            meter: parentMeter,
            attributePrefix: 'emmett',
          }).startScope(spanDefinition('test.request'), async (scope) => {
            await handle(scope);
            scope.meter
              .counter(counterDefinition('parent.work', { unit: '{item}' }))
              .add(1);
          });
        })
        .then(({ metrics, spans }) => {
          // Then
          metrics.haveCounterNamed('command.work').recordedTimes(2).hasValue(2);
          metrics
            .haveHistogramNamed(EmmettMetrics.command.handle.duration.name)
            .recordedTimes(1)
            .hasUnit('s');
          assertThatMetrics(parentMeter).haveNoCounterNamed('command.work');
          if (parentKind === 'noop') {
            spans.haveNoSpans();
          } else {
            assertThatMetrics(parentMeter)
              .haveCounterNamed('parent.work')
              .hasValue(1);
            spans
              .hasSingleSpanNamed('test.request')
              .hasChildNamed('emmett.command.handle')
              .logged('info', 'test.handling')
              .hasChildNamed('command.work')
              .hasNoError();
          }
        });
    });
  }

  it('creates a span named command.handle with emmett.scope.main=true', async () => {
    await given((config) => commandHandlerCollector(config))
      .when((collector) =>
        collector.startScope({ streamName: 'test-stream' }, () =>
          Promise.resolve(),
        ),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.command.handle')
          .hasAttribute(A.scope.main, true),
      );
  });

  it('sets emmett.stream.name via creation-time attributes', async () => {
    await given((config) => commandHandlerCollector(config))
      .when((collector) =>
        collector.startScope({ streamName: 'orders-123' }, () =>
          Promise.resolve(),
        ),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.command.handle')
          .hasAttribute(A.stream.name, 'orders-123'),
      );
  });

  it('records the command type and event facts with no messaging attributes', async () => {
    await given((config) => commandHandlerCollector(config))
      .when((collector) =>
        collector.startScope(
          { streamName: 'shopping_cart-123', commandType: 'AddProductItem' },
          (scope) => {
            collector.recordEvents(scope, [
              { type: 'ProductItemAdded', data: {}, kind: 'Event' as const },
            ]);
            return Promise.resolve();
          },
        ),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.command.handle AddProductItem')
          .hasAttributes({
            [A.command.type]: 'AddProductItem',
            [A.command.event.count]: 1,
            [A.command.event.types]: ['ProductItemAdded'],
          })
          .hasStatus('unset')
          .hasNoAttributeStartingWith('messaging.')
          .noLogs(),
      );
  });

  it('recordEvents sets emitted event count and unique event types', async () => {
    const events = [
      { type: 'OrderPlaced', data: {}, kind: 'Event' as const },
      { type: 'ItemAdded', data: {}, kind: 'Event' as const },
      { type: 'ItemAdded', data: {}, kind: 'Event' as const },
    ];
    await given((config) => commandHandlerCollector(config))
      .when((collector) =>
        collector.startScope({ streamName: 'test' }, (scope) => {
          collector.recordEvents(scope, events);
          return Promise.resolve();
        }),
      )
      .then(({ spans }) =>
        spans.hasSingleSpanNamed('emmett.command.handle').hasAttributes({
          [A.command.event.count]: 3,
          [A.command.event.types]: ['OrderPlaced', 'ItemAdded'],
        }),
      );
  });

  it('recordVersions sets stream version before and after', async () => {
    await given((config) => commandHandlerCollector(config))
      .when((collector) =>
        collector.startScope({ streamName: 'test' }, (scope) => {
          collector.recordVersions(scope, 3n, 5n);
          return Promise.resolve();
        }),
      )
      .then(({ spans }) =>
        spans.hasSingleSpanNamed('emmett.command.handle').hasAttributes({
          [A.stream.version.before]: 3,
          [A.stream.version.after]: 5,
        }),
      );
  });

  it('scope.scope creates child scopes', async () => {
    await given((config) => commandHandlerCollector(config))
      .when((collector) =>
        collector.startScope({ streamName: 'test' }, async (scope) => {
          await scope.scope(spanDefinition('test.decide'), () =>
            Promise.resolve(),
          );
        }),
      )
      .then(({ spans }) => spans.containSpanNamed('test.decide'));
  });

  it('a failed command span has status error, error.type and no exception attributes', async () => {
    const failure = new Error('boom');

    await given((config) => commandHandlerCollector(config))
      .when((collector) =>
        collector.startScope({ streamName: 'test' }, () =>
          Promise.reject(failure),
        ),
      )
      .thenThrows(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.command.handle')
          .hasError(failure)
          .hasStatus('error')
          .hasAttributes({
            'error.type': 'Error',
            error: undefined,
            'exception.message': undefined,
            'exception.type': undefined,
          }),
      );
  });

  it('a command failing with ConcurrencyError at the outermost level logs at debug', async () => {
    const failure = new ConcurrencyError('1', '2');

    await given((config) => commandHandlerCollector(config))
      .when((collector) =>
        collector.startScope(
          { streamName: 'order-1', commandType: 'PlaceOrder' },
          () => Promise.reject(failure),
        ),
      )
      .thenThrows(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.command.handle PlaceOrder')
          .logged('debug', 'emmett.command.handle.exception', {
            attributes: {
              [A.command.type]: 'PlaceOrder',
              [A.stream.name]: 'order-1',
            },
          })
          .loggedCount(1),
      );
  });

  it.each([
    ['ValidationError', new ValidationError('invalid')],
    ['IllegalStateError', new IllegalStateError('illegal')],
    ['NotFoundError', new NotFoundError({ id: '1', type: 'Order' })],
  ])(
    'a command failing with %s at the outermost level logs at debug',
    async (_, failure) => {
      await given((config) => commandHandlerCollector(config))
        .when((collector) =>
          collector.startScope({ streamName: 'order-1' }, () =>
            Promise.reject(failure),
          ),
        )
        .thenThrows(({ spans }) =>
          spans
            .hasSingleSpanNamed('emmett.command.handle')
            .logged('debug', 'emmett.command.handle.exception', {
              attributes: {
                [A.stream.name]: 'order-1',
              },
            })
            .loggedCount(1),
        );
    },
  );

  it('a command failing with an unexpected error at the outermost level logs at error', async () => {
    const failure = new Error('boom');

    await given((config) => commandHandlerCollector(config))
      .when((collector) =>
        collector
          .startScope(
            { streamName: 'order-1', commandType: 'PlaceOrder' },
            () => Promise.reject(failure),
          )
          .catch(() => {}),
      )
      .then(({ spans }) => {
        spans.loggedCount(1);
        spans
          .hasSingleSpanNamed('emmett.command.handle PlaceOrder')
          .logged('error', 'emmett.command.handle.exception', {
            attributes: {
              [A.command.type]: 'PlaceOrder',
              [A.stream.name]: 'order-1',
            },
            error: failure,
          })
          .loggedCount(1);
      });
  });

  it('a command handled inside another Emmett operation logs nothing on failure', async () => {
    const failure = new Error('boom');

    await given((config) => commandHandlerCollector(config))
      .when((collector, config) =>
        ObservabilityScope({ ...config, attributePrefix: 'emmett' }).startScope(
          spanDefinition('test.outer'),
          (outer) =>
            collector.startScope(
              { streamName: 'order-1' },
              () => Promise.reject(failure),
              { scope: outer },
            ),
        ),
      )
      .thenThrows(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.command.handle')
          .hasParentSpanNamed('test.outer')
          .hasError(failure)
          .noLogs();
        spans.hasSingleSpanNamed('test.outer').noLogs();
      });
  });

  it("writes Emmett id names on a command span under a caller's scope with the default prefix", async () => {
    await ObservabilitySpec.for()((config) => commandHandlerCollector(config))
      .when((collector, config) =>
        ObservabilityScope(config).startScope(
          spanDefinition('test.request'),
          (request) =>
            collector.startScope(
              { streamName: 'order-1' },
              () => Promise.resolve(),
              { scope: request },
            ),
          { context: { correlationId: 'corr-1', causationId: 'cmd-1' } },
        ),
      )
      .then(({ spans }) => {
        spans.hasSingleSpanNamed('emmett.command.handle').hasAttributes({
          [A.message.correlationId]: 'corr-1',
          [A.message.causationId]: 'cmd-1',
          'almanac.message.correlation_id': undefined,
        });
        spans.hasSingleSpanNamed('test.request').hasAttributes({
          'almanac.message.correlation_id': 'corr-1',
          [A.message.correlationId]: undefined,
        });
      });
  });

  it('writes the scope ids with the emmett prefix on a command scope log', async () => {
    const logs: LogEvent[] = [];

    await given((config) => commandHandlerCollector(config), {
      logger: (event) => logs.push(event),
    })
      .when((collector) =>
        collector.startScope(
          { streamName: 'order-1' },
          () => Promise.reject(new Error('boom')),
          { context: { correlationId: 'corr-1', causationId: 'cmd-1' } },
        ),
      )
      .thenThrows(() => {
        expect(logs.map(({ name, metadata }) => ({ name, metadata }))).toEqual([
          {
            name: 'emmett.command.handle.exception',
            metadata: expect.objectContaining({
              attributePrefix: 'emmett',
              correlationId: 'corr-1',
              causationId: 'cmd-1',
            }) as unknown,
          },
        ]);
      });
  });

  it('writes emmett.error.code for a thrown EmmettError with a code', async () => {
    const failure = new EmmettError({
      status: 409,
      code: 'EMT_ERR_CONFLICT',
      message: 'conflict',
    });

    await given((config) => commandHandlerCollector(config))
      .when((collector) =>
        collector.startScope({ streamName: 'order-1' }, () =>
          Promise.reject(failure),
        ),
      )
      .thenThrows(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.command.handle')
          .hasStatus('error')
          .hasAttributes({
            'error.type': 'EmmettError',
            [A.error.code]: 'EMT_ERR_CONFLICT',
            'almanac.error.code': undefined,
          });
      });
  });

  it('records emmett.command.handling.duration histogram', async () => {
    await given((config) => commandHandlerCollector(config))
      .when((collector) =>
        collector.startScope({ streamName: 'test' }, () => Promise.resolve()),
      )
      .then(({ metrics }) =>
        metrics
          .haveHistogramNamed(EmmettMetrics.command.handle.duration.name)
          .hasValueAtLeast(0),
      );
  });

  it('works with noop observability', async () => {
    const o11y = commandObservability(undefined);
    const collector = commandHandlerCollector(o11y);
    await collector.startScope({ streamName: 'test' }, () => Promise.resolve());
  });

  it('sets emmett.message.correlation_id from the seeded context', async () => {
    await given((config) => commandHandlerCollector(config))
      .when((collector) =>
        collector.startScope({ streamName: 'test' }, () => Promise.resolve(), {
          context: { correlationId: 'corr-123' },
        }),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.command.handle')
          .hasAttribute(EmmettAttributes.message.correlationId, 'corr-123'),
      );
  });

  it('generates emmett.message.correlation_id when none is seeded', async () => {
    await given((config) => commandHandlerCollector(config), {
      contextGenerator: testObservabilityContextGenerator({
        traceIds: 'trace-1',
        spanIds: 'span-1',
        correlationIds: 'gen-corr',
      }),
    })
      .when((collector) =>
        collector.startScope({ streamName: 'test' }, () => Promise.resolve()),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.command.handle')
          .hasAttribute(EmmettAttributes.message.correlationId, 'gen-corr'),
      );
  });

  it('sets emmett.message.causation_id from the seeded context', async () => {
    await given((config) => commandHandlerCollector(config))
      .when((collector) =>
        collector.startScope({ streamName: 'test' }, () => Promise.resolve(), {
          context: { causationId: 'caus-456' },
        }),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.command.handle')
          .hasAttribute(EmmettAttributes.message.causationId, 'caus-456'),
      );
  });

  it('roots emmett.message.causation_id on the correlationId when causationId is absent', async () => {
    await given((config) => commandHandlerCollector(config), {
      contextGenerator: testObservabilityContextGenerator({
        traceIds: 'trace-1',
        spanIds: 'span-1',
        correlationIds: 'gen-corr',
      }),
    })
      .when((collector) =>
        collector.startScope({ streamName: 'test' }, () => Promise.resolve()),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.command.handle')
          .hasAttribute(EmmettAttributes.message.causationId, 'gen-corr'),
      );
  });

  it('sets emmett.command.type when commandType is provided', async () => {
    await given((config) => commandHandlerCollector(config))
      .when((collector) =>
        collector.startScope(
          { streamName: 'test', commandType: 'AddProductItem' },
          () => Promise.resolve(),
        ),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.command.handle AddProductItem')
          .hasAttribute(A.command.type, 'AddProductItem'),
      );
  });

  it('records emmett.command.type as an array when commandType is a list', async () => {
    await given((config) => commandHandlerCollector(config))
      .when((collector) =>
        collector.startScope(
          { streamName: 'test', commandType: ['AddProductItem', 'Confirm'] },
          () => Promise.resolve(),
        ),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.command.handle')
          .hasAttribute(A.command.type, ['AddProductItem', 'Confirm']),
      );
  });

  it('does not set emmett.command.type when commandType is absent', async () => {
    await given((config) => commandHandlerCollector(config))
      .when((collector) =>
        collector.startScope({ streamName: 'test' }, () => Promise.resolve()),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.command.handle')
          .hasAttribute(A.command.type, undefined),
      );
  });

  it('uses inherited trace context when parent is provided', async () => {
    await given((config) => commandHandlerCollector(config))
      .when((collector) =>
        collector.startScope(
          {
            streamName: 'test',
          },
          () => Promise.resolve(),
          {
            parent: {
              traceId: 'parent-trace',
              spanId: 'parent-span',
            },
          },
        ),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.command.handle')
          .hasParent({ traceId: 'parent-trace', spanId: 'parent-span' }),
      );
  });

  it('does not set parent when parent is absent', async () => {
    await given((config) => commandHandlerCollector(config))
      .when((collector) =>
        collector.startScope({ streamName: 'test' }, () => Promise.resolve()),
      )
      .then(({ spans }) =>
        spans.hasSingleSpanNamed('emmett.command.handle').hasNoParent(),
      );
  });

  it('records emmett.command.type on the handling duration histogram for a single type', async () => {
    await given((config) => commandHandlerCollector(config))
      .when((collector) =>
        collector.startScope(
          { streamName: 'test', commandType: 'AddProductItem' },
          () => Promise.resolve(),
        ),
      )
      .then(({ metrics }) =>
        metrics
          .haveHistogramNamed(EmmettMetrics.command.handle.duration.name)
          .hasAttribute(A.command.type, 'AddProductItem'),
      );
  });

  it('omits emmett.command.type from the handling duration histogram when commandType is an array', async () => {
    await given((config) => commandHandlerCollector(config))
      .when((collector) =>
        collector.startScope(
          { streamName: 'test', commandType: ['AddProductItem', 'Confirm'] },
          () => Promise.resolve(),
        ),
      )
      .then(({ metrics }) =>
        metrics
          .haveHistogramNamed(EmmettMetrics.command.handle.duration.name)
          .hasAttribute(A.command.type, undefined),
      );
  });
});

describe('commandObservability', () => {
  it('uses default observability when handling a command', async () => {
    await given((observability) => {
      setupEmmettObservability(observability);
      return commandHandlerCollector(commandObservability(undefined));
    })
      .when((collector) =>
        collector.startScope({ streamName: 'orders-1' }, (scope) => {
          scope.log(
            LogEvent.info('test.using_global_observability', {
              body: 'using global observability',
            }),
          );
          return Promise.resolve();
        }),
      )
      .then(({ spans, metrics }) => {
        spans
          .hasSingleSpanNamed('emmett.command.handle')
          .logged('info', 'test.using_global_observability');
        metrics
          .haveHistogramNamed(EmmettMetrics.command.handle.duration.name)
          .hasValueAtLeast(0);
      });
  });

  it('returns noop tracer, meter, attributeTarget=both when no options', () => {
    const resolved = commandObservability(undefined);
    expect(resolved.tracer).toBeDefined();
    expect(resolved.meter).toBeDefined();
    expect(resolved.attributeTarget).toBe('both');
  });

  it('uses provided tracer and meter', () => {
    const tracer = collectingTracer();
    const meter = collectingMeter();
    const resolved = commandObservability({
      observability: { tracer, meter },
    });
    expect(resolved.tracer).toBe(tracer);
    expect(resolved.meter).toBe(meter);
  });

  it('uses provided attributeTarget', () => {
    const resolved = commandObservability({
      observability: { attributeTarget: 'mainSpan' },
    });
    expect(resolved.attributeTarget).toBe('mainSpan');
  });

  it('uses provided contextGenerator', () => {
    const contextGenerator = testObservabilityContextGenerator({
      traceIds: 'trace',
      spanIds: 'span',
    });
    const resolved = commandObservability({
      observability: { contextGenerator },
    });

    expect(resolved.contextGenerator).toBe(contextGenerator);
  });

  it('falls back to parent options', () => {
    const tracer = collectingTracer();
    const resolved = commandObservability(undefined, {
      tracer,
    });
    expect(resolved.tracer).toBe(tracer);
  });

  it('child overrides parent', () => {
    const parentTracer = collectingTracer();
    const childTracer = collectingTracer();
    const resolved = commandObservability(
      { observability: { tracer: childTracer } },
      { tracer: parentTracer },
    );
    expect(resolved.tracer).toBe(childTracer);
  });

  it('defaults includeMessagePayloads to false', () => {
    const resolved = commandObservability(undefined);
    expect(resolved.includeMessagePayloads).toBe(false);
  });

  it('uses provided includeMessagePayloads', () => {
    const resolved = commandObservability({
      observability: { includeMessagePayloads: true },
    });
    expect(resolved.includeMessagePayloads).toBe(true);
  });

  it('falls back to parent includeMessagePayloads', () => {
    const resolved = commandObservability(undefined, {
      includeMessagePayloads: true,
    });
    expect(resolved.includeMessagePayloads).toBe(true);
  });
});
