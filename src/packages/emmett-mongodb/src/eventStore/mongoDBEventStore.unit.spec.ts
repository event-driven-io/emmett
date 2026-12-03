import {
  assertDoesNotThrow,
  assertEqual,
  assertOk,
  assertThrows,
  EmmettError,
  type ProjectionRegistration,
} from '@event-driven-io/emmett';
import { BSON, type MongoParseError } from 'mongodb';
import { describe, expect, it } from 'vitest';
import {
  getMongoDBEventStore,
  prependMongoFilterWithProjectionPrefix,
  type MongoDBReadEventMetadata,
} from './mongoDBEventStore';
import type { MongoDBProjectionInlineHandlerContext } from './projections';

void describe('Inline projection filters', () => {
  void it('should leave nested filter objects and arrays unchanged', () => {
    const filter = {
      $or: [{ quantity: { $in: [1, 2] } }, { quantity: { $gte: 3 } }],
    };

    const result = prependMongoFilterWithProjectionPrefix(
      filter,
      'projections._default',
    );

    expect(result).toEqual({
      $or: [
        { 'projections._default.quantity': { $in: [1, 2] } },
        { 'projections._default.quantity': { $gte: 3 } },
      ],
    });
    expect(filter).toEqual({
      $or: [{ quantity: { $in: [1, 2] } }, { quantity: { $gte: 3 } }],
    });
  });

  void it('should allow reusing one filter for different projections', () => {
    const filter = { quantity: { $eq: 1 } };

    expect(
      prependMongoFilterWithProjectionPrefix(filter, 'projections.first'),
    ).toEqual({ 'projections.first.quantity': { $eq: 1 } });
    expect(
      prependMongoFilterWithProjectionPrefix(filter, 'projections.second'),
    ).toEqual({ 'projections.second.quantity': { $eq: 1 } });
    expect(
      prependMongoFilterWithProjectionPrefix(filter, 'projections.first'),
    ).toEqual({ 'projections.first.quantity': { $eq: 1 } });
  });

  void it('should accept frozen filter objects and arrays', () => {
    const filter = Object.freeze({
      $or: Object.freeze([
        Object.freeze({ quantity: Object.freeze({ $eq: 1 }) }),
      ]),
    });

    expect(
      prependMongoFilterWithProjectionPrefix(filter, 'projections._default'),
    ).toEqual({
      $or: [{ 'projections._default.quantity': { $eq: 1 } }],
    });
  });

  void it('should allow reusing sort options without changing their field names', () => {
    const sort = { quantity: -1, '_metadata.streamId': 1 };
    const expected = {
      'projections._default.quantity': -1,
      'projections._default._metadata.streamId': 1,
    };

    expect(
      prependMongoFilterWithProjectionPrefix(sort, 'projections._default'),
    ).toEqual(expected);
    expect(sort).toEqual({ quantity: -1, '_metadata.streamId': 1 });
    expect(
      prependMongoFilterWithProjectionPrefix(sort, 'projections._default'),
    ).toEqual(expected);
  });

  void it.each([
    new BSON.ObjectId(),
    new BSON.Binary(new Uint8Array([1, 2, 3])),
    BSON.Decimal128.fromString('12.34'),
    BSON.Long.fromNumber(42),
    new BSON.Timestamp({ t: 1, i: 2 }),
    new BSON.BSONRegExp('test', 'i'),
    new BSON.UUID(),
    new Date('2026-01-01'),
    /test/i,
    Buffer.from([1, 2, 3]),
    new Uint8Array([1, 2, 3]),
  ])('should preserve filter values of type $constructor.name', (value) => {
    const storedValue = BSON.serialize({ value });
    const keys = Object.keys(value);
    const result = prependMongoFilterWithProjectionPrefix(
      { value },
      'projections._default',
    );

    expect(result).toEqual({ 'projections._default.value': value });
    expect(Object.values(result)[0]).toBe(value);
    expect(Object.keys(value)).toEqual(keys);
    expect(BSON.serialize({ value })).toEqual(storedValue);
  });

  void it('should preserve ObjectId values inside comparison and logical operators', () => {
    const id = new BSON.ObjectId();
    const result = prependMongoFilterWithProjectionPrefix(
      {
        $or: [{ id: { $eq: id } }, { id: { $in: [id] } }],
      },
      'projections._default',
    );

    expect(result).toEqual({
      $or: [
        { 'projections._default.id': { $eq: id } },
        { 'projections._default.id': { $in: [id] } },
      ],
    });
    expect(id.toHexString()).toMatch(/^[a-f0-9]{24}$/);
  });
});

const createProjectionRegistration = (
  name?: string,
): ProjectionRegistration<
  'inline',
  MongoDBReadEventMetadata,
  MongoDBProjectionInlineHandlerContext
> => ({
  type: 'inline',
  projection: {
    name,
    canHandle: ['test'],
    handle: () => Promise.resolve(),
  },
});

void describe('getMongoDBEventStore', () => {
  const connectionString = 'mongodb://dummy';

  void it('should create a store successfully for setup with a connection string', () => {
    assertDoesNotThrow(() => {
      const store = getMongoDBEventStore({
        connectionString,
        // no projections
      });

      assertOk(store);
    });
  });

  void it('should not create a store successfully for wribg connection string format', () => {
    assertThrows<MongoParseError>(() =>
      getMongoDBEventStore({
        connectionString: 'definitely not a valid connection string',
        // no projections
      }),
    );
  });

  void describe('Setting Projections', () => {
    void it('should create a store if inline projections exist (no duplicates)', () => {
      const thrownError = assertDoesNotThrow(() => {
        const store = getMongoDBEventStore({
          connectionString,
          projections: [
            createProjectionRegistration('proj1'),
            createProjectionRegistration('proj3'),
          ],
        });
        assertOk(store);
      });
      assertEqual(
        thrownError,
        null,
        'Expected no error when valid inline projections',
      );
    });

    void it('should throw if there are duplicate inline projection names', () => {
      assertThrows(
        () =>
          getMongoDBEventStore({
            connectionString,
            projections: [
              createProjectionRegistration('dupName'),
              createProjectionRegistration('dupName'),
            ],
          }),
        (err) =>
          err instanceof EmmettError &&
          /You cannot register multiple projections with the same name/i.test(
            err.message,
          ),
      );
    });

    void it('should throw if inline projections repeat with an empty string name', () => {
      assertThrows<EmmettError>(() =>
        getMongoDBEventStore({
          connectionString,
          projections: [
            createProjectionRegistration(''),
            createProjectionRegistration(''),
          ],
        }),
      );
    });

    void it('should not throw if there is only one inline projection with empty name', () => {
      assertDoesNotThrow(() => {
        const store = getMongoDBEventStore({
          connectionString,
          projections: [createProjectionRegistration('')],
        });
        assertOk(store);
      });
    });

    void it('should not throw if there is only one inline projection with undefined name', () => {
      assertDoesNotThrow(() => {
        const store = getMongoDBEventStore({
          connectionString,
          projections: [
            createProjectionRegistration('inline'), // name is undefined
          ],
        });
        assertOk(store);
      });
    });

    void it('should throw if multiple inline projections have undefined name', () => {
      assertThrows<EmmettError>(() =>
        getMongoDBEventStore({
          connectionString,
          projections: [
            createProjectionRegistration('inline'), // undefined
            createProjectionRegistration('inline'), // undefined
          ],
        }),
      );
    });

    void it('should allow mixing empty string and undefined names among inline projections', () => {
      assertDoesNotThrow(() => {
        const store = getMongoDBEventStore({
          connectionString,
          projections: [
            createProjectionRegistration(''),
            createProjectionRegistration(undefined),
          ],
        });
        assertOk(store);
      });
    });
  });
});
