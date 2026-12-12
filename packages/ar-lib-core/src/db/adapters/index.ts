/**
 * Database Adapters
 *
 * Export all database adapter implementations.
 * Currently supported:
 * - D1Adapter: Cloudflare D1 database
 * - PostgresAdapter: PostgreSQL via Hyperdrive
 * - MysqlAdapter: MySQL via Hyperdrive
 *
 * Future adapters:
 * - PostgresAdapter: PostgreSQL via Hyperdrive
 * - MockAdapter: For testing
 */

export { D1Adapter, createD1Adapter, type D1AdapterConfig } from './d1-adapter';
export {
  PostgresAdapter,
  createPostgresAdapter,
  type PostgresAdapterConfig,
} from './postgres-adapter';
export {
  POSTGRES_INT8_OID,
  POSTGRES_INT8_ARRAY_OID,
  parsePostgresSafeInt8,
  createPostgresSafeInt8TypeParsers,
  type PostgresTypeFormat,
  type PostgresValueParser,
  type PostgresTypeParsers,
} from './postgres-types';
export { MysqlAdapter, createMysqlAdapter, type MysqlAdapterConfig } from './mysql-adapter';
