import type {
  Observability,
  ObservabilityScope,
  StartScopeOptions,
  TelemetryAttributes,
} from '@event-driven-io/almanac';
import type { Message } from '../typing';

export type WithObservabilityScope<Context> = Context & {
  observabilityScope: ObservabilityScope;
};

export type OperationObservabilityOptions =
  | Omit<Extract<StartScopeOptions, { scope?: never }>, 'recordIf'>
  | Omit<Extract<StartScopeOptions, { scope: ObservabilityScope }>, 'recordIf'>;

export const withOperationAttributes = (
  options: OperationObservabilityOptions | undefined,
  attributes: TelemetryAttributes,
): OperationObservabilityOptions => {
  if (options?.scope) {
    return {
      ...options,
      attributes: {
        ...(options.attributes ?? {}),
        ...attributes,
      },
    };
  }

  return {
    ...(options ?? {}),
    attributes: {
      ...(options?.attributes ?? {}),
      ...attributes,
    },
  };
};

export const withOperationScope = (
  scope: ObservabilityScope,
  options?: OperationObservabilityOptions,
): OperationObservabilityOptions => {
  if (!options) return { scope };

  const { parent: _parent, scope: _scope, ...scopeOptions } = options;

  return {
    ...scopeOptions,
    scope,
  };
};

export type PollTracing = 'off' | 'active' | 'verbose';

export type IncludeMessagePayloads =
  boolean | Readonly<Record<string, readonly string[]>>;

export type MessageAttributesFunction = (
  message: Message,
) => TelemetryAttributes;

export type EmmettObservabilityConfig = Partial<Observability<'emmett'>> & {
  pollTracing?: PollTracing;
  includeMessagePayloads?: IncludeMessagePayloads;
  messageAttributes?: MessageAttributesFunction;
  spanPerAppendedMessage?: boolean;
};
