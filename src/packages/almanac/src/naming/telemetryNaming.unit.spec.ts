import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  telemetryNameViolations,
  type TelemetryName,
  type TelemetryNaming,
} from './telemetryNaming';

const naming: TelemetryNaming = {
  prefix: 'emmett',
  standardNamespaces: ['messaging'],
};

describe('telemetryNameViolations', () => {
  it.each([
    ['span', 'emmett.command.handle'],
    ['span', 'emmett.projection.handle cart_summary'],
    ['span', 'emmett.processor.lock.acquire'],
    ['attribute', 'emmett.projection.lock.failure_reason'],
    ['attribute', 'messaging.batch.message_count'],
    ['counter', 'emmett.events.appended'],
    ['histogram', 'emmett.stream.appending.duration'],
    ['gauge', 'emmett.processor.lag'],
    ['event', 'emmett.consumer.read.retry'],
  ] as const)('accepts the %s name %s', (kind, name) => {
    expect(telemetryNameViolations(kind, name, naming)).toEqual([]);
  });

  it.each([
    ['span', 'command.handle', 'must start with "emmett."'],
    ['span', 'messaging.process', 'must start with "emmett."'],
    [
      'span',
      'emmett.eventStore.appendToStream',
      'must be lowercase snake_case between dots',
    ],
    [
      'span',
      'emmett.processor.message.handle Shopping Cart Opened',
      'must have at most one space, before its target',
    ],
    [
      'attribute',
      'otel.custom',
      'must start with "emmett." or a standard namespace: messaging',
    ],
    [
      'attribute',
      'emmett.processor.Id',
      'must be lowercase snake_case between dots',
    ],
    ['gauge', 'emmett.processor.lag events', 'must not contain spaces'],
    ['event', 'Closing consumer source', 'must start with "emmett."'],
    [
      'event',
      'emmett.consumer.Closed',
      'must be lowercase snake_case between dots',
    ],
    [
      'counter',
      'emmett.event.appending.count',
      'must be plural instead of ending in "count" or "total"',
    ],
    [
      'counter',
      'emmett.events_total',
      'must be plural instead of ending in "count" or "total"',
    ],
  ] as const)('rejects the %s name %s', (kind, name, violation) => {
    expect(telemetryNameViolations(kind, name, naming)).toContain(
      `${kind} "${name}" ${violation}`,
    );
  });

  it.each([
    ['span', 'request'],
    ['span', 'request GET'],
    ['counter', 'orders.count'],
    ['attribute', 'tenant'],
  ] as const)(
    'accepts the %s name %s that application code defines outside the convention',
    (kind, name) => {
      expect(
        telemetryNameViolations(kind, name, {
          ...naming,
          externalNames: ['request', 'orders.count', 'tenant'],
        }),
      ).toEqual([]);
    },
  );
});

describe('TelemetryName', () => {
  it('accepts lowercase names with at least one dot', () => {
    expectTypeOf<'emmett.server.listening'>().toExtend<TelemetryName>();
    expectTypeOf<'emmett.processor.lock.not_acquired'>().toExtend<TelemetryName>();
  });

  it('rejects names without a dot or with capitals', () => {
    expectTypeOf<'Server listening'>().not.toExtend<TelemetryName>();
    expectTypeOf<'requests'>().not.toExtend<TelemetryName>();
    expectTypeOf<'emmett.consumer.Closed'>().not.toExtend<TelemetryName>();
  });
});
