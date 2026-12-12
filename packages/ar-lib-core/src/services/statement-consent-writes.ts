/** Statement consent writes: metadata snapshots and account-local atomic effects. */
import type { DatabaseAdapter } from '../db/adapter';
import {
  createStatementConsentD1Capability,
  type StatementConsentAtomicCapability,
  type StatementConsentPostgresProvider,
} from '../db/statement-consent-atomic';
import type { Env } from '../types/env';
import type { ConsentEvidence } from '../types/consent-statements';
import type { StatementConsentStores } from './statement-consent-stores';
import {
  applyStatementConsentTransition,
  STATEMENT_CONSENT_RECORD_COLUMNS,
  STATEMENT_CONSENT_TENANT_GUARD_KEY,
  statementConsentGuardCorrelationId,
  statementConsentGuardKey,
  statementConsentHistoryId,
  type StatementConsentRawRecord,
  type StatementConsentRawHistory,
  type StatementConsentDefinitionSnapshot,
} from './statement-consent-transitions';

const DEFAULT_OPERATION_TTL_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface StatementConsentWriteOptions {
  env?: Env;
  actor?: { id: string; type: string };
}

function hasPostgresCapability(
  db: DatabaseAdapter
): db is DatabaseAdapter & StatementConsentPostgresProvider {
  return (
    'statementConsentAtomicCapability' in db &&
    typeof db.statementConsentAtomicCapability === 'function'
  );
}

export function statementConsentAtomicCapability(
  db: DatabaseAdapter
): StatementConsentAtomicCapability {
  if (db.getType() === 'd1') return createStatementConsentD1Capability(db);
  if (db.getType() === 'postgres' && hasPostgresCapability(db)) {
    return db.statementConsentAtomicCapability();
  }
  // DSQL must never fall back to the old sequential writer.
  throw new Error('statement_consent_atomic_backend_unsupported');
}

export async function statementConsentOperationTtl(env?: Env): Promise<number> {
  const configured: unknown = env && Reflect.get(env, 'STATEMENT_CONSENT_OPERATION_TTL_MS');
  const raw =
    configured ??
    (await env?.KV?.get('statement_consent_operation_ttl_ms')) ??
    DEFAULT_OPERATION_TTL_MS;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new Error('statement_consent_operation_ttl_invalid');
  return value;
}

export interface StatementConsentGuardRow {
  account_id: string;
  physical_id: string;
  restore_epoch: string;
  mode: string;
  definition_generation: number;
  closed_generation: number;
}

interface RawCoordinationGuardRow {
  status: string | null;
  epoch_or_version: number | string;
  fencing_token: number | string;
  correlation_id: string | null;
  value_json: string | null;
}

export function decodeStatementConsentGuardRow(
  row: RawCoordinationGuardRow | null
): StatementConsentGuardRow | null {
  if (!row || !row.status) return null;
  let accountId = '';
  let physicalId = '';
  let restoreEpoch = '';
  if (typeof row.value_json === 'string' && row.value_json.trim()) {
    try {
      const parsed = JSON.parse(row.value_json) as Record<string, unknown>;
      if (
        typeof parsed.account_id === 'string' &&
        typeof parsed.physical_id === 'string' &&
        typeof parsed.restore_epoch === 'string'
      ) {
        accountId = parsed.account_id;
        physicalId = parsed.physical_id;
        restoreEpoch = parsed.restore_epoch;
      }
    } catch {
      return null;
    }
  }
  if ((!accountId || !physicalId || !restoreEpoch) && typeof row.correlation_id === 'string') {
    try {
      const tuple: unknown = JSON.parse(row.correlation_id);
      if (
        Array.isArray(tuple) &&
        tuple.length === 3 &&
        typeof tuple[0] === 'string' &&
        typeof tuple[1] === 'string' &&
        typeof tuple[2] === 'string'
      ) {
        accountId = tuple[0];
        physicalId = tuple[1];
        restoreEpoch = tuple[2];
      }
    } catch {
      return null;
    }
  }
  if (!accountId || !physicalId || !restoreEpoch) return null;
  const expectedCorrelation = statementConsentGuardCorrelationId(
    accountId,
    physicalId,
    restoreEpoch
  );
  if (row.correlation_id !== expectedCorrelation) return null;
  return {
    account_id: accountId,
    physical_id: physicalId,
    restore_epoch: restoreEpoch,
    mode: row.status,
    definition_generation: Number(row.epoch_or_version ?? 0),
    closed_generation: Number(row.fencing_token ?? 0),
  };
}

export async function readStatementConsentGuard(
  account: DatabaseAdapter,
  tenantId: string,
  stateKey: string
): Promise<StatementConsentGuardRow | null> {
  const row = await account.queryOne<RawCoordinationGuardRow>(
    `SELECT status, epoch_or_version, fencing_token, correlation_id, value_json
       FROM core_coordination_state
      WHERE scope_id = ? AND namespace = 'schema_metadata' AND state_key = ?`,
    [tenantId, stateKey],
    { consistencyClass: 'primary_required' }
  );
  return decodeStatementConsentGuardRow(row);
}

/** A concurrent insert or lost acknowledgement is recoverable only by a matching primary row. */
async function bootstrapRow<T>(
  account: DatabaseAdapter,
  sql: string,
  params: unknown[],
  read: () => Promise<T | null>,
  matches: (row: T) => boolean
): Promise<T> {
  try {
    const result = await account.execute(sql, params);
    if (!result.success) throw new Error('statement_consent_bootstrap_result_unknown');
  } catch (error) {
    const row = await read();
    if (row && matches(row)) return row;
    throw error;
  }
  const row = await read();
  if (!row || !matches(row)) throw new Error('statement_consent_restore_rebind_required');
  return row;
}

/** A guard's identity is trusted only at creation on an already resolved account store. */
export async function ensureStatementConsentTenantGuard(
  account: DatabaseAdapter,
  tenantId: string,
  now = Date.now()
): Promise<StatementConsentGuardRow> {
  const fenced = await account.queryOne<{ fenced: number }>(
    `SELECT 1 AS fenced
       FROM core_snapshot_boundaries
      WHERE tenant_id = ?
        AND (
          (boundary_kind = 'restore_target' AND state IN ('loading', 'invalid'))
          OR (boundary_kind = 'placement_capture' AND state IN ('write_fenced', 'cutover_committed'))
        )
      LIMIT 1`,
    [tenantId],
    { consistencyClass: 'primary_required' }
  );
  if (fenced) throw new Error('statement_consent_restore_rebind_required');

  const read = () =>
    readStatementConsentGuard(account, tenantId, STATEMENT_CONSENT_TENANT_GUARD_KEY);
  let guard = await read();
  if (!guard) {
    const existing = await account.queryOne<{ present: number }>(
      `SELECT 1 AS present
         FROM idempotency_records
        WHERE tenant_id = ? AND scope = 'statement_consent'
       UNION ALL
       SELECT 1 AS present
         FROM user_consent_records
        WHERE tenant_id = ? AND record_kind = 'statement' AND account_id IS NOT NULL
       UNION ALL
       SELECT 1 AS present
         FROM core_coordination_state
        WHERE scope_id = ? AND namespace = 'schema_metadata'
          AND state_key <> ? AND lease_owner IS NULL AND correlation_id IS NOT NULL
       LIMIT 1`,
      [tenantId, tenantId, tenantId, STATEMENT_CONSENT_TENANT_GUARD_KEY],
      { consistencyClass: 'primary_required' }
    );
    if (existing) throw new Error('statement_consent_restore_rebind_required');
    const accountId = crypto.randomUUID();
    const physicalId = crypto.randomUUID();
    const restoreEpoch = crypto.randomUUID();
    const correlationId = statementConsentGuardCorrelationId(accountId, physicalId, restoreEpoch);
    const valueJson = JSON.stringify({
      account_id: accountId,
      physical_id: physicalId,
      restore_epoch: restoreEpoch,
    });
    guard = await bootstrapRow(
      account,
      `INSERT INTO core_coordination_state (
         scope_id, namespace, state_key, status, epoch_or_version, fencing_token,
         correlation_id, value_json, created_at, updated_at
       )
       VALUES (?, 'schema_metadata', ?, 'enforced', 0, 0, ?, ?, ?, ?)
       ON CONFLICT (scope_id, namespace, state_key) DO NOTHING`,
      [tenantId, STATEMENT_CONSENT_TENANT_GUARD_KEY, correlationId, valueJson, now, now],
      read,
      (row) =>
        Boolean(row.account_id) &&
        Boolean(row.physical_id) &&
        Boolean(row.restore_epoch) &&
        row.mode === 'enforced'
    );
  }
  if (
    !guard ||
    !guard.account_id ||
    !guard.physical_id ||
    !guard.restore_epoch ||
    guard.mode === 'closed'
  ) {
    throw new Error('statement_consent_restore_rebind_required');
  }
  return guard;
}

export interface StatementConsentDefinition extends StatementConsentDefinitionSnapshot {
  closed_generation: number;
  record_retention_days: number | null;
  reconsent_interval_days: number | null;
  withdrawal_allowed: boolean;
  /**
   * The version from which agreement is required (`YYYYMMDD`). Publishing a version that asks
   * people again moves it there; one that does not leaves it. Null for a statement published
   * before it was kept: the current version is required.
   */
  required_consent_version: string | null;
}

/**
 * Whether an agreement has run out: its own expiry has passed, or a record kept before its
 * settings were (no snapshot) is older than the re-consent interval defined now, as
 * checkUserConsentSatisfaction judges it.
 */
export function statementConsentExpired(
  record: Pick<
    StatementConsentRawRecord,
    'expires_at' | 'granted_at' | 'consent_settings_snapshot_at'
  >,
  definition: Pick<StatementConsentDefinition, 'reconsent_interval_days'>,
  nowMs: number
): boolean {
  if (record.expires_at != null && record.expires_at <= nowMs) return true;
  return (
    record.consent_settings_snapshot_at == null &&
    definition.reconsent_interval_days !== null &&
    definition.reconsent_interval_days > 0 &&
    record.granted_at != null &&
    record.granted_at + definition.reconsent_interval_days * DAY_MS <= nowMs
  );
}

/**
 * Whether the subject's record satisfies the statement as defined now: the latest decision is an
 * agreement, it has not expired (the re-consent interval is applied when it is granted) and it
 * is to a version at or after the one agreement is required from.
 */
export function statementConsentSatisfied(
  record: Pick<
    StatementConsentRawRecord,
    'status' | 'version' | 'expires_at' | 'granted_at' | 'consent_settings_snapshot_at'
  > | null,
  definition: Pick<
    StatementConsentDefinition,
    'version' | 'required_consent_version' | 'reconsent_interval_days'
  >,
  nowMs: number = Date.now()
): boolean {
  if (!record || record.status !== 'granted') return false;
  if (statementConsentExpired(record, definition, nowMs)) return false;
  // Versions are YYYYMMDD: their order is their string order.
  const from = definition.required_consent_version ?? definition.version;
  return record.version >= from;
}

const optionalNumber = (value: unknown): number | null => (value == null ? null : Number(value));

export async function readStatementConsentRecord(
  account: DatabaseAdapter,
  tenantId: string,
  userId: string,
  statementId: string
): Promise<StatementConsentRawRecord | null> {
  const row = await account.queryOne<
    StatementConsentRawRecord & {
      revision?: number | string;
      withdrawal_generation?: number | string;
      history_json?: string | null;
      account_id?: string | null;
    }
  >(
    `SELECT * FROM user_consent_records
      WHERE tenant_id = ? AND user_id = ? AND statement_id = ? AND record_kind = 'statement'`,
    [tenantId, userId, statementId],
    { consistencyClass: 'primary_required' }
  );
  if (!row) return null;
  const normalized: StatementConsentRawRecord = {
    ...row,
    account_id: row.account_id ?? null,
    revision: Number(row.revision ?? 1),
    withdrawal_generation: Number(row.withdrawal_generation ?? 0),
    history_json: typeof row.history_json === 'string' ? row.history_json : '[]',
  };
  // node-postgres returns BIGINT as strings. Never let a string enter projections or arithmetic.
  for (const column of STATEMENT_CONSENT_RECORD_COLUMNS) {
    if (column.endsWith('_at') || column.endsWith('_until') || column.endsWith('_days_snapshot')) {
      Object.assign(normalized, { [column]: optionalNumber(row[column]) });
    } else if (row[column] === undefined) Object.assign(normalized, { [column]: null });
  }
  return normalized;
}

/** A single metadata query captures version, document hash, settings and generation together. */
export async function readStatementConsentDefinition(
  metadata: DatabaseAdapter,
  tenantId: string,
  statementId: string,
  versionId?: string
): Promise<StatementConsentDefinition | null> {
  const row = await metadata.queryOne<
    StatementConsentDefinition & { withdrawal_allowed: number | boolean | null }
  >(
    `SELECT d.tenant_id, d.id AS statement_id, v.id AS version_id, v.version, v.content_hash,
            d.definition_generation, d.closed_generation,
            CASE WHEN d.retired_at IS NOT NULL THEN 0 ELSE d.is_active END AS is_active,
            v.status AS version_status,
            d.record_retention_days, d.reconsent_interval_days, d.withdrawal_allowed,
            d.required_consent_version
       FROM consent_statements d
       JOIN consent_statement_versions v ON v.statement_id = d.id AND v.tenant_id = d.tenant_id
      WHERE d.tenant_id = ? AND d.id = ? AND ${versionId ? 'v.id = ?' : 'v.is_current = 1'}`,
    versionId ? [tenantId, statementId, versionId] : [tenantId, statementId],
    { consistencyClass: 'primary_required' }
  );
  return row
    ? {
        ...row,
        is_active: Number(row.is_active),
        content_hash: row.content_hash ?? null,
        definition_generation: Number(row.definition_generation),
        closed_generation: Number(row.closed_generation),
        record_retention_days: optionalNumber(row.record_retention_days),
        reconsent_interval_days: optionalNumber(row.reconsent_interval_days),
        withdrawal_allowed: row.withdrawal_allowed == null || Number(row.withdrawal_allowed) !== 0,
        required_consent_version:
          typeof row.required_consent_version === 'string' && row.required_consent_version
            ? row.required_consent_version
            : null,
      }
    : null;
}

/** Ensure account guard state, then execute the single-batch CAS transition. */
export async function writeStatementConsentDecision(
  stores: StatementConsentStores,
  tenantId: string,
  userId: string,
  statementId: string,
  decision: 'granted' | 'denied',
  definition: StatementConsentDefinition,
  before: StatementConsentRawRecord | null,
  evidence: ConsentEvidence,
  ipHash: string | undefined,
  options: StatementConsentWriteOptions = {}
): Promise<void> {
  const capability = statementConsentAtomicCapability(stores.account);
  const now = Date.now();
  const sameVersion = before?.version_id === definition.version_id;
  const withdraw = decision === 'denied' && before?.status === 'granted';
  if (withdraw && !definition.withdrawal_allowed) return;
  // A refusal already recorded for this version stands; one for an earlier version is replaced,
  // so the refusal of the version asked now is the latest answer.
  if (decision === 'denied' && before?.status === 'denied' && sameVersion) return;
  // An agreement that has expired (the re-consent interval) is given again, with a new expiry.
  const expired = before !== null && statementConsentExpired(before, definition, now);
  const noop =
    decision === 'granted' &&
    before?.status === 'granted' &&
    sameVersion &&
    before.content_hash === definition.content_hash &&
    !expired;
  // A withdrawal keeps the version that was agreed to, unless it answers a newer version (a
  // refusal of the version asked now, which ends the earlier agreement).
  const keepBeforeVersion = withdraw && before !== null && sameVersion;
  const tenant = await ensureStatementConsentTenantGuard(stores.account, tenantId, now);
  if (before?.account_id && before.account_id !== tenant.account_id) {
    throw new Error('statement_consent_restore_rebind_required');
  }

  const guardKey = statementConsentGuardKey(statementId);
  const correlationId = statementConsentGuardCorrelationId(
    tenant.account_id,
    tenant.physical_id,
    tenant.restore_epoch
  );
  const guardValueJson = JSON.stringify({
    account_id: tenant.account_id,
    physical_id: tenant.physical_id,
    restore_epoch: tenant.restore_epoch,
  });
  let statementGuard = await bootstrapRow(
    stores.account,
    `INSERT INTO core_coordination_state (
       scope_id, namespace, state_key, status, epoch_or_version, fencing_token,
       correlation_id, value_json, created_at, updated_at
     )
     VALUES (?, 'schema_metadata', ?, 'enforced', ?, ?, ?, ?, ?, ?)
     ON CONFLICT (scope_id, namespace, state_key) DO NOTHING`,
    [
      tenantId,
      guardKey,
      definition.definition_generation,
      definition.closed_generation,
      correlationId,
      guardValueJson,
      now,
      now,
    ],
    () => readStatementConsentGuard(stores.account, tenantId, guardKey),
    (row) =>
      row.account_id === tenant.account_id &&
      row.physical_id === tenant.physical_id &&
      row.restore_epoch === tenant.restore_epoch
  );

  // If metadata activated a newer generation before background projection ran, advance monotonically.
  if (
    statementGuard.definition_generation < definition.definition_generation &&
    statementGuard.closed_generation <= definition.closed_generation
  ) {
    const nextMode = definition.is_active === 1 ? 'enforced' : 'closed';
    await stores.account.execute(
      `UPDATE core_coordination_state
          SET status = ?,
              epoch_or_version = ?,
              fencing_token = ?,
              updated_at = CASE WHEN updated_at > ? THEN updated_at ELSE ? END
        WHERE scope_id = ?
          AND namespace = 'schema_metadata'
          AND state_key = ?
          AND correlation_id = ?
          AND epoch_or_version <= ?
          AND fencing_token <= ?
          AND (status <> 'closed' OR ? = 'closed' OR epoch_or_version < ?)`,
      [
        nextMode,
        definition.definition_generation,
        definition.closed_generation,
        now,
        now,
        tenantId,
        guardKey,
        correlationId,
        definition.definition_generation,
        definition.closed_generation,
        nextMode,
        definition.definition_generation,
      ]
    );
    const refreshed = await readStatementConsentGuard(stores.account, tenantId, guardKey);
    if (refreshed) statementGuard = refreshed;
  }

  const expectedRevision = before === null ? 0 : Number(before.revision ?? 1);
  const expectedWithdrawalGeneration =
    before === null ? 0 : Number(before.withdrawal_generation ?? 0);

  const operationId =
    crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
  const retention = {
    consent_settings_snapshot_at: now,
    record_retention_days_snapshot: definition.record_retention_days,
    reconsent_interval_days_snapshot: definition.reconsent_interval_days,
    retain_until:
      definition.record_retention_days === null
        ? null
        : now + definition.record_retention_days * DAY_MS,
  };
  const after: StatementConsentRawRecord =
    noop && before
      ? { ...before }
      : {
          id: before?.id ?? crypto.randomUUID(),
          tenant_id: tenantId,
          user_id: userId,
          statement_id: statementId,
          version_id: keepBeforeVersion && before ? before.version_id : definition.version_id,
          version: keepBeforeVersion && before ? before.version : definition.version,
          content_hash: keepBeforeVersion && before ? before.content_hash : definition.content_hash,
          status: withdraw ? 'withdrawn' : decision,
          granted_at: decision === 'granted' ? now : (before?.granted_at ?? null),
          withdrawn_at: withdraw ? now : null,
          expires_at: withdraw
            ? (before?.expires_at ?? null)
            : decision === 'granted' &&
                definition.reconsent_interval_days !== null &&
                definition.reconsent_interval_days > 0
              ? now + definition.reconsent_interval_days * DAY_MS
              : null,
          client_id: evidence.client_id ?? before?.client_id ?? null,
          ip_address_hash: ipHash ?? null,
          user_agent: evidence.user_agent ?? null,
          receipt_id: before?.receipt_id ?? null,
          created_at: before?.created_at ?? now,
          updated_at: now,
          ...retention,
        };
  const history: StatementConsentRawHistory | null = noop
    ? null
    : {
        id: statementConsentHistoryId(tenantId, operationId),
        tenant_id: tenantId,
        user_id: userId,
        statement_id: statementId,
        action: withdraw
          ? 'withdrawn'
          : decision === 'denied'
            ? 'denied'
            : before?.status === 'granted' && before.version < after.version
              ? 'version_upgraded'
              : 'granted',
        version_before: before?.version ?? null,
        version_after: after.version,
        version_id_before: before?.version_id ?? null,
        version_id_after: after.version_id,
        status_before: before?.status ?? null,
        status_after: after.status,
        granted_at: after.granted_at,
        withdrawn_at: after.withdrawn_at,
        expires_at: after.expires_at,
        content_hash_after: after.content_hash,
        ip_address_hash: after.ip_address_hash,
        user_agent: after.user_agent,
        client_id: after.client_id,
        metadata_json:
          options.actor?.type === 'admin'
            ? JSON.stringify({ initiated_by: 'admin', actor_id: options.actor.id })
            : null,
        created_at: now,
        ...retention,
      };
  const ttl = await statementConsentOperationTtl(options.env);
  const result = await applyStatementConsentTransition(capability, {
    operationId,
    actor: options.actor ?? { id: userId, type: 'user' },
    owner: {
      tenantId,
      userId,
      statementId,
      accountId: tenant.account_id,
      physicalId: tenant.physical_id,
      restoreEpoch: tenant.restore_epoch,
    },
    expected: {
      revision: expectedRevision,
      withdrawalGeneration: expectedWithdrawalGeneration,
      definitionGeneration: definition.definition_generation,
      closedGeneration: definition.closed_generation,
    },
    definition: {
      ...definition,
      version_id: after.version_id,
      version: after.version,
      content_hash: after.content_hash,
    },
    action: withdraw ? 'withdraw' : decision === 'granted' ? 'grant' : 'deny',
    // Bound clock skew by the same configured lifetime; the expiry stays tied to this request.
    issuedAt: Math.max(0, now - ttl),
    expiresAt: now + ttl,
    effectAt: now,
    before,
    after,
    history,
    noop: Boolean(noop),
  });
  if (result.outcome === 'rejected') throw new Error('statement_consent_transition_rejected');
}

/** Admin withdrawal also works for retained evidence whose definition has disappeared. */
export async function withdrawStatementConsent(
  stores: StatementConsentStores,
  tenantId: string,
  userId: string,
  statementId: string,
  options: StatementConsentWriteOptions
): Promise<'withdrawn' | 'missing' | 'not_granted' | 'withdrawal_forbidden'> {
  const before = await readStatementConsentRecord(stores.account, tenantId, userId, statementId);
  if (!before) return 'missing';
  if (before.status !== 'granted') return 'not_granted';
  const settings = await stores.metadata.queryOne<{
    definition_generation: number | string;
    closed_generation: number | string;
    withdrawal_allowed: number | string | null;
    record_retention_days: number | string | null;
    reconsent_interval_days: number | string | null;
  }>(
    'SELECT definition_generation, closed_generation, withdrawal_allowed, record_retention_days, reconsent_interval_days FROM consent_statements WHERE tenant_id = ? AND id = ?',
    [tenantId, statementId],
    { consistencyClass: 'primary_required' }
  );
  if (settings?.withdrawal_allowed != null && Number(settings.withdrawal_allowed) === 0)
    return 'withdrawal_forbidden';
  const projected = settings
    ? null
    : await readStatementConsentGuard(
        stores.account,
        tenantId,
        statementConsentGuardKey(statementId)
      );
  await writeStatementConsentDecision(
    stores,
    tenantId,
    userId,
    statementId,
    'denied',
    {
      tenant_id: tenantId,
      statement_id: statementId,
      version_id: before.version_id,
      version: before.version,
      content_hash: before.content_hash,
      is_active: 0,
      version_status: 'archived',
      definition_generation: Number(
        settings?.definition_generation ?? projected?.definition_generation ?? 0
      ),
      closed_generation: Number(settings?.closed_generation ?? projected?.closed_generation ?? 0),
      record_retention_days: optionalNumber(settings?.record_retention_days),
      reconsent_interval_days: optionalNumber(settings?.reconsent_interval_days),
      withdrawal_allowed: true,
      required_consent_version: null,
    },
    before,
    {},
    undefined,
    options
  );
  return 'withdrawn';
}
