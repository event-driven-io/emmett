import { describe, expect, it } from 'vitest';
import { migrations_1_1_0 } from '.';
import { schemaMigration } from '..';

describe('1.1.0 schema migration', () => {
  it('1.1.0 schema is unchanged', () => {
    const result = migrations_1_1_0;
    expect(result).toMatchSnapshot();
  });

  it('1.1.0 schema is the latest one', () => {
    const result = schemaMigration;
    expect(result).toMatchSnapshot();
  });
});
