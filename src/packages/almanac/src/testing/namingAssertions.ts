import {
  telemetryNamespaceViolations,
  telemetryNameViolations,
  type TelemetryNaming,
} from '../naming';
import type { CollectedSpan } from './collectedSpan';
import type { CollectingMeter } from './collectingMeter';

export const assertTelemetryNames = (
  spans: CollectedSpan[],
  meter: CollectingMeter,
  naming: TelemetryNaming,
): void => {
  const metrics = [
    ...meter.counters.map((m) => ({ kind: 'counter' as const, ...m })),
    ...meter.histograms.map((m) => ({ kind: 'histogram' as const, ...m })),
    ...meter.gauges.map((m) => ({ kind: 'gauge' as const, ...m })),
  ];

  const violations = new Set([
    ...spans.flatMap((span) => [
      ...telemetryNameViolations('span', span.name, naming),
      ...attributeViolations(span.attributes, naming),
      ...messagingKindViolations(span),
      ...span.logs.flatMap((log) => [
        ...telemetryNameViolations('event', log.name, naming),
        ...attributeViolations(log.data.attributes, naming),
      ]),
    ]),
    ...metrics.flatMap((metric) => [
      ...telemetryNameViolations(metric.kind, metric.name, naming),
      ...attributeViolations(metric.attributes, naming),
    ]),
    ...telemetryNamespaceViolations(
      [
        ...spans.flatMap((span) => [
          ...Object.keys(span.attributes),
          ...span.logs.flatMap((log) => Object.keys(log.data.attributes ?? {})),
        ]),
        ...metrics.flatMap((metric) => [
          metric.name,
          ...Object.keys(metric.attributes ?? {}),
        ]),
      ].filter((name) => !isTemplateKey(name, naming)),
    ),
  ]);

  if (violations.size > 0)
    throw new Error(
      ['Telemetry names break the naming convention:', ...violations].join(
        '\n',
      ),
    );
};

const messagingKindViolations = (span: CollectedSpan): string[] =>
  span.startOptions.kind
    ? []
    : Object.keys(span.attributes)
        .filter((key) => key.startsWith('messaging.'))
        .map(
          (key) =>
            `span "${span.name}" must declare a messaging kind to carry "${key}"`,
        );

const isTemplateKey = (name: string, naming: TelemetryNaming): boolean =>
  naming.templatePrefixes?.some((prefix) =>
    name.startsWith(prefix.endsWith('.') ? prefix : `${prefix}.`),
  ) ?? false;

const attributeViolations = (
  attributes: Record<string, unknown> | undefined,
  naming: TelemetryNaming,
): string[] =>
  Object.keys(attributes ?? {}).flatMap((key) =>
    telemetryNameViolations('attribute', key, naming),
  );
