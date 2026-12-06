import type { TelemetryName } from '../naming';

export type SpanDefinitionWithTarget<Operation extends string = string> = {
  readonly operation: Operation;
  readonly requiresTarget: true;
};

export type SpanDefinitionWithoutTarget<Operation extends string = string> = {
  readonly operation: Operation;
  readonly requiresTarget: false;
};

export type SpanDefinition<Operation extends string = string> =
  SpanDefinitionWithTarget<Operation> | SpanDefinitionWithoutTarget<Operation>;

export function spanDefinition<const Operation extends TelemetryName>(
  operation: Operation,
): SpanDefinitionWithoutTarget<Operation>;
export function spanDefinition<const Operation extends TelemetryName>(
  operation: Operation,
  options: { requiresTarget: true },
): SpanDefinitionWithTarget<Operation>;
export function spanDefinition<const Operation extends TelemetryName>(
  operation: Operation,
  options?: { requiresTarget: true },
): SpanDefinition<Operation> {
  return options?.requiresTarget
    ? { operation, requiresTarget: true }
    : { operation, requiresTarget: false };
}
