import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  DurationInSeconds,
  MessagingAttributes,
  telemetryNamespaceViolations,
  telemetryNameViolations,
  type CounterDefinition,
  type DurationDefinition,
  type GaugeDefinition,
  type HistogramDefinition,
} from '@event-driven-io/almanac';
import {
  EmmettAttributes,
  EmmettMetrics,
  EmmettSpans,
  EmmettTelemetryNaming,
} from './attributes';

type MetricDefinition =
  | CounterDefinition
  | HistogramDefinition
  | GaugeDefinition
  | DurationDefinition;

const collectMetricDefinitions = (
  obj: Record<string, unknown>,
): MetricDefinition[] =>
  Object.values(obj).flatMap((value) =>
    typeof value === 'object' && value !== null && 'instrument' in value
      ? [value as MetricDefinition]
      : collectMetricDefinitions(value as Record<string, unknown>),
  );

const collectLeafValues = (obj: Record<string, unknown>): string[] => {
  const values: string[] = [];
  for (const value of Object.values(obj)) {
    if (typeof value === 'string') {
      values.push(value);
    } else if (typeof value === 'object' && value !== null) {
      values.push(...collectLeafValues(value as Record<string, unknown>));
    }
  }
  return values;
};

describe('EmmettAttributes', () => {
  it('all leaf values are prefixed with emmett.', () => {
    const values = collectLeafValues(EmmettAttributes);
    expect(values.length).toBeGreaterThan(0);
    for (const value of values) {
      expect(value).toMatch(/^emmett\./);
    }
  });
});

describe('EmmettAttributes for processor and consumer lifecycle logs', () => {
  it('names consumer, processor instance, lock, start and stream position attributes', () => {
    expect({
      consumerId: EmmettAttributes.consumer.id,
      instanceId: EmmettAttributes.processor.instanceId,
      lockKey: EmmettAttributes.processor.lock.key,
      startFrom: EmmettAttributes.processor.start.from,
      checkpoint: EmmettAttributes.processor.checkpoint.last,
      streamPosition: EmmettAttributes.stream.position,
    }).toEqual({
      consumerId: 'emmett.consumer.id',
      instanceId: 'emmett.processor.instance_id',
      lockKey: 'emmett.processor.lock.key',
      startFrom: 'emmett.processor.start.from',
      checkpoint: 'emmett.processor.checkpoint.last',
      streamPosition: 'emmett.stream.position',
    });
  });

  it('names stream operation attributes in the same namespace as stream spans and metrics', () => {
    expect(EmmettAttributes.stream).toEqual({
      name: 'emmett.stream.name',
      version: {
        before: 'emmett.stream.version.before',
        after: 'emmett.stream.version.after',
      },
      position: 'emmett.stream.position',
      operation: 'emmett.stream.operation',
      read: {
        event: {
          count: 'emmett.stream.read.event.count',
          types: 'emmett.stream.read.event.types',
        },
        status: 'emmett.stream.read.status',
      },
      append: {
        batchSize: 'emmett.stream.append.batch_size',
        status: 'emmett.stream.append.status',
      },
      aggregate: {
        status: 'emmett.stream.aggregate.status',
      },
    });
  });

  it('names the size and the first and last checkpoint of a processed batch', () => {
    expect(EmmettAttributes.processor.batch).toEqual({
      size: 'emmett.processor.batch.size',
      checkpoint: {
        first: 'emmett.processor.batch.checkpoint.first',
        last: 'emmett.processor.batch.checkpoint.last',
      },
    });
  });
  it('names the outcomes recorded on the start and lock spans', () => {
    expect({
      processorStart: EmmettAttributes.processor.start.result,
      consumerStart: EmmettAttributes.consumer.start.result,
      lockAcquire: EmmettAttributes.processor.lock.acquire.result,
      lockRelease: EmmettAttributes.processor.lock.release.result,
    }).toEqual({
      processorStart: 'emmett.processor.start.result',
      consumerStart: 'emmett.consumer.start.result',
      lockAcquire: 'emmett.processor.lock.acquire.result',
      lockRelease: 'emmett.processor.lock.release.result',
    });
  });

  it('names the task group of a failed task', () => {
    expect(EmmettAttributes.taskProcessor).toEqual({
      taskGroupId: 'emmett.task_processor.task_group.id',
    });
  });
});

describe('EmmettSpans', () => {
  it('defines every span by its operation, and marks the spans that require a target', () => {
    expect(EmmettSpans).toEqual({
      command: {
        handle: { operation: 'emmett.command.handle', requiresTarget: true },
      },
      workflow: {
        handle: { operation: 'emmett.workflow.handle', requiresTarget: true },
      },
      stream: {
        read: { operation: 'emmett.stream.read', requiresTarget: false },
        append: { operation: 'emmett.stream.append', requiresTarget: false },
        aggregate: {
          operation: 'emmett.stream.aggregate',
          requiresTarget: false,
        },
      },
      projection: {
        handle: { operation: 'emmett.projection.handle', requiresTarget: true },
      },
      processor: {
        handle: { operation: 'emmett.processor.handle', requiresTarget: true },
        message: {
          handle: {
            operation: 'emmett.processor.message.handle',
            requiresTarget: true,
          },
        },
        start: { operation: 'emmett.processor.start', requiresTarget: false },
        close: { operation: 'emmett.processor.close', requiresTarget: false },
        lock: {
          acquire: {
            operation: 'emmett.processor.lock.acquire',
            requiresTarget: false,
          },
          release: {
            operation: 'emmett.processor.lock.release',
            requiresTarget: false,
          },
        },
        checkpoint: {
          read: {
            operation: 'emmett.processor.checkpoint.read',
            requiresTarget: false,
          },
        },
        hooks: {
          onStart: {
            operation: 'emmett.processor.hooks.on_start',
            requiresTarget: false,
          },
        },
      },
      consumer: {
        poll: { operation: 'emmett.consumer.poll', requiresTarget: false },
        deliver: { operation: 'emmett.consumer.deliver', requiresTarget: true },
        start: { operation: 'emmett.consumer.start', requiresTarget: false },
        stop: { operation: 'emmett.consumer.stop', requiresTarget: false },
        read: { operation: 'emmett.consumer.read', requiresTarget: false },
        readRetry: {
          operation: 'emmett.consumer.read.retry',
          requiresTarget: false,
        },
        close: { operation: 'emmett.consumer.close', requiresTarget: false },
        source: {
          close: {
            operation: 'emmett.consumer.source.close',
            requiresTarget: false,
          },
        },
        hooks: {
          onClose: {
            operation: 'emmett.consumer.hooks.on_close',
            requiresTarget: false,
          },
        },
      },
      eventStore: {
        hooks: {
          onAfterCommit: {
            operation: 'emmett.event_store.hooks.on_after_commit',
            requiresTarget: false,
          },
        },
      },
    });
  });
});

describe('EmmettMetrics', () => {
  it('defines every metric with its instrument and unit', () => {
    const duration = (name: string) => ({
      instrument: 'duration',
      name,
      ...DurationInSeconds,
    });
    expect(EmmettMetrics).toEqual({
      command: {
        handlingDuration: duration('emmett.command.handling.duration'),
      },
      event: {
        appended: {
          instrument: 'counter',
          name: 'emmett.events.appended',
          unit: '{event}',
        },
        read: {
          instrument: 'counter',
          name: 'emmett.events.read',
          unit: '{event}',
        },
      },
      projection: {
        refusals: {
          instrument: 'counter',
          name: 'emmett.projection.refusals',
          unit: '{refusal}',
        },
      },
      stream: {
        readingDuration: duration('emmett.stream.reading.duration'),
        readingSize: {
          instrument: 'histogram',
          name: 'emmett.stream.reading.size',
          unit: '{event}',
        },
        appendingDuration: duration('emmett.stream.appending.duration'),
        appendingSize: {
          instrument: 'histogram',
          name: 'emmett.stream.appending.size',
          unit: '{event}',
        },
        aggregatingDuration: duration('emmett.stream.aggregating.duration'),
      },
      processor: {
        processingDuration: duration('emmett.processor.processing.duration'),
        lag: {
          instrument: 'gauge',
          name: 'emmett.processor.lag',
          unit: '{event}',
        },
      },
      workflow: {
        processingDuration: duration('emmett.workflow.processing.duration'),
      },
      consumer: {
        pollDuration: duration('emmett.consumer.poll.duration'),
        deliveryDuration: duration('emmett.consumer.delivery.duration'),
      },
    });
  });

  it('keeps each metric name as its literal type', () => {
    expectTypeOf(
      EmmettMetrics.event.appended.name,
    ).toEqualTypeOf<'emmett.events.appended'>();
    expectTypeOf(
      EmmettMetrics.command.handlingDuration.name,
    ).toEqualTypeOf<'emmett.command.handling.duration'>();
  });
});

describe('EmmettSpans types', () => {
  it('keeps each span operation as its literal type', () => {
    expectTypeOf(
      EmmettSpans.command.handle.operation,
    ).toEqualTypeOf<'emmett.command.handle'>();
    expectTypeOf(
      EmmettSpans.stream.append.operation,
    ).toEqualTypeOf<'emmett.stream.append'>();
  });
});

describe('EmmettTelemetryNaming', () => {
  it('accepts every span operation Emmett defines', () => {
    expect(
      collectLeafValues(EmmettSpans).flatMap((name) =>
        telemetryNameViolations('span', name, EmmettTelemetryNaming),
      ),
    ).toEqual([]);
  });

  it('accepts every attribute name Emmett defines', () => {
    expect(
      collectLeafValues(EmmettAttributes).flatMap((name) =>
        telemetryNameViolations('attribute', name, EmmettTelemetryNaming),
      ),
    ).toEqual([]);
  });

  it('accepts every metric name Emmett defines for its instrument', () => {
    expect(
      collectMetricDefinitions(EmmettMetrics).flatMap(({ instrument, name }) =>
        telemetryNameViolations(
          instrument === 'duration' ? 'histogram' : instrument,
          name,
          EmmettTelemetryNaming,
        ),
      ),
    ).toEqual([]);
  });

  it('keeps every attribute and metric name in the namespace of its object', () => {
    expect(
      telemetryNamespaceViolations([
        ...collectLeafValues(EmmettAttributes),
        ...collectLeafValues(MessagingAttributes),
        ...collectMetricDefinitions(EmmettMetrics).map(({ name }) => name),
      ]),
    ).toEqual([]);
  });
});

describe('MessagingAttributes', () => {
  it('all values are prefixed with messaging.', () => {
    const values = collectLeafValues(MessagingAttributes);
    expect(values.length).toBeGreaterThan(0);
    for (const value of values) {
      expect(value).toMatch(/^messaging\./);
    }
  });
});

describe('no duplicate values', () => {
  it('within EmmettAttributes', () => {
    const values = collectLeafValues(EmmettAttributes);
    expect(new Set(values).size).toBe(values.length);
  });

  it('within EmmettMetrics', () => {
    const values = collectMetricDefinitions(EmmettMetrics).map(
      ({ name }) => name,
    );
    expect(new Set(values).size).toBe(values.length);
  });

  it('within MessagingAttributes', () => {
    const values = collectLeafValues(MessagingAttributes);
    expect(new Set(values).size).toBe(values.length);
  });
});
