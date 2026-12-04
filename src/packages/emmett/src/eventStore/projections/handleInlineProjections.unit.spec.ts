import { noopScope } from '@event-driven-io/almanac';
import { describe, expect, it } from 'vitest';
import { bigIntProcessorCheckpoint } from '../../processors/checkpoints';
import type { Event, ReadEvent } from '../../typing';
import { handleInlineProjections } from './handleInlineProjections';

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

describe('inline projection execution', () => {
  it('delivers only matching events to each matching projection in registration order', async () => {
    // Given
    const handled: { name: string; events: ReadEvent<Event>[] }[] = [];

    // When
    await handleInlineProjections({
      projections: [
        { name: 'items', canHandle: ['ItemAdded'] },
        { name: 'unmatched', canHandle: ['CartClosed'] },
        { name: 'carts', canHandle: ['CartOpened'] },
      ],
      events,
      observabilityScope: noopScope,
      handle: (projection, matchingEvents) => {
        handled.push({ name: projection.name, events: matchingEvents });
      },
    });

    // Then
    expect(handled).toEqual([
      { name: 'items', events: [events[0], events[2]] },
      { name: 'carts', events: [events[1]] },
    ]);
  });

  it('waits for one projection to complete before starting the next', async () => {
    // Given
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const handled: string[] = [];

    // When
    const execution = handleInlineProjections({
      projections: ['first', 'second'].map((name) => ({
        name,
        canHandle: ['ItemAdded'],
      })),
      events,
      observabilityScope: noopScope,
      handle: async (projection) => {
        handled.push(projection.name);
        if (projection.name === 'first') {
          started.resolve();
          await release.promise;
        }
      },
    });
    await started.promise;
    const handledBeforeRelease = [...handled];
    release.resolve();
    await execution;

    // Then
    expect(handledBeforeRelease).toEqual(['first']);
    expect(handled).toEqual(['first', 'second']);
  });

  for (const batch of [[], [events[1]!]]) {
    it(`does not invoke handlers for ${batch.length === 0 ? 'an empty' : 'an unmatched'} batch`, async () => {
      // Given
      const handled: string[] = [];

      // When
      await handleInlineProjections({
        projections: [{ name: 'items', canHandle: ['ItemAdded'] }],
        events: batch,
        observabilityScope: noopScope,
        handle: (projection) => {
          handled.push(projection.name);
        },
      });

      // Then
      expect(handled).toEqual([]);
    });
  }

  it('does not invoke a handler when no projections are registered', async () => {
    // Given
    const handled: string[] = [];

    // When
    await handleInlineProjections({
      projections: [],
      events,
      observabilityScope: noopScope,
      handle: () => {
        handled.push('unexpected');
      },
    });

    // Then
    expect(handled).toEqual([]);
  });

  for (const asynchronous of [false, true]) {
    it(`propagates the original ${asynchronous ? 'asynchronous' : 'synchronous'} error and stops later projections`, async () => {
      // Given
      const failure = new Error('projection failed');
      const handled: string[] = [];

      // When
      const execution = handleInlineProjections({
        projections: ['first', 'failing', 'later'].map((name) => ({
          name,
          canHandle: ['ItemAdded'],
        })),
        events,
        observabilityScope: noopScope,
        handle: (projection) => {
          handled.push(projection.name);
          if (projection.name !== 'failing') return;
          if (asynchronous) return Promise.reject(failure);
          throw failure;
        },
      });

      // Then
      await expect(execution).rejects.toBe(failure);
      expect(handled).toEqual(['first', 'failing']);
    });
  }
});
