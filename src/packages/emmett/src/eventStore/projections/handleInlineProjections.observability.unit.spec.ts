import { counterDefinition } from '../../observability';
import { EmmettTelemetryNaming } from '../../observability/attributes';
import {
  ObservabilityScope,
  ObservabilitySpec,
  spanDefinition,
} from '@event-driven-io/almanac';
import { describe, expect, it } from 'vitest';
import { MessagingAttributes } from '@event-driven-io/almanac';
import { EmmettAttributes, MessagingSystemName } from '../../observability';
import { bigIntProcessorCheckpoint } from '../../processors/checkpoints';
import type { ProjectionDefinition } from '../../projections';
import type { Event, ReadEvent } from '../../typing';
import { handleInlineProjections } from './handleInlineProjections';

const naming = {
  ...EmmettTelemetryNaming,
  externalNames: [
    'almanac.scope.main',
    'app.handle',
    'test.append',
    'test.batch',
    'storage.outcome',
    'storage.skips',
  ],
};

const A = EmmettAttributes;
const given = ObservabilitySpec.for({ naming });
const events: ReadEvent<Event>[] = ['ItemAdded', 'CartOpened', 'ItemAdded'].map(
  (type, index) => ({
    type,
    data: {},
    kind: 'Event',
    schemaVersion: 1,
    metadata: {
      messageId: `message-${index}`,
      streamName: 'cart-1',
      streamPosition: BigInt(index + 1),
      checkpoint: bigIntProcessorCheckpoint(BigInt(index + 1)),
    },
  }),
);

describe('inline projection observability', () => {
  it("writes Emmett id names on a projection span under a caller's scope with the default prefix", async () => {
    await ObservabilitySpec.for()((config) => ObservabilityScope(config))
      .when((observability) =>
        observability.startScope(
          spanDefinition('test.append'),
          (scope) =>
            handleInlineProjections({
              projections: [{ name: 'carts', canHandle: ['CartOpened'] }],
              events,
              streamName: 'cart-1',
              observabilityScope: scope,
              handle: () => undefined,
            }),
          { context: { correlationId: 'corr-1' } },
        ),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed('emmett.projection.handle carts')
          .hasAttributes({
            [EmmettAttributes.message.correlationId]: 'corr-1',
            'almanac.message.correlation_id': undefined,
          });
      });
  });

  it('creates no projection scope when no projections are registered', async () => {
    // Given
    await given((config) =>
      ObservabilityScope({ ...config, attributePrefix: 'emmett' }),
    )
      .when((observability, { tracer }) =>
        observability
          .startScope(spanDefinition('test.append'), (scope) =>
            // When
            handleInlineProjections({
              projections: [],
              events,
              streamName: 'cart-1',
              observabilityScope: scope,
              handle: () => undefined,
            }),
          )
          .then(() => tracer.spans.map(({ name }) => name)),
      )
      .then(({ result }) => {
        // Then
        expect(result).toEqual(['test.append']);
      });
  });

  it('nests a scope for each projection directly beneath the append scope, with stream and projection attributes', async () => {
    // Given
    const projections = [
      { name: 'items', version: 2, canHandle: ['ItemAdded'] },
      { name: 'unmatched', canHandle: ['CartClosed'] },
      { name: 'carts', canHandle: ['CartOpened'] },
    ];
    await given((config) =>
      ObservabilityScope({ ...config, attributePrefix: 'emmett' }),
    )
      .when((observability) =>
        observability.startScope(spanDefinition('test.batch'), (scope) =>
          // When
          handleInlineProjections({
            projections,
            events,
            observabilityScope: scope,
            streamName: 'cart-1',
            partition: 'tenant',
            handle: async (projection, _matching, child) => {
              await child.scope(
                spanDefinition('app.handle', { requiresTarget: true }),
                () => Promise.resolve(),
                { target: projection.name },
              );
            },
          }),
        ),
      )
      .then(({ spans }) => {
        // Then
        for (const [name, version, count] of [
          ['items', 2, 2],
          ['carts', 1, 1],
        ] as const) {
          spans
            .hasSingleSpanNamed('test.batch')
            .hasChildNamed(`emmett.projection.handle ${name}`)
            .hasNoError()
            .hasAttributes({
              [A.projection.name]: name,
              [A.projection.version]: version,
              [A.projection.partition]: 'tenant',
              [A.projection.handlingType]: 'inline',
              [A.projection.eventCount]: count,
              [A.stream.name]: 'cart-1',
              [MessagingAttributes.operation.type]: 'process',
              [MessagingAttributes.destination.name]: 'cart-1',
              [MessagingAttributes.system.name]: MessagingSystemName,
            })
            .hasChildNamed(`app.handle ${name}`)
            .hasNoError();
        }
        spans.haveSpansNamed('emmett.projection.handle unmatched').hasCount(0);
        spans
          .hasSingleSpanNamed('test.batch')
          .hasAttribute(A.projection.name, undefined);
      });
  });

  for (const batch of [[], [events[1]!]]) {
    it(`does not create projection spans for ${batch.length === 0 ? 'an empty' : 'an unmatched'} batch`, async () => {
      // Given
      await given((config) =>
        ObservabilityScope({ ...config, attributePrefix: 'emmett' }),
      )
        .when((observability) =>
          observability.startScope(spanDefinition('test.batch'), (scope) =>
            // When
            handleInlineProjections({
              projections: [{ name: 'items', canHandle: ['ItemAdded'] }],
              events: batch,
              observabilityScope: scope,
              streamName: 'cart-1',
              handle: () => undefined,
            }),
          ),
        )
        .then(({ spans }) => {
          // Then
          spans.haveSpansNamed('emmett.projection.handle items').hasCount(0);
        });
    });
  }

  it('records handler failure on the projection and parent spans', async () => {
    // Given
    const failure = new Error('projection failed');
    await given((config) =>
      ObservabilityScope({ ...config, attributePrefix: 'emmett' }),
    )
      .when((observability) =>
        observability.startScope(spanDefinition('test.batch'), (scope) =>
          // When
          handleInlineProjections({
            projections: ['first', 'failing', 'later'].map((name) => ({
              name,
              canHandle: ['ItemAdded'],
            })),
            events,
            observabilityScope: scope,
            streamName: 'cart-1',
            handle: (projection) => {
              if (projection.name === 'failing') throw failure;
            },
          }),
        ),
      )
      .thenThrows(({ error, spans }) => {
        // Then
        expect(error).toBe(failure);
        spans.hasSingleSpanNamed('emmett.projection.handle first').hasNoError();
        spans
          .hasSingleSpanNamed('test.batch')
          .hasError(failure)
          .hasChildNamed('emmett.projection.handle failing')
          .hasError(failure);
        spans.haveSpansNamed('emmett.projection.handle later').hasCount(0);
      });
  });

  it('isolates storage-specific attributes and records its metric on the individual projection scope', async () => {
    // Given
    const projections: Pick<ProjectionDefinition, 'name' | 'canHandle'>[] = [
      { canHandle: ['ItemAdded'] },
      { name: 'next', canHandle: ['ItemAdded'] },
    ];
    await given((config) =>
      ObservabilityScope({ ...config, attributePrefix: 'emmett' }),
    )
      .when((observability) =>
        observability.startScope(spanDefinition('test.batch'), (scope) =>
          // When
          handleInlineProjections({
            projections,
            events,
            observabilityScope: scope,
            streamName: 'cart-1',
            handle: (projection, _events, child) => {
              if (!projection.name) {
                child.setAttributes(
                  { 'storage.outcome': 'skip' },
                  { target: 'currentSpan' },
                );
                child.meter
                  .counter(
                    counterDefinition('storage.skips', { unit: '{item}' }),
                  )
                  .add(1);
                return;
              }
            },
          }),
        ),
      )
      .then(({ spans, metrics }) => {
        // Then
        spans
          .hasSingleSpanNamed('emmett.projection.handle unnamed')
          .hasNoError()
          .hasAttribute('storage.outcome', 'skip');
        spans
          .hasSingleSpanNamed('emmett.projection.handle next')
          .hasNoError()
          .hasAttribute('storage.outcome', undefined);
        spans
          .hasSingleSpanNamed('test.batch')
          .hasAttribute('storage.outcome', undefined);
        metrics.haveCounterNamed('storage.skips').recordedTimes(1).hasValue(1);
      });
  });
});
