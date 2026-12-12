import { MessagingAttributes } from '../attributes/attributes';

export type TelemetryName = Lowercase<`${string}.${string}`>;

export type TelemetryNameKind =
  'span' | 'attribute' | 'counter' | 'histogram' | 'gauge' | 'event';

export type TelemetryNaming = {
  prefix: string;
  standardNamespaces?: readonly string[];
  externalNames?: readonly string[];
  templatePrefixes?: readonly string[];
};

export const OpenTelemetryNamespaces = [
  'messaging',
  'error',
  'exception',
] as const;

const leafValues = (definitions: object): string[] =>
  Object.values(definitions).flatMap((value) =>
    typeof value === 'string' ? [value] : leafValues(value as object),
  );

const openTelemetryNames = new Set([
  ...leafValues(MessagingAttributes),
  'error.type',
]);

const isOpenTelemetryName = (name: string): boolean =>
  openTelemetryNames.has(name) || name.startsWith('exception.');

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

  const namespace = standardNamespaces.find((namespace) =>
    name.startsWith(`${namespace}.`),
  );
  if (namespace !== undefined)
    return isOpenTelemetryName(name)
      ? undefined
      : `is not defined in the "${namespace}" namespace`;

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

  if (kind === 'attribute') {
    const template = naming.templatePrefixes
      ?.map((prefix) => (prefix.endsWith('.') ? prefix : `${prefix}.`))
      .find(
        (prefix) => name === prefix.slice(0, -1) || name.startsWith(prefix),
      );
    if (template !== undefined)
      return name.startsWith(template) && name.length > template.length
        ? []
        : [`${kind} "${name}" is a template prefix, not a name`];
  }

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

export const telemetryNamespaceViolations = (
  names: readonly string[],
): string[] => {
  const unique = [...new Set(names)];

  const nameUsedAsNamespace = (name: string): string[] => {
    const nested = unique.find((other) => other.startsWith(`${name}.`));
    return nested !== undefined
      ? [`name "${name}" must not also be the namespace of "${nested}"`]
      : [];
  };

  const propertyOutsideItsObject = (name: string): string[] => {
    const lastDot = name.lastIndexOf('.');
    const [object, ...property] = name.slice(lastDot + 1).split('_');
    if (property.length === 0) return [];

    const objectName = `${name.slice(0, lastDot)}.${object}`;
    const objectHasOtherProperties = unique.some(
      (other) =>
        other !== name &&
        (other.startsWith(`${objectName}.`) ||
          other.startsWith(`${objectName}_`)),
    );
    return objectHasOtherProperties
      ? [
          `name "${name}" must be "${objectName}.${property.join('_')}", in the namespace of its object`,
        ]
      : [];
  };

  return unique.flatMap((name) => [
    ...nameUsedAsNamespace(name),
    ...propertyOutsideItsObject(name),
  ]);
};

const splitSpanName = (name: string): [string, string | undefined] => {
  const space = name.indexOf(' ');
  return space === -1
    ? [name, undefined]
    : [name.slice(0, space), name.slice(space + 1)];
};
