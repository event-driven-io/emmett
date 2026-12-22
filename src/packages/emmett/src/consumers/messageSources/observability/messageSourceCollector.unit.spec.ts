import {
  assertThatMetrics,
  collectingMeter,
  collectingTracer,
  defaultObservabilityContextGenerator,
  MessagingAttributes,
  noopLogger,
  ObservabilitySpec,
} from '@event-driven-io/almanac';
import { afterEach, describe, it } from 'vitest';
import { EmmettError } from '../../../errors';
import {
  EmmettAttributes,
  EmmettMetrics,
  EmmettTelemetryNaming,
  MessagingSystemName,
  setDefaultObservability,
  setupEmmettObservability,
} from '../../../observability';
import { assertDeepEqual } from '../../../testing/assertions';
import { consumerObservability } from '../../observability/consumerCollector';
import { messageSourceCollector } from './messageSourceCollector';

const A = EmmettAttributes;
const M = MessagingAttributes;

afterEach(() => setDefaultObservability(undefined));

const given = ObservabilitySpec.for({
  naming: {
    ...EmmettTelemetryNaming,
    externalNames: ['test.using_global_observability'],
  },
});

const fetched = (count: number) => () =>
  Promise.resolve({ messages: Array.from({ length: count }, (_, i) => i) });

const sourceContext = (count: number) => ({
  consumerId: 'c-1',
  processorCount: () => count,
});

describe('messageSourceCollector', () => {
  it('tracePoll does not create a span when pollTracing=off', async () => {
    await given((config) =>
      messageSourceCollector(
        { ...config, pollTracing: 'off' as const },
        sourceContext(1),
      ),
    )
      .when((collector) => collector.tracePoll(fetched(5)))
      .then(({ spans }) => spans.haveNoSpans());
  });

  it('tracePoll returns what the fetch returned', async () => {
    const result = await messageSourceCollector(
      {
        tracer: collectingTracer(),
        meter: collectingMeter(),
        logger: noopLogger,
        pollTracing: 'off',
        contextGenerator: defaultObservabilityContextGenerator,
        attributeTarget: 'both',
      },
      sourceContext(1),
    ).tracePoll(fetched(2));
    assertDeepEqual({ messages: [0, 1] }, result);
  });

  it('tracePoll does not create a span for an empty fetch when pollTracing=active, and still records the poll duration', async () => {
    await given((config) =>
      messageSourceCollector(
        { ...config, pollTracing: 'active' as const },
        sourceContext(1),
      ),
    )
      .when((collector) => collector.tracePoll(fetched(0)))
      .then(({ spans, metrics }) => {
        spans.haveNoSpans();
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.poll.duration.name)
          .recordedTimes(1);
      });
  });

  it('tracePoll creates a span for a fetch with messages when pollTracing=active', async () => {
    await given((config) =>
      messageSourceCollector(
        { ...config, pollTracing: 'active' as const },
        sourceContext(1),
      ),
    )
      .when((collector) => collector.tracePoll(fetched(3)))
      .then(({ spans, metrics }) => {
        spans.hasSingleSpanNamed('emmett.consumer.poll').hasAttributes({
          [A.scope.main]: true,
          [A.consumer.poll.message.count]: 3,
          [A.consumer.processor.count]: 1,
          [M.system.name]: MessagingSystemName,
          [M.operation.type]: 'receive',
        });
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.poll.duration.name)
          .recordedTimes(1)
          .hasUnit('s');
      });
  });

  it('tracePoll records a failed poll span with error.type when the fetch fails with pollTracing=active', async () => {
    await given((config) =>
      messageSourceCollector(
        { ...config, pollTracing: 'active' as const },
        sourceContext(1),
      ),
    )
      .when((collector) =>
        collector.tracePoll(() => Promise.reject(new EmmettError('boom'))),
      )
      .thenThrows(({ spans, metrics }) => {
        spans
          .hasSingleSpanNamed('emmett.consumer.poll')
          .hasStatus('error')
          .hasAttributes({
            'error.type': 'EmmettError',
            [A.consumer.id]: 'c-1',
            [M.system.name]: MessagingSystemName,
            [M.operation.name]: 'poll',
            [M.operation.type]: 'receive',
            [M.client.id]: 'c-1',
          });
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.poll.duration.name)
          .hasAttribute('error.type', 'EmmettError');
      });
  });

  it('tracePoll records the message and processor counts with pollTracing=verbose', async () => {
    await given((config) =>
      messageSourceCollector(
        { ...config, pollTracing: 'verbose' as const },
        sourceContext(2),
      ),
    )
      .when((collector) => collector.tracePoll(fetched(5)))
      .then(({ spans }) =>
        spans.hasSingleSpanNamed('emmett.consumer.poll').hasAttributes({
          [A.scope.main]: true,
          [A.consumer.poll.message.count]: 5,
          [A.consumer.processor.count]: 2,
          [A.consumer.poll.wait.duration]: undefined,
        }),
      );
  });

  it('tracePoll reads the processor count when the poll starts', async () => {
    let processorCount = 2;
    await given((config) =>
      messageSourceCollector(
        { ...config, pollTracing: 'verbose' as const },
        { consumerId: 'c-1', processorCount: () => processorCount },
      ),
    )
      .when((collector) =>
        collector.tracePoll(() => {
          processorCount = 1;
          return fetched(1)();
        }),
      )
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.consumer.poll')
          .hasAttribute(A.consumer.processor.count, 2),
      );
  });

  it('tracePoll marks empty polls', async () => {
    await given((config) =>
      messageSourceCollector(
        { ...config, pollTracing: 'verbose' as const },
        sourceContext(1),
      ),
    )
      .when((collector) => collector.tracePoll(fetched(0)))
      .then(({ spans }) =>
        spans
          .hasSingleSpanNamed('emmett.consumer.poll')
          .hasAttribute(A.consumer.poll.empty, true),
      );
  });

  it('a failed fetch ends the poll span with status error, and its duration with error.type', async () => {
    await given((config) =>
      messageSourceCollector(
        { ...config, pollTracing: 'verbose' as const },
        sourceContext(1),
      ),
    )
      .when((collector) =>
        collector.tracePoll(() => Promise.reject(new EmmettError('boom'))),
      )
      .thenThrows(({ spans, metrics }) => {
        spans
          .hasSingleSpanNamed('emmett.consumer.poll')
          .hasStatus('error')
          .hasAttributes({
            'error.type': 'EmmettError',
            [A.consumer.id]: 'c-1',
            [M.system.name]: MessagingSystemName,
            [M.operation.name]: 'poll',
            [M.operation.type]: 'receive',
            [M.client.id]: 'c-1',
          });
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.poll.duration.name)
          .hasAttribute('error.type', 'EmmettError');
      });
  });

  it('a successful poll records no error.type and no status on its duration', async () => {
    await given((config) =>
      messageSourceCollector(
        { ...config, pollTracing: 'verbose' as const },
        sourceContext(1),
      ),
    )
      .when((collector) => collector.tracePoll(fetched(1)))
      .then(({ metrics }) =>
        metrics
          .haveHistogramNamed(EmmettMetrics.consumer.poll.duration.name)
          .hasAttributes({
            'error.type': undefined,
            'emmett.consumer.poll.status': undefined,
          }),
      );
  });

  it('tracePoll records the poll duration in seconds regardless of pollTracing', async () => {
    let now = 0;
    const meter = collectingMeter({ clock: { now: () => now } });
    const collector = messageSourceCollector(
      {
        tracer: collectingTracer(),
        meter,
        logger: noopLogger,
        pollTracing: 'off',
        contextGenerator: defaultObservabilityContextGenerator,
        attributeTarget: 'both',
      },
      sourceContext(1),
    );

    await collector.tracePoll(() => {
      now += 123;
      return fetched(1)();
    });

    assertThatMetrics(meter)
      .haveHistogramNamed(EmmettMetrics.consumer.poll.duration.name)
      .recordedTimes(1)
      .hasValue(0.123)
      .hasUnit('s');
  });

  it('works with noop observability', async () => {
    const collector = messageSourceCollector(
      consumerObservability(undefined),
      sourceContext(0),
    );
    await collector.tracePoll(fetched(0));
  });

  it('uses default observability when polling', async () => {
    await given((observability) => {
      setupEmmettObservability({ ...observability, pollTracing: 'active' });
      return messageSourceCollector(
        consumerObservability(undefined),
        sourceContext(1),
      );
    })
      .when((collector) => collector.tracePoll(fetched(3)))
      .then(({ spans }) =>
        spans.hasSingleSpanNamed('emmett.consumer.poll').hasAttributes({
          [A.scope.main]: true,
          [A.consumer.poll.message.count]: 3,
          [A.consumer.processor.count]: 1,
          [M.system.name]: MessagingSystemName,
          [M.operation.type]: 'receive',
        }),
      );
  });
});
