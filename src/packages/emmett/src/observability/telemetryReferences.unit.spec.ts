import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EmmettAttributes, EmmettMetrics, EmmettSpans } from './attributes';

const repositoryRoot = fileURLToPath(
  new URL('../../../../../', import.meta.url),
);

const filesIn = (directory: string, extensions: string[]): string[] =>
  readdirSync(join(repositoryRoot, directory), {
    recursive: true,
    withFileTypes: true,
  })
    .filter(
      (entry) =>
        entry.isFile() &&
        !entry.parentPath.includes('node_modules') &&
        extensions.some((extension) => entry.name.endsWith(extension)),
    )
    .map((entry) => join(entry.parentPath, entry.name));

const read = (path: string) => readFileSync(path, 'utf-8');

const dashboards = readdirSync(join(repositoryRoot, 'samples/webApi'))
  .map((sample) =>
    join(
      repositoryRoot,
      'samples/webApi',
      sample,
      'docker/observability/grafana/dashboards/emmett.json',
    ),
  )
  .filter((path) => {
    try {
      read(path);
      return true;
    } catch {
      return false;
    }
  });

const readmes = dashboards.map((path) =>
  join(path, '../../../../../README.md'),
);

type DashboardPanel = {
  fieldConfig: { defaults: { unit?: string } };
  targets?: { expr: string }[];
};

const valuesOf = (
  constants: object,
  pick: (value: object) => string | undefined,
): string[] =>
  Object.values(constants).flatMap((value: unknown) => {
    if (typeof value === 'string') return [value];
    if (typeof value !== 'object' || value === null) return [];
    const picked = pick(value);
    return picked !== undefined ? [picked] : valuesOf(value, pick);
  });

type Metric = { instrument: string; name: string; unit?: string };

const metrics = valuesOf(EmmettMetrics, (value) =>
  'instrument' in value ? JSON.stringify(value) : undefined,
).map((metric) => JSON.parse(metric) as Metric);

const attributeNames = valuesOf(EmmettAttributes, () => undefined);

const spanNames = valuesOf(EmmettSpans, (value) =>
  'operation' in value ? (value as { operation: string }).operation : undefined,
);

const telemetryNames = new Set([
  ...attributeNames,
  ...spanNames,
  ...metrics.map(({ name }) => name),
]);

const isKnownTelemetryName = (name: string) =>
  telemetryNames.has(name) ||
  spanNames.some(
    (span) =>
      name.startsWith(`${span}.`) && !name.slice(span.length + 1).includes('.'),
  );

const prometheusName = (name: string) => name.replaceAll('.', '_');

const prometheusSeries = (metric: Metric): string[] => {
  const base = `${prometheusName(metric.name)}${metric.unit === 's' ? '_seconds' : ''}`;
  switch (metric.instrument) {
    case 'counter':
      return [`${base}_total`];
    case 'gauge':
      return [base];
    default:
      return [`${base}_bucket`, `${base}_count`, `${base}_sum`];
  }
};

const prometheusNames = new Set([
  ...metrics.flatMap(prometheusSeries),
  ...attributeNames.map(prometheusName),
]);

const unknownPrometheusNames = (text: string) =>
  [...new Set(text.match(/\bemmett_[a-z0-9_]+/g) ?? [])].filter(
    (name) => !prometheusNames.has(name),
  );

const unknownTelemetryNames = (names: string[]) =>
  [...new Set(names)].filter((name) => !isKnownTelemetryName(name));

const queriesOf = (dashboard: string): string[] =>
  [...dashboard.matchAll(/"expr": "((?:[^"\\]|\\.)*)"/g)].map(
    ([, query]) => query!,
  );

describe('telemetry names used outside the code', () => {
  it('finds the sample dashboards', () => {
    expect(dashboards).toHaveLength(2);
  });

  it.each(dashboards)(
    'queries only metrics and labels that Emmett records in %s',
    (path) => {
      expect(unknownPrometheusNames(read(path))).toEqual([]);
    },
  );

  it.each(dashboards)(
    'reads failures from error_type and not from a status label in %s',
    (path) => {
      const queries = queriesOf(read(path));

      expect(queries.filter((query) => /status/.test(query))).toEqual([]);
      expect(queries.some((query) => query.includes('error_type'))).toBe(true);
    },
  );

  it.each(dashboards)('charts the processor lag in messages in %s', (path) => {
    const panels = (
      JSON.parse(read(path)) as {
        panels: { panels?: DashboardPanel[] }[];
      }
    ).panels.flatMap((row) => row.panels ?? []);
    const lagPanels = panels.filter((panel) =>
      panel.targets?.some((target) =>
        target.expr.includes('emmett_processor_lag_count'),
      ),
    );

    expect(lagPanels.map((panel) => panel.fieldConfig.defaults.unit)).toEqual([
      'suffix: messages',
    ]);
  });

  it.each(readmes)('lists the processor lag in messages in %s', (path) => {
    const lagRows = read(path)
      .split('\n')
      .filter((line) => line.includes('`emmett_processor_lag_count`'));

    expect(lagRows).toHaveLength(1);
    expect(lagRows[0]).toMatch(/\| gauge +\|.*\| Messages /);
  });

  it('uses only names that Emmett records in the guides', () => {
    const backticked = filesIn('src/docs/guides', ['.md']).flatMap((path) => [
      ...read(path).matchAll(/`(emmett[._][a-z0-9_.]+)`/g),
    ]);

    expect(
      unknownTelemetryNames(
        backticked
          .map(([, name]) => name!)
          .filter((name) => name.startsWith('emmett.')),
      ),
    ).toEqual([]);
    expect(
      unknownPrometheusNames(
        backticked
          .map(([, name]) => name!)
          .filter((name) => name.startsWith('emmett_'))
          .join(' '),
      ),
    ).toEqual([]);
  });

  it('uses only names that Emmett records in the alert rules and their tests', () => {
    const rules = filesIn('src/docs/snippets/observability', ['.yml']);

    expect(rules.length).toBeGreaterThan(0);
    expect(rules.flatMap((path) => unknownPrometheusNames(read(path)))).toEqual(
      [],
    );
  });

  it('uses only names that Emmett records in the samples tests and stack checks', () => {
    const sources = filesIn('samples/webApi', ['.ts']).filter(
      (path) => !path.endsWith('.d.ts'),
    );
    const quoted = sources.flatMap((path) =>
      [...read(path).matchAll(/'(emmett\.[a-z0-9_.]+)[ ']/g)].map(
        ([, name]) => name!,
      ),
    );

    expect(quoted.length).toBeGreaterThan(0);
    expect(unknownTelemetryNames(quoted)).toEqual([]);
    expect(
      sources.flatMap((path) =>
        unknownPrometheusNames(
          [...read(path).matchAll(/'(emmett_[a-z0-9_]+)'/g)]
            .map(([, name]) => name!)
            .join(' '),
        ),
      ),
    ).toEqual([]);
  });
});
