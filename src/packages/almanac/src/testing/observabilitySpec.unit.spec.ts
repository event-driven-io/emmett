import { counterDefinition, gaugeDefinition } from '../meters/metricDefinition';
import { describe, expect, it } from 'vitest';
import { LogEvent } from '../loggers/logger';
import { ObservabilityScope } from '../scopes/scope';
import { spanDefinition } from '../scopes/spanDefinition';
import { ObservabilitySpec } from './observabilitySpec';

describe('ObservabilitySpec', () => {
  it('awaits promise-like given setup before when', async () => {
    const given = ObservabilitySpec.for();

    await given(async () => ({ value: await Promise.resolve(41) }))
      .when(({ value }) => {
        expect(value).toBe(41);
      })
      .then(({ sut }) => {
        expect(sut.value).toBe(41);
      });
  });

  it('collects an observable gauge while the code under test still runs', async () => {
    let handled = 2;
    let release!: () => void;
    const running = new Promise<void>((resolve) => (release = resolve));

    await ObservabilitySpec.for()(({ meter }) => meter)
      .when(async (meter) => {
        meter.observableGauge(
          gaugeDefinition('test.processor.lag', { unit: '{message}' }),
          async (result) => {
            await Promise.resolve();
            result.observe(6 - handled, { 'test.processor.id': 'carts' });
          },
        );
        const work = running.then(() => {
          handled = 6;
        });
        await meter.collect();
        release();
        await work;
        await meter.collect();
      })
      .then(({ metrics }) => {
        metrics
          .haveGaugeNamed('test.processor.lag')
          .recordedValues([4, 0])
          .hasAttribute('test.processor.id', 'carts')
          .hasUnit('{message}');
      });
  });

  it('rejects a span or metric that breaks the configured naming convention', async () => {
    // Given
    const given = ObservabilitySpec.for({ naming: { prefix: 'emmett' } });

    // When / Then
    await expect(
      given(({ tracer, meter }) => ({ tracer, meter }))
        .when(async ({ tracer, meter }) => {
          await tracer.startSpan('eventStore.appendToStream', (span) => {
            span.setAttributes({ 'emmett.stream.name': 'cart-1' });
            return Promise.resolve();
          });
          meter
            .counter(
              counterDefinition('emmett.event.appending.count', {
                unit: '{event}',
              }),
            )
            .add(1);
        })
        .then(() => {}),
    ).rejects.toThrow(
      [
        'Telemetry names break the naming convention:',
        'span "eventStore.appendToStream" must start with "emmett."',
        'span "eventStore.appendToStream" must be lowercase snake_case between dots',
        'counter "emmett.event.appending.count" must be plural instead of ending in "count" or "total"',
      ].join('\n'),
    );
  });

  it('accepts spans and metrics that follow the configured naming convention', async () => {
    // Given
    const given = ObservabilitySpec.for({ naming: { prefix: 'emmett' } });

    // When / Then
    await given(({ tracer, meter }) => ({ tracer, meter }))
      .when(async ({ tracer, meter }) => {
        await tracer.startSpan('emmett.stream.append', (span) => {
          span.setAttributes({ 'emmett.stream.name': 'cart-1' });
          return Promise.resolve();
        });
        meter
          .counter(
            counterDefinition('emmett.events.appended', { unit: '{event}' }),
          )
          .add(1);
      })
      .then(({ spans }) => {
        spans.hasSingleSpanNamed('emmett.stream.append');
      });
  });

  it('accepts span attributes under a declared template prefix, as their keys are written', async () => {
    // Given
    const given = ObservabilitySpec.for({
      naming: { prefix: 'emmett', templatePrefixes: ['emmett.message.data.'] },
    });

    // When / Then
    await given(({ tracer }) => tracer)
      .when(async (tracer) => {
        await tracer.startSpan('emmett.stream.append', (span) => {
          span.setAttributes({
            'emmett.message.data.productId': 'p-1',
            'emmett.message.data.product_id': 'p-1',
            'emmett.message.data.product_name': 'Shoes',
          });
          return Promise.resolve();
        });
      })
      .then(({ spans }) => {
        spans.hasSingleSpanNamed('emmett.stream.append');
      });
  });

  it('rejects a template prefix used as a span attribute name', async () => {
    // Given
    const given = ObservabilitySpec.for({
      naming: { prefix: 'emmett', templatePrefixes: ['emmett.message.data.'] },
    });

    // When / Then
    await expect(
      given(({ tracer }) => tracer)
        .when(async (tracer) => {
          await tracer.startSpan('emmett.stream.append', (span) => {
            span.setAttributes({ 'emmett.message.data': 'p-1' });
            return Promise.resolve();
          });
        })
        .then(() => {}),
    ).rejects.toThrow(
      [
        'Telemetry names break the naming convention:',
        'attribute "emmett.message.data" is a template prefix, not a name',
      ].join('\n'),
    );
  });

  it('rejects an attribute name that is also the namespace of another recorded name', async () => {
    // Given
    const given = ObservabilitySpec.for({ naming: { prefix: 'emmett' } });

    // When / Then
    await expect(
      given(({ tracer }) => ({ tracer }))
        .when(async ({ tracer }) => {
          await tracer.startSpan('emmett.processor.start', (span) => {
            span.setAttributes({ 'emmett.processor.checkpoint': '1' });
            return Promise.resolve();
          });
          await tracer.startSpan('emmett.processor.handle', (span) => {
            span.setAttributes({ 'emmett.processor.checkpoint.before': '1' });
            return Promise.resolve();
          });
        })
        .then(() => {}),
    ).rejects.toThrow(
      [
        'Telemetry names break the naming convention:',
        'name "emmett.processor.checkpoint" must not also be the namespace of "emmett.processor.checkpoint.before"',
      ].join('\n'),
    );
  });

  it('rejects a log event name that breaks the configured naming convention', async () => {
    // Given
    const given = ObservabilitySpec.for({ naming: { prefix: 'emmett' } });

    // When / Then
    await expect(
      given(({ tracer }) => ({ tracer }))
        .when(({ tracer }) =>
          tracer.startSpan('emmett.stream.append', (span) => {
            span.log(LogEvent.warn('stream.append.retry'));
            return Promise.resolve();
          }),
        )
        .then(() => {}),
    ).rejects.toThrow(
      [
        'Telemetry names break the naming convention:',
        'event "stream.append.retry" must start with "emmett."',
      ].join('\n'),
    );
  });

  it('accepts a log event name that follows the configured naming convention', async () => {
    // Given
    const given = ObservabilitySpec.for({ naming: { prefix: 'emmett' } });

    // When / Then
    await given(({ tracer }) => ({ tracer }))
      .when(({ tracer }) =>
        tracer.startSpan('emmett.stream.append', (span) => {
          span.log(LogEvent.warn('emmett.stream.append.retry'));
          return Promise.resolve();
        }),
      )
      .then(({ spans }) => {
        spans.logged('warn', 'emmett.stream.append.retry');
      });
  });

  it('rejects a messaging attribute on a span whose definition has no kind', async () => {
    // Given
    const given = ObservabilitySpec.for({ naming: { prefix: 'emmett' } });

    // When / Then
    await expect(
      given(({ tracer }) =>
        ObservabilityScope({ tracer, attributePrefix: 'emmett' }),
      )
        .when(({ startScope }) =>
          startScope(spanDefinition('emmett.processor.handle'), (scope) => {
            scope.setAttributes({ 'messaging.operation.type': 'process' });
            return Promise.resolve();
          }),
        )
        .then(() => {}),
    ).rejects.toThrow(
      [
        'Telemetry names break the naming convention:',
        'span "emmett.processor.handle" must declare a messaging kind to carry "messaging.operation.type"',
      ].join('\n'),
    );
  });

  it('accepts a messaging attribute on a span whose definition has the kind consumer', async () => {
    // Given
    const given = ObservabilitySpec.for({ naming: { prefix: 'emmett' } });

    // When / Then
    await given(({ tracer }) =>
      ObservabilityScope({ tracer, attributePrefix: 'emmett' }),
    )
      .when(({ startScope }) =>
        startScope(
          spanDefinition('emmett.processor.handle', { kind: 'consumer' }),
          (scope) => {
            scope.setAttributes({ 'messaging.operation.type': 'process' });
            return Promise.resolve();
          },
        ),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.processor.handle')
          .hasAttribute('messaging.operation.type', 'process');
      });
  });

  it('rejects a log attribute name that breaks the configured naming convention', async () => {
    const given = ObservabilitySpec.for({ naming: { prefix: 'emmett' } });

    await expect(
      given(({ tracer }) => ({ tracer }))
        .when(({ tracer }) =>
          tracer.startSpan('emmett.stream.append', (span) => {
            span.log(
              LogEvent.warn('emmett.stream.append.retry', {
                attributes: { 'messaging.system': 'emmett' },
              }),
            );
            return Promise.resolve();
          }),
        )
        .then(() => {}),
    ).rejects.toThrow(
      [
        'Telemetry names break the naming convention:',
        'attribute "messaging.system" is not defined in the "messaging" namespace',
      ].join('\n'),
    );
  });

  it('passes its clock option to the collecting tracer as well as the meter', async () => {
    let now = 500;
    const given = ObservabilitySpec.for({ clock: { now: () => now } });

    await given(({ tracer }) => ObservabilityScope({ tracer }))
      .when(async ({ startScope }, { tracer }) => {
        await startScope(
          spanDefinition('emmett.consumer.poll'),
          () => {
            now = 650;
            return Promise.resolve({ items: ['a'] });
          },
          { recordIf: (result) => result.items.length > 0 },
        );
        return tracer.spans;
      })
      .then(({ result }) => {
        expect(result[0]?.startOptions.startTime).toBe(500);
      });
  });
});
