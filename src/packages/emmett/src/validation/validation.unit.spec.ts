import { describe, it } from 'vitest';
import { assertDeepEqual, assertThrows } from '../testing';
import { assertNotEmptyString, toTimestamp } from './index';

void describe('Validation', () => {
  void describe('assertNotEmptyString', () => {
    void it('throws an error if the value is an empty string', () => {
      // Arrange
      const value = '';

      // Act
      const invalidAction = () => assertNotEmptyString(value);

      // Assert
      assertThrows(invalidAction);
    });
  });

  void describe('toTimestamp', () => {
    const expected = new Date('2026-12-01T08:00:00.000Z');

    void it('returns a valid date for a Date and a string in the exact toISOString form', () => {
      // Arrange
      const values = [
        new Date('2026-12-01T08:00:00.000Z'),
        '2026-12-01T08:00:00.000Z',
      ];

      // Act
      const timestamps = values.map(toTimestamp);

      // Assert
      assertDeepEqual(timestamps, [expected, expected]);
    });

    void it('returns undefined for any other value', () => {
      // Arrange
      const values = [
        new Date('not a date'),
        expected.getTime(),
        '2026-12-01',
        '2026-12-01T08:00:00.000',
        '2026-12-01T09:00:00.000+01:00',
        '2026-12-01T08:00:00Z',
        '2026-02-30T08:00:00.000Z',
        'not a date',
        { at: '2026-12-01T08:00:00.000Z' },
        null,
        undefined,
      ];

      const timestamps = values.map(toTimestamp);

      // Assert
      assertDeepEqual(
        timestamps,
        values.map(() => undefined),
      );
    });
  });
});
