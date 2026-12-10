export const scopeAttributes = (prefix = 'almanac') =>
  ({
    main: `${prefix}.scope.main`,
    error: {
      code: `${prefix}.error.code`,
    },
    message: {
      correlationId: `${prefix}.message.correlation_id`,
      causationId: `${prefix}.message.causation_id`,
    },
  }) as const;

export const MessagingAttributes = {
  system: {
    name: 'messaging.system.name',
  },
  operation: {
    name: 'messaging.operation.name',
    type: 'messaging.operation.type',
  },
  destination: {
    name: 'messaging.destination.name',
    partition: {
      id: 'messaging.destination.partition.id',
    },
  },
  message: {
    id: 'messaging.message.id',
    conversationId: 'messaging.message.conversation_id',
  },
  batch: {
    messageCount: 'messaging.batch.message_count',
  },
  consumer: {
    group: {
      name: 'messaging.consumer.group.name',
    },
  },
  client: {
    id: 'messaging.client.id',
  },
} as const;

export type AttributeTarget = 'mainSpan' | 'currentSpan' | 'both';

export type MetricAttributeValue =
  | string
  | number
  | boolean
  | readonly string[]
  | readonly number[]
  | readonly boolean[];

export type MetricAttributes = Record<string, MetricAttributeValue | undefined>;

export type TelemetryAttributeMap = {
  readonly [key: string]: TelemetryAttributeValue | undefined;
};

export type TelemetryAttributeValue =
  | MetricAttributeValue
  | TelemetryAttributeMap
  | readonly TelemetryAttributeMap[];

export type TelemetryAttributes = Record<
  string,
  TelemetryAttributeValue | undefined
>;
