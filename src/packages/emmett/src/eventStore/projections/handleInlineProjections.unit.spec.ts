import {
  ObservabilityScope,
  ObservabilitySpec,
} from '@event-driven-io/almanac';
import { describe, expect, it } from 'vitest';
import { EmmettAttributes } from '../../observability';
import { bigIntProcessorCheckpoint } from '../../processors/checkpoints';
import type { ProjectionDefinition } from '../../projections';
import type { Event, ReadEvent } from '../../typing';
import { handleInlineProjections } from './handleInlineProjections';

const A = EmmettAttributes;
const given = ObservabilitySpec.for();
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

describe('shared inline projection execution', () => {
  it('runs matching projections in order with only their matching events and their own scopes', async () => {
    // Given
    const calls: string[] = [];
    const projections = [
      { name: 'items', version: 2, canHandle: ['ItemAdded'] },
      { name: 'unmatched', canHandle: ['CartClosed'] },
      { name: 'carts', canHandle: ['CartOpened'] },
    ];
    await given((config) => ObservabilityScope(config))
      .when((observability) =>
        observability.startScope('batch', (scope) =>
          // When
          handleInlineProjections({
            projections,
            events,
            observabilityScope: scope,
            partition: 'tenant',
            handle: async (projection, matching, child) => {
              calls.push(`start:${projection.name}`);
              expect(matching).toEqual(
                projection.name === 'items'
                  ? [events[0], events[2]]
                  : [events[1]],
              );
              await child.scope(`app.${projection.name}`, () =>
                Promise.resolve(),
              );
              calls.push(`end:${projection.name}`);
            },
          }),
        ),
      )
      .then(({ spans }) => {
        // Then
        expect(calls).toEqual([
          'start:items',
          'end:items',
          'start:carts',
          'end:carts',
        ]);
        for (const [name, version, count] of [
          ['items', 2, 2],
          ['carts', 1, 1],
        ] as const) {
          spans
            .hasSingleSpanNamed('batch')
            .hasChildNamed(`projection.handle.${name}`)
            .hasNoError()
            .hasAttributes({
              [A.projection.name]: name,
              [A.projection.version]: version,
              [A.projection.partition]: 'tenant',
              [A.projection.handlingType]: 'inline',
              [A.projection.eventCount]: count,
            })
            .hasChildNamed(`app.${name}`)
            .hasNoError();
        }
        spans.haveSpansNamed('projection.handle.unmatched').hasCount(0);
        spans
          .hasSingleSpanNamed('batch')
          .hasAttribute(A.projection.name, undefined);
      });
  });

  for (const batch of [[], [events[1]!]]) {
    it(`does not invoke handlers or create projection spans for ${batch.length === 0 ? 'an empty' : 'an unmatched'} batch`, async () => {
      // Given
      let calls = 0;
      await given((config) => ObservabilityScope(config))
        .when((observability) =>
          observability.startScope('batch', (scope) =>
            // When
            handleInlineProjections({
              projections: [{ name: 'items', canHandle: ['ItemAdded'] }],
              events: batch,
              observabilityScope: scope,
              handle: () => {
                calls++;
              },
            }),
          ),
        )
        .then(({ spans }) => {
          // Then
          expect(calls).toBe(0);
          spans.haveSpansNamed('projection.handle.items').hasCount(0);
        });
    });
  }

  it('propagates the original error and stops later projections', async () => {
    // Given
    const failure = new Error('projection failed');
    const calls: string[] = [];
    await given((config) => ObservabilityScope(config))
      .when((observability) =>
        observability.startScope('batch', (scope) =>
          // When
          handleInlineProjections({
            projections: ['first', 'failing', 'later'].map((name) => ({
              name,
              canHandle: ['ItemAdded'],
            })),
            events,
            observabilityScope: scope,
            handle: (projection) => {
              calls.push(projection.name);
              if (projection.name === 'failing') throw failure;
            },
          }),
        ),
      )
      .thenThrows(({ error, spans }) => {
        // Then
        expect(error).toBe(failure);
        expect(calls).toEqual(['first', 'failing']);
        spans.hasSingleSpanNamed('projection.handle.first').hasNoError();
        spans
          .hasSingleSpanNamed('batch')
          .hasError(failure)
          .hasChildNamed('projection.handle.failing')
          .hasError(failure);
        spans.haveSpansNamed('projection.handle.later').hasCount(0);
      });
  });

  it('allows the storage operation to extend telemetry and skip an attempt without stopping the next projection', async () => {
    // Given
    const handled: string[] = [];
    const projections: Pick<ProjectionDefinition, 'name' | 'canHandle'>[] = [
      { canHandle: ['ItemAdded'] },
      { name: 'next', canHandle: ['ItemAdded'] },
    ];
    await given((config) => ObservabilityScope(config))
      .when((observability) =>
        observability.startScope('batch', (scope) =>
          // When
          handleInlineProjections({
            projections,
            events,
            observabilityScope: scope,
            handle: (projection, _events, child) => {
              if (!projection.name) {
                child.setAttributes(
                  { 'storage.outcome': 'skip' },
                  { target: 'currentSpan' },
                );
                child.meter.counter('storage.skips').add(1);
                return;
              }
              handled.push(projection.name);
            },
          }),
        ),
      )
      .then(({ spans, metrics }) => {
        // Then
        expect(handled).toEqual(['next']);
        spans
          .hasSingleSpanNamed('projection.handle.unnamed')
          .hasNoError()
          .hasAttribute('storage.outcome', 'skip');
        spans
          .hasSingleSpanNamed('projection.handle.next')
          .hasNoError()
          .hasAttribute('storage.outcome', undefined);
        spans
          .hasSingleSpanNamed('batch')
          .hasAttribute('storage.outcome', undefined);
        metrics.haveCounterNamed('storage.skips').recordedTimes(1).hasValue(1);
      });
  });
});
