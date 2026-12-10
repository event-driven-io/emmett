import type { TelemetryName } from '../naming';
import type { SpanKind } from '../tracers/span';

export type SpanDefinitionWithTarget<Operation extends string = string> = {
  readonly operation: Operation;
  readonly requiresTarget: true;
  readonly kind?: SpanKind;
};

export type SpanDefinitionWithoutTarget<Operation extends string = string> = {
  readonly operation: Operation;
  readonly requiresTarget: false;
  readonly kind?: SpanKind;
};

export type SpanDefinition<Operation extends string = string> =
  SpanDefinitionWithTarget<Operation> | SpanDefinitionWithoutTarget<Operation>;

export function spanDefinition<const Operation extends TelemetryName>(
  operation: Operation,
  options?: { requiresTarget?: false; kind?: SpanKind },
): SpanDefinitionWithoutTarget<Operation>;
export function spanDefinition<const Operation extends TelemetryName>(
  operation: Operation,
  options: { requiresTarget: true; kind?: SpanKind },
): SpanDefinitionWithTarget<Operation>;
export function spanDefinition<const Operation extends TelemetryName>(
  operation: Operation,
  options?: { requiresTarget?: boolean; kind?: SpanKind },
): SpanDefinition<Operation> {
  const kind = options?.kind ? { kind: options.kind } : {};
  return options?.requiresTarget
    ? { operation, requiresTarget: true, ...kind }
    : { operation, requiresTarget: false, ...kind };
}
