import { describe, expect, it } from 'vitest';
import {
  MessagingAttributes,
  telemetryNameViolations,
} from '@event-driven-io/almanac';
import {
  EmmettAttributes,
  EmmettMetrics,
  EmmettSpans,
  EmmettTelemetryNaming,
} from './attributes';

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
      startFrom: EmmettAttributes.processor.startFrom,
      checkpoint: EmmettAttributes.processor.checkpoint,
      streamPosition: EmmettAttributes.stream.position,
    }).toEqual({
      consumerId: 'emmett.consumer.id',
      instanceId: 'emmett.processor.instance_id',
      lockKey: 'emmett.processor.lock.key',
      startFrom: 'emmett.processor.start_from',
      checkpoint: 'emmett.processor.checkpoint',
      streamPosition: 'emmett.stream.position',
    });
  });

  it('names stream operation attributes in the same namespace as stream spans and metrics', () => {
    expect(EmmettAttributes.stream).toEqual({
      name: 'emmett.stream.name',
      versionBefore: 'emmett.stream.version.before',
      versionAfter: 'emmett.stream.version.after',
      position: 'emmett.stream.position',
      operation: 'emmett.stream.operation',
      read: {
        eventCount: 'emmett.stream.read.event_count',
        eventTypes: 'emmett.stream.read.event_types',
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

  it('names the first and last checkpoint of a processed batch', () => {
    expect(EmmettAttributes.processor.batch).toEqual({
      checkpoint: {
        first: 'emmett.processor.batch.checkpoint.first',
        last: 'emmett.processor.batch.checkpoint.last',
      },
    });
  });
});

describe('EmmettSpans', () => {
  it('names every span after its component and operation', () => {
    expect(EmmettSpans).toEqual({
      command: {
        handle: 'emmett.command.handle',
      },
      workflow: {
        handle: 'emmett.workflow.handle',
      },
      stream: {
        read: 'emmett.stream.read',
        append: 'emmett.stream.append',
        aggregate: 'emmett.stream.aggregate',
      },
      projection: {
        handle: 'emmett.projection.handle',
      },
      processor: {
        handle: 'emmett.processor.handle',
        message: {
          handle: 'emmett.processor.message.handle',
        },
        start: 'emmett.processor.start',
        close: 'emmett.processor.close',
        lock: {
          acquire: 'emmett.processor.lock.acquire',
          release: 'emmett.processor.lock.release',
        },
        checkpoint: {
          read: 'emmett.processor.checkpoint.read',
        },
        hooks: {
          onStart: 'emmett.processor.hooks.on_start',
        },
      },
      consumer: {
        poll: 'emmett.consumer.poll',
        deliver: 'emmett.consumer.deliver',
        start: 'emmett.consumer.start',
        stop: 'emmett.consumer.stop',
        read: 'emmett.consumer.read',
        readRetry: 'emmett.consumer.read.retry',
        close: 'emmett.consumer.close',
        source: {
          close: 'emmett.consumer.source.close',
        },
        hooks: {
          onClose: 'emmett.consumer.hooks.on_close',
        },
      },
      eventStore: {
        hooks: {
          onAfterCommit: 'emmett.eventstore.hooks.on_after_commit',
        },
      },
    });
  });
});

describe('EmmettMetrics', () => {
  it('names counters in the plural and keeps units out of names', () => {
    expect(EmmettMetrics).toEqual({
      command: {
        handlingDuration: 'emmett.command.handling.duration',
      },
      event: {
        appended: 'emmett.events.appended',
        read: 'emmett.events.read',
      },
      projection: {
        refusals: 'emmett.projection.refusals',
      },
      stream: {
        readingDuration: 'emmett.stream.reading.duration',
        readingSize: 'emmett.stream.reading.size',
        appendingDuration: 'emmett.stream.appending.duration',
        appendingSize: 'emmett.stream.appending.size',
        aggregatingDuration: 'emmett.stream.aggregating.duration',
      },
      processor: {
        processingDuration: 'emmett.processor.processing.duration',
        lag: 'emmett.processor.lag',
      },
      workflow: {
        processingDuration: 'emmett.workflow.processing.duration',
      },
      consumer: {
        pollDuration: 'emmett.consumer.poll.duration',
        deliveryDuration: 'emmett.consumer.delivery.duration',
      },
    });
  });
});

describe('EmmettTelemetryNaming', () => {
  it.each([
    ['span', EmmettSpans],
    ['attribute', EmmettAttributes],
    ['histogram', EmmettMetrics],
  ] as const)('accepts every %s name Emmett defines', (kind, names) => {
    expect(
      collectLeafValues(names).flatMap((name) =>
        telemetryNameViolations(kind, name, EmmettTelemetryNaming),
      ),
    ).toEqual([]);
  });

  it('accepts every counter name Emmett defines', () => {
    expect(
      [
        EmmettMetrics.event.appended,
        EmmettMetrics.event.read,
        EmmettMetrics.projection.refusals,
      ].flatMap((name) =>
        telemetryNameViolations('counter', name, EmmettTelemetryNaming),
      ),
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
    const values = collectLeafValues(EmmettMetrics);
    expect(new Set(values).size).toBe(values.length);
  });

  it('within MessagingAttributes', () => {
    const values = collectLeafValues(MessagingAttributes);
    expect(new Set(values).size).toBe(values.length);
  });
});
