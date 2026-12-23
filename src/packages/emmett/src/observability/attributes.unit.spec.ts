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
  EmmettAttributeTemplates,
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

const collectSpanOperations = (obj: Record<string, unknown>): string[] =>
  typeof obj.operation === 'string'
    ? [obj.operation]
    : Object.values(obj).flatMap((value) =>
        typeof value === 'object' && value !== null
          ? collectSpanOperations(value as Record<string, unknown>)
          : [],
      );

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
        message: {
          count: 'emmett.stream.read.message.count',
          types: 'emmett.stream.read.message.types',
        },
      },
      append: {
        message: {
          count: 'emmett.stream.append.message.count',
        },
      },
    });
  });

  it('names the message count, message types and the first and last checkpoint of a processed batch', () => {
    expect(EmmettAttributes.processor.batch).toEqual({
      message: {
        count: 'emmett.processor.batch.message.count',
        types: 'emmett.processor.batch.message.types',
      },
      checkpoint: {
        first: 'emmett.processor.batch.checkpoint.first',
        last: 'emmett.processor.batch.checkpoint.last',
      },
    });
  });

  it('defines none of the renamed or removed names', () => {
    const values = collectLeafValues(EmmettAttributes);
    for (const removed of [
      'emmett.stream.append.batch_size',
      'emmett.stream.read.event.count',
      'emmett.stream.read.event.types',
      'emmett.event.type',
      'emmett.processor.batch.size',
      'emmett.processor.event_types',
      'emmett.projection.event_count',
      'emmett.projection.message_ids',
      'emmett.consumer.batch_size',
      'emmett.consumer.processor_count',
      'emmett.consumer.read.messages',
      'emmett.consumer.delivery.processor_id',
      'emmett.consumer.read.duration',
      'emmett.scope.type',
      'emmett.command.status',
      'emmett.stream.read.status',
      'emmett.stream.append.status',
      'emmett.stream.aggregate.status',
      'emmett.processor.status',
      'emmett.workflow.status',
    ])
      expect(values).not.toContain(removed);
  });

  it('defines no workflow position or lag attributes, which the workflow stream names and the lag gauge record', () => {
    const values = collectLeafValues(EmmettAttributes);
    expect(values).not.toContain('emmett.workflow.stream_position');
    expect(values).not.toContain('emmett.workflow.state_rebuild.event_count');
    expect(values).not.toContain('emmett.processor.lag');
    expect(values).not.toContain('emmett.processor.lag.count');
  });

  it('names the type, result and decided events of a command', () => {
    expect(EmmettAttributes.command).toEqual({
      type: 'emmett.command.type',
      result: 'emmett.command.result',
      event: {
        count: 'emmett.command.event.count',
        types: 'emmett.command.event.types',
      },
    });
  });

  it('names the outcomes recorded on the start and lock spans', () => {
    expect({
      processorStart: EmmettAttributes.processor.start.result,
      consumerStart: EmmettAttributes.consumer.start.result,
      lockAcquire: EmmettAttributes.processor.lock.acquire.result,
      lockRelease: EmmettAttributes.processor.lock.release.result,
      lockRenew: EmmettAttributes.processor.lock.renew.result,
    }).toEqual({
      processorStart: 'emmett.processor.start.result',
      consumerStart: 'emmett.consumer.start.result',
      lockAcquire: 'emmett.processor.lock.acquire.result',
      lockRelease: 'emmett.processor.lock.release.result',
      lockRenew: 'emmett.processor.lock.renew.result',
    });
  });

  it('names the task group of a failed task', () => {
    expect(EmmettAttributes.taskProcessor).toEqual({
      taskGroupId: 'emmett.task_processor.task_group.id',
    });
  });

  it('names queue operation attributes in the same namespace as queue spans and metrics', () => {
    expect(EmmettAttributes.queue).toEqual({
      name: 'emmett.queue.name',
      type: 'emmett.queue.type',
      ordering: 'emmett.queue.ordering',
      claim: {
        mode: 'emmett.queue.claim.mode',
        message: {
          count: 'emmett.queue.claim.message.count',
        },
      },
      enqueue: {
        message: {
          count: 'emmett.queue.enqueue.message.count',
        },
      },
      ack: {
        message: {
          count: 'emmett.queue.ack.message.count',
        },
      },
      nack: {
        message: {
          count: 'emmett.queue.nack.message.count',
        },
      },
      move: {
        message: {
          count: 'emmett.queue.move.message.count',
        },
      },
      lease: {
        renew: {
          message: {
            count: 'emmett.queue.lease.renew.message.count',
          },
          result: 'emmett.queue.lease.renew.result',
        },
      },
    });
  });
});

describe('EmmettSpans', () => {
  it('defines every span by its operation, and marks the spans that require a target', () => {
    expect(EmmettSpans).toEqual({
      command: {
        handle: { operation: 'emmett.command.handle', requiresTarget: true },
        decide: { operation: 'emmett.command.decide', requiresTarget: true },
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
        message: {
          append: {
            operation: 'emmett.stream.message.append',
            requiresTarget: true,
            kind: 'producer',
          },
        },
      },
      projection: {
        handle: { operation: 'emmett.projection.handle', requiresTarget: true },
      },
      processor: {
        handle: {
          operation: 'emmett.processor.handle',
          requiresTarget: true,
          kind: 'consumer',
        },
        message: {
          handle: {
            operation: 'emmett.processor.message.handle',
            requiresTarget: true,
            kind: 'consumer',
          },
        },
        start: { operation: 'emmett.processor.start', requiresTarget: false },
        stop: { operation: 'emmett.processor.stop', requiresTarget: false },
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
          renew: {
            operation: 'emmett.processor.lock.renew',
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
          onLockRenewed: {
            operation: 'emmett.processor.hooks.on_lock_renewed',
            requiresTarget: false,
          },
          onLockTakenOver: {
            operation: 'emmett.processor.hooks.on_lock_taken_over',
            requiresTarget: false,
          },
        },
      },
      consumer: {
        poll: {
          operation: 'emmett.consumer.poll',
          requiresTarget: false,
          kind: 'client',
        },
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
          onStop: {
            operation: 'emmett.consumer.hooks.on_stop',
            requiresTarget: false,
          },
          onClose: {
            operation: 'emmett.consumer.hooks.on_close',
            requiresTarget: false,
          },
        },
      },
      eventStore: {
        close: { operation: 'emmett.event_store.close', requiresTarget: false },
        hooks: {
          onAfterCommit: {
            operation: 'emmett.event_store.hooks.on_after_commit',
            requiresTarget: false,
          },
          onClose: {
            operation: 'emmett.event_store.hooks.on_close',
            requiresTarget: false,
          },
        },
      },
      queue: {
        enqueue: { operation: 'emmett.queue.enqueue', requiresTarget: false },
        message: {
          enqueue: {
            operation: 'emmett.queue.message.enqueue',
            requiresTarget: true,
            kind: 'producer',
          },
        },
        claim: {
          operation: 'emmett.queue.claim',
          requiresTarget: false,
          kind: 'client',
        },
        ack: {
          operation: 'emmett.queue.ack',
          requiresTarget: false,
          kind: 'client',
        },
        nack: {
          operation: 'emmett.queue.nack',
          requiresTarget: false,
          kind: 'client',
        },
        lease: {
          renew: {
            operation: 'emmett.queue.lease.renew',
            requiresTarget: false,
          },
        },
        peek: { operation: 'emmett.queue.peek', requiresTarget: false },
        delete: { operation: 'emmett.queue.delete', requiresTarget: false },
        move: { operation: 'emmett.queue.move', requiresTarget: false },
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
    const messages = (name: string) => ({
      instrument: 'counter',
      name,
      unit: '{message}',
    });
    const messageCount = (name: string) => ({
      instrument: 'histogram',
      name,
      unit: '{message}',
    });
    expect(EmmettMetrics).toEqual({
      command: {
        handle: { duration: duration('emmett.command.handle.duration') },
        decide: { duration: duration('emmett.command.decide.duration') },
      },
      projection: {
        handle: {
          refusals: {
            instrument: 'counter',
            name: 'emmett.projection.handle.refusals',
            unit: '{refusal}',
          },
        },
      },
      stream: {
        read: {
          duration: duration('emmett.stream.read.duration'),
          messages: messages('emmett.stream.read.messages'),
          messageCount: messageCount('emmett.stream.read.message.count'),
        },
        append: {
          duration: duration('emmett.stream.append.duration'),
          messages: messages('emmett.stream.append.messages'),
          messageCount: messageCount('emmett.stream.append.message.count'),
        },
        aggregate: {
          duration: duration('emmett.stream.aggregate.duration'),
        },
      },
      processor: {
        handle: { duration: duration('emmett.processor.handle.duration') },
        lag: {
          count: {
            instrument: 'gauge',
            name: 'emmett.processor.lag.count',
            unit: '{message}',
          },
          duration: {
            instrument: 'gauge',
            name: 'emmett.processor.lag.duration',
            unit: 's',
          },
        },
      },
      workflow: {
        handle: { duration: duration('emmett.workflow.handle.duration') },
      },
      consumer: {
        poll: { duration: duration('emmett.consumer.poll.duration') },
        deliver: { duration: duration('emmett.consumer.deliver.duration') },
      },
      queue: {
        enqueue: {
          duration: duration('emmett.queue.enqueue.duration'),
          messages: messages('emmett.queue.enqueue.messages'),
          messageCount: messageCount('emmett.queue.enqueue.message.count'),
        },
        claim: {
          duration: duration('emmett.queue.claim.duration'),
          messages: messages('emmett.queue.claim.messages'),
          messageCount: messageCount('emmett.queue.claim.message.count'),
        },
        ack: {
          duration: duration('emmett.queue.ack.duration'),
          messages: messages('emmett.queue.ack.messages'),
        },
        nack: {
          duration: duration('emmett.queue.nack.duration'),
          messages: messages('emmett.queue.nack.messages'),
        },
        lease: {
          renew: {
            duration: duration('emmett.queue.lease.renew.duration'),
          },
        },
        move: {
          duration: duration('emmett.queue.move.duration'),
          messages: messages('emmett.queue.move.messages'),
        },
        pending: {
          count: {
            instrument: 'gauge',
            name: 'emmett.queue.pending.count',
            unit: '{message}',
          },
        },
        inFlight: {
          count: {
            instrument: 'gauge',
            name: 'emmett.queue.in_flight.count',
            unit: '{message}',
          },
        },
        lag: {
          duration: {
            instrument: 'gauge',
            name: 'emmett.queue.lag.duration',
            unit: 's',
          },
        },
      },
    });
  });

  it('keeps each metric name as its literal type', () => {
    expectTypeOf(
      EmmettMetrics.stream.append.messages.name,
    ).toEqualTypeOf<'emmett.stream.append.messages'>();
    expectTypeOf(
      EmmettMetrics.command.handle.duration.name,
    ).toEqualTypeOf<'emmett.command.handle.duration'>();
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
      collectSpanOperations(EmmettSpans).flatMap((name) =>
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

  it('accepts a message data attribute under its template prefix and rejects the bare prefix', () => {
    expect(
      telemetryNameViolations(
        'attribute',
        `${EmmettAttributeTemplates.message.data}productId`,
        EmmettTelemetryNaming,
      ),
    ).toEqual([]);
    expect(
      telemetryNameViolations(
        'attribute',
        'emmett.message.data',
        EmmettTelemetryNaming,
      ),
    ).not.toEqual([]);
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
