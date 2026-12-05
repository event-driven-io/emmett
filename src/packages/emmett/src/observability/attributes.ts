import {
  OpenTelemetryNamespaces,
  type TelemetryNaming,
} from '@event-driven-io/almanac';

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
    lock: {
      key: 'emmett.processor.lock.key',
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
    delivery: {
      processorId: 'emmett.consumer.delivery.processor_id',
    },
  },
} as const;

export const EmmettMetrics = {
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
} as const;

export const EmmettSpans = {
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
} as const;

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
