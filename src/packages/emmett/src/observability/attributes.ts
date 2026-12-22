import {
  OpenTelemetryNamespaces,
  counterDefinition,
  durationDefinition,
  gaugeDefinition,
  histogramDefinition,
  spanDefinition,
  type TelemetryNaming,
} from '@event-driven-io/almanac';

export const EmmettAttributes = {
  scope: {
    main: 'emmett.scope.main',
  },
  command: {
    type: 'emmett.command.type',
    result: 'emmett.command.result',
    event: {
      count: 'emmett.command.event.count',
      types: 'emmett.command.event.types',
    },
  },
  stream: {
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
  },
  error: {
    code: 'emmett.error.code',
  },
  message: {
    id: 'emmett.message.id',
    type: 'emmett.message.type',
    correlationId: 'emmett.message.correlation_id',
    causationId: 'emmett.message.causation_id',
  },
  projection: {
    name: 'emmett.projection.name',
    version: 'emmett.projection.version',
    partition: 'emmett.projection.partition',
    handlingType: 'emmett.projection.handling_type',
    event: {
      count: 'emmett.projection.event.count',
      ids: 'emmett.projection.event.ids',
    },
    stream: {
      names: 'emmett.projection.stream.names',
      positions: 'emmett.projection.stream.positions',
    },
    lock: {
      failureReason: 'emmett.projection.lock.failure_reason',
      action: 'emmett.projection.lock.action',
    },
  },
  processor: {
    id: 'emmett.processor.id',
    instanceId: 'emmett.processor.instance_id',
    type: 'emmett.processor.type',
    result: 'emmett.processor.result',
    retry: {
      attempt: 'emmett.processor.retry.attempt',
      decision: 'emmett.processor.retry.decision',
    },
    batch: {
      message: {
        count: 'emmett.processor.batch.message.count',
        types: 'emmett.processor.batch.message.types',
      },
      checkpoint: {
        first: 'emmett.processor.batch.checkpoint.first',
        last: 'emmett.processor.batch.checkpoint.last',
      },
    },
    checkpoint: {
      last: 'emmett.processor.checkpoint.last',
      before: 'emmett.processor.checkpoint.before',
      after: 'emmett.processor.checkpoint.after',
    },
    start: {
      from: 'emmett.processor.start.from',
      result: 'emmett.processor.start.result',
    },
    lock: {
      key: 'emmett.processor.lock.key',
      acquire: {
        result: 'emmett.processor.lock.acquire.result',
      },
      release: {
        result: 'emmett.processor.lock.release.result',
      },
      renew: {
        result: 'emmett.processor.lock.renew.result',
      },
    },
  },
  workflow: {
    id: 'emmett.workflow.id',
    type: 'emmett.workflow.type',
    input: {
      type: 'emmett.workflow.input.type',
    },
    output: {
      types: 'emmett.workflow.output.types',
      count: 'emmett.workflow.output.count',
    },
  },
  consumer: {
    id: 'emmett.consumer.id',
    processor: {
      count: 'emmett.consumer.processor.count',
    },
    retry: {
      attempt: 'emmett.consumer.retry.attempt',
    },
    read: {
      from: 'emmett.consumer.read.from',
      end: 'emmett.consumer.read.end',
      message: {
        count: 'emmett.consumer.read.message.count',
      },
    },
    poll: {
      empty: 'emmett.consumer.poll.empty',
      message: {
        count: 'emmett.consumer.poll.message.count',
      },
      wait: {
        duration: 'emmett.consumer.poll.wait.duration',
      },
    },
    start: {
      result: 'emmett.consumer.start.result',
    },
  },
  taskProcessor: {
    taskGroupId: 'emmett.task_processor.task_group.id',
  },
} as const;

export const EmmettMetrics = {
  command: {
    handle: {
      duration: durationDefinition('emmett.command.handle.duration'),
    },
    decide: {
      duration: durationDefinition('emmett.command.decide.duration'),
    },
  },
  projection: {
    handle: {
      refusals: counterDefinition('emmett.projection.handle.refusals', {
        unit: '{refusal}',
      }),
    },
  },
  stream: {
    read: {
      duration: durationDefinition('emmett.stream.read.duration'),
      messages: counterDefinition('emmett.stream.read.messages', {
        unit: '{message}',
      }),
      messageCount: histogramDefinition('emmett.stream.read.message.count', {
        unit: '{message}',
      }),
    },
    append: {
      duration: durationDefinition('emmett.stream.append.duration'),
      messages: counterDefinition('emmett.stream.append.messages', {
        unit: '{message}',
      }),
      messageCount: histogramDefinition('emmett.stream.append.message.count', {
        unit: '{message}',
      }),
    },
    aggregate: {
      duration: durationDefinition('emmett.stream.aggregate.duration'),
    },
  },
  processor: {
    handle: {
      duration: durationDefinition('emmett.processor.handle.duration'),
    },
    lag: {
      count: gaugeDefinition('emmett.processor.lag.count', {
        unit: '{message}',
      }),
      duration: gaugeDefinition('emmett.processor.lag.duration', { unit: 's' }),
    },
  },
  workflow: {
    handle: {
      duration: durationDefinition('emmett.workflow.handle.duration'),
    },
  },
  consumer: {
    poll: {
      duration: durationDefinition('emmett.consumer.poll.duration'),
    },
    deliver: {
      duration: durationDefinition('emmett.consumer.deliver.duration'),
    },
  },
};

/**
 * Span definitions of Emmett operations, named as `design/telemetry-naming.md`
 * describes.
 */
export const EmmettSpans = {
  command: {
    handle: spanDefinition('emmett.command.handle', { requiresTarget: true }),
    decide: spanDefinition('emmett.command.decide', { requiresTarget: true }),
  },
  workflow: {
    handle: spanDefinition('emmett.workflow.handle', { requiresTarget: true }),
  },
  stream: {
    read: spanDefinition('emmett.stream.read'),
    append: spanDefinition('emmett.stream.append'),
    aggregate: spanDefinition('emmett.stream.aggregate'),
    message: {
      append: spanDefinition('emmett.stream.message.append', {
        requiresTarget: true,
        kind: 'producer',
      }),
    },
  },
  projection: {
    handle: spanDefinition('emmett.projection.handle', {
      requiresTarget: true,
    }),
  },
  processor: {
    handle: spanDefinition('emmett.processor.handle', {
      requiresTarget: true,
      kind: 'consumer',
    }),
    message: {
      handle: spanDefinition('emmett.processor.message.handle', {
        requiresTarget: true,
        kind: 'consumer',
      }),
    },
    start: spanDefinition('emmett.processor.start'),
    stop: spanDefinition('emmett.processor.stop'),
    close: spanDefinition('emmett.processor.close'),
    lock: {
      acquire: spanDefinition('emmett.processor.lock.acquire'),
      release: spanDefinition('emmett.processor.lock.release'),
      renew: spanDefinition('emmett.processor.lock.renew'),
    },
    checkpoint: {
      read: spanDefinition('emmett.processor.checkpoint.read'),
    },
    hooks: {
      onStart: spanDefinition('emmett.processor.hooks.on_start'),
      onLockRenewed: spanDefinition('emmett.processor.hooks.on_lock_renewed'),
      onLockTakenOver: spanDefinition(
        'emmett.processor.hooks.on_lock_taken_over',
      ),
    },
  },
  consumer: {
    poll: spanDefinition('emmett.consumer.poll', { kind: 'client' }),
    deliver: spanDefinition('emmett.consumer.deliver', {
      requiresTarget: true,
    }),
    start: spanDefinition('emmett.consumer.start'),
    stop: spanDefinition('emmett.consumer.stop'),
    read: spanDefinition('emmett.consumer.read'),
    readRetry: spanDefinition('emmett.consumer.read.retry'),
    close: spanDefinition('emmett.consumer.close'),
    source: {
      close: spanDefinition('emmett.consumer.source.close'),
    },
    hooks: {
      onStop: spanDefinition('emmett.consumer.hooks.on_stop'),
      onClose: spanDefinition('emmett.consumer.hooks.on_close'),
    },
  },
  eventStore: {
    close: spanDefinition('emmett.event_store.close'),
    hooks: {
      onAfterCommit: spanDefinition('emmett.event_store.hooks.on_after_commit'),
      onClose: spanDefinition('emmett.event_store.hooks.on_close'),
    },
  },
};

export const EmmettAttributeTemplates = {
  message: {
    data: 'emmett.message.data.',
  },
} as const;

export const EmmettTelemetryNaming: TelemetryNaming = {
  prefix: 'emmett',
  standardNamespaces: OpenTelemetryNamespaces,
  templatePrefixes: [EmmettAttributeTemplates.message.data],
};

export const MessagingSystemName = 'emmett' as const;
