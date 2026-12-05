import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  MessagingAttributes,
  telemetryNameViolations,
} from '@event-driven-io/almanac';
import {
  EmmettAttributes,
  EmmettLogEvents,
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

describe('EmmettLogEvents', () => {
  it('names every log event Emmett writes', () => {
    expect(EmmettLogEvents).toEqual({
      command: {
        handle: { exception: 'emmett.command.handle.exception' },
      },
      consumer: {
        start: {
          retry: 'emmett.consumer.start.retry',
          alreadyRunning: 'emmett.consumer.start.already_running',
        },
        read: {
          ended: 'emmett.consumer.read.ended',
          retry: 'emmett.consumer.read.retry',
        },
        exception: 'emmett.consumer.exception',
        source: { close: 'emmett.consumer.source.close' },
        hooks: { onClose: 'emmett.consumer.hooks.on_close' },
      },
      processor: {
        exception: 'emmett.processor.exception',
        retry: 'emmett.processor.retry',
        retrySkipped: 'emmett.processor.retry.skipped',
        batch: {
          exception: 'emmett.processor.batch.exception',
          retry: 'emmett.processor.batch.retry',
        },
        message: {
          exception: 'emmett.processor.message.exception',
          retry: 'emmett.processor.message.retry',
        },
        lock: {
          acquired: 'emmett.processor.lock.acquired',
          notAcquired: 'emmett.processor.lock.not_acquired',
          reused: 'emmett.processor.lock.reused',
          released: 'emmett.processor.lock.released',
          releaseSkipped: 'emmett.processor.lock.release.skipped',
        },
      },
      projection: {
        skipped: 'emmett.projection.skipped',
      },
      eventStore: {
        hooks: {
          onAfterCommit: {
            exception: 'emmett.event_store.hooks.on_after_commit.exception',
          },
        },
      },
      server: {
        listening: 'emmett.server.listening',
      },
      migration: {
        invalidOptions: 'emmett.migration.invalid_options',
        completed: 'emmett.migration.completed',
      },
    });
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

  it.each([
    ['attribute', EmmettAttributes],
    ['histogram', EmmettMetrics],
    ['event', EmmettLogEvents],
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
