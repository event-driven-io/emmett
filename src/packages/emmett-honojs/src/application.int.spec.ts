import type { ProblemDocument } from '@event-driven-io/emmett';
import {
  assertDeepEqual,
  assertEqual,
  assertNotEmptyString,
  assertOk,
  logger,
  setupEmmettObservability,
  type LogEvent,
} from '@event-driven-io/emmett';
import { trace, type Span } from '@opentelemetry/api';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, it, vi, onTestFinished } from 'vitest';
import {
  configureApplication,
  getApplication,
  NotFound,
  OK,
  registerWebApi,
  startAPI,
  type WebApiSetup,
} from '.';

const echoBodyApi: WebApiSetup = (router) => {
  router.post('/echo', async (context) => {
    const body: unknown = await context.req.json().catch(() => null);
    return context.json({ body });
  });
};

const productApi: WebApiSetup = (router) => {
  router.get('/products/:productId', (context: Context) => {
    const productId = context.req.param('productId');

    return productId === 'missing'
      ? NotFound({
          context,
          problemDetails: `Product ${productId} was not found`,
        })
      : OK({ context, body: { productId, available: true } });
  });
};

// #region query-read-model-route
type ShoppingCartDetails = {
  shoppingCartId: string;
  status: 'Opened' | 'Confirmed';
  productItemsCount: number;
};

const shoppingCartDetails = new Map<string, ShoppingCartDetails>([
  [
    'cart-1',
    {
      shoppingCartId: 'cart-1',
      status: 'Opened',
      productItemsCount: 2,
    },
  ],
]);

const shoppingCartDetailsApi: WebApiSetup = (router) => {
  router.get('/shopping-carts/:shoppingCartId', (context: Context) => {
    const shoppingCartId = assertNotEmptyString(
      context.req.param('shoppingCartId'),
    );
    const result = shoppingCartDetails.get(shoppingCartId);

    return result === undefined
      ? NotFound({
          context,
          problemDetails: `Shopping cart ${shoppingCartId} was not found`,
        })
      : OK({ context, body: result });
  });
};
// #endregion query-read-model-route

const asyncErrorApi: WebApiSetup = (router) => {
  router.get('/async-error', async () => {
    await Promise.resolve();
    throw new Error('Application failed');
  });
};

void describe('registerWebApi', () => {
  void it('registers API routes on and returns the provided application', async () => {
    const application = new Hono();

    const registered = registerWebApi(application, [
      (router) => router.get('/orders', (context) => context.body(null, 204)),
    ]);

    assertOk(registered === application);

    const response = await application.request('/orders');
    assertEqual(204, response.status);
  });

  void it('runs an API setup using response helpers', async () => {
    const application = new Hono();

    registerWebApi(application, [productApi]);

    const response = await application.request('/products/product-1');
    assertEqual(200, response.status);
    assertDeepEqual(
      {
        productId: 'product-1',
        available: true,
      },
      await response.json(),
    );

    const missingResponse = await application.request('/products/missing');
    assertEqual(404, missingResponse.status);
    assertEqual(
      'Product missing was not found',
      ((await missingResponse.json()) as ProblemDocument).detail,
    );
  });

  void it('runs a query route against a read model', async () => {
    const application = new Hono();

    registerWebApi(application, [shoppingCartDetailsApi]);

    const response = await application.request('/shopping-carts/cart-1');
    assertEqual(200, response.status);
    assertDeepEqual(
      {
        shoppingCartId: 'cart-1',
        status: 'Opened',
        productItemsCount: 2,
      },
      await response.json(),
    );

    const missingResponse = await application.request(
      '/shopping-carts/missing',
    );
    assertEqual(404, missingResponse.status);
  });

  void it('composes caller-owned infrastructure and middleware around API routes', async () => {
    // #region route-only-registration
    const application = new Hono();

    application.get('/health', (context) => {
      return context.json({ status: 'ok' });
    });
    application.use('*', async (context, next) => {
      if (context.req.header('authorization') !== 'Bearer valid-token') {
        return context.body(null, 401);
      }
      await next();
      return;
    });

    registerWebApi(application, [echoBodyApi, asyncErrorApi]);

    application.onError((error, context) => {
      return context.json(
        { detail: error instanceof Error ? error.message : 'Unknown error' },
        500,
      );
    });
    // #endregion route-only-registration

    const healthResponse = await application.request('/health');
    assertEqual(200, healthResponse.status);

    const unauthorizedResponse = await application.request('/echo', {
      method: 'POST',
      body: JSON.stringify({ productId: 'shoes' }),
      headers: { 'Content-Type': 'application/json' },
    });
    assertEqual(401, unauthorizedResponse.status);

    const bodyResponse = await application.request('/echo', {
      method: 'POST',
      body: JSON.stringify({ productId: 'shoes' }),
      headers: {
        Authorization: 'Bearer valid-token',
        'Content-Type': 'application/json',
      },
    });
    assertDeepEqual(
      {
        productId: 'shoes',
      },
      ((await bodyResponse.json()) as { body: unknown }).body,
    );

    const errorResponse = await application.request('/async-error', {
      headers: { Authorization: 'Bearer valid-token' },
    });
    assertEqual(500, errorResponse.status);
    assertDeepEqual(
      {
        detail: 'Application failed',
      },
      await errorResponse.json(),
    );
  });

  void it('does not add generated ETags', async () => {
    const application = new Hono();
    registerWebApi(application, [
      (router) => router.get('/body', (context) => context.text('body')),
    ]);

    const response = await application.request('/body');

    assertEqual(null, response.headers.get('etag'));
  });
});

void describe('configureApplication', () => {
  void it('applies the default Emmett setup to and returns an existing application', async () => {
    const application = new Hono();

    application.get('/health', (context) => {
      return context.json({ status: 'ok' });
    });

    const configured = configureApplication(application, {
      apis: [echoBodyApi],
    });

    assertOk(configured === application);
    assertEqual(200, (await application.request('/health')).status);
    const response = await application.request('/echo', {
      method: 'POST',
      body: JSON.stringify({ productId: 'shoes' }),
      headers: { 'Content-Type': 'application/json' },
    });

    assertDeepEqual(
      {
        productId: 'shoes',
      },
      ((await response.json()) as { body: unknown }).body,
    );
  });

  void it('uses caller-provided error handling when the default is disabled', async () => {
    // #region configure-custom-error-handler
    const application = new Hono();
    configureApplication(application, {
      apis: [asyncErrorApi],
      disableProblemDetailsMiddleware: true,
    });
    application.onError((error, context) => {
      return context.json(
        { detail: error instanceof Error ? error.message : 'Unknown error' },
        422,
      );
    });
    // #endregion configure-custom-error-handler

    const response = await application.request('/async-error');
    assertEqual(422, response.status);
    assertDeepEqual({ detail: 'Application failed' }, await response.json());
  });

  void it('adds generated ETags by default', async () => {
    const application = new Hono();
    configureApplication(application, {
      apis: [
        (router) => router.get('/body', (context) => context.text('body')),
      ],
    });

    const response = await application.request('/body');

    assertOk(typeof response.headers.get('etag') === 'string');
  });
});

void describe('getApplication', () => {
  void it('creates a Hono application with the default setup', async () => {
    // #region default-application
    const application = getApplication({
      apis: [
        (router) => {
          router.post('/echo', async (context) => {
            const body: unknown = await context.req.json();
            return context.json({ body });
          });
        },
      ],
    });
    // #endregion default-application

    const response = await application.request('/echo', {
      method: 'POST',
      body: JSON.stringify({ productId: 'shoes' }),
      headers: { 'Content-Type': 'application/json' },
    });

    assertDeepEqual(
      {
        productId: 'shoes',
      },
      ((await response.json()) as { body: unknown }).body,
    );
  });

  void it('installs Problem Details error handling by default', async () => {
    const application = getApplication({ apis: [asyncErrorApi] });

    const response = await application.request('/async-error');

    assertEqual(500, response.status);
    assertEqual(
      'application/problem+json',
      response.headers.get('content-type'),
    );
    assertEqual(
      'Application failed',
      ((await response.json()) as ProblemDocument).detail,
    );
  });
});

void describe('observability', () => {
  const traceId = '0123456789abcdef0123456789abcdef';

  const withActiveSpan = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    const getSpan = vi.spyOn(trace, 'getSpan').mockReturnValue({
      spanContext: () => ({
        traceId,
        spanId: '0123456789abcdef',
        traceFlags: 1,
      }),
    } as Span);
    try {
      return await fn();
    } finally {
      getSpan.mockRestore();
    }
  };

  const traceApi: WebApiSetup = (router) =>
    router.get('/trace', (context) => context.body(null, 204));

  afterEach(() => setupEmmettObservability(undefined));

  void it('adds x-trace-id when observability is registered globally', async () => {
    setupEmmettObservability({});
    const application = getApplication({ apis: [traceApi] });

    const response = await withActiveSpan(() => application.request('/trace'));

    assertEqual(traceId, response.headers.get('x-trace-id'));
  });

  void it('adds x-trace-id when observability is passed to the application', async () => {
    const application = getApplication({
      apis: [traceApi],
      observability: {},
    });

    const response = await withActiveSpan(() => application.request('/trace'));

    assertEqual(traceId, response.headers.get('x-trace-id'));
  });

  void it('does not add x-trace-id when disableTraceIdHeader is true', async () => {
    setupEmmettObservability({});
    const application = getApplication({
      apis: [traceApi],
      observability: {},
      disableTraceIdHeader: true,
    });

    const response = await withActiveSpan(() => application.request('/trace'));

    assertEqual(null, response.headers.get('x-trace-id'));
  });

  void it('does not add x-trace-id when no observability is registered', async () => {
    const application = getApplication({ apis: [traceApi] });

    const response = await withActiveSpan(() => application.request('/trace'));

    assertEqual(null, response.headers.get('x-trace-id'));
  });

  void it('startAPI logs Server listening with the port to the configured logger', async () => {
    const records: LogEvent[] = [];
    const application = getApplication({
      apis: [traceApi],
    });

    const server = startAPI(application, {
      port: 0,
      observability: {
        logger: logger({ log: (event) => records.push(event) }),
      },
    });
    onTestFinished(() => {
      server.close();
    });

    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;

    assertDeepEqual(
      [
        {
          name: 'emmett.server.listening',
          data: {
            body: 'Server listening',
            attributes: { 'server.port': port },
          },
          level: 'info',
        },
      ],
      records.map(({ name, data, metadata: { level } }) => ({
        name,
        data,
        level,
      })),
    );
  });

  void it('startAPI logs Server listening to the globally registered logger', async () => {
    const records: LogEvent[] = [];
    setupEmmettObservability({
      logger: logger({ log: (event) => records.push(event) }),
    });
    const application = getApplication({ apis: [traceApi] });

    const server = startAPI(application, { port: 0 });
    onTestFinished(() => {
      server.close();
    });

    await once(server, 'listening');

    assertDeepEqual(
      ['emmett.server.listening'],
      records.map(({ name }) => name),
    );
  });

  void it('startAPI listens on port 3000 when the port is left out', async () => {
    const application = getApplication({ apis: [traceApi] });

    const server = startAPI(application, { observability: {} });
    onTestFinished(() => {
      server.close();
    });

    await once(server, 'listening');

    assertEqual(3000, (server.address() as AddressInfo).port);
  });

  void it('startAPI prints nothing when nothing is configured', async () => {
    const consoleSpies = (
      ['log', 'info', 'warn', 'error', 'debug'] as const
    ).map((method) => vi.spyOn(console, method));
    const stdout = vi.spyOn(process.stdout, 'write');
    const stderr = vi.spyOn(process.stderr, 'write');
    const application = getApplication({ apis: [traceApi] });

    const server = startAPI(application, { port: 0 });
    onTestFinished(() => {
      server.close();
      for (const spy of [...consoleSpies, stdout, stderr]) spy.mockRestore();
    });

    await once(server, 'listening');

    assertDeepEqual(
      [0, 0, 0, 0, 0, 0, 0],
      [...consoleSpies, stdout, stderr].map((spy) => spy.mock.calls.length),
    );
  });
});
