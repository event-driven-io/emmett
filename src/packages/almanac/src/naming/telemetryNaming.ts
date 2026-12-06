export type TelemetryName = Lowercase<`${string}.${string}`>;

export type TelemetryNameKind =
  'span' | 'attribute' | 'counter' | 'histogram' | 'gauge' | 'event';

export type TelemetryNaming = {
  prefix: string;
  standardNamespaces?: readonly string[];
  externalNames?: readonly string[];
};

export const OpenTelemetryNamespaces = [
  'messaging',
  'error',
  'exception',
] as const;

const dotSeparatedSnakeCase =
  /^[a-z][a-z0-9]*(_[a-z0-9]+)*(\.[a-z][a-z0-9]*(_[a-z0-9]+)*)*$/;

const countOrTotalSuffix = /(^|[._])(count|total)$/;

const prefixViolation = (
  kind: TelemetryNameKind,
  name: string,
  { prefix, standardNamespaces = OpenTelemetryNamespaces }: TelemetryNaming,
): string | undefined => {
  if (name.startsWith(`${prefix}.`)) return undefined;

  if (kind !== 'attribute') return `must start with "${prefix}."`;

  if (standardNamespaces.some((namespace) => name.startsWith(`${namespace}.`)))
    return undefined;

  return standardNamespaces.length > 0
    ? `must start with "${prefix}." or a standard namespace: ${standardNamespaces.join(', ')}`
    : `must start with "${prefix}."`;
};

export const telemetryNameViolations = (
  kind: TelemetryNameKind,
  name: string,
  naming: TelemetryNaming,
): string[] => {
  const [operation = '', target] =
    kind === 'span' ? splitSpanName(name) : [name, undefined];

  if (naming.externalNames?.includes(operation)) return [];

  const violations = [
    prefixViolation(kind, operation, naming),
    kind !== 'span' && name.includes(' ')
      ? 'must not contain spaces'
      : undefined,
    kind === 'span' && target?.includes(' ')
      ? 'must have at most one space, before its target'
      : undefined,
    dotSeparatedSnakeCase.test(operation)
      ? undefined
      : 'must be lowercase snake_case between dots',
    kind === 'counter' && countOrTotalSuffix.test(operation)
      ? 'must be plural instead of ending in "count" or "total"'
      : undefined,
  ];

  return violations
    .filter((violation) => violation !== undefined)
    .map((violation) => `${kind} "${name}" ${violation}`);
};

const splitSpanName = (name: string): [string, string | undefined] => {
  const space = name.indexOf(' ');
  return space === -1
    ? [name, undefined]
    : [name.slice(0, space), name.slice(space + 1)];
};
