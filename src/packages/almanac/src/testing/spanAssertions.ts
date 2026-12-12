import type { TelemetryName } from '../naming';
import type { SpanKind, TracePropagation } from '../tracers';
import type { CollectedSpan, LoggedEvent } from './collectedSpan';

type SpanAssertions = {
  exists(): SpanAssertions;
  hasAttribute(key: string, value: unknown): SpanAssertions;
  hasAttributes(attrs: Record<string, unknown>): SpanAssertions;
  hasNoAttributeStartingWith(prefix: string): SpanAssertions;
  hasTraceId(traceId: string): SpanAssertions;
  hasParent(ctx: { traceId: string; spanId: string }): SpanAssertions;
  hasParentSpanNamed(name: string): SpanAssertions;
  hasChildNamed(name: string): SpanAssertions;
  hasNoParent(): SpanAssertions;
  hasPropagation(p: TracePropagation): SpanAssertions;
  hasKind(kind: SpanKind | 'internal'): SpanAssertions;
  hasStatus(code: 'unset' | 'error'): SpanAssertions;
  hasLinks(links: { traceId: string; spanId: string }[]): SpanAssertions;
  hasCreationLinks(
    links: { traceId: string; spanId: string }[],
  ): SpanAssertions;
  logged(
    level: LogLevel,
    eventName?: TelemetryName,
    match?: LogMatch,
  ): SpanAssertions;
  loggedCount(n: number): SpanAssertions;
  noLogs(): SpanAssertions;
  hasError(error?: unknown): SpanAssertions;
  hasNoError(): SpanAssertions;
};

type LogLevel = LoggedEvent['metadata']['level'];

export type LogMatch = {
  body?: string;
  attributes?: Record<string, unknown>;
  error?: unknown;
};

type SingleSpanFilter = {
  parentSpanNamed?: string;
  noParent?: boolean;
  attributes?: Record<string, unknown>;
};

export type SpanCollectionAssertions = {
  hasSingleSpanNamed(name: string, filter?: SingleSpanFilter): SpanAssertions;
  logged(
    level: LogLevel,
    eventName?: TelemetryName,
    match?: LogMatch,
  ): SpanCollectionAssertions;
  loggedCount(n: number, level?: LogLevel): SpanCollectionAssertions;
  haveSpansNamed(name: string): SpanGroupAssertions;
  containSpanNamed(name: string): SpanCollectionAssertions;
  haveNoSpans(): void;
};

type SpanGroupAssertions = {
  hasCount(count: number): SpanGroupAssertions;
  haveParentSpanNamed(name: string): SpanGroupAssertions;
  haveAttribute(key: string, value: unknown): SpanGroupAssertions;
  haveAttributes(attrs: Record<string, unknown>): SpanGroupAssertions;
};

const isSameValue = (actual: unknown, expected: unknown): boolean =>
  Array.isArray(expected) || (typeof expected === 'object' && expected !== null)
    ? JSON.stringify(actual) === JSON.stringify(expected)
    : actual === expected;

const hasAttributes = (
  actual: Record<string, unknown> | undefined,
  expected: Record<string, unknown>,
): boolean =>
  Object.entries(expected).every(([key, value]) =>
    isSameValue(actual?.[key], value),
  );

const isMatchingLog = (
  log: LoggedEvent,
  level: LogLevel,
  eventName: TelemetryName | undefined,
  match: LogMatch | undefined,
): boolean =>
  log.metadata.level === level &&
  (eventName === undefined || log.name === eventName) &&
  (match?.body === undefined || log.data.body === match.body) &&
  (match?.attributes === undefined ||
    hasAttributes(log.data.attributes, match.attributes)) &&
  (match?.error === undefined || log.data.error === match.error);

const describeLogMatch = (
  level: LogLevel,
  eventName: TelemetryName | undefined,
  match: LogMatch | undefined,
): string =>
  `a "${level}" log${eventName ? ` named "${eventName}"` : ''}${
    match?.body !== undefined ? ` with body ${JSON.stringify(match.body)}` : ''
  }${
    match?.attributes
      ? ` with attributes ${JSON.stringify(match.attributes)}`
      : ''
  }${match?.error !== undefined ? ` with error ${describeError(match.error)}` : ''}`;

const describeError = (error: unknown): string =>
  error instanceof Error
    ? `${error.name}: ${error.message}`
    : JSON.stringify(error);

export const assertThatSpan = (
  span: CollectedSpan | undefined,
  spans: CollectedSpan[] = span ? [span] : [],
): SpanAssertions => {
  const self: SpanAssertions = {
    exists() {
      if (!span) throw new Error('Expected span to exist but it was not found');
      return self;
    },
    hasAttribute(key, value) {
      if (!span)
        throw new Error(
          `Expected span to have attribute "${key}" but span was not found`,
        );
      const actual = span.attributes[key];
      if (!isSameValue(actual, value))
        throw new Error(
          `Expected span "${span.name}" attribute "${key}" to be ${JSON.stringify(value)}, got ${JSON.stringify(actual)}.\nExisting attributes: ${JSON.stringify(span.attributes, null, 2)}`,
        );
      return self;
    },
    hasAttributes(attrs) {
      for (const [key, value] of Object.entries(attrs)) {
        self.hasAttribute(key, value);
      }
      return self;
    },
    hasNoAttributeStartingWith(prefix) {
      if (!span)
        throw new Error(
          `Expected span to have no attribute starting with "${prefix}" but span was not found`,
        );
      const found = Object.keys(span.attributes).filter((key) =>
        key.startsWith(prefix),
      );
      if (found.length > 0)
        throw new Error(
          `Expected span "${span.name}" to have no attribute starting with "${prefix}", got ${JSON.stringify(found)}`,
        );
      return self;
    },
    hasTraceId(traceId) {
      if (!span)
        throw new Error(
          'Expected span to have trace id but span was not found',
        );
      if (span.ownContext.traceId !== traceId)
        throw new Error(
          `Expected span "${span.name}" trace id to be "${traceId}", got "${span.ownContext.traceId}"`,
        );
      return self;
    },
    hasParent(ctx) {
      if (!span)
        throw new Error('Expected span to have parent but span was not found');
      const parent = span.startOptions.parent;
      if (
        !parent ||
        parent.traceId !== ctx.traceId ||
        parent.spanId !== ctx.spanId
      )
        throw new Error(
          `Expected span "${span.name}" to have parent ${JSON.stringify(ctx)}, got ${JSON.stringify(parent)}`,
        );
      return self;
    },
    hasParentSpanNamed(name) {
      const parents = spans.filter((s) => s.name === name);
      if (parents.length === 0)
        throw new Error(
          `Expected parent span named "${name}" but found: [${spans.map((s) => s.name).join(', ')}]`,
        );
      if (parents.length > 1)
        throw new Error(
          `Expected exactly one parent span named "${name}" but found ${parents.length}. All spans: [${spans.map((s) => s.name).join(', ')}]`,
        );
      return self.hasParent(parents[0]!.ownContext);
    },
    hasChildNamed(name) {
      if (!span)
        throw new Error('Expected span to have child but span was not found');
      const children = spans.filter(
        (s) =>
          s.name === name &&
          s.startOptions.parent?.traceId === span.ownContext.traceId &&
          s.startOptions.parent?.spanId === span.ownContext.spanId,
      );
      if (children.length === 0)
        throw new Error(
          `Expected span "${span.name}" to have child span named "${name}" but found: [${spans.map((s) => s.name).join(', ')}]`,
        );
      if (children.length > 1)
        throw new Error(
          `Expected span "${span.name}" to have exactly one child span named "${name}" but found ${children.length}. All spans: [${spans.map((s) => s.name).join(', ')}]`,
        );
      return assertThatSpan(children[0], spans);
    },
    hasNoParent() {
      if (!span)
        throw new Error(
          'Expected span to have no parent but span was not found',
        );
      if (span.startOptions.parent)
        throw new Error(
          `Expected span "${span.name}" to have no parent, got ${JSON.stringify(span.startOptions.parent)}`,
        );
      return self;
    },
    hasPropagation(p) {
      if (!span)
        throw new Error(
          `Expected span to have propagation "${p}" but span was not found`,
        );
      if (span.startOptions.propagation !== p)
        throw new Error(
          `Expected span "${span.name}" propagation to be "${p}", got "${span.startOptions.propagation}"`,
        );
      return self;
    },
    hasKind(kind) {
      if (!span)
        throw new Error(
          `Expected span to have kind "${kind}" but span was not found`,
        );
      const actual = span.startOptions.kind ?? 'internal';
      if (actual !== kind)
        throw new Error(
          `Expected span "${span.name}" kind to be "${kind}", got "${actual}"`,
        );
      return self;
    },
    hasStatus(code) {
      if (!span)
        throw new Error(
          `Expected span to have status "${code}" but span was not found`,
        );
      const actual = span.status?.code ?? 'unset';
      if (actual !== code)
        throw new Error(
          `Expected span "${span.name}" status to be "${code}", got "${actual}"`,
        );
      return self;
    },
    hasLinks(links) {
      if (!span)
        throw new Error('Expected span to have links but span was not found');
      const actual = [...(span.startOptions.links ?? []), ...span.links].map(
        ({ traceId, spanId }) => ({ traceId, spanId }),
      );
      if (JSON.stringify(actual) !== JSON.stringify(links))
        throw new Error(
          `Expected span "${span.name}" to have links ${JSON.stringify(links)}, got ${JSON.stringify(actual)}`,
        );
      return self;
    },
    hasCreationLinks(links) {
      if (!span)
        throw new Error(
          'Expected span to have creation links but span was not found',
        );
      const actual = [...(span.startOptions.links ?? []), ...span.links];
      for (const expected of links) {
        const found = actual.some(
          (l) => l.traceId === expected.traceId && l.spanId === expected.spanId,
        );
        if (!found)
          throw new Error(
            `Expected span "${span.name}" to have creation link ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
          );
      }
      return self;
    },
    logged(level, eventName, match) {
      if (!span)
        throw new Error('Expected span to have a log but span was not found');
      if (!span.logs.some((log) => isMatchingLog(log, level, eventName, match)))
        throw new Error(
          `Expected span "${span.name}" to have ${describeLogMatch(level, eventName, match)}. Logs: ${JSON.stringify(span.logs, null, 2)}`,
        );
      return self;
    },
    loggedCount(n) {
      if (!span)
        throw new Error('Expected span to have logs but span was not found');
      if (span.logs.length !== n)
        throw new Error(
          `Expected span "${span.name}" to have ${n} log(s) but found ${span.logs.length}. Logs: ${JSON.stringify(span.logs, null, 2)}`,
        );
      return self;
    },
    noLogs() {
      if (!span)
        throw new Error('Expected span to have no logs but span was not found');
      if (span.logs.length > 0)
        throw new Error(
          `Expected span "${span.name}" to have no logs but found ${span.logs.length}. Logs: ${JSON.stringify(span.logs, null, 2)}`,
        );
      return self;
    },
    hasError(error) {
      if (!span)
        throw new Error('Expected span to have failed but span was not found');
      if (span.error === undefined)
        throw new Error(`Expected span "${span.name}" to have failed`);
      if (error !== undefined && span.error !== error)
        throw new Error(
          `Expected span "${span.name}" to have failed with ${describeError(error)}, got ${describeError(span.error)}`,
        );
      return self;
    },
    hasNoError() {
      if (!span)
        throw new Error(
          'Expected span not to have failed but span was not found',
        );
      if (span.error !== undefined)
        throw new Error(
          `Expected span "${span.name}" not to have failed, got ${describeError(span.error)}`,
        );
      return self;
    },
  };
  return self;
};

export const assertThatSpans = (
  spans: CollectedSpan[],
): SpanCollectionAssertions => {
  const findSingleParent = (name: string): CollectedSpan => {
    const parents = spans.filter((s) => s.name === name);
    if (parents.length === 0)
      throw new Error(
        `Expected parent span named "${name}" but found: [${spans.map((s) => s.name).join(', ')}]`,
      );
    if (parents.length > 1)
      throw new Error(
        `Expected exactly one parent span named "${name}" but found ${parents.length}. All spans: [${spans.map((s) => s.name).join(', ')}]`,
      );
    return parents[0]!;
  };
  const self: SpanCollectionAssertions = {
    hasSingleSpanNamed(name, filter) {
      const parent = filter?.parentSpanNamed
        ? findSingleParent(filter.parentSpanNamed)
        : undefined;
      const found = spans.filter((s) => {
        if (s.name !== name) return false;
        if (
          parent &&
          (s.startOptions.parent?.traceId !== parent.ownContext.traceId ||
            s.startOptions.parent?.spanId !== parent.ownContext.spanId)
        )
          return false;
        if (filter?.noParent && s.startOptions.parent !== undefined)
          return false;
        if (
          filter?.attributes &&
          !hasAttributes(s.attributes, filter.attributes)
        )
          return false;
        return true;
      });
      if (found.length === 0)
        throw new Error(
          `Expected span named "${name}"${
            filter?.attributes
              ? ` with attributes ${JSON.stringify(filter.attributes)}`
              : ''
          } but found: [${spans.map((s) => s.name).join(', ')}]`,
        );
      if (found.length > 1)
        throw new Error(
          `Expected exactly one span named "${name}" but found ${found.length}. All spans: [${spans.map((s) => s.name).join(', ')}]`,
        );
      return assertThatSpan(found[0], spans);
    },
    haveSpansNamed(name) {
      const found = spans.filter((s) => s.name === name);
      const group: SpanGroupAssertions = {
        hasCount(count) {
          if (found.length !== count)
            throw new Error(
              `Expected ${count} span(s) named "${name}" but found ${found.length}. All spans: [${spans.map((s) => s.name).join(', ')}]`,
            );
          return group;
        },
        haveParentSpanNamed(parentName) {
          if (found.length === 0)
            throw new Error(
              `Expected span(s) named "${name}" to have parent span named "${parentName}" but none were found. All spans: [${spans.map((s) => s.name).join(', ')}]`,
            );

          const parent = findSingleParent(parentName);
          for (const span of found) {
            assertThatSpan(span, spans).hasParent(parent.ownContext);
          }
          return group;
        },
        haveAttribute(key, value) {
          if (found.length === 0)
            throw new Error(
              `Expected span(s) named "${name}" to have attribute "${key}" but none were found. All spans: [${spans.map((s) => s.name).join(', ')}]`,
            );
          for (const span of found) {
            assertThatSpan(span, spans).hasAttribute(key, value);
          }
          return group;
        },
        haveAttributes(attrs) {
          for (const [key, value] of Object.entries(attrs)) {
            group.haveAttribute(key, value);
          }
          return group;
        },
      };
      return group;
    },
    logged(level, eventName, match) {
      const logs = spans.flatMap((s) => s.logs);
      if (!logs.some((log) => isMatchingLog(log, level, eventName, match)))
        throw new Error(
          `Expected ${describeLogMatch(level, eventName, match)} in spans [${spans.map((s) => s.name).join(', ')}]. Logs: ${JSON.stringify(logs, null, 2)}`,
        );
      return self;
    },
    loggedCount(n, level) {
      const logs = spans
        .flatMap((s) => s.logs)
        .filter((log) => level === undefined || log.metadata.level === level);
      if (logs.length !== n)
        throw new Error(
          `Expected ${n}${level ? ` "${level}"` : ''} log(s) across spans but found ${logs.length}. Logs: ${JSON.stringify(logs, null, 2)}`,
        );
      return self;
    },
    containSpanNamed(name) {
      const span = spans.find((s) => s.name === name);
      if (!span)
        throw new Error(
          `Expected span named "${name}" but found: [${spans.map((s) => s.name).join(', ')}]`,
        );
      return self;
    },
    haveNoSpans() {
      if (spans.length > 0)
        throw new Error(
          `Expected no spans but found: [${spans.map((s) => s.name).join(', ')}]`,
        );
    },
  };
  return self;
};
