import type { DatabaseAdapter, PreparedStatement } from '../db/adapter';
import { tokenFamilyIds } from '../utils/token-family';

/**
 * How far a new environment's tenant runtime has been prepared, held in the Admin database as
 * `admin_coordination_state` rows of one namespace, `scope_id` = the tenant id:
 *
 * - `phase`: the preparation phase (`bootstrapping` → `prepared` → `enabled`) with its times;
 * - `config_kv:<key>`: a configuration document the tenant runtime serves from its configuration
 *   store under `<key>` (status `active`).
 *
 * Only environment maintenance (the database owner) writes these rows; the tenant runtime reads
 * them through a SELECT-only role. They belong to the environment, never to a tenant backup.
 *
 * This module is the only place that names the namespace. Every write is guarded by optimistic
 * CAS on `epoch_or_version`: the first write inserts version 1 and refuses an existing row, each
 * later write names the version it read. A lost race surfaces as
 * TENANT_RUNTIME_BOOTSTRAP_CONFLICT. The statements are returned unexecuted, so a caller can
 * commit them in one batch with the audit record of the same change.
 */
export const TENANT_RUNTIME_BOOTSTRAP_NAMESPACE = 'tenant_runtime_bootstrap';
export const TENANT_RUNTIME_BOOTSTRAP_PHASE_KEY = 'phase';
export const TENANT_RUNTIME_CONFIG_KV_PREFIX = 'config_kv:';

/** A write whose expected version no longer matched (or whose first write found a row). */
export const TENANT_RUNTIME_BOOTSTRAP_CONFLICT = 'tenant_runtime_bootstrap_conflict';
/** An argument or a stored row this module refuses. */
export const TENANT_RUNTIME_BOOTSTRAP_INVALID = 'tenant_runtime_bootstrap_invalid';

export const TENANT_RUNTIME_BOOTSTRAP_PHASES = ['bootstrapping', 'prepared', 'enabled'] as const;
export type TenantRuntimeBootstrapPhase = (typeof TENANT_RUNTIME_BOOTSTRAP_PHASES)[number];
export const TENANT_RUNTIME_CONFIG_KV_STATUS = 'active';

export interface TenantRuntimeBootstrapPhaseValue {
  formatVersion: 1;
  /** Epoch milliseconds; required from `prepared` on. */
  preparedAt?: number;
  /** Epoch milliseconds; required at `enabled`. */
  enabledAt?: number;
  /** The runtime stage the phase was written for (a short label chosen by the writer). */
  surfaceStage: string;
  /**
   * What the tenant runtime was prepared for, recorded by the first write and never changed: its
   * issuer and login UI origins (HTTPS origins) and its token family id (one valid
   * AUTHRIM_TOKEN_FAMILY_ID value). Optional: a writer that records none leaves it out.
   */
  deployment?: TenantRuntimeBootstrapDeployment;
}

export interface TenantRuntimeBootstrapDeployment {
  issuerOrigin: string;
  loginUiOrigin: string;
  tokenFamilyId: string;
}

export interface TenantRuntimeBootstrapPhaseRow {
  tenantId: string;
  phase: TenantRuntimeBootstrapPhase;
  value: TenantRuntimeBootstrapPhaseValue;
  /** `epoch_or_version`: name it as `expectedVersion` in the next write. */
  version: number;
  updatedAt: number;
}

export interface TenantRuntimeConfigKvRow {
  tenantId: string;
  key: string;
  /** The stored document (a JSON object). */
  value: Record<string, unknown>;
  version: number;
  updatedAt: number;
}

interface StoredRow {
  status: string | null;
  epoch_or_version: number | string;
  value_json: string | null;
  updated_at: number | string;
}

function invalid(): never {
  throw new Error(TENANT_RUNTIME_BOOTSTRAP_INVALID);
}

/** Printable text of 1..max characters (no control characters). */
function text(value: unknown, max: number): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > max ||
    [...value].some((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127;
    })
  )
    invalid();
  return value;
}

function epochMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid();
  return value;
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An HTTPS origin exactly as URL serialises it (no path, query, fragment or credentials). */
function httpsOrigin(value: unknown): string {
  const origin = text(value, 2048);
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return invalid();
  }
  if (parsed.protocol !== 'https:' || parsed.origin !== origin) invalid();
  return origin;
}

function deploymentValue(value: unknown): TenantRuntimeBootstrapDeployment {
  if (
    !plainObject(value) ||
    Object.keys(value).sort().join(',') !== 'issuerOrigin,loginUiOrigin,tokenFamilyId'
  )
    invalid();
  const tokenFamilyId = text(value.tokenFamilyId, 64);
  try {
    // One id: a list of families is never recorded here.
    const ids = tokenFamilyIds({ AUTHRIM_TOKEN_FAMILY_ID: tokenFamilyId });
    if (ids.kind !== 'configured' || ids.ids.length !== 1) invalid();
  } catch {
    invalid();
  }
  return {
    issuerOrigin: httpsOrigin(value.issuerOrigin),
    loginUiOrigin: httpsOrigin(value.loginUiOrigin),
    tokenFamilyId,
  };
}

/** The phase value a phase requires: `prepared` needs preparedAt, `enabled` both times. */
export function assertTenantRuntimeBootstrapPhaseValue(
  phase: TenantRuntimeBootstrapPhase,
  value: unknown
): TenantRuntimeBootstrapPhaseValue {
  if (!(TENANT_RUNTIME_BOOTSTRAP_PHASES as readonly string[]).includes(phase)) invalid();
  if (!plainObject(value) || value.formatVersion !== 1) invalid();
  const allowed = new Set([
    'formatVersion',
    'preparedAt',
    'enabledAt',
    'surfaceStage',
    'deployment',
  ]);
  if (Object.keys(value).some((key) => !allowed.has(key))) invalid();
  const result: TenantRuntimeBootstrapPhaseValue = {
    formatVersion: 1,
    surfaceStage: text(value.surfaceStage, 32),
  };
  if (value.preparedAt !== undefined) result.preparedAt = epochMs(value.preparedAt);
  if (value.enabledAt !== undefined) result.enabledAt = epochMs(value.enabledAt);
  if (value.deployment !== undefined) result.deployment = deploymentValue(value.deployment);
  if (phase !== 'bootstrapping' && result.preparedAt === undefined) invalid();
  if ((phase === 'enabled') !== (result.enabledAt !== undefined)) invalid();
  if (
    result.preparedAt !== undefined &&
    result.enabledAt !== undefined &&
    result.enabledAt < result.preparedAt
  )
    invalid();
  return result;
}

function configStateKey(key: string): string {
  return `${TENANT_RUNTIME_CONFIG_KV_PREFIX}${text(key, 200)}`;
}

/**
 * One CAS write of a row of the namespace. `expectedVersion` null: insert version 1, refused (no
 * row written) when a row exists. A number: replace the row's status and value and advance its
 * version, only while it still holds that version. Either way the statement must affect exactly
 * one row, which `expectedRowsAffected` makes the batch check.
 */
/**
 * What each statement of this module needs to hold when its batch runs: the row it writes, and
 * the version it names (null: no row yet). Kept beside the statement so the commit can check all
 * of them before any statement writes (see commitTenantRuntimeBootstrapWrites).
 */
interface WritePrecondition {
  tenantId: string;
  stateKey: string;
  expectedVersion: number | null;
}
const writePreconditions = new WeakMap<PreparedStatement, WritePrecondition>();

function writeStatement(input: {
  tenantId: string;
  stateKey: string;
  status: string;
  valueJson: string;
  now: number;
  expectedVersion: number | null;
}): PreparedStatement {
  const statement = buildWriteStatement(input);
  writePreconditions.set(statement, {
    tenantId: text(input.tenantId, 128),
    stateKey: input.stateKey,
    expectedVersion: input.expectedVersion,
  });
  return statement;
}

function buildWriteStatement(input: {
  tenantId: string;
  stateKey: string;
  status: string;
  valueJson: string;
  now: number;
  expectedVersion: number | null;
}): PreparedStatement {
  const tenantId = text(input.tenantId, 128);
  const now = epochMs(input.now);
  if (input.expectedVersion === null)
    return {
      sql: `INSERT INTO admin_coordination_state
              (scope_id, namespace, state_key, status, epoch_or_version, value_json, updated_at)
            VALUES (?, '${TENANT_RUNTIME_BOOTSTRAP_NAMESPACE}', ?, ?, 1, ?, ?)
            ON CONFLICT (scope_id, namespace, state_key) DO NOTHING`,
      params: [tenantId, input.stateKey, input.status, input.valueJson, now],
      expectedRowsAffected: 1,
    };
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) invalid();
  return {
    sql: `UPDATE admin_coordination_state
             SET status = ?, value_json = ?, epoch_or_version = epoch_or_version + 1,
                 updated_at = ?
           WHERE scope_id = ? AND namespace = '${TENANT_RUNTIME_BOOTSTRAP_NAMESPACE}'
             AND state_key = ? AND epoch_or_version = ?`,
    params: [input.status, input.valueJson, now, tenantId, input.stateKey, input.expectedVersion],
    expectedRowsAffected: 1,
  };
}

/** The CAS write of the tenant's phase row (see writeStatement for `expectedVersion`). */
export function tenantRuntimeBootstrapPhaseWriteStatement(input: {
  tenantId: string;
  phase: TenantRuntimeBootstrapPhase;
  value: TenantRuntimeBootstrapPhaseValue;
  now: number;
  expectedVersion: number | null;
}): PreparedStatement {
  const value = assertTenantRuntimeBootstrapPhaseValue(input.phase, input.value);
  return writeStatement({
    tenantId: input.tenantId,
    stateKey: TENANT_RUNTIME_BOOTSTRAP_PHASE_KEY,
    status: input.phase,
    valueJson: JSON.stringify(value),
    now: input.now,
    expectedVersion: input.expectedVersion,
  });
}

/** The CAS write of one configuration document (see writeStatement for `expectedVersion`). */
export function tenantRuntimeConfigKvWriteStatement(input: {
  tenantId: string;
  key: string;
  value: Record<string, unknown>;
  now: number;
  expectedVersion: number | null;
}): PreparedStatement {
  if (!plainObject(input.value)) invalid();
  return writeStatement({
    tenantId: input.tenantId,
    stateKey: configStateKey(input.key),
    status: TENANT_RUNTIME_CONFIG_KV_STATUS,
    valueJson: JSON.stringify(input.value),
    now: input.now,
    expectedVersion: input.expectedVersion,
  });
}

/** Whether an error is the named CAS conflict of this module. */
export function isTenantRuntimeBootstrapConflict(error: unknown): boolean {
  return error instanceof Error && error.message === TENANT_RUNTIME_BOOTSTRAP_CONFLICT;
}

/**
 * The statement put first in every batch of this module. It inserts nothing while every write of
 * the batch still finds the row as it read it (absent for a first write, at the named version
 * otherwise). When one does not, it inserts a row whose `scope_id` is NULL, which the table's
 * NOT NULL constraint refuses on SQLite, D1 and PostgreSQL alike: the batch fails before any of
 * its statements has written, so nothing of it commits. Row counts alone cannot do this, because
 * D1 compares them only after the batch has committed.
 */
function preconditionGuardStatement(preconditions: WritePrecondition[]): PreparedStatement {
  const parts = preconditions.map((precondition) =>
    precondition.expectedVersion === null
      ? {
          sql: `NOT EXISTS (SELECT 1 FROM admin_coordination_state
                 WHERE scope_id = ? AND namespace = '${TENANT_RUNTIME_BOOTSTRAP_NAMESPACE}'
                   AND state_key = ?)`,
          params: [precondition.tenantId, precondition.stateKey],
        }
      : {
          sql: `EXISTS (SELECT 1 FROM admin_coordination_state
                 WHERE scope_id = ? AND namespace = '${TENANT_RUNTIME_BOOTSTRAP_NAMESPACE}'
                   AND state_key = ? AND epoch_or_version = ?)`,
          params: [precondition.tenantId, precondition.stateKey, precondition.expectedVersion],
        }
  );
  return {
    sql: `INSERT INTO admin_coordination_state (scope_id, namespace, state_key, updated_at)
          SELECT NULL, '${TENANT_RUNTIME_BOOTSTRAP_NAMESPACE}', '', 0
           WHERE NOT (${parts.map((part) => part.sql).join(' AND ')})`,
    params: parts.flatMap((part) => part.params),
    expectedRowsAffected: 0,
  };
}

/** The relation the guard inserts into, as PostgreSQL names it in a constraint error. */
const GUARD_RELATION = 'admin_coordination_state';

/**
 * Whether a batch failure is the guard's NULL `scope_id` refused by the NOT NULL constraint. On
 * PostgreSQL the driver error carries `code`, `column` and `table`; all three must name the guard,
 * so another statement's NOT NULL failure on a `scope_id` column of another table keeps its own
 * error. SQLite and D1 name the table in the message.
 */
function refusedByPreconditionGuard(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth += 1) {
    const record = current as {
      code?: unknown;
      column?: unknown;
      table?: unknown;
      table_name?: unknown;
      message?: unknown;
    };
    if (
      record.code === '23502' &&
      record.column === 'scope_id' &&
      (record.table ?? record.table_name) === GUARD_RELATION
    )
      return true;
    const message = typeof record.message === 'string' ? record.message : '';
    if (
      /NOT NULL constraint failed: admin_coordination_state\.scope_id/u.test(message) ||
      /null value in column "scope_id" of relation "admin_coordination_state"/u.test(message)
    )
      return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

/** What one commit holds: this module's writes, and the statements committed with them. */
export interface TenantRuntimeBootstrapCommit {
  /** Statements returned by this module's write builders, exactly as returned (never copied). */
  writes: PreparedStatement[];
  /**
   * Other statements of the same change (the audit record, for example). None of them may write a
   * row of this module's namespace: those are writes and belong in `writes`.
   */
  companions?: PreparedStatement[];
}

/** Whether a statement names this module's namespace, in its SQL or as a parameter. */
function namesNamespace(statement: PreparedStatement): boolean {
  return (
    statement.sql.includes(TENANT_RUNTIME_BOOTSTRAP_NAMESPACE) ||
    (statement.params ?? []).some((param) => param === TENANT_RUNTIME_BOOTSTRAP_NAMESPACE)
  );
}

/**
 * Commit writes of this module, with the statements written with them (such as the audit record),
 * as one atomic batch, never retried blindly. Every write's expected state is checked first,
 * inside the batch, so a CAS lost to another writer fails the batch before anything is written,
 * on D1 as on PostgreSQL. A write that still affects another number of rows than it expected
 * (PostgreSQL: another writer committed between the check and the write) rolls the batch back as
 * well. Both are thrown as TENANT_RUNTIME_BOOTSTRAP_CONFLICT; any other failure is thrown as it
 * came.
 *
 * Refused as TENANT_RUNTIME_BOOTSTRAP_INVALID, before anything runs: no write; a write that is not
 * a statement this module built (a copy carries no expected state, so it would run unguarded); two
 * writes of one row; a companion that names this module's namespace.
 */
export async function commitTenantRuntimeBootstrapWrites(
  db: DatabaseAdapter,
  commit: TenantRuntimeBootstrapCommit
): Promise<void> {
  const writes = commit.writes;
  const companions = commit.companions ?? [];
  if (!Array.isArray(writes) || !Array.isArray(companions) || writes.length === 0) invalid();
  const preconditions = writes.map((statement) => writePreconditions.get(statement) ?? invalid());
  if (
    companions.some((statement) => writePreconditions.has(statement) || namesNamespace(statement))
  )
    invalid();
  const rows = preconditions.map((precondition) =>
    JSON.stringify([precondition.tenantId, precondition.stateKey])
  );
  if (new Set(rows).size !== rows.length) invalid();
  try {
    await db.batch([preconditionGuardStatement(preconditions), ...writes, ...companions], {
      retry: false,
    });
  } catch (error) {
    if (
      (error instanceof Error && error.message === 'database_batch_rows_affected_mismatch') ||
      refusedByPreconditionGuard(error)
    )
      throw new Error(TENANT_RUNTIME_BOOTSTRAP_CONFLICT);
    throw error;
  }
}

async function readRow(
  db: DatabaseAdapter,
  tenantId: string,
  stateKey: string
): Promise<StoredRow | null> {
  return db.queryOne<StoredRow>(
    `SELECT status, epoch_or_version, value_json, updated_at
       FROM admin_coordination_state
      WHERE scope_id = ? AND namespace = '${TENANT_RUNTIME_BOOTSTRAP_NAMESPACE}' AND state_key = ?`,
    [text(tenantId, 128), stateKey]
  );
}

/** BIGINT columns may come back as strings (PostgreSQL); refuse anything not a safe integer. */
function storedInteger(value: number | string, minimum: number): number {
  const number = typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < minimum) invalid();
  return number;
}

function storedObject(valueJson: string | null): Record<string, unknown> {
  if (valueJson === null) invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(valueJson);
  } catch {
    return invalid();
  }
  if (!plainObject(parsed)) invalid();
  return parsed;
}

/** The tenant's phase row, or null before the first write. A malformed row is refused. */
export async function readTenantRuntimeBootstrapPhase(
  db: DatabaseAdapter,
  tenantId: string
): Promise<TenantRuntimeBootstrapPhaseRow | null> {
  const row = await readRow(db, tenantId, TENANT_RUNTIME_BOOTSTRAP_PHASE_KEY);
  if (!row) return null;
  if (!(TENANT_RUNTIME_BOOTSTRAP_PHASES as readonly (string | null)[]).includes(row.status))
    invalid();
  const phase = row.status as TenantRuntimeBootstrapPhase;
  return {
    tenantId,
    phase,
    value: assertTenantRuntimeBootstrapPhaseValue(phase, storedObject(row.value_json)),
    version: storedInteger(row.epoch_or_version, 1),
    updatedAt: storedInteger(row.updated_at, 0),
  };
}

/** One configuration document of the tenant, or null when none is stored under `key`. */
export async function readTenantRuntimeConfigKv(
  db: DatabaseAdapter,
  tenantId: string,
  key: string
): Promise<TenantRuntimeConfigKvRow | null> {
  const row = await readRow(db, tenantId, configStateKey(key));
  if (!row) return null;
  if (row.status !== TENANT_RUNTIME_CONFIG_KV_STATUS) invalid();
  return {
    tenantId,
    key,
    value: storedObject(row.value_json),
    version: storedInteger(row.epoch_or_version, 1),
    updatedAt: storedInteger(row.updated_at, 0),
  };
}
