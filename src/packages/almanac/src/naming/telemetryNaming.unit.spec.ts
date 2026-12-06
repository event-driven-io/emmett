import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  telemetryNamespaceViolations,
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

describe('telemetryNamespaceViolations', () => {
  it('accepts names that share a namespace without being one', () => {
    expect(
      telemetryNamespaceViolations([
        'emmett.processor.checkpoint.before',
        'emmett.processor.checkpoint.after',
        'emmett.processor.id',
        'emmett.processor.lag',
        'emmett.processor.lag',
      ]),
    ).toEqual([]);
  });

  it('rejects a name that is also the namespace of another name', () => {
    expect(
      telemetryNamespaceViolations([
        'emmett.workflow.outputs',
        'emmett.workflow.outputs.count',
        'emmett.processor.lag',
        'emmett.processor.lag.max',
      ]),
    ).toEqual([
      'name "emmett.workflow.outputs" must not also be the namespace of "emmett.workflow.outputs.count"',
      'name "emmett.processor.lag" must not also be the namespace of "emmett.processor.lag.max"',
    ]);
  });

  it('rejects properties of one object that sit outside its namespace', () => {
    expect(
      telemetryNamespaceViolations([
        'emmett.command.event_count',
        'emmett.command.event_types',
        'emmett.processor.batch_size',
        'emmett.processor.batch.checkpoint.first',
        'emmett.processor.instance_id',
      ]),
    ).toEqual([
      'name "emmett.command.event_count" must be "emmett.command.event.count", in the namespace of its object',
      'name "emmett.command.event_types" must be "emmett.command.event.types", in the namespace of its object',
      'name "emmett.processor.batch_size" must be "emmett.processor.batch.size", in the namespace of its object',
    ]);
  });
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
