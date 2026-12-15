import { describe, it } from 'vitest';
import { ValidationError } from '../../errors';
import { assertDeepEqual, assertEqual, assertThrows } from '../../testing';
import {
  isNumericSchemaVersion,
  resolveSchemaVersion,
  schemaVersionToAppend,
  withoutSchemaVersion,
} from './schemaVersion';

describe('Numeric schema version', () => {
  it.each([
    { value: 2, numeric: true },
    { value: 0, numeric: true },
    { value: '2', numeric: true },
    { value: '12', numeric: true },
    { value: '"1"', numeric: false },
    { value: '2.0', numeric: false },
    { value: 'two', numeric: false },
    { value: 'v2', numeric: false },
    { value: '', numeric: false },
    { value: 2.5, numeric: false },
    { value: -1, numeric: false },
    { value: null, numeric: false },
    { value: undefined, numeric: false },
  ])('treats $value as numeric: $numeric', ({ value, numeric }) => {
    assertEqual(numeric, isNumericSchemaVersion(value));
  });
});

describe('Schema version read rule', () => {
  it('uses the stored version when it is a number', () => {
    assertEqual(3, resolveSchemaVersion(3, { schemaVersion: '2' }));
  });

  it('uses the stored version when it is a numeric string', () => {
    assertEqual(3, resolveSchemaVersion('3', { schemaVersion: '2' }));
  });

  it('uses the metadata version when there is no usable stored version and the metadata has a numeric version', () => {
    assertEqual(2, resolveSchemaVersion(undefined, { schemaVersion: '2' }));
  });

  it('uses the metadata version when the stored version is not numeric', () => {
    assertEqual(2, resolveSchemaVersion('v3', { schemaVersion: '2' }));
  });

  it('uses version 1 when there is no usable stored version and the metadata has no version', () => {
    assertEqual(1, resolveSchemaVersion(undefined, { tenantId: 'acme' }));
  });

  it('uses version 1 when there is no usable stored version and the metadata version is not numeric', () => {
    assertEqual(1, resolveSchemaVersion(undefined, { schemaVersion: 'v2' }));
  });

  it('uses version 1 when there is no stored version and no metadata', () => {
    assertEqual(1, resolveSchemaVersion(undefined, undefined));
  });

  it('uses version 1 when there is no usable stored version and the metadata is not given', () => {
    assertEqual(1, resolveSchemaVersion('v3'));
  });

  it('uses version 1 when the stored version is a negative number', () => {
    assertEqual(1, resolveSchemaVersion(-1));
  });

  it('uses the metadata version when the stored version is a negative number', () => {
    assertEqual(2, resolveSchemaVersion(-1, { schemaVersion: '2' }));
  });

  it('uses version 1 when the metadata version is a negative number', () => {
    assertEqual(1, resolveSchemaVersion(undefined, { schemaVersion: -1 }));
  });

  it('uses the stored version when the metadata is not given', () => {
    assertEqual(3, resolveSchemaVersion(3));
  });

  it.each([
    { metadataSchemaVersion: '02', expected: 2 },
    { metadataSchemaVersion: '2.0', expected: 1 },
    { metadataSchemaVersion: '-1', expected: 1 },
    { metadataSchemaVersion: ' 2', expected: 1 },
    { metadataSchemaVersion: 2, expected: 2 },
  ])(
    'reads the metadata version $metadataSchemaVersion by the numeric value rule as $expected',
    ({ metadataSchemaVersion, expected }) => {
      assertEqual(
        expected,
        resolveSchemaVersion(undefined, {
          schemaVersion: metadataSchemaVersion,
        }),
      );
    },
  );
});

describe('Schema version append rule', () => {
  it('appends the top-level version', () => {
    assertEqual(3, schemaVersionToAppend(3, { schemaVersion: '2' }));
  });

  it.each([0, -1, 1.5])('rejects the top-level version %s', (schemaVersion) => {
    assertThrows(
      () => schemaVersionToAppend(schemaVersion, { schemaVersion: '2' }),
      (error) => error instanceof ValidationError,
    );
  });

  it('rejects metadata version 0 when the top-level one is missing', () => {
    assertThrows(
      () => schemaVersionToAppend(undefined, { schemaVersion: '0' }),
      (error) => error instanceof ValidationError,
    );
  });

  it('appends version 1 when the top-level one is missing and the metadata version is -1', () => {
    assertEqual(1, schemaVersionToAppend(undefined, { schemaVersion: -1 }));
  });

  it('appends the numeric metadata version when the top-level one is missing', () => {
    assertEqual(2, schemaVersionToAppend(undefined, { schemaVersion: '2' }));
  });

  it('appends version 1 when the top-level one is missing and the metadata version is not numeric', () => {
    assertEqual(1, schemaVersionToAppend(undefined, { schemaVersion: 'v2' }));
  });

  it('appends version 1 when there is no version and no metadata', () => {
    assertEqual(1, schemaVersionToAppend(undefined, undefined));
  });
});

describe('Metadata without schema version', () => {
  it('removes the schema version and keeps every other key', () => {
    assertDeepEqual(
      { tenantId: 'acme', streamName: 'cart-1' },
      withoutSchemaVersion({
        schemaVersion: '2',
        tenantId: 'acme',
        streamName: 'cart-1',
      }),
    );
  });

  it('keeps the metadata unchanged when it has no schema version', () => {
    assertDeepEqual(
      {
        tenantId: 'acme',
      },
      withoutSchemaVersion({ tenantId: 'acme' }),
    );
  });
});
