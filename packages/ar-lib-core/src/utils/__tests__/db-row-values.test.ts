import { describe, expect, it } from 'vitest';
import { dbFlag, dbInteger } from '../db-row-values';

describe('dbFlag', () => {
  it.each([
    [0, false],
    [1, true],
    [2, true],
    [null, false],
    [undefined, false],
    [true, true],
    [false, false],
  ])('reads the D1 value %j as Boolean() always did', (value, expected) => {
    expect(dbFlag(value)).toBe(expected);
    expect(dbFlag(value)).toBe(Boolean(value));
  });

  it.each([
    ['0', false],
    ['1', true],
    ['00', false],
    ['-0', false],
    ['2', true],
    [0n, false],
    [1n, true],
  ])('reads the PostgreSQL value %s by its number, not its truthiness', (value, expected) => {
    expect(dbFlag(value)).toBe(expected);
  });

  it('reads a non-numeric string as Boolean() does', () => {
    expect(dbFlag('')).toBe(false);
    expect(dbFlag('yes')).toBe(true);
  });
});

describe('dbInteger', () => {
  it('converts a decimal string and a bigint to the number', () => {
    expect(dbInteger('1700000000000')).toBe(1700000000000);
    expect(dbInteger('-5')).toBe(-5);
    expect(dbInteger(42n)).toBe(42);
  });

  it('passes every other value through untouched', () => {
    expect(dbInteger(7)).toBe(7);
    expect(dbInteger(null)).toBeNull();
    expect(dbInteger(undefined)).toBeUndefined();
    expect(dbInteger('abc')).toBe('abc');
    expect(dbInteger('1.5')).toBe('1.5');
    expect(dbInteger('')).toBe('');
  });

  it('makes two times compare as numbers', () => {
    // As text, "999" sorts after "1000".
    expect(Number(dbInteger('999')) < Number(dbInteger('1000'))).toBe(true);
    expect(dbInteger('999')).toBe(999);
  });
});
