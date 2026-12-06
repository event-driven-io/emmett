import {
  OpenTelemetryNamespaces,
  counterDefinition,
  durationDefinition,
  gaugeDefinition,
  histogramDefinition,
  spanDefinition,
  type TelemetryNaming,
} from '@event-driven-io/almanac';

export type OperationStatus = 'success' | 'failure';

export const EmmettAttributes = {
  scope: {
    type: 'emmett.scope.type',
    main: 'emmett.scope.main',
  },
  command: {
    type: 'emmett.command.type',
    status: 'emmett.command.status',
    eventCount: 'emmett.command.event_count',
    eventTypes: 'emmett.command.event_types',
  },
  stream: {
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
  },
  event: {
    type: 'emmett.event.type',
  },
  projection: {
    name: 'emmett.projection.name',
    version: 'emmett.projection.version',
    partition: 'emmett.projection.partition',
    handlingType: 'emmett.projection.handling_type',
    eventCount: 'emmett.projection.event_count',
    messageIds: 'emmett.projection.message_ids',
    streamNames: 'emmett.projection.stream_names',
    streamPositions: 'emmett.projection.stream_positions',
    lock: {
      failureReason: 'emmett.projection.lock.failure_reason',
      action: 'emmett.projection.lock.action',
    },
  },
  processor: {
    id: 'emmett.processor.id',
    instanceId: 'emmett.processor.instance_id',
    type: 'emmett.processor.type',
    status: 'emmett.processor.status',
    batchSize: 'emmett.processor.batch_size',
    eventTypes: 'emmett.processor.event_types',
    checkpointBefore: 'emmett.processor.checkpoint.before',
    checkpointAfter: 'emmett.processor.checkpoint.after',
    retryAttempt: 'emmett.processor.retry.attempt',
    retryDecision: 'emmett.processor.retry.decision',
    batch: {
      checkpoint: {
        first: 'emmett.processor.batch.checkpoint.first',
        last: 'emmett.processor.batch.checkpoint.last',
      },
    },
    lag: 'emmett.processor.lag',
    startFrom: 'emmett.processor.start_from',
    checkpoint: 'emmett.processor.checkpoint',
    start: {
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
    },
  },
  workflow: {
    id: 'emmett.workflow.id',
    type: 'emmett.workflow.type',
    status: 'emmett.workflow.status',
    inputType: 'emmett.workflow.input.type',
    outputs: 'emmett.workflow.outputs',
    outputsCount: 'emmett.workflow.outputs.count',
    streamPosition: 'emmett.workflow.stream_position',
    stateRebuildEventCount: 'emmett.workflow.state_rebuild.event_count',
  },
  consumer: {
    id: 'emmett.consumer.id',
    batchSize: 'emmett.consumer.batch_size',
    processorCount: 'emmett.consumer.processor_count',
    retryAttempt: 'emmett.consumer.retry.attempt',
    readFrom: 'emmett.consumer.read.from',
    readEnd: 'emmett.consumer.read.end',
    readMessages: 'emmett.consumer.read.messages',
    readDuration: 'emmett.consumer.read.duration',
    poll: {
      empty: 'emmett.consumer.poll.empty',
      waitDuration: 'emmett.consumer.poll.wait.duration',
    },
    delivery: {
      processorId: 'emmett.consumer.delivery.processor_id',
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
    handlingDuration: durationDefinition('emmett.command.handling.duration'),
  },
  event: {
    appended: counterDefinition('emmett.events.appended', { unit: '{event}' }),
    read: counterDefinition('emmett.events.read', { unit: '{event}' }),
  },
  projection: {
    refusals: counterDefinition('emmett.projection.refusals', {
      unit: '{refusal}',
    }),
  },
  stream: {
    readingDuration: durationDefinition('emmett.stream.reading.duration'),
    readingSize: histogramDefinition('emmett.stream.reading.size', {
      unit: '{event}',
    }),
    appendingDuration: durationDefinition('emmett.stream.appending.duration'),
    appendingSize: histogramDefinition('emmett.stream.appending.size', {
      unit: '{event}',
    }),
    aggregatingDuration: durationDefinition(
      'emmett.stream.aggregating.duration',
    ),
  },
  processor: {
    processingDuration: durationDefinition(
      'emmett.processor.processing.duration',
    ),
    lag: gaugeDefinition('emmett.processor.lag', { unit: '{event}' }),
  },
  workflow: {
    processingDuration: durationDefinition(
      'emmett.workflow.processing.duration',
    ),
  },
  consumer: {
    pollDuration: durationDefinition('emmett.consumer.poll.duration'),
    deliveryDuration: durationDefinition('emmett.consumer.delivery.duration'),
  },
};

export const EmmettSpans = {
  command: {
    handle: spanDefinition('emmett.command.handle', { requiresTarget: true }),
  },
  workflow: {
    handle: spanDefinition('emmett.workflow.handle', { requiresTarget: true }),
  },
  stream: {
    read: spanDefinition('emmett.stream.read'),
    append: spanDefinition('emmett.stream.append'),
    aggregate: spanDefinition('emmett.stream.aggregate'),
  },
  projection: {
    handle: spanDefinition('emmett.projection.handle', {
      requiresTarget: true,
    }),
  },
  processor: {
    handle: spanDefinition('emmett.processor.handle', { requiresTarget: true }),
    message: {
      handle: spanDefinition('emmett.processor.message.handle', {
        requiresTarget: true,
      }),
    },
    start: spanDefinition('emmett.processor.start'),
    close: spanDefinition('emmett.processor.close'),
    lock: {
      acquire: spanDefinition('emmett.processor.lock.acquire'),
      release: spanDefinition('emmett.processor.lock.release'),
    },
    checkpoint: {
      read: spanDefinition('emmett.processor.checkpoint.read'),
    },
    hooks: {
      onStart: spanDefinition('emmett.processor.hooks.on_start'),
    },
  },
  consumer: {
    poll: spanDefinition('emmett.consumer.poll'),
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
      onClose: spanDefinition('emmett.consumer.hooks.on_close'),
    },
  },
  eventStore: {
    hooks: {
      onAfterCommit: spanDefinition('emmett.event_store.hooks.on_after_commit'),
    },
  },
};

export const EmmettTelemetryNaming: TelemetryNaming = {
  prefix: 'emmett',
  standardNamespaces: OpenTelemetryNamespaces,
};

export const ScopeTypes = {
  command: 'command',
  processor: 'processor',
  reactor: 'reactor',
  projector: 'projector',
  workflow: 'workflow',
  consumer: 'consumer',
} as const;

export const MessagingSystemName = 'emmett' as const;
