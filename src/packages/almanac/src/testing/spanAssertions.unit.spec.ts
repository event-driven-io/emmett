import { describe, expect, it } from 'vitest';
import { LogEvent } from '../loggers/logger';
import { assertThatSpans } from './spanAssertions';
import type { CollectedSpan } from './collectedSpan';

const span = (
  name: string,
  attributes: Record<string, unknown> = {},
  parent?: { traceId: string; spanId: string },
): CollectedSpan => ({
  name,
  attributes,
  logs: [],
  links: [],
  startOptions: parent ? { parent } : {},
  ownContext: { traceId: 'trace', spanId: name },
});

describe('spanAssertions', () => {
  it('asserts a single span by name', () => {
    assertThatSpans([
      span('eventStore.readStream', {
        'eventStore.operation': 'readStream',
      }),
      span('eventStore.aggregateStream'),
    ])
      .hasSingleSpanNamed('eventStore.readStream')
      .hasAttributes({
        'eventStore.operation': 'readStream',
      });
  });

  it('throws when single span assertion matches multiple spans', () => {
    expect(() =>
      assertThatSpans([
        span('eventStore.readStream'),
        span('eventStore.readStream'),
      ]).hasSingleSpanNamed('eventStore.readStream'),
    ).toThrow('Expected exactly one span named "eventStore.readStream"');
  });

  it('asserts span counts by name', () => {
    assertThatSpans([
      span('eventStore.readStream'),
      span('eventStore.readStream'),
      span('eventStore.aggregateStream'),
    ])
      .haveSpansNamed('eventStore.readStream')
      .hasCount(2);
  });

  it('throws when span count does not match', () => {
    expect(() =>
      assertThatSpans([span('eventStore.readStream')])
        .haveSpansNamed('eventStore.readStream')
        .hasCount(2),
    ).toThrow('Expected 2 span(s) named "eventStore.readStream"');
  });

  it('asserts attributes on all spans with the same name', () => {
    assertThatSpans([
      span('eventStore.readStream', {
        'eventStore.operation': 'readStream',
      }),
      span('eventStore.readStream', {
        'eventStore.operation': 'readStream',
      }),
      span('eventStore.aggregateStream', {
        'eventStore.operation': 'aggregateStream',
      }),
    ])
      .haveSpansNamed('eventStore.readStream')
      .hasCount(2)
      .haveAttributes({
        'eventStore.operation': 'readStream',
      });
  });

  it('asserts parent span by name on all spans with the same name', () => {
    const parent = span('command.handle');
    const parentContext = {
      traceId: parent.ownContext.traceId,
      spanId: parent.ownContext.spanId,
    };

    assertThatSpans([
      parent,
      span('eventStore.aggregateStream', {}, parentContext),
      span('eventStore.aggregateStream', {}, parentContext),
    ])
      .haveSpansNamed('eventStore.aggregateStream')
      .hasCount(2)
      .haveParentSpanNamed('command.handle');
  });

  it('throws when any grouped span does not have the expected parent span', () => {
    const parent = span('command.handle');
    const parentContext = {
      traceId: parent.ownContext.traceId,
      spanId: parent.ownContext.spanId,
    };

    expect(() =>
      assertThatSpans([
        parent,
        span('eventStore.aggregateStream', {}, parentContext),
        span('eventStore.aggregateStream'),
      ])
        .haveSpansNamed('eventStore.aggregateStream')
        .haveParentSpanNamed('command.handle'),
    ).toThrow('Expected span "eventStore.aggregateStream" to have parent');
  });

  it('throws when any span with the same name misses expected attributes', () => {
    expect(() =>
      assertThatSpans([
        span('eventStore.readStream', {
          'eventStore.operation': 'readStream',
        }),
        span('eventStore.readStream', {
          'eventStore.operation': 'appendToStream',
        }),
      ])
        .haveSpansNamed('eventStore.readStream')
        .haveAttributes({
          'eventStore.operation': 'readStream',
        }),
    ).toThrow(
      'Expected span "eventStore.readStream" attribute "eventStore.operation" to be "readStream"',
    );
  });

  it('throws when grouped attribute assertions have no matching spans', () => {
    expect(() =>
      assertThatSpans([span('eventStore.aggregateStream')])
        .haveSpansNamed('eventStore.readStream')
        .haveAttribute('eventStore.operation', 'readStream'),
    ).toThrow(
      'Expected span(s) named "eventStore.readStream" to have attribute "eventStore.operation" but none were found',
    );
  });

  it('asserts a span has no attribute starting with a prefix', () => {
    assertThatSpans([
      span('emmett.stream.append', { 'emmett.stream.name': 's' }),
    ])
      .hasSingleSpanNamed('emmett.stream.append')
      .hasNoAttributeStartingWith('messaging.');
  });

  it('throws when a span has an attribute starting with the prefix', () => {
    expect(() =>
      assertThatSpans([
        span('emmett.stream.append', { 'messaging.system.name': 'emmett' }),
      ])
        .hasSingleSpanNamed('emmett.stream.append')
        .hasNoAttributeStartingWith('messaging.'),
    ).toThrow(
      'Expected span "emmett.stream.append" to have no attribute starting with "messaging.", got ["messaging.system.name"]',
    );
  });

  it('asserts span trace id', () => {
    assertThatSpans([span('eventStore.inlineProjection')])
      .hasSingleSpanNamed('eventStore.inlineProjection')
      .hasTraceId('trace');
  });

  it('asserts parent span by name', () => {
    assertThatSpans([
      span('eventStore.appendToStream'),
      span(
        'eventStore.inlineProjection',
        {},
        {
          traceId: 'trace',
          spanId: 'eventStore.appendToStream',
        },
      ),
    ])
      .hasSingleSpanNamed('eventStore.inlineProjection')
      .hasParentSpanNamed('eventStore.appendToStream');
  });

  it('asserts child span by name', () => {
    assertThatSpans([
      span('eventStore.appendToStream'),
      span(
        'eventStore.inlineProjection',
        { 'eventStore.operation': 'inlineProjection' },
        {
          traceId: 'trace',
          spanId: 'eventStore.appendToStream',
        },
      ),
    ])
      .hasSingleSpanNamed('eventStore.appendToStream')
      .hasChildNamed('eventStore.inlineProjection')
      .hasAttribute('eventStore.operation', 'inlineProjection');
  });

  it('throws when child span is missing', () => {
    expect(() =>
      assertThatSpans([span('eventStore.appendToStream')])
        .hasSingleSpanNamed('eventStore.appendToStream')
        .hasChildNamed('eventStore.inlineProjection'),
    ).toThrow(
      'Expected span "eventStore.appendToStream" to have child span named "eventStore.inlineProjection"',
    );
  });

  it('throws when multiple child spans match', () => {
    const parent = span('eventStore.appendToStream');
    const childParent = {
      traceId: parent.ownContext.traceId,
      spanId: parent.ownContext.spanId,
    };

    expect(() =>
      assertThatSpans([
        parent,
        span('eventStore.inlineProjection', {}, childParent),
        span('eventStore.inlineProjection', {}, childParent),
      ])
        .hasSingleSpanNamed('eventStore.appendToStream')
        .hasChildNamed('eventStore.inlineProjection'),
    ).toThrow(
      'Expected span "eventStore.appendToStream" to have exactly one child span named "eventStore.inlineProjection"',
    );
  });

  it('filters single span by parent span name', () => {
    assertThatSpans([
      span('eventStore.readStream'),
      span('eventStore.aggregateStream'),
      span(
        'eventStore.readStream',
        {},
        {
          traceId: 'trace',
          spanId: 'eventStore.aggregateStream',
        },
      ),
    ]).hasSingleSpanNamed('eventStore.readStream', {
      parentSpanNamed: 'eventStore.aggregateStream',
    });
  });

  it('asserts a span failed with the given error', () => {
    const failure = new Error('boom');

    assertThatSpans([{ ...span('failed'), error: failure }])
      .hasSingleSpanNamed('failed')
      .hasError(failure);
  });

  it('throws when a span expected to fail has no error', () => {
    expect(() =>
      assertThatSpans([span('ok')])
        .hasSingleSpanNamed('ok')
        .hasError(),
    ).toThrow('Expected span "ok" to have failed');
  });

  it('throws when a span failed with a different error', () => {
    expect(() =>
      assertThatSpans([{ ...span('failed'), error: new Error('other') }])
        .hasSingleSpanNamed('failed')
        .hasError(new Error('boom')),
    ).toThrow('Expected span "failed" to have failed with');
  });

  it('asserts a span did not fail', () => {
    assertThatSpans([span('ok')])
      .hasSingleSpanNamed('ok')
      .hasNoError();
  });

  it('throws when a span expected not to fail has an error', () => {
    expect(() =>
      assertThatSpans([{ ...span('failed'), error: new Error('boom') }])
        .hasSingleSpanNamed('failed')
        .hasNoError(),
    ).toThrow('Expected span "failed" not to have failed');
  });

  it('asserts a log by its level, event name and attributes', () => {
    const logged: CollectedSpan = {
      ...span('test.operation'),
      logs: [
        LogEvent.warn('test.operation.retry', {
          body: 'Retrying the operation',
          attributes: { 'test.attempt': 2 },
        }),
      ],
    };

    assertThatSpans([logged])
      .hasSingleSpanNamed('test.operation')
      .logged('warn', 'test.operation.retry', {
        attributes: { 'test.attempt': 2 },
      });
  });

  it('rejects a log with another event name, even with the same body', () => {
    const logged: CollectedSpan = {
      ...span('test.operation'),
      logs: [
        LogEvent.warn('test.operation.retry', {
          body: 'test.operation.exception',
        }),
      ],
    };

    expect(() =>
      assertThatSpans([logged])
        .hasSingleSpanNamed('test.operation')
        .logged('warn', 'test.operation.exception'),
    ).toThrow(
      'Expected span "test.operation" to have a "warn" log named "test.operation.exception"',
    );
  });

  it('picks one of several spans with the same name by its attributes', () => {
    const failure = new Error('boom');

    const spans = [
      { ...span('test.attempt', { 'test.attempt': 1 }), error: failure },
      span('test.attempt', { 'test.attempt': 2 }),
    ];

    assertThatSpans(spans)
      .hasSingleSpanNamed('test.attempt', { attributes: { 'test.attempt': 1 } })
      .hasError(failure);
    assertThatSpans(spans)
      .hasSingleSpanNamed('test.attempt', { attributes: { 'test.attempt': 2 } })
      .hasNoError();
  });

  it('throws when no span with that name has the given attributes', () => {
    expect(() =>
      assertThatSpans([
        span('test.attempt', { 'test.attempt': 1 }),
      ]).hasSingleSpanNamed('test.attempt', {
        attributes: { 'test.attempt': 3 },
      }),
    ).toThrow(
      'Expected span named "test.attempt" with attributes {"test.attempt":3}',
    );
  });

  it('asserts a log by its error', () => {
    const failure = new Error('boom');
    const logged: CollectedSpan = {
      ...span('test.operation'),
      logs: [LogEvent.error('test.operation.exception', { error: failure })],
    };

    assertThatSpans([logged])
      .hasSingleSpanNamed('test.operation')
      .logged('error', 'test.operation.exception', { error: failure });
    expect(() =>
      assertThatSpans([logged])
        .hasSingleSpanNamed('test.operation')
        .logged('error', 'test.operation.exception', {
          error: new Error('other'),
        }),
    ).toThrow(
      'Expected span "test.operation" to have a "error" log named "test.operation.exception"',
    );
  });

  it('asserts a log written in any of the spans', () => {
    const failure = new Error('boom');
    const spans: CollectedSpan[] = [
      span('test.outer'),
      {
        ...span('test.inner'),
        logs: [
          LogEvent.error('test.inner.exception', {
            attributes: { 'test.attempt': 1 },
            error: failure,
          }),
        ],
      },
    ];

    assertThatSpans(spans)
      .loggedCount(1, 'error')
      .logged('error', 'test.inner.exception', {
        attributes: { 'test.attempt': 1 },
        error: failure,
      });
  });

  it('throws when none of the spans has the expected log', () => {
    expect(() =>
      assertThatSpans([span('test.outer'), span('test.inner')]).logged(
        'error',
        'test.inner.exception',
      ),
    ).toThrow('Expected a "error" log named "test.inner.exception" in spans');
  });

  it('counts logs of one level across all spans', () => {
    const spans: CollectedSpan[] = [
      {
        ...span('test.outer'),
        logs: [
          LogEvent.error('test.outer.exception', { error: new Error('a') }),
        ],
      },
      {
        ...span('test.inner'),
        logs: [
          LogEvent.error('test.inner.exception', { error: new Error('b') }),
          LogEvent.info('test.inner.done'),
        ],
      },
    ];

    assertThatSpans(spans).loggedCount(3).loggedCount(2, 'error');
    expect(() => assertThatSpans(spans).loggedCount(1, 'error')).toThrow(
      'Expected 1 "error" log(s) across spans but found 2',
    );
  });

  it('asserts a log by its body', () => {
    const logged: CollectedSpan = {
      ...span('test.operation'),
      logs: [LogEvent.info('test.operation.completed', { body: 'Done' })],
    };

    assertThatSpans([logged]).logged('info', 'test.operation.completed', {
      body: 'Done',
    });
    expect(() =>
      assertThatSpans([logged]).logged('info', 'test.operation.completed', {
        body: 'Other',
      }),
    ).toThrow(
      'Expected a "info" log named "test.operation.completed" with body "Other"',
    );
  });

  it('asserts the exact links a span was started with', () => {
    const linkA = { traceId: 'trace-A', spanId: 'span-a' };
    const linkB = { traceId: 'trace-B', spanId: 'span-b' };
    const linked: CollectedSpan = {
      ...span('test.message.handle'),
      startOptions: { links: [linkA] },
    };

    assertThatSpans([linked])
      .hasSingleSpanNamed('test.message.handle')
      .hasLinks([linkA]);
    expect(() =>
      assertThatSpans([linked])
        .hasSingleSpanNamed('test.message.handle')
        .hasLinks([linkA, linkB]),
    ).toThrow(
      `Expected span "test.message.handle" to have links ${JSON.stringify([linkA, linkB])}, got ${JSON.stringify([linkA])}`,
    );
    expect(() =>
      assertThatSpans([span('test.message.handle')])
        .hasSingleSpanNamed('test.message.handle')
        .hasLinks([linkA]),
    ).toThrow(
      `Expected span "test.message.handle" to have links ${JSON.stringify([linkA])}, got []`,
    );
  });

  it('includes links added with addLink in hasLinks and hasCreationLinks', () => {
    const startLink = { traceId: 'trace-A', spanId: 'span-a' };
    const addedLink = { traceId: 'trace-B', spanId: 'span-b' };
    const linked: CollectedSpan = {
      ...span('test.message.handle'),
      startOptions: { links: [startLink] },
      links: [addedLink],
    };

    assertThatSpans([linked])
      .hasSingleSpanNamed('test.message.handle')
      .hasLinks([startLink, addedLink])
      .hasCreationLinks([startLink, addedLink]);
  });
});
