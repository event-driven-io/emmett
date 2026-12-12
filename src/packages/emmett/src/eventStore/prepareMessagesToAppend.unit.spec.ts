import { describe, expect, it } from 'vitest';
import type { Event } from '../typing';
import { prepareMessagesToAppend } from './prepareMessagesToAppend';

describe('prepareMessagesToAppend', () => {
  const fixedNow = new Date('2026-12-09T10:00:00.000Z');
  const fixedClock = { now: () => fixedNow.getTime() };

  it('normalizes kind, schemaVersion, messageId, and timestamp from clock', () => {
    const prepared = prepareMessagesToAppend(
      'shopping_cart-1',
      [{ type: 'ProductItemAdded', data: { productId: 'p-1' } }],
      {
        clock: fixedClock,
        generateMessageId: ({ streamName }) => `${streamName}:msg-1`,
      },
    );

    expect(prepared).toEqual([
      {
        type: 'ProductItemAdded',
        data: { productId: 'p-1' },
        kind: 'Event',
        schemaVersion: 1,
        metadata: {
          messageId: 'shopping_cart-1:msg-1',
          timestamp: fixedNow,
        },
      },
    ]);
  });

  it('preserves caller messageId and valid timestamp without calling generateMessageId', () => {
    let generated = 0;
    const callerTimestamp = new Date('2026-12-01T08:00:00.000Z');

    const prepared = prepareMessagesToAppend(
      'shopping_cart-1',
      [
        {
          type: 'ProductItemAdded',
          data: { productId: 'p-1' },
          metadata: {
            messageId: 'caller-msg-1',
            timestamp: callerTimestamp,
            schemaVersion: 2,
          },
        },
      ],
      {
        clock: fixedClock,
        generateMessageId: () => {
          generated++;
          return 'unused';
        },
      },
    );

    expect(generated).toBe(0);
    expect(prepared).toEqual([
      {
        type: 'ProductItemAdded',
        data: { productId: 'p-1' },
        kind: 'Event',
        schemaVersion: 2,
        metadata: {
          messageId: 'caller-msg-1',
          timestamp: callerTimestamp,
        },
      },
    ]);
  });

  it('downcasts messages before resolving messageId and timestamp', () => {
    type ProductItemAddedV2 = Event<
      'ProductItemAdded',
      { productId: string; quantity: number }
    >;
    type ProductItemAddedV1 = Event<
      'ProductItemAdded',
      { productId: string },
      { messageId: string; timestamp: Date },
      3
    >;
    const downcastTimestamp = new Date('2026-12-02T09:00:00.000Z');

    const prepared = prepareMessagesToAppend<
      ProductItemAddedV2,
      ProductItemAddedV1
    >(
      'shopping_cart-1',
      [{ type: 'ProductItemAdded', data: { productId: 'p-1', quantity: 2 } }],
      {
        clock: fixedClock,
        versioning: {
          downcast: (event: ProductItemAddedV2): ProductItemAddedV1 => ({
            ...event,
            data: { productId: event.data.productId },
            schemaVersion: 3,
            metadata: {
              messageId: 'downcast-msg-1',
              timestamp: downcastTimestamp,
            },
          }),
        },
      },
    );

    expect(prepared).toEqual([
      {
        type: 'ProductItemAdded',
        data: { productId: 'p-1' },
        kind: 'Event',
        schemaVersion: 3,
        metadata: {
          messageId: 'downcast-msg-1',
          timestamp: downcastTimestamp,
        },
      },
    ]);
  });

  it('returns an empty array without reading clock or generating ids for empty input', () => {
    let clockReads = 0;
    let idCalls = 0;

    const prepared = prepareMessagesToAppend('shopping_cart-1', [], {
      clock: {
        now: () => {
          clockReads++;
          return fixedNow.getTime();
        },
      },
      generateMessageId: () => {
        idCalls++;
        return 'unused';
      },
    });

    expect(prepared).toEqual([]);
    expect(clockReads).toBe(0);
    expect(idCalls).toBe(0);
  });
});
