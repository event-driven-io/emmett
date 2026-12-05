import { describe, expect, it } from 'vitest';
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
            .counter('emmett.event.appending.count', { unit: '{event}' })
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
        meter.counter('emmett.events.appended', { unit: '{event}' }).add(1);
      })
      .then(({ spans }) => {
        spans.hasSingleSpanNamed('emmett.stream.append');
      });
  });
});
