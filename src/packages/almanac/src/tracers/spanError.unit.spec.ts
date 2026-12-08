import { describe, expect, it } from 'vitest';
import { errorType } from './spanError';

class OrderNotFound extends Error {}

describe('errorType', () => {
  it('names an error by its class', () => {
    expect(errorType(new OrderNotFound('missing'))).toBe('OrderNotFound');
  });

  it('names a thrown value that is not an error _OTHER', () => {
    expect(errorType('boom')).toBe('_OTHER');
  });
});
