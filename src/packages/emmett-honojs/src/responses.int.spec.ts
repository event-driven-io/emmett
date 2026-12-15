import {
  assertEqual,
  assertMatches,
  type Event,
} from '@event-driven-io/emmett';
import { Hono } from 'hono';
import { describe, it } from 'vitest';
import {
  Conflict,
  NoContent,
  ResponseFromEvents,
  sendResponseFromEvents,
  toWeakETag,
} from '.';

type ProductItemAdded = Event<'ProductItemAdded', { productId: string }>;
type ProductItemOutOfStock = Event<
  'ProductItemOutOfStock',
  { availableQuantity: number }
>;
type ShoppingCartEvent = ProductItemAdded | ProductItemOutOfStock;

const successfulResult = {
  events: [
    { type: 'ProductItemAdded', data: { productId: 'product-1' } },
  ] as ShoppingCartEvent[],
  nextExpectedStreamVersion: 4n,
};
const rejectedResult = {
  events: [
    { type: 'ProductItemOutOfStock', data: { availableQuantity: 2 } },
    { type: 'ProductItemAdded', data: { productId: 'product-1' } },
  ] as ShoppingCartEvent[],
};

const application = new Hono();
// #region hono-response-from-events-route
application.get('/success', (context) =>
  ResponseFromEvents({
    context,
    events: successfulResult,
    success: (result) =>
      NoContent({
        context,
        eTag: toWeakETag(result.nextExpectedStreamVersion),
      }),
  }),
);
application.get('/failure', (context) =>
  ResponseFromEvents({
    context,
    events: rejectedResult,
    failure: (event) =>
      event.type === 'ProductItemOutOfStock'
        ? Conflict({
            context,
            problemDetails: `Only ${event.data.availableQuantity} items are available`,
          })
        : undefined,
  }),
);
// #endregion hono-response-from-events-route
application.get('/numeric', (context) =>
  ResponseFromEvents({
    context,
    events: successfulResult.events,
    success: 202,
  }),
);
application.get('/default', (context) =>
  ResponseFromEvents({ context, events: successfulResult.events }),
);
application.get('/numeric-failure', (context) =>
  ResponseFromEvents({
    context,
    events: rejectedResult,
    failure: (event) =>
      event.type === 'ProductItemOutOfStock' ? 409 : undefined,
  }),
);
application.get('/send', (context) =>
  sendResponseFromEvents(context, {
    events: successfulResult.events,
    success: 204,
  }),
);

describe('ResponseFromEvents Hono integration', () => {
  it('returns a success response', async () => {
    const response = await application.request('/success');

    assertEqual(204, response.status);
    assertEqual('W/"4"', response.headers.get('etag'));
  });

  it('maps a failure that is not the last produced event', async () => {
    const response = await application.request('/failure');

    assertEqual(409, response.status);
    assertMatches(
      {
        status: 409,
        detail: 'Only 2 items are available',
      },
      await response.json(),
    );
  });

  it('accepts a numeric success status', async () => {
    assertEqual(202, (await application.request('/numeric')).status);
  });

  it('defaults the success response to no content', async () => {
    assertEqual(204, (await application.request('/default')).status);
  });

  it('accepts a numeric failure status', async () => {
    assertEqual(409, (await application.request('/numeric-failure')).status);
  });

  it('supports the imperative send path', async () => {
    assertEqual(204, (await application.request('/send')).status);
  });
});
