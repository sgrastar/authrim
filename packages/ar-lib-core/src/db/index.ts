/**
 * Database Module
 *
 * Provides database abstraction layer for PII/Non-PII separation.
 *
 * Architecture:
 * - DatabaseAdapter: Interface for database operations
 * - D1Adapter: Cloudflare D1 implementation
 * - PostgresAdapter: PostgreSQL via Hyperdrive
 * - MysqlAdapter: MySQL via Hyperdrive
 * - PIIPartitionRouter: Routes PII access to correct database (Phase 3)
 *
 * Usage:
 * ```typescript
 * import { createD1Adapter, createPostgresAdapter, type DatabaseAdapter } from '@authrim/ar-lib-core/db';
 *
 * // Create adapter for Core DB
 * const coreAdapter = createD1Adapter(env.DB, 'core');
 *
 * // Create adapter for PII DB
 * const piiAdapter = createD1Adapter(env.DB_PII, 'pii');
 * ```
 */

// Types and interfaces
export type {
  BatchOptions,
  BatchStatementResult,
  DatabaseAdapter,
  ExecuteResult,
  PreparedStatement,
  TransactionContext,
  HealthStatus,
  QueryOptions,
  DatabaseAdapterFactory,
  PIIStatus,
  PIIClass,
} from './adapter';
export type { DatabaseSource } from './adapter-source';

// Utilities
export { escapeLikePattern } from './adapter';
export {
  ADMIN_RUNTIME_PERMISSION_MANIFEST,
  CONTROL_RUNTIME_PERMISSION_MANIFEST,
  LOOKUP_RUNTIME_PERMISSION_MANIFEST,
  PLUGIN_RUNNER_RUNTIME_PERMISSION_MANIFEST,
  POSTGRES_RUNTIME_PERMISSION_MANIFESTS,
  buildPostgresMaintenanceRoleGrantStatements,
  buildPostgresRuntimeGrantStatements,
  buildPostgresSelectOnlyGrantStatements,
  maintenanceRoleGrant,
  maintenanceRolePrivileges,
  type MaintenanceRoleGrant,
  type RuntimeDatabaseProfile,
  type RuntimeRolePermissionManifest,
  type StandbyWriteException,
} from './runtime-role-permissions';
export {
  D1_MAX_BOUND_PARAMETERS,
  chunkForBoundParameters,
  sqlPlaceholders,
} from './bound-parameters';
export {
  ensureDatabaseAdapter,
  ensureOptionalDatabaseAdapter,
  isDatabaseAdapter,
  isD1DatabaseLike,
  isDatabaseSource,
} from './adapter-source';

// Adapters
export {
  D1Adapter,
  createD1Adapter,
  type D1AdapterConfig,
  PostgresAdapter,
  createPostgresAdapter,
  type PostgresAdapterConfig,
  POSTGRES_INT8_OID,
  POSTGRES_INT8_ARRAY_OID,
  parsePostgresSafeInt8,
  createPostgresSafeInt8TypeParsers,
  type PostgresTypeFormat,
  type PostgresValueParser,
  type PostgresTypeParsers,
  MysqlAdapter,
  createMysqlAdapter,
  type MysqlAdapterConfig,
} from './adapters';

// Partition Router
export {
  PIIPartitionRouter,
  createPIIPartitionRouter,
  buildPartitionSettingsKvKey,
  getDefaultPartitionSettings,
  validatePartitionSettings,
  clearPartitionSettingsCache,
  DEFAULT_PARTITION,
  PARTITION_SETTINGS_KV_PREFIX,
  PARTITION_SETTINGS_CACHE_TTL_MS,
  COUNTRY_TO_PARTITION,
  type PartitionKey,
  type PartitionRuleOperator,
  type PartitionRuleCondition,
  type PartitionRule,
  type PartitionSettings,
  type CfGeoProperties,
  type UserPartitionAttributes,
  type PartitionResolution,
  type PartitionResolutionMethod,
} from './partition-router';
