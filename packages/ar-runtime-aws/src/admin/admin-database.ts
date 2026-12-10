import { types as pgTypes } from 'pg';
import { PostgresAdapter } from '@authrim/ar-lib-core';
import { boundedClient } from '../startup/load-activated-tenant';

const INT8_OID = 20;
const INT8_ARRAY_OID = 1016;

type TypeFormat = 'text' | 'binary';
type Parser = (value: string) => unknown;
export interface AdminTypeParsers {
  getTypeParser(oid: number, format?: TypeFormat): Parser;
}

function int8ToNumber(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error('admin_database_unsafe_integer');
  return parsed;
}

type Int8Array = Array<number | null | Int8Array>;

/** An int8[] may have any number of dimensions: keep the nesting and the NULLs. */
function int8ArrayToNumbers(parsed: unknown): Int8Array {
  if (!Array.isArray(parsed)) throw new Error('admin_database_unexpected_array');
  return parsed.map((item: unknown) => {
    if (item === null) return null;
    if (Array.isArray(item)) return int8ArrayToNumbers(item);
    if (typeof item !== 'string') throw new Error('admin_database_unexpected_array');
    return int8ToNumber(item);
  });
}

/**
 * Type parsers for one connection (never `pg.types.setTypeParser`, which is process-wide): int8 and
 * int8[] become numbers, and only when the value is a safe integer. Every other OID, numeric,
 * timestamps and booleans included, goes to the base parser unchanged.
 */
export function createAwsAdminTypeParsers(base: AdminTypeParsers = pgTypes): AdminTypeParsers {
  return {
    getTypeParser(oid, format = 'text') {
      if (format !== 'text') return base.getTypeParser(oid, format);
      if (oid === INT8_OID) return int8ToNumber;
      if (oid === INT8_ARRAY_OID) {
        // Reuse the base array grammar (quoting, NULL), then convert each element.
        const parseArray = base.getTypeParser(oid, format);
        return (value) => int8ArrayToNumbers(parseArray(value));
      }
      return base.getTypeParser(oid, format);
    },
  };
}

/**
 * The adapter the Admin API uses for a PostgreSQL connection: the same bounded connection as the
 * core/pii adapters (connection timeout, TLS from the connection string, replication query
 * tracking), with int8/COUNT(*) returned as numbers as the D1-written Admin code expects. Not
 * assumed read-only.
 */
export function createAwsAdminDatabaseAdapter(connectionString: string): PostgresAdapter {
  const types = createAwsAdminTypeParsers();
  const clientFactory = async (url: string) => {
    const client = boundedClient(url, types);
    await client.connect();
    return {
      async query<T = unknown>(sql: string, params?: unknown[]) {
        const result = await client.query(sql, params);
        return { rows: result.rows as T[], rowCount: result.rowCount ?? result.rows.length };
      },
      end: () => client.end(),
    };
  };
  return new PostgresAdapter({
    connectionString,
    clientFactory,
    statementConsentClientFactory: clientFactory,
  });
}
