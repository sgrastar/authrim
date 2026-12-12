export const POSTGRES_INT8_OID = 20;
export const POSTGRES_INT8_ARRAY_OID = 1016;

export type PostgresTypeFormat = 'text' | 'binary';
export type PostgresValueParser = (value: string) => unknown;

export interface PostgresTypeParsers {
  getTypeParser(oid: number, format?: PostgresTypeFormat): PostgresValueParser;
}

const SIGNED_INTEGER_TEXT = /^-?\d+$/u;

export function parsePostgresSafeInt8(value: string): number {
  if (!SIGNED_INTEGER_TEXT.test(value)) {
    throw new Error('postgres_bigint_invalid_syntax');
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error('postgres_bigint_exceeds_safe_integer');
  }
  return parsed;
}

type NestedInt8Array = Array<number | null | NestedInt8Array>;

function parsePostgresSafeInt8ArrayElements(parsed: unknown): NestedInt8Array {
  if (!Array.isArray(parsed)) {
    throw new Error('postgres_bigint_unexpected_array');
  }
  return parsed.map((item: unknown) => {
    if (item === null) return null;
    if (Array.isArray(item)) return parsePostgresSafeInt8ArrayElements(item);
    if (typeof item !== 'string') {
      throw new Error('postgres_bigint_unexpected_array');
    }
    return parsePostgresSafeInt8(item);
  });
}

/**
 * Per-connection PostgreSQL type parsers (never mutates process-wide `pg.types`).
 * Normalizes `BIGINT` (`int8`, OID 20) and `BIGINT[]` (`int8[]`, OID 1016) to JS `number`
 * so `0/1` flags, epoch timestamps, and `COUNT(*)` / `CAST(SUM(...) AS BIGINT)` behave
 * identically to SQLite/D1. Values outside `Number.MIN_SAFE_INTEGER..Number.MAX_SAFE_INTEGER`
 * fail closed.
 */
export function createPostgresSafeInt8TypeParsers(base: PostgresTypeParsers): PostgresTypeParsers {
  return {
    getTypeParser(oid: number, format: PostgresTypeFormat = 'text'): PostgresValueParser {
      if (format !== 'text') {
        return base.getTypeParser(oid, format);
      }
      if (oid === POSTGRES_INT8_OID) {
        return parsePostgresSafeInt8;
      }
      if (oid === POSTGRES_INT8_ARRAY_OID) {
        const parseArray = base.getTypeParser(oid, format);
        return (value: string) => parsePostgresSafeInt8ArrayElements(parseArray(value));
      }
      return base.getTypeParser(oid, format);
    },
  };
}
