import {
  assertDeepEqual,
  assertEqual,
  assertMatches,
  assertOk,
  ProblemDocument,
} from '@event-driven-io/emmett';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { describe, it } from 'vitest';
import { toWeakETag } from './etag';
import { Conflict, NoContent } from './handler';
import {
  ResponseFromEvents,
  send,
  sendAccepted,
  sendCreated,
  sendNoContent,
  sendProblem,
} from './responses';

type ProductItemAdded = {
  type: 'ProductItemAdded';
  data: { productId: string };
};
type ProductItemOutOfStock = {
  type: 'ProductItemOutOfStock';
  data: { availableQuantity: number };
};
type ShoppingCartEvent = ProductItemAdded | ProductItemOutOfStock;

// Helper: build a one-shot Hono app, call handler with context, return the Response
const withContext = async (
  handler: (c: Context) => Response | Promise<Response>,
  url = 'http://localhost/test',
): Promise<Response> => {
  const app = new Hono();
  const pathname = new URL(url).pathname;
  app.get(pathname, (c) => handler(c));
  return app.fetch(new Request(url));
};

void describe('send', () => {
  void it('sends status code with body when body is provided', async () => {
    const response = await withContext((c) =>
      send(c, 200, { body: { message: 'ok' } }),
    );
    assertEqual(200, response.status);
    assertDeepEqual({ message: 'ok' }, await response.json());
  });

  void it('sends status only when no body', async () => {
    const response = await withContext((c) => send(c, 204));
    assertEqual(204, response.status);
  });

  void it('sets Location header when provided', async () => {
    const response = await withContext((c) =>
      send(c, 200, { location: '/items/1', body: 'x' }),
    );
    assertEqual('/items/1', response.headers.get('location'));
  });

  void it('sets ETag header when provided', async () => {
    const response = await withContext((c) =>
      send(c, 200, { eTag: toWeakETag(42), body: 'x' }),
    );
    assertEqual('W/"42"', response.headers.get('etag'));
  });
});

void describe('ResponseFromEvents', () => {
  void it('uses a numeric success status when no event maps to a failure', async () => {
    const response = await withContext((context) =>
      ResponseFromEvents({
        context,
        events: [
          { type: 'ProductItemAdded', data: { productId: 'product-1' } },
        ],
        success: 202,
      }),
    );

    assertEqual(202, response.status);
  });

  void it('maps a matching event from a complete handler result', async () => {
    const result = {
      events: [
        {
          type: 'ProductItemOutOfStock',
          data: { availableQuantity: 2 },
        },
        { type: 'ProductItemAdded', data: { productId: 'product-1' } },
      ] as ShoppingCartEvent[],
      appendedEvents: [],
      nextExpectedStreamVersion: 4n,
    };

    const response = await withContext((context) => {
      return ResponseFromEvents({
        context,
        events: result,
        success: 204,
        failure: (event) => {
          switch (event.type) {
            case 'ProductItemOutOfStock':
              return Conflict({
                context,
                problemDetails: `Only ${event.data.availableQuantity} items are available`,
              });
          }
          return undefined;
        },
      });
    });

    assertEqual(409, response.status);
    assertMatches(
      {
        status: 409,
        detail: 'Only 2 items are available',
      },
      await response.json(),
    );
  });

  void it('uses the complete result in a success response callback', async () => {
    const result = {
      events: [{ type: 'ProductItemAdded', data: { productId: 'product-1' } }],
      nextExpectedStreamVersion: 4n,
    };
    const response = await withContext((context) =>
      ResponseFromEvents({
        context,
        events: result,
        success: (handled) =>
          NoContent({
            context,
            eTag: toWeakETag(handled.nextExpectedStreamVersion),
          }),
      }),
    );

    assertEqual(204, response.status);
    assertEqual('W/"4"', response.headers.get('etag'));
  });
});

void describe('sendCreated', () => {
  void it('returns 201 with id in body and Location from req.url + createdId', async () => {
    const response = await withContext(
      (c) => sendCreated(c, { createdId: 'abc' }),
      'http://localhost/items',
    );
    assertEqual(201, response.status);
    assertDeepEqual({ id: 'abc' }, await response.json());
    assertOk(response.headers.get('location')?.endsWith('/items/abc'));
  });

  void it('merges extra body fields with id when createdId is given', async () => {
    const response = await withContext((c) =>
      sendCreated(c, { createdId: 'abc', body: { name: 'test' } }),
    );
    assertDeepEqual({ id: 'abc', name: 'test' }, await response.json());
  });

  void it('uses provided url as Location when url is given', async () => {
    const response = await withContext((c) =>
      sendCreated(c, { url: '/custom/url' }),
    );
    assertEqual('/custom/url', response.headers.get('location'));
  });

  void it('uses body as-is when url is provided without createdId', async () => {
    const response = await withContext((c) =>
      sendCreated(c, { url: '/custom/url', body: { name: 'test' } }),
    );
    assertDeepEqual({ name: 'test' }, await response.json());
  });

  void it('uses provided url and sets id in body when both url and createdId are given', async () => {
    const response = await withContext((c) =>
      sendCreated(c, { url: '/custom/url', createdId: 'abc' }),
    );
    assertEqual('/custom/url', response.headers.get('location'));
    assertDeepEqual({ id: 'abc' }, await response.json());
  });

  void it('sets ETag header when provided', async () => {
    const response = await withContext((c) =>
      sendCreated(c, { createdId: 'abc', eTag: toWeakETag(1) }),
    );
    assertEqual('W/"1"', response.headers.get('etag'));
  });
});

void describe('sendAccepted', () => {
  void it('returns 202 with Location header and no body', async () => {
    const response = await withContext((c) =>
      sendAccepted(c, { location: '/items/123' }),
    );
    assertEqual(202, response.status);
    assertEqual('/items/123', response.headers.get('location'));
  });

  void it('returns 202 with body and Location header', async () => {
    const response = await withContext((c) =>
      sendAccepted(c, { location: '/items/123', body: { status: 'pending' } }),
    );
    assertEqual(202, response.status);
    assertDeepEqual({ status: 'pending' }, await response.json());
    assertEqual('/items/123', response.headers.get('location'));
  });
});

void describe('sendNoContent', () => {
  void it('returns 204 with no body', async () => {
    const response = await withContext((c) => sendNoContent(c));
    assertEqual(204, response.status);
  });

  void it('sets ETag header when provided', async () => {
    const response = await withContext((c) =>
      sendNoContent(c, { eTag: toWeakETag(5) }),
    );
    assertEqual('W/"5"', response.headers.get('etag'));
  });

  void it('sets Location header when provided', async () => {
    const response = await withContext((c) =>
      sendNoContent(c, { location: '/items/1' }),
    );
    assertEqual('/items/1', response.headers.get('location'));
  });
});

void describe('sendProblem', () => {
  void it('returns given status code with problem+json content type', async () => {
    const response = await withContext((c) =>
      sendProblem(c, 400, { problemDetails: 'Bad input' }),
    );
    assertEqual(400, response.status);
    assertOk(
      response.headers
        .get('content-type')
        ?.includes('application/problem+json'),
    );
  });

  void it('builds ProblemDocument from problemDetails string', async () => {
    const response = await withContext((c) =>
      sendProblem(c, 422, { problemDetails: 'Validation failed' }),
    );
    assertMatches(
      {
        detail: 'Validation failed',
        status: 422,
      },
      await response.json(),
    );
  });

  void it('uses provided ProblemDocument directly', async () => {
    const problem = new ProblemDocument({
      type: 'https://example.com/not-found',
      title: 'Not Found',
      status: 404,
    });
    const response = await withContext((c) => sendProblem(c, 404, { problem }));
    assertMatches(
      {
        type: 'https://example.com/not-found',
        title: 'Not Found',
        status: 404,
      },
      await response.json(),
    );
  });

  void it('uses default options when none are provided', async () => {
    const response = await withContext((c) => sendProblem(c, 500));
    assertEqual(500, response.status);
    assertOk(
      response.headers
        .get('content-type')
        ?.includes('application/problem+json'),
    );
    assertMatches(
      {
        detail: 'Error occured!',
        status: 500,
      },
      await response.json(),
    );
  });

  void it('sets Location header when provided', async () => {
    const response = await withContext((c) =>
      sendProblem(c, 400, { problemDetails: 'Bad input', location: '/help' }),
    );
    assertEqual('/help', response.headers.get('location'));
  });

  void it('sets ETag header when provided', async () => {
    const response = await withContext((c) =>
      sendProblem(c, 409, { problemDetails: 'Conflict', eTag: toWeakETag(3) }),
    );
    assertEqual('W/"3"', response.headers.get('etag'));
  });
});
