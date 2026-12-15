import {
  assertDeepEqual,
  assertEqual,
  assertMatches,
  assertOk,
  ProblemDocument,
} from '@event-driven-io/emmett';
import type { Response } from 'express';
import { beforeEach, describe, it, vi } from 'vitest';
import { toWeakETag } from './etag';
import { Conflict, NoContent, on } from './handler';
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

// Minimal mock of Express Response
const mockResponse = () => {
  const res = {
    statusCode: 0,
    headers: {} as Record<string, string>,
    body: undefined as unknown,
    setHeader: vi.fn((name: string, value: string) => {
      res.headers[name.toLowerCase()] = value;
    }),
    send: vi.fn((body: unknown) => {
      res.body = body;
    }),
    sendStatus: vi.fn((code: number) => {
      res.statusCode = code;
    }),
    json: vi.fn((body: unknown) => {
      res.body = body;
    }),
    req: { url: '/items' } as Express.Request & { url: string },
  } as unknown as Response & {
    headers: Record<string, string>;
    body: unknown;
  };
  return res;
};

void describe('send', () => {
  void it('sends status code with body when body is provided', () => {
    const res = mockResponse();
    send(res, 200, { body: { message: 'ok' } });
    assertEqual(200, res.statusCode);
    assertDeepEqual({ message: 'ok' }, res.body);
  });

  void it('sends status only when no body', () => {
    const res = mockResponse();
    send(res, 204);
    assertEqual(204, res.statusCode);
  });

  void it('sets Location header when provided', () => {
    const res = mockResponse();
    send(res, 200, { location: '/items/1', body: 'x' });
    assertEqual('/items/1', res.headers['location']);
  });

  void it('sets ETag header when provided', () => {
    const res = mockResponse();
    send(res, 200, { eTag: toWeakETag(42), body: 'x' });
    assertEqual('W/"42"', res.headers['etag']);
  });
});

void describe('ResponseFromEvents', () => {
  void it('returns the HttpResponse expected by on', async () => {
    const res = mockResponse();

    const route = on(() =>
      ResponseFromEvents({
        events: [
          { type: 'ProductItemAdded', data: { productId: 'product-1' } },
        ],
        success: 202,
      }),
    );
    await route({} as never, res, vi.fn());

    assertEqual(202, res.statusCode);
  });

  void it('maps a matching event from a complete handler result', () => {
    const res = mockResponse();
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

    const selectResponse = () => {
      // #region express-command-result-response
      return ResponseFromEvents({
        events: result,
        success: 204,
        failure: (event) => {
          switch (event.type) {
            case 'ProductItemOutOfStock':
              return Conflict({
                problemDetails: `Only ${event.data.availableQuantity} items are available`,
              });
          }
          return undefined;
        },
      });
      // #endregion express-command-result-response
    };
    const response = selectResponse();

    response(res);

    assertEqual(409, res.statusCode);
    assertMatches(
      {
        status: 409,
        detail: 'Only 2 items are available',
      },
      res.body,
    );
  });

  void it('uses the complete result in a success response callback', () => {
    const res = mockResponse();
    const result = {
      events: [{ type: 'ProductItemAdded', data: { productId: 'product-1' } }],
      nextExpectedStreamVersion: 4n,
    };

    ResponseFromEvents({
      events: result,
      success: (handled) =>
        NoContent({
          eTag: toWeakETag(handled.nextExpectedStreamVersion),
        }),
    })(res);

    assertEqual(204, res.statusCode);
    assertEqual('W/"4"', res.headers['etag']);
  });
});

void describe('sendCreated', () => {
  let res: ReturnType<typeof mockResponse>;

  beforeEach(() => {
    res = mockResponse();
  });

  void it('returns 201 with id in body and Location from req.url + createdId', () => {
    sendCreated(res, { createdId: 'abc' });
    assertEqual(201, res.statusCode);
    assertDeepEqual({ id: 'abc' }, res.body);
    assertEqual('/items/abc', res.headers['location']);
  });

  void it('merges extra body fields with id when createdId is given', () => {
    sendCreated(res, { createdId: 'abc', body: { name: 'test' } });
    assertDeepEqual({ id: 'abc', name: 'test' }, res.body);
  });

  void it('uses provided url as Location when url is given', () => {
    sendCreated(res, { url: '/custom/url' });
    assertEqual('/custom/url', res.headers['location']);
  });

  void it('uses body as-is when url is provided without createdId', () => {
    sendCreated(res, { url: '/custom/url', body: { name: 'test' } });
    assertDeepEqual({ name: 'test' }, res.body);
  });

  void it('uses provided url and sets id in body when both url and createdId are given', () => {
    sendCreated(res, { url: '/custom/url', createdId: 'abc' });
    assertEqual('/custom/url', res.headers['location']);
    assertDeepEqual({ id: 'abc' }, res.body);
  });

  void it('sets ETag header when provided', () => {
    sendCreated(res, { createdId: 'abc', eTag: toWeakETag(1) });
    assertEqual('W/"1"', res.headers['etag']);
  });
});

void describe('sendAccepted', () => {
  void it('returns 202 with Location header and no body', () => {
    const res = mockResponse();
    sendAccepted(res, { location: '/items/123' });
    assertEqual(202, res.statusCode);
    assertEqual('/items/123', res.headers['location']);
  });

  void it('returns 202 with body and Location header', () => {
    const res = mockResponse();
    sendAccepted(res, { location: '/items/123', body: { status: 'pending' } });
    assertEqual(202, res.statusCode);
    assertDeepEqual({ status: 'pending' }, res.body);
    assertEqual('/items/123', res.headers['location']);
  });
});

void describe('sendNoContent', () => {
  void it('returns 204 with no body', () => {
    const res = mockResponse();
    sendNoContent(res);
    assertEqual(204, res.statusCode);
  });

  void it('sets ETag header when provided', () => {
    const res = mockResponse();
    sendNoContent(res, { eTag: toWeakETag(5) });
    assertEqual('W/"5"', res.headers['etag']);
  });

  void it('sets Location header when provided', () => {
    const res = mockResponse();
    sendNoContent(res, { location: '/items/1' });
    assertEqual('/items/1', res.headers['location']);
  });
});

void describe('sendProblem', () => {
  void it('returns given status code with problem+json content type', () => {
    const res = mockResponse();
    sendProblem(res, 400, { problemDetails: 'Bad input' });
    assertEqual(400, res.statusCode);
    assertEqual('application/problem+json', res.headers['content-type']);
  });

  void it('builds ProblemDocument from problemDetails string', () => {
    const res = mockResponse();
    sendProblem(res, 422, { problemDetails: 'Validation failed' });
    assertMatches({ detail: 'Validation failed', status: 422 }, res.body);
  });

  void it('uses provided ProblemDocument directly', () => {
    const res = mockResponse();
    const problem = new ProblemDocument({
      type: 'https://example.com/not-found',
      title: 'Not Found',
      status: 404,
    });
    sendProblem(res, 404, { problem });
    assertOk(res.body === problem);
  });

  void it('uses default options when none are provided', () => {
    const res = mockResponse();
    sendProblem(res, 500);
    assertEqual(500, res.statusCode);
    assertEqual('application/problem+json', res.headers['content-type']);
    assertMatches({ detail: 'Error occured!', status: 500 }, res.body);
  });

  void it('sets Location header when provided', () => {
    const res = mockResponse();
    sendProblem(res, 400, { problemDetails: 'Bad input', location: '/help' });
    assertEqual('/help', res.headers['location']);
  });

  void it('sets ETag header when provided', () => {
    const res = mockResponse();
    sendProblem(res, 409, { problemDetails: 'Conflict', eTag: toWeakETag(3) });
    assertEqual('W/"3"', res.headers['etag']);
  });
});
