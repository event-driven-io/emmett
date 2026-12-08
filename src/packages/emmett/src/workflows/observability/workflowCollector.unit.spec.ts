import { counterDefinition } from '../../observability';
import { EmmettTelemetryNaming } from '../../observability/attributes';
import {
  assertThatMetrics,
  noopScope,
  collectingMeter,
  collectingTracer,
  defaultObservabilityContextGenerator,
  LogEvent,
  noopLogger,
  ObservabilityScope,
  ObservabilitySpec,
  testObservabilityContextGenerator,
  spanDefinition,
} from '@event-driven-io/almanac';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EmmettAttributes,
  EmmettMetrics,
  MessagingSystemName,
  setDefaultObservability,
} from '../../observability';
import { workflowCollector, workflowObservability } from './workflowCollector';

const naming = {
  ...EmmettTelemetryNaming,
  externalNames: [
    'almanac.scope.main',
    'test.handling',
    'test.request',
    'test.using_global_observability',
    'workflow.decide',
    'workflow.evolve',
    'workflow.work',
  ],
};

const A = EmmettAttributes;
const M = { system: { name: 'messaging.system.name' } };

const defaultContext = {
  workflowId: 'wf-1',
  workflowType: 'OrderWorkflow',
  inputType: 'PlaceOrder',
};

const given = ObservabilitySpec.for({ naming });

afterEach(() => setDefaultObservability(undefined));

describe('workflowCollector', () => {
  for (const parentKind of ['noop', 'different meter'] as const) {
    it(`uses the configured meter with a ${parentKind} parent and preserves child inheritance`, async () => {
      // Given
      const parentMeter = collectingMeter();
      await given((config) => workflowCollector(config))
        .when((collector, config) => {
          // When
          const handle = (scope: ObservabilityScope) =>
            collector.startScope(
              defaultContext,
              async (child) => {
                child.meter
                  .counter(
                    counterDefinition('workflow.work', { unit: '{item}' }),
                  )
                  .add(1);
                child.log(LogEvent.info('test.handling', { body: 'handling' }));
                await child.scope(spanDefinition('workflow.work'), (nested) => {
                  nested.meter
                    .counter(
                      counterDefinition('workflow.work', { unit: '{item}' }),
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
          metrics
            .haveCounterNamed('workflow.work')
            .recordedTimes(2)
            .hasValue(2);
          metrics
            .haveHistogramNamed(EmmettMetrics.workflow.processingDuration.name)
            .recordedTimes(1);
          assertThatMetrics(parentMeter).haveNoCounterNamed('workflow.work');
          if (parentKind === 'noop') {
            spans.haveNoSpans();
          } else {
            assertThatMetrics(parentMeter)
              .haveCounterNamed('parent.work')
              .hasValue(1);
            spans
              .hasSingleSpanNamed('test.request')
              .hasChildNamed('emmett.workflow.handle PlaceOrder')
              .logged('info', 'test.handling')
              .hasChildNamed('workflow.work')
              .hasNoError();
          }
        });
    });
  }

  it('creates workflow.handle scope with emmett.scope.type=workflow and emmett.scope.main=true', async () => {
    await given((config) => workflowCollector(config))
      .when((collector) =>
        collector.startScope(defaultContext, () => Promise.resolve()),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.workflow.handle PlaceOrder')
          .hasAttributes({
            [A.scope.type]: 'workflow',
            [A.scope.main]: true,
          }),
      );
  });

  it('sets emmett.workflow.id, emmett.workflow.type, emmett.workflow.input.type', async () => {
    await given((config) => workflowCollector(config))
      .when((collector) =>
        collector.startScope(
          {
            workflowId: 'wf-42',
            workflowType: 'ShippingWorkflow',
            inputType: 'ShipOrder',
          },
          () => Promise.resolve(),
        ),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.workflow.handle ShipOrder')
          .hasAttributes({
            [A.workflow.id]: 'wf-42',
            [A.workflow.type]: 'ShippingWorkflow',
            [A.workflow.input.type]: 'ShipOrder',
          }),
      );
  });

  it('sets emmett.workflow.output.types and emmett.workflow.output.count via recordOutputs', async () => {
    const outputs = [{ type: 'OrderShipped' }, { type: 'NotificationSent' }];
    await given((config) => workflowCollector(config))
      .when((collector) =>
        collector.startScope(defaultContext, (scope) => {
          collector.recordOutputs(scope, outputs);
          return Promise.resolve();
        }),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.workflow.handle PlaceOrder')
          .hasAttributes({
            [A.workflow.output.types]: ['OrderShipped', 'NotificationSent'],
            [A.workflow.output.count]: 2,
          }),
      );
  });

  it('creates child scopes for evolve and decide', async () => {
    await given((config) => workflowCollector(config))
      .when((collector) =>
        collector.startScope(defaultContext, async (scope) => {
          await scope.scope(spanDefinition('workflow.evolve'), () =>
            Promise.resolve(),
          );
          await scope.scope(spanDefinition('workflow.decide'), () =>
            Promise.resolve(),
          );
        }),
      )
      .then(({ spans }) =>
        spans
          .containSpanNamed('workflow.evolve')
          .containSpanNamed('workflow.decide'),
      );
  });

  it('sets messaging.system.name', async () => {
    await given((config) => workflowCollector(config))
      .when((collector) =>
        collector.startScope(defaultContext, () => Promise.resolve()),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.workflow.handle PlaceOrder')
          .hasAttribute(M.system.name, MessagingSystemName),
      );
  });

  it('sets emmett.workflow.state_rebuild.event_count via recordStateRebuild', async () => {
    await given((config) => workflowCollector(config))
      .when((collector) =>
        collector.startScope(defaultContext, (scope) => {
          collector.recordStateRebuild(scope, 7);
          return Promise.resolve();
        }),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.workflow.handle PlaceOrder')
          .hasAttribute(A.workflow.stateRebuild.eventCount, 7),
      );
  });

  it.each([
    ['success', () => Promise.resolve()],
    ['failure', () => Promise.reject(new Error('workflow failed'))],
  ] as const)(
    'records the processing duration in seconds with the workflow type and %s status',
    async (status, handle) => {
      // Given
      let now = 0;
      const meter = collectingMeter({ clock: { now: () => now } });
      const collector = workflowCollector({
        tracer: collectingTracer(),
        meter,
        logger: noopLogger,
        propagation: 'links',
        contextGenerator: defaultObservabilityContextGenerator,
        attributeTarget: 'both',
        includeMessagePayloads: false,
      });

      // When
      await collector
        .startScope(defaultContext, () => {
          now += 1500;
          return handle();
        })
        .catch(() => {});

      // Then
      assertThatMetrics(meter)
        .haveHistogramNamed(EmmettMetrics.workflow.processingDuration.name)
        .recordedTimes(1)
        .hasValue(1.5)
        .hasUnit('s')
        .hasAttributes({
          [A.workflow.type]: 'OrderWorkflow',
          [A.workflow.status]: status,
        });
    },
  );
});

describe('workflowObservability', () => {
  it('uses default observability when handling a workflow', async () => {
    await given((observability) => {
      setDefaultObservability(observability);
      return workflowCollector(workflowObservability(undefined));
    })
      .when((collector) =>
        collector.startScope(defaultContext, (scope) => {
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
          .hasSingleSpanNamed('emmett.workflow.handle PlaceOrder')
          .logged('info', 'test.using_global_observability');
        metrics
          .haveHistogramNamed(EmmettMetrics.workflow.processingDuration.name)
          .hasValueAtLeast(0);
      });
  });

  it('works with noop observability', async () => {
    const o11y = workflowObservability(undefined);
    const collector = workflowCollector(o11y);
    await collector.startScope(defaultContext, () => Promise.resolve());
  });

  it('returns noop tracer, meter, propagation=links, attributeTarget=both when no options', () => {
    const resolved = workflowObservability(undefined);
    expect(resolved.tracer).toBeDefined();
    expect(resolved.meter).toBeDefined();
    expect(resolved.propagation).toBe('links');
    expect(resolved.attributeTarget).toBe('both');
  });

  it('uses provided propagation and attributeTarget', () => {
    const resolved = workflowObservability({
      observability: { propagation: 'propagate', attributeTarget: 'mainSpan' },
    });
    expect(resolved.propagation).toBe('propagate');
    expect(resolved.attributeTarget).toBe('mainSpan');
  });

  it('falls back to parent', () => {
    const resolved = workflowObservability(undefined, {
      propagation: 'propagate',
    });
    expect(resolved.propagation).toBe('propagate');
  });

  it('defaults includeMessagePayloads to false', () => {
    const resolved = workflowObservability(undefined);
    expect(resolved.includeMessagePayloads).toBe(false);
  });

  it('uses provided includeMessagePayloads', () => {
    const resolved = workflowObservability({
      observability: { includeMessagePayloads: true },
    });
    expect(resolved.includeMessagePayloads).toBe(true);
  });

  it('uses provided contextGenerator', () => {
    const contextGenerator = testObservabilityContextGenerator({
      traceIds: 'trace',
      spanIds: 'span',
    });
    const resolved = workflowObservability({
      observability: { contextGenerator },
    });

    expect(resolved.contextGenerator).toBe(contextGenerator);
  });
});
