import {
  AssertionError,
  Clock,
  getInMemoryEventStore,
} from '@event-driven-io/emmett';
import assert from 'node:assert';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, it } from 'vitest';
import { getApplication, HeaderNames, toWeakETag } from '..';
import { shoppingCartApi } from '../e2e/decider/api';
import type {
  PricedProductItem,
  ProductItem,
  ShoppingCartEvent,
} from '../e2e/decider/shoppingCart';
import {
  ApiSpecification,
  existingStream,
  expectError,
  expectNewEvents,
  expectResponse,
} from './apiSpecification';

void describe('ApiSpecification', () => {
  void it('uses worker fetch without requiring an event store', () => {
    const worker = {
      fetch: async (request: Request) => {
        assert.equal(request.method, 'POST');
        assert.equal(request.headers.get('idempotency-key'), 'request-1');
        assert.deepEqual(await request.json(), { productId: 'product-1' });
        return Response.json(
          { status: 'accepted' },
          { status: 201, headers: { Location: '/product-items/product-1' } },
        );
      },
    };
    const given = ApiSpecification.for({
      fetch: (request) => worker.fetch(request),
    });

    return given()
      .when((request) =>
        request
          .post('/product-items')
          .set({ 'idempotency-key': 'request-1' })
          .send({ productId: 'product-1' }),
      )
      .then(
        expectResponse(201, {
          body: { status: 'accepted' },
          headers: { location: '/product-items/product-1' },
        }),
      );
  });

  void it('uses worker fetch with an explicit event store', async () => {
    await using eventStore = getInMemoryEventStore();
    const worker = {
      fetch: async (_request: Request) => {
        const { events } = await eventStore.readStream('stream-1');
        return Response.json({ eventsCount: events.length });
      },
    };
    const given = ApiSpecification.for({
      getEventStore: () => eventStore,
      fetch: (request) => worker.fetch(request),
    });

    return given(
      existingStream('stream-1', [{ type: 'StreamStarted', data: {} }]),
    )
      .when((request) => request.get('/'))
      .then(expectResponse(200, { body: { eventsCount: 1 } }));
  });

  void it('uses an in-memory event store by default with an application', () => {
    const given = ApiSpecification.for({
      getApplication: (eventStore) => ({
        fetch: async () => {
          const { events } = await eventStore.readStream('stream-1');
          return Response.json({ eventsCount: events.length });
        },
      }),
    });

    return given(
      existingStream('stream-1', [{ type: 'StreamStarted', data: {} }]),
    )
      .when((request) => request.get('/'))
      .then(expectResponse(200, { body: { eventsCount: 1 } }));
  });

  void it('reports a false worker response assertion as an AssertionError', async () => {
    const given = ApiSpecification.for({
      fetch: () => Response.json({ status: 'ok' }),
    });

    await assert.rejects(
      given()
        .when((request) => request.get('/health'))
        .then(() => Promise.resolve(false)),
      AssertionError,
    );
  });

  // #region api-specification-setup
  const apiSpecification = ApiSpecification.for({
    getEventStore: () => getInMemoryEventStore(),
    getApplication: (eventStore) =>
      getApplication({
        apis: [shoppingCartApi(eventStore)],
      }),
  });
  // #endregion api-specification-setup

  // #region api-specification-example
  void it('checks an HTTP response and newly appended events', () => {
    const clientId = 'client-123';
    const shoppingCartId = `shopping_cart:${clientId}:current`;
    const productItem = { productId: 'product-123', quantity: 2 };

    return apiSpecification(
      existingStream<ShoppingCartEvent>(shoppingCartId, [
        {
          type: 'ShoppingCartOpened',
          data: {
            shoppingCartId,
            clientId,
            openedAt: new Date('2024-01-01T00:00:00Z'),
          },
        },
      ]),
    )
      .when((request) =>
        request
          .post(
            `/clients/${clientId}/shopping-carts/${shoppingCartId}/product-items`,
          )
          .set({ [HeaderNames.IF_MATCH]: toWeakETag(1) })
          .send(productItem),
      )
      .then([
        expectResponse(204, { headers: { etag: toWeakETag(2) } }),
        expectNewEvents(shoppingCartId, [
          {
            type: 'ProductItemAddedToShoppingCart',
            data: {
              shoppingCartId,
              productItem: { ...productItem, unitPrice: 100 },
            },
          },
        ]),
      ]);
  });
  // #endregion api-specification-example

  const testCases = [
    {
      name: 'New API',
      given: apiSpecification,
    },
    {
      name: 'Obsolete API',
      given: ApiSpecification.for(
        () => getInMemoryEventStore(),
        (eventStore) =>
          getApplication({
            apis: [shoppingCartApi(eventStore)],
          }),
      ),
    },
  ];

  for (const { name, given } of testCases) {
    void describe(`ApiSpecification ${name} - Shopping Cart`, () => {
      let clientId: string;
      let shoppingCartId: string;

      beforeEach(() => {
        clientId = randomUUID();
        shoppingCartId = `shopping_cart:${clientId}:current`;
      });

      void describe('When empty', () => {
        void it('should open shopping cart', () => {
          return given()
            .when((request) => {
              return request
                .post(`/clients/${clientId}/shopping-carts/`)
                .send(productItem);
            })
            .then([expectResponse(201)]);
        });

        void it('should NOT add product item', () => {
          return given()
            .when((request) => {
              return request
                .post(
                  `/clients/${clientId}/shopping-carts/${shoppingCartId}/product-items`,
                )
                .set({ [HeaderNames.IF_MATCH]: toWeakETag(0) })
                .send(productItem);
            })
            .then([expectResponse(403)]);
        });
      });

      void describe('When opened with product item', () => {
        void it('should confirm', () => {
          return given(
            existingStream<ShoppingCartEvent>(shoppingCartId, [
              {
                type: 'ShoppingCartOpened',
                data: { shoppingCartId, clientId, openedAt: oldTime },
              },
              {
                type: 'ProductItemAddedToShoppingCart',
                data: {
                  shoppingCartId,
                  productItem: pricedProductItem,
                },
              },
            ]),
          )
            .when((request) =>
              request
                .post(
                  `/clients/${clientId}/shopping-carts/${shoppingCartId}/confirm`,
                )
                .set({ [HeaderNames.IF_MATCH]: toWeakETag(2) }),
            )
            .then([
              expectResponse(204),
              expectNewEvents(shoppingCartId, [
                {
                  type: 'ShoppingCartConfirmed',
                  data: {
                    shoppingCartId,
                    confirmedAt: oldTime,
                  },
                },
              ]),
            ]);
        });
      });

      void describe('When confirmed', () => {
        void it('should not add products', () => {
          return given(
            existingStream<ShoppingCartEvent>(shoppingCartId, [
              {
                type: 'ShoppingCartOpened',
                data: { shoppingCartId, clientId, openedAt: oldTime },
              },
              {
                type: 'ProductItemAddedToShoppingCart',
                data: {
                  shoppingCartId,
                  productItem: pricedProductItem,
                },
              },
              {
                type: 'ShoppingCartConfirmed',
                data: { shoppingCartId, confirmedAt: oldTime },
              },
            ]),
          )
            .when((request) =>
              request
                .post(
                  `/clients/${clientId}/shopping-carts/${shoppingCartId}/product-items`,
                )
                .set({ [HeaderNames.IF_MATCH]: toWeakETag(3) })
                .send(productItem),
            )
            .then(
              expectError(403, {
                detail: 'CART_IS_ALREADY_CLOSED',
                status: 403,
                title: 'Forbidden',
                type: 'about:blank',
              }),
            );
        });
      });

      const oldTime = Clock.nowDate();
      const unitPrice = Math.random() * 10;

      const getRandomProduct = (): ProductItem => {
        return {
          productId: randomUUID(),
          quantity: Math.random() * 10,
        };
      };

      const productItem = getRandomProduct();
      const pricedProductItem: PricedProductItem = {
        ...productItem,
        unitPrice,
      };
    });
  }
});
