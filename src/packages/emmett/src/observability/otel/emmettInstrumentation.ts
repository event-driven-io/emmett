import {
  AlmanacInstrumentation,
  type AlmanacInstrumentationConfig,
  type AlmanacObservabilityConfig,
} from '@event-driven-io/almanac/otel';
import type {
  EmmettObservabilityConfig,
  IncludeMessagePayloads,
  MessageAttributesFunction,
  PollTracing,
} from '../options';

const EMMETT_INSTRUMENTATION_VERSION = '0.43.0-rc.3';

export interface EmmettInstrumentationConfig extends AlmanacInstrumentationConfig {
  pollTracing?: PollTracing;
  includeMessagePayloads?: IncludeMessagePayloads;
  messageAttributes?: MessageAttributesFunction;
  spanPerAppendedMessage?: boolean;
}

export class EmmettInstrumentation extends AlmanacInstrumentation {
  constructor(config: EmmettInstrumentationConfig = {}) {
    super('@event-driven-io/emmett', EMMETT_INSTRUMENTATION_VERSION, {
      attributePrefix: 'emmett',
      ...config,
    });
  }

  protected override buildObservability(): AlmanacObservabilityConfig {
    const observability =
      super.buildObservability() as EmmettObservabilityConfig;

    const {
      pollTracing,
      includeMessagePayloads,
      messageAttributes,
      spanPerAppendedMessage,
    } = this.getConfig() as EmmettInstrumentationConfig;
    if (pollTracing !== undefined) observability.pollTracing = pollTracing;
    if (includeMessagePayloads !== undefined)
      observability.includeMessagePayloads = includeMessagePayloads;
    if (messageAttributes !== undefined)
      observability.messageAttributes = messageAttributes;
    if (spanPerAppendedMessage !== undefined)
      observability.spanPerAppendedMessage = spanPerAppendedMessage;

    return observability;
  }
}
