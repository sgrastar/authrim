/**
 * Database Adapter Interface
 *
 * Provides an abstraction layer for database operations, enabling:
 * - Multiple backend support (D1, Postgres via Hyperdrive, DynamoDB, etc.)
 * - Mock adapters for testing
 * - Partition-specific adapters (different backends per partition)
 *
 * Design decisions:
 * - Generic methods for type-safe queries
 * - Transaction support with context passing
 * - Batch operations for performance
 * - Health check for monitoring
 */

/**
 * Result of an execute operation (INSERT, UPDATE, DELETE)
 */
export interface ExecuteResult {
  /** Number of rows affected by the operation */
  rowsAffected: number;
  /** Last inserted row ID (if applicable) */
  lastInsertRowid?: number | bigint;
  /** Whether the operation was successful */
  success: boolean;
  /** Duration of the operation in milliseconds */
  durationMs?: number;
}

/**
 * Prepared statement for batch operations
 */
export interface PreparedStatement {
  /** SQL query string */
  sql: string;
  /** Query parameters */
  params?: unknown[];
  /**
   * Optional CAS / write assertion. When specified, batch execution verifies
   * `rowsAffected === expectedRowsAffected` (rolling back the transaction on
   * transactional backends such as PostgreSQL when mismatched).
   */
  expectedRowsAffected?: number;
}

/**
 * Options for atomic batch execution.
 */
export interface BatchOptions {
  /**
   * Whether transient backend errors may be retried automatically.
   * Pass `false` for non-idempotent or CAS-guarded batches so a batch whose
   * commit acknowledgement was lost is never replayed blindly.
   */
  retry?: boolean;
}

/**
 * Result of a single statement inside `batchWithResults`, including returned rows
 * (e.g. from `SELECT` or `INSERT/UPDATE/DELETE ... RETURNING`).
 */
export interface BatchStatementResult<T = Record<string, unknown>> extends ExecuteResult {
  rows: T[];
}

/**
 * Transaction context passed to transaction callbacks
 */
export interface TransactionContext {
  /**
   * Execute a query within the transaction
   * @param sql - SQL query string
   * @param params - Query parameters
   */
  query<T>(sql: string, params?: unknown[], options?: QueryOptions): Promise<T[]>;

  /**
   * Execute a query and return the first result
   * @param sql - SQL query string
   * @param params - Query parameters
   */
  queryOne<T>(sql: string, params?: unknown[], options?: QueryOptions): Promise<T | null>;

  /**
   * Execute a statement (INSERT, UPDATE, DELETE) within the transaction
   * @param sql - SQL statement
   * @param params - Statement parameters
   */
  execute(sql: string, params?: unknown[]): Promise<ExecuteResult>;
}

/**
 * Database health status
 */
export interface HealthStatus {
  /** Whether the database is healthy */
  healthy: boolean;
  /** Latency in milliseconds */
  latencyMs: number;
  /** Error message if unhealthy */
  error?: string;
  /** Database type (d1, postgres, etc.) */
  type: string;
  /** Partition identifier */
  partition?: string;
}

/**
 * Query options for advanced queries
 */
export interface QueryOptions {
  /** Query timeout in milliseconds */
  timeoutMs?: number;
  /** @deprecated Use consistencyClass instead. */
  useReadReplica?: boolean;
  /** D1 Sessions API consistency class. Defaults to primary_required. */
  consistencyClass?: 'replica_eligible' | 'primary_required' | 'read_after_write';
  /** Prior D1 session bookmark. Required for read_after_write. */
  bookmark?: string | null;
}

/**
 * Database Adapter Interface
 *
 * All database implementations must implement this interface.
 * This enables:
 * - D1 adapter for Cloudflare Workers
 * - Postgres adapter via Hyperdrive
 * - Mock adapter for testing
 * - Future: DynamoDB, MySQL adapters
 */
export interface DatabaseAdapter {
  readonly groupInputMutations?: import('./group-input-mutations').GroupInputMutationCapability;
  readonly accountGovernanceMutations?: import('./account-governance-mutations').AccountGovernanceMutationCapability;
  /** Explicit replacement for trigger-dependent identity writes on portable backends. */
  readonly protectedIdentityMutations?: import('./protected-identity-mutations').ProtectedIdentityMutationCapability;
  /**
   * Execute a SELECT query and return all results
   *
   * @param sql - SQL query string with ? placeholders
   * @param params - Query parameters (ordered)
   * @returns Array of results
   *
   * @example
   * ```typescript
   * const users = await adapter.query<UserCore>(
   *   'SELECT * FROM identity_accounts WHERE tenant_id = ?',
   *   [tenantId]
   * );
   * ```
   */
  query<T>(sql: string, params?: unknown[], options?: QueryOptions): Promise<T[]>;

  /**
   * Execute a SELECT query and return the first result
   *
   * @param sql - SQL query string with ? placeholders
   * @param params - Query parameters (ordered)
   * @returns First result or null if not found
   *
   * @example
   * ```typescript
   * const user = await adapter.queryOne<UserCore>(
   *   'SELECT * FROM identity_accounts WHERE id = ?',
   *   [userId]
   * );
   * ```
   */
  queryOne<T>(sql: string, params?: unknown[], options?: QueryOptions): Promise<T | null>;

  /**
   * Execute a statement (INSERT, UPDATE, DELETE)
   *
   * @param sql - SQL statement with ? placeholders
   * @param params - Statement parameters (ordered)
   * @returns Execution result with affected rows
   *
   * @example
   * ```typescript
   * const result = await adapter.execute(
   *   'INSERT INTO identity_accounts (id, tenant_id) VALUES (?, ?)',
   *   [userId, tenantId]
   * );
   * console.log(`Inserted ${result.rowsAffected} rows`);
   * ```
   */
  execute(sql: string, params?: unknown[]): Promise<ExecuteResult>;

  /**
   * Execute a callback using backend-specific transaction semantics.
   *
   * PostgreSQL and MySQL provide rollback. D1 executes callback operations
   * immediately and cannot roll them back because its transactional API
   * requires the full statement list up front. Use batch() for atomic D1
   * writes and reserve this callback for read-dependent, retryable workflows.
   *
   * @param fn - Async function receiving transaction context
   * @returns Result of the transaction function
   *
   * @example
   * ```typescript
   * const result = await adapter.transaction(async (tx) => {
   *   await tx.execute('INSERT INTO identity_accounts (id, tenant_id) VALUES (?, ?)', [accountId, tenantId]);
   *   await tx.execute('INSERT INTO passkeys (id, user_id) VALUES (?, ?)', [passkeyId, userId]);
   *   return { userId };
   * });
   * ```
   */
  transaction<T>(fn: (tx: TransactionContext) => Promise<T>): Promise<T>;

  /**
   * Execute multiple statements in a batch (all-or-nothing)
   *
   * More efficient than individual statements for bulk operations.
   * In D1, this uses the batch API for atomic execution.
   *
   * @param statements - Array of prepared statements
   * @returns Array of execution results
   *
   * @example
   * ```typescript
   * const results = await adapter.batch([
   *   { sql: 'INSERT INTO identity_accounts (id, tenant_id) VALUES (?, ?)', params: [accountId1, tenantId] },
   *   { sql: 'INSERT INTO identity_accounts (id, tenant_id) VALUES (?, ?)', params: [accountId2, tenantId] },
   * ]);
   * ```
   */
  batch(statements: PreparedStatement[], options?: BatchOptions): Promise<ExecuteResult[]>;

  /**
   * Execute multiple statements atomically and return both `rowsAffected` and
   * any result rows (`RETURNING` or `SELECT`) per statement.
   */
  batchWithResults?<T = Record<string, unknown>>(
    statements: PreparedStatement[],
    options?: BatchOptions
  ): Promise<BatchStatementResult<T>[]>;

  /**
   * Check if the database is healthy and responsive
   *
   * Used for health checks and monitoring.
   *
   * @returns Health status with latency information
   *
   * @example
   * ```typescript
   * const health = await adapter.isHealthy();
   * if (!health.healthy) {
   *   console.error(`Database unhealthy: ${health.error}`);
   * }
   * ```
   */
  isHealthy(): Promise<HealthStatus>;

  /**
   * Get the database type identifier
   *
   * @returns Database type string (e.g., 'd1', 'postgres', 'mock')
   */
  getType(): string;

  /**
   * Close the database connection (if applicable)
   *
   * For pooled connections, this may return the connection to the pool.
   * For D1, this is a no-op.
   */
  close(): Promise<void>;
}

/**
 * Factory function type for creating database adapters
 */
export type DatabaseAdapterFactory = (config: unknown) => DatabaseAdapter;

/**
 * PII Status values for tracking PII write state
 *
 * State machine:
 * - none: No PII (M2M clients, etc.)
 * - pending: Core created, PII not yet written
 * - active: Core and PII both created successfully
 * - failed: PII write failed (can retry via Admin API)
 * - deleted: GDPR deletion completed (tombstone created)
 */
export type PIIStatus = 'none' | 'pending' | 'active' | 'failed' | 'deleted';

/**
 * PII Sensitivity Class for categorizing PII data
 *
 * Classes:
 * - IDENTITY_CORE: email, phone (required for auth)
 * - PROFILE: name, picture (OIDC standard claims)
 * - DEMOGRAPHIC: gender, birthdate (GDPR Art.9 special categories)
 * - LOCATION: address claims
 * - HIGH_RISK: gov-id, biometrics (future)
 */
export type PIIClass = 'IDENTITY_CORE' | 'PROFILE' | 'DEMOGRAPHIC' | 'LOCATION' | 'HIGH_RISK';

// =============================================================================
// SQL Utilities
// =============================================================================

/**
 * Escape special characters in a LIKE pattern to prevent SQL injection
 *
 * LIKE patterns treat `%` and `_` as wildcards:
 * - `%` matches zero or more characters
 * - `_` matches exactly one character
 *
 * When user input is used in LIKE patterns, these characters must be escaped
 * to be treated as literal characters.
 *
 * @param pattern - The user input to escape
 * @returns Escaped pattern safe for use in LIKE clauses
 *
 * @example
 * ```typescript
 * const search = "test%user_name";
 * const escaped = escapeLikePattern(search);
 * // escaped = "test\\%user\\_name"
 *
 * await adapter.query(
 *   'SELECT * FROM users WHERE name LIKE ?',
 *   [`%${escaped}%`]
 * );
 * ```
 */
export function escapeLikePattern(pattern: string): string {
  // Escape backslash first (since it's the escape character)
  // then escape % and _
  return pattern.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

export {
  assertRecordLastLoginInput,
  recordLastLoginStatement,
  recordCanonicalLastLogin,
} from './protected-identity-mutations';
export type {
  ProtectedIdentityMutationCapability,
  RecordLastLoginInput,
} from './protected-identity-mutations';

export {
  assertLegalHoldMutation,
  createLegalHoldPlan,
  releaseLegalHoldPlan,
  legalHoldGuardStatement,
  createAccountLegalHold,
  releaseAccountLegalHold,
} from './account-governance-mutations';
export type {
  CreateLegalHoldInput,
  ReleaseLegalHoldInput,
  AccountGovernanceMutationCapability,
} from './account-governance-mutations';

export {
  accountDeletionPlan,
  transitionCanonicalAccountDeletion,
} from './account-governance-mutations';
export type { AccountDeletionInput } from './account-governance-mutations';

export { supportContextStatement, putAccountSupportContext } from './account-governance-mutations';
export type { PutSupportContextInput } from './account-governance-mutations';

export {
  beginGroupBoundaryStatement,
  settleGroupBoundaryStatement,
  beginGroupInputBoundary,
  settleGroupInputBoundary,
} from './group-input-mutations';
export type {
  GroupInputMutationCapability,
  BeginGroupInputBoundary,
  GroupInputBoundaryScope,
  GroupBoundaryOutcome,
} from './group-input-mutations';
