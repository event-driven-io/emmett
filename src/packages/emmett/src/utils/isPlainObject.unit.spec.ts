import { describe, it } from 'vitest';
import { assertFalse, assertTrue } from '../testing';
import { isPlainObject } from './isPlainObject';

void describe('isPlainObject', () => {
  void it.each([
    { name: 'an empty object', value: {} },
    { name: 'an object with properties', value: { id: '123' } },
    {
      name: 'an object without a prototype',
      value: Object.create(null) as Record<string, unknown>,
    },
    { name: 'a frozen object', value: Object.freeze({ id: '123' }) },
    {
      name: 'an object with a constructor property',
      value: { constructor: '123' },
    },
  ])('returns true for $name', ({ value }) => {
    assertTrue(isPlainObject(value));
  });

  void it.each([
    { name: 'null', value: null },
    { name: 'undefined', value: undefined },
    { name: 'a string', value: '123' },
    { name: 'a number', value: 123 },
    { name: 'a bigint', value: 123n },
    { name: 'a boolean', value: false },
    { name: 'a symbol', value: Symbol('id') },
    { name: 'a function', value: () => ({}) },
    { name: 'an empty array', value: [] },
    { name: 'an array with objects', value: [{ id: '123' }] },
    { name: 'a date', value: new Date('2026-01-01') },
    { name: 'a regular expression', value: /test/i },
    { name: 'a map', value: new Map() },
    { name: 'a set', value: new Set() },
    { name: 'an error', value: new Error('test') },
    { name: 'a byte buffer', value: new Uint8Array([1, 2, 3]) },
    {
      name: 'an object with a custom prototype',
      value: Object.create({ id: '123' }) as Record<string, unknown>,
    },
  ])('returns false for $name', ({ value }) => {
    assertFalse(isPlainObject(value));
  });
});
