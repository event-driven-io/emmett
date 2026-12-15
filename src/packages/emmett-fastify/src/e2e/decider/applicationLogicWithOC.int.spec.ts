import {
  assertEqual,
  assertFails,
  assertMatches,
  assertOk,
  getInMemoryEventStore,
  type InMemoryEventStore,
} from '@event-driven-io/emmett';
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, it, onTestFinished } from 'vitest';
import { getApplication } from '../..';
import { RegisterRoutes } from './api';
import { ShoppingCartErrors } from './businessLogic';
import type { ShoppingCartEvent } from './shoppingCart';

void describe('Application logic with optimistic concurrency using Fastify', () => {
  let app: FastifyInstance;
  let eventStore: InMemoryEventStore;
  beforeEach(async () => {
    eventStore = getInMemoryEventStore();
    onTestFinished(() => eventStore.close());
    const registerRoutes = RegisterRoutes(eventStore);
    app = await getApplication({ registerRoutes });
  });

  void it('Should handle requests correctly', async () => {
    const clientId = randomUUID();
    ///////////////////////////////////////////////////
    // 1. Open Shopping Cart
    ///////////////////////////////////////////////////

    const createResponse = await app.inject({
      method: 'POST',
      url: `/clients/${clientId}/shopping-carts`,
    });

    const current = createResponse.json<{ id: string }>();
    if (!current?.id) {
      assertFails();
    }
    assertOk(current.id);

    const shoppingCartId = current.id;
    ///////////////////////////////////////////////////
    // 2. Add Two Pair of Shoes
    ///////////////////////////////////////////////////
    const twoPairsOfShoes = {
      quantity: 2,
      productId: '123',
    };
    let response = await app.inject({
      method: 'POST',
      url: `/clients/${clientId}/shopping-carts/${shoppingCartId}/product-items`,
      body: twoPairsOfShoes,
    });
    assertEqual(204, response.statusCode);

    ///////////////////////////////////////////////////
    // 3. Add T-Shirt
    ///////////////////////////////////////////////////
    const tShirt = {
      productId: '456',
      quantity: 1,
    };

    response = await app.inject({
      method: 'POST',
      url: `/clients/${clientId}/shopping-carts/${shoppingCartId}/product-items`,
      body: tShirt,
    });

    assertEqual(204, response.statusCode);

    ///////////////////////////////////////////////////
    // 4. Remove pair of shoes
    ///////////////////////////////////////////////////
    const pairOfShoes = {
      productId: '123',
      quantity: 1,
      unitPrice: 100,
    };

    response = await app.inject({
      method: 'DELETE',
      url: `/clients/${clientId}/shopping-carts/${shoppingCartId}/product-items?productId=${pairOfShoes.productId}&quantity=${pairOfShoes.quantity}&unitPrice=${pairOfShoes.unitPrice}`,
    });
    assertEqual(204, response.statusCode);

    ///////////////////////////////////////////////////
    // 5. Confirm cart
    ///////////////////////////////////////////////////

    response = await app.inject({
      method: 'POST',
      url: `/clients/${clientId}/shopping-carts/${shoppingCartId}/confirm`,
    });

    assertEqual(204, response.statusCode);

    ///////////////////////////////////////////////////
    // 6. Try Cancel Cart
    ///////////////////////////////////////////////////
    response = await app.inject({
      method: 'DELETE',
      url: `/clients/${clientId}/shopping-carts/${shoppingCartId}`,
    });

    assertEqual(403, response.statusCode);
    assertMatches(
      {
        detail: ShoppingCartErrors.CART_IS_ALREADY_CLOSED,
      },
      response.json(),
    );
    const result =
      await eventStore.readStream<ShoppingCartEvent>(shoppingCartId);

    assertOk(result);
    assertEqual(Number(5), result.events.length);

    assertMatches(
      [
        {
          type: 'ShoppingCartOpened',
          data: {
            shoppingCartId,
            clientId,
            //openedAt,
          },
        },
        {
          type: 'ProductItemAddedToShoppingCart',
          data: {
            shoppingCartId,
            productItem: twoPairsOfShoes,
          },
        },
        {
          type: 'ProductItemAddedToShoppingCart',
          data: {
            shoppingCartId,
            productItem: tShirt,
          },
        },
        {
          type: 'ProductItemRemovedFromShoppingCart',
          data: { shoppingCartId, productItem: pairOfShoes },
        },
        {
          type: 'ShoppingCartConfirmed',
          data: {
            shoppingCartId,
            //confirmedAt,
          },
        },
      ],
      result?.events,
    );
  });
});
