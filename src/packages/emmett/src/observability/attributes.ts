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
  },
  eventStore: {
    operation: 'emmett.eventstore.operation',
    read: {
      eventCount: 'emmett.eventstore.read.event_count',
      eventTypes: 'emmett.eventstore.read.event_types',
      status: 'emmett.eventstore.read.status',
    },
    append: {
      batchSize: 'emmett.eventstore.append.batch_size',
      status: 'emmett.eventstore.append.status',
    },
    aggregate: {
      status: 'emmett.eventstore.aggregate.status',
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
    lagEvents: 'emmett.processor.lag_events',
    startFrom: 'emmett.processor.start_from',
    checkpoint: 'emmett.processor.checkpoint',
    lock: {
      key: 'emmett.processor.lock.key',
    },
  },
  workflow: {
    id: 'emmett.workflow.id',
    type: 'emmett.workflow.type',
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
    appendingCount: 'emmett.event.appending.count',
    readingCount: 'emmett.event.reading.count',
  },
  projection: {
    lockNotAcquiredCount: 'emmett.projection.lock_not_acquired.count',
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
    lagEvents: 'emmett.processor.lag_events',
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
  processor: {
    start: 'emmett.processor.start',
    acquireLock: 'emmett.processor.acquire_lock',
    onStart: 'emmett.processor.hooks.on_start',
    readCheckpoint: 'emmett.processor.read_checkpoint',
    close: 'emmett.processor.close',
    releaseLock: 'emmett.processor.release_lock',
  },
  consumer: {
    start: 'emmett.consumer.start',
    stop: 'emmett.consumer.stop',
    readRetry: 'emmett.consumer.read_retry',
    read: 'emmett.consumer.read',
    close: 'emmett.consumer.close',
    closeSource: 'emmett.consumer.close_source',
    onClose: 'emmett.consumer.hooks.on_close',
  },
  eventStore: {
    onAfterCommit: 'emmett.eventstore.hooks.on_after_commit',
  },
} as const;

export const ScopeTypes = {
  command: 'command',
  processor: 'processor',
  reactor: 'reactor',
  projector: 'projector',
  workflow: 'workflow',
  consumer: 'consumer',
} as const;

export const MessagingSystemName = 'emmett' as const;
