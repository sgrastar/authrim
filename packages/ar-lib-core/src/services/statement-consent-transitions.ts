import type { PreparedStatement } from '../db/adapter';
import type { StatementConsentAtomicCapability } from '../db/statement-consent-atomic';
import type { ConsentItemAction, ConsentRecordStatus } from '../types/consent-statements';

/** Account-local atomic transitions admitted by a trusted metadata definition snapshot. */
export interface StatementConsentRawRecord {
  id: string;
  tenant_id: string;
  user_id: string;
  statement_id: string;
  version_id: string;
  version: string;
  status: ConsentRecordStatus;
  granted_at: number | null;
  withdrawn_at: number | null;
  expires_at: number | null;
  client_id: string | null;
  ip_address_hash: string | null;
  user_agent: string | null;
  receipt_id: string | null;
  created_at: number;
  updated_at: number;
  retain_until: number | null;
  consent_settings_snapshot_at: number | null;
  record_retention_days_snapshot: number | null;
  reconsent_interval_days_snapshot: number | null;
  content_hash: string | null;
  /** Consolidated CAS / embedded state columns on `user_consent_records` (not part of 21-col record projection). */
  account_id?: string | null;
  revision?: number;
  withdrawal_generation?: number;
  history_json?: string;
}

export interface StatementConsentRawHistory {
  id: string;
  tenant_id: string;
  user_id: string;
  statement_id: string;
  action: ConsentItemAction;
  version_before: string | null;
  version_after: string | null;
  status_before: string | null;
  status_after: string | null;
  ip_address_hash: string | null;
  user_agent: string | null;
  client_id: string | null;
  metadata_json: string | null;
  created_at: number;
  version_id_before: string | null;
  version_id_after: string | null;
  granted_at: number | null;
  withdrawn_at: number | null;
  expires_at: number | null;
  retain_until: number | null;
  consent_settings_snapshot_at: number | null;
  record_retention_days_snapshot: number | null;
  reconsent_interval_days_snapshot: number | null;
  content_hash_after: string | null;
}

export const STATEMENT_CONSENT_RECORD_COLUMNS = [
  'id',
  'tenant_id',
  'user_id',
  'statement_id',
  'version_id',
  'version',
  'status',
  'granted_at',
  'withdrawn_at',
  'expires_at',
  'client_id',
  'ip_address_hash',
  'user_agent',
  'receipt_id',
  'created_at',
  'updated_at',
  'retain_until',
  'consent_settings_snapshot_at',
  'record_retention_days_snapshot',
  'reconsent_interval_days_snapshot',
  'content_hash',
] as const satisfies readonly (keyof StatementConsentRawRecord)[];

export const STATEMENT_CONSENT_HISTORY_COLUMNS = [
  'id',
  'tenant_id',
  'user_id',
  'statement_id',
  'action',
  'version_before',
  'version_after',
  'status_before',
  'status_after',
  'ip_address_hash',
  'user_agent',
  'client_id',
  'metadata_json',
  'created_at',
  'version_id_before',
  'version_id_after',
  'granted_at',
  'withdrawn_at',
  'expires_at',
  'retain_until',
  'consent_settings_snapshot_at',
  'record_retention_days_snapshot',
  'reconsent_interval_days_snapshot',
  'content_hash_after',
] as const satisfies readonly (keyof StatementConsentRawHistory)[];

const MAX_BYTES = 32_768;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const MAX_EMBEDDED_HISTORY_ENTRIES = 50;

export const STATEMENT_CONSENT_TENANT_GUARD_KEY = 'statement_consent_tenant';
export const statementConsentGuardKey = (statementId: string): string =>
  `statement_consent:${statementId}`;
export const statementConsentGuardCorrelationId = (
  accountId: string,
  physicalId: string,
  restoreEpoch: string
): string => JSON.stringify([accountId, physicalId, restoreEpoch]);

export interface StatementConsentDefinitionSnapshot {
  tenant_id: string;
  statement_id: string;
  version_id: string;
  version: string;
  content_hash: string | null;
  definition_generation: number;
  is_active: number;
  version_status: string;
}

export interface StatementConsentTransition {
  /** Read from metadata at submission time, never accepted from an HTTP body. */
  definition: StatementConsentDefinitionSnapshot;
  operationId: string;
  actor: { id: string; type: string };
  /** Obtained from trusted resolution, never from the consent HTTP body. */
  owner: {
    tenantId: string;
    userId: string;
    accountId: string;
    statementId: string;
    physicalId: string;
    restoreEpoch: string;
  };
  expected: {
    revision: number;
    withdrawalGeneration: number;
    definitionGeneration: number;
    closedGeneration: number;
  };
  action: 'grant' | 'deny' | 'withdraw';
  issuedAt: number;
  expiresAt: number;
  effectAt: number;
  before: StatementConsentRawRecord | null;
  after: StatementConsentRawRecord;
  history: StatementConsentRawHistory | null;
  noop: boolean;
}

export type StatementConsentOperationResult =
  | { outcome: 'rejected' }
  | {
      outcome: 'applied' | 'noop';
      revision: number;
      withdrawalGeneration: number;
    };

interface OperationRow {
  tenant_id: string;
  operation_id: string;
  payload_sha256: string;
  status: 'executing' | 'applied' | 'rejected';
  is_terminal: number;
  is_noop: number;
  expected_revision: number;
  expected_withdrawal_generation: number;
  action: 'grant' | 'deny' | 'withdraw';
  physical_id: string;
  restore_epoch: string;
}

function invalid(): never {
  throw new Error('statement_consent_transition_invalid');
}

function safe(value: number, upper = MAX_SAFE): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > upper) invalid();
}

function text(value: string): void {
  if (!value || value.length > 512 || value.includes('\0')) invalid();
}

/** The receipt key is tenant+op; existing history has a global PK. Preserve both contracts. */
export function statementConsentHistoryId(tenantId: string, operationId: string): string {
  text(tenantId);
  if (!/^[a-f0-9]{64}$/.test(operationId)) invalid();
  // Fixed-length op followed by the entire tenant string is unambiguous, including ':' in IDs.
  return `sc_${operationId}:${tenantId}`;
}

function checkRecord(record: StatementConsentRawRecord): void {
  for (const column of ['id', 'tenant_id', 'user_id', 'statement_id', 'version_id'] as const) {
    text(record[column]);
  }
  if (!/^\d{8}$/.test(record.version)) invalid();
  if (!['granted', 'denied', 'withdrawn', 'expired'].includes(record.status)) invalid();
  for (const column of ['created_at', 'updated_at'] as const) safe(record[column]);
  for (const column of [
    'granted_at',
    'withdrawn_at',
    'expires_at',
    'retain_until',
    'consent_settings_snapshot_at',
    'record_retention_days_snapshot',
    'reconsent_interval_days_snapshot',
  ] as const) {
    const value = record[column];
    if (value !== null) safe(value);
  }
}

function validate(input: StatementConsentTransition): void {
  if (!/^[a-f0-9]{64}$/.test(input.operationId)) invalid();
  text(input.actor.id);
  text(input.actor.type);
  if (input.actor.type.length > 128) invalid();
  for (const value of Object.values(input.owner)) text(value);
  safe(input.expected.revision, MAX_SAFE - 1);
  safe(input.expected.withdrawalGeneration, MAX_SAFE - 1);
  safe(input.expected.definitionGeneration);
  safe(input.expected.closedGeneration);
  for (const value of [input.issuedAt, input.expiresAt, input.effectAt]) safe(value);
  if (
    input.expiresAt < input.issuedAt ||
    input.effectAt < input.issuedAt ||
    input.effectAt > input.expiresAt
  )
    invalid();
  safe(input.definition.definition_generation);
  if (![0, 1].includes(input.definition.is_active)) invalid();
  for (const key of [
    'tenant_id',
    'statement_id',
    'version_id',
    'version',
    'version_status',
  ] as const)
    text(input.definition[key]);
  for (const hash of [
    input.definition.content_hash,
    input.after.content_hash,
    input.before?.content_hash ?? null,
    input.history?.content_hash_after ?? null,
  ]) {
    if (hash !== null && (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))) invalid();
  }
  if (input.history && input.history.content_hash_after !== input.after.content_hash) invalid();
  checkRecord(input.after);
  if (input.before) checkRecord(input.before);
  const ownerMatches = (row: StatementConsentRawRecord | StatementConsentRawHistory) =>
    row.tenant_id === input.owner.tenantId &&
    row.user_id === input.owner.userId &&
    row.statement_id === input.owner.statementId;
  if (!ownerMatches(input.after) || (input.before && !ownerMatches(input.before))) invalid();
  if (
    input.before &&
    (input.after.id !== input.before.id ||
      input.after.created_at !== input.before.created_at ||
      input.after.updated_at < input.before.updated_at)
  )
    invalid();
  if (input.noop) {
    if (
      input.action !== 'grant' ||
      !input.before ||
      input.history ||
      JSON.stringify(STATEMENT_CONSENT_RECORD_COLUMNS.map((column) => input.before?.[column])) !==
        JSON.stringify(STATEMENT_CONSENT_RECORD_COLUMNS.map((column) => input.after[column])) ||
      input.after.status !== 'granted'
    )
      invalid();
  } else {
    const history = input.history;
    if (
      !history ||
      !ownerMatches(history) ||
      history.id !== statementConsentHistoryId(input.owner.tenantId, input.operationId) ||
      history.status_before !== (input.before?.status ?? null) ||
      history.status_after !== input.after.status ||
      history.version_id_before !== (input.before?.version_id ?? null) ||
      history.version_before !== (input.before?.version ?? null) ||
      history.version_id_after !== input.after.version_id ||
      history.version_after !== input.after.version
    )
      invalid();
    safe(history.created_at);
    for (const column of [
      'granted_at',
      'withdrawn_at',
      'expires_at',
      'retain_until',
      'consent_settings_snapshot_at',
      'record_retention_days_snapshot',
      'reconsent_interval_days_snapshot',
    ] as const) {
      const value = history[column];
      if (value !== null) safe(value);
      if (history[column] !== input.after[column]) invalid();
    }
    if (
      (input.action === 'grant' &&
        (input.after.status !== 'granted' ||
          !['granted', 'version_upgraded'].includes(history.action))) ||
      (input.action === 'withdraw' &&
        (input.after.status !== 'withdrawn' || history.action !== 'withdrawn')) ||
      (input.action === 'deny' &&
        (!['denied', 'withdrawn'].includes(input.after.status) ||
          !['denied', 'withdrawn'].includes(history.action)))
    )
      invalid();
  }
  if (new TextEncoder().encode(JSON.stringify(input)).byteLength > MAX_BYTES) invalid();
}

async function digest(value: string): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  );
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function nullSafeMatch(column: string, value: unknown): { sql: string; params: unknown[] } {
  if (value === null || value === undefined) return { sql: `${column} IS NULL`, params: [] };
  return { sql: `${column} = ?`, params: [value] };
}

function buildEmbeddedHistoryJson(
  previousJson: string | undefined,
  history: StatementConsentRawHistory | null
): string {
  let existing: unknown[] = [];
  if (typeof previousJson === 'string' && previousJson.trim()) {
    try {
      const parsed: unknown = JSON.parse(previousJson);
      if (Array.isArray(parsed)) existing = parsed;
    } catch {
      existing = [];
    }
  }
  if (!history) return JSON.stringify(existing.slice(-MAX_EMBEDDED_HISTORY_ENTRIES));
  const next = [
    ...existing,
    {
      id: history.id,
      action: history.action,
      version_before: history.version_before,
      version_after: history.version_after,
      version_id_before: history.version_id_before,
      version_id_after: history.version_id_after,
      status_before: history.status_before,
      status_after: history.status_after,
      content_hash_after: history.content_hash_after,
      created_at: history.created_at,
    },
  ].slice(-MAX_EMBEDDED_HISTORY_ENTRIES);
  return JSON.stringify(next);
}

function buildAuditEventPayloadJson(history: StatementConsentRawHistory): string {
  return JSON.stringify({
    version_before: history.version_before,
    version_after: history.version_after,
    version_id_before: history.version_id_before,
    version_id_after: history.version_id_after,
    status_before: history.status_before,
    status_after: history.status_after,
    granted_at: history.granted_at,
    withdrawn_at: history.withdrawn_at,
    expires_at: history.expires_at,
    retain_until: history.retain_until,
    consent_settings_snapshot_at: history.consent_settings_snapshot_at,
    record_retention_days_snapshot: history.record_retention_days_snapshot,
    reconsent_interval_days_snapshot: history.reconsent_interval_days_snapshot,
    content_hash_after: history.content_hash_after,
    metadata_json: history.metadata_json,
  });
}

/** Exported for real fault tests to inspect/remove statements; not an externally supplied SQL list. */
export async function prepareStatementConsentTransition(
  capability: StatementConsentAtomicCapability,
  input: StatementConsentTransition,
  attemptId = crypto.randomUUID()
): Promise<{ payloadHash: string; statements: PreparedStatement[] }> {
  validate(input);
  const payloadHash = await digest(
    JSON.stringify([
      input.operationId,
      [input.actor.id, input.actor.type],
      [
        input.owner.tenantId,
        input.owner.userId,
        input.owner.accountId,
        input.owner.statementId,
        input.owner.physicalId,
        input.owner.restoreEpoch,
      ],
      [
        input.expected.revision,
        input.expected.withdrawalGeneration,
        input.expected.definitionGeneration,
        input.expected.closedGeneration,
      ],
      input.action,
      input.definition,
      input.issuedAt,
      input.expiresAt,
      input.effectAt,
      STATEMENT_CONSENT_RECORD_COLUMNS.map((column) => input.before?.[column] ?? null),
      STATEMENT_CONSENT_RECORD_COLUMNS.map((column) => input.after[column]),
      input.history
        ? STATEMENT_CONSENT_HISTORY_COLUMNS.map((column) => input.history?.[column])
        : null,
      input.noop,
    ])
  );

  const pg = capability.dialect === 'postgres';
  const nowExpr = pg
    ? 'CAST(FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000) AS BIGINT)'
    : "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
  const receiptId = statementConsentHistoryId(input.owner.tenantId, input.operationId);
  const statementGuardStateKey = statementConsentGuardKey(input.owner.statementId);
  const correlationId = statementConsentGuardCorrelationId(
    input.owner.accountId,
    input.owner.physicalId,
    input.owner.restoreEpoch
  );

  const beforeClause = (() => {
    if (input.before === null) {
      return {
        sql: `(? = 0 AND ? = 0 AND NOT EXISTS (
          SELECT 1 FROM user_consent_records r
           WHERE r.tenant_id = ? AND r.user_id = ? AND r.statement_id = ? AND r.record_kind = 'statement'
        ))`,
        params: [
          input.expected.revision,
          input.expected.withdrawalGeneration,
          input.owner.tenantId,
          input.owner.userId,
          input.owner.statementId,
        ],
      };
    }
    const nullableCols = [
      ['r.content_hash', input.before.content_hash],
      ['r.granted_at', input.before.granted_at],
      ['r.withdrawn_at', input.before.withdrawn_at],
      ['r.expires_at', input.before.expires_at],
      ['r.client_id', input.before.client_id],
      ['r.receipt_id', input.before.receipt_id],
      ['r.retain_until', input.before.retain_until],
      ['r.consent_settings_snapshot_at', input.before.consent_settings_snapshot_at],
      ['r.record_retention_days_snapshot', input.before.record_retention_days_snapshot],
      ['r.reconsent_interval_days_snapshot', input.before.reconsent_interval_days_snapshot],
    ] as const;
    const nullableMatches = nullableCols.map(([col, val]) => nullSafeMatch(col, val));
    return {
      sql: `EXISTS (
        SELECT 1 FROM user_consent_records r
         WHERE r.id = ?
           AND r.tenant_id = ?
           AND r.user_id = ?
           AND r.statement_id = ?
           AND r.record_kind = 'statement'
           AND r.revision = ?
           AND r.withdrawal_generation = ?
           AND r.version_id = ?
           AND r.version = ?
           AND r.status = ?
           AND r.created_at = ?
           AND r.updated_at = ?
           AND (r.account_id IS NULL OR r.account_id = ?)
           AND ${nullableMatches.map((m) => m.sql).join(' AND ')}
      )`,
      params: [
        input.before.id,
        input.owner.tenantId,
        input.owner.userId,
        input.owner.statementId,
        input.expected.revision,
        input.expected.withdrawalGeneration,
        input.before.version_id,
        input.before.version,
        input.before.status,
        input.before.created_at,
        input.before.updated_at,
        input.owner.accountId,
        ...nullableMatches.flatMap((m) => m.params),
      ],
    };
  })();

  const definitionContentHashMatches =
    input.definition.content_hash === input.after.content_hash ? 1 : 0;
  const admittedSql = `NOT EXISTS (
      SELECT 1 FROM core_snapshot_boundaries b
       WHERE b.tenant_id = ?
         AND (
           (b.boundary_kind = 'restore_target' AND b.state IN ('loading', 'invalid'))
           OR (b.boundary_kind = 'placement_capture' AND b.state IN ('write_fenced', 'cutover_committed'))
         )
    )
    AND EXISTS (
      SELECT 1 FROM core_coordination_state t
      JOIN core_coordination_state s
        ON s.scope_id = t.scope_id AND s.namespace = t.namespace
     WHERE t.scope_id = ?
       AND t.namespace = 'schema_metadata'
       AND t.state_key = ?
       AND t.status = 'enforced'
       AND t.correlation_id = ?
       AND s.state_key = ?
       AND (s.status = 'enforced' OR (? <> 'grant' AND s.status = 'closed'))
       AND s.correlation_id = ?
       AND s.epoch_or_version = ?
       AND s.fencing_token = ?
    )
    AND (${nowExpr} BETWEEN ? AND ?)
    AND ${beforeClause.sql}
    AND (? = ? AND ? = ? AND ? = ? AND ? = ? AND ? = ? AND ? = 1
         AND (? <> 'grant' OR (? = 1 AND ? = 'active')))
    AND NOT EXISTS (
      SELECT 1 FROM consent_statements ds
       WHERE ds.tenant_id = ? AND ds.id = ?
         AND ? = 'grant'
         AND (ds.is_active <> 1 OR ds.retired_at IS NOT NULL)
    )
    AND (? = 1 OR NOT EXISTS (SELECT 1 FROM core_audit_events h WHERE h.id = ?))`;

  const admittedParams: unknown[] = [
    input.owner.tenantId,
    input.owner.tenantId,
    STATEMENT_CONSENT_TENANT_GUARD_KEY,
    correlationId,
    statementGuardStateKey,
    input.action,
    correlationId,
    input.expected.definitionGeneration,
    input.expected.closedGeneration,
    input.issuedAt,
    input.expiresAt,
    ...beforeClause.params,
    input.definition.tenant_id,
    input.owner.tenantId,
    input.definition.statement_id,
    input.owner.statementId,
    input.definition.definition_generation,
    input.expected.definitionGeneration,
    input.definition.version_id,
    input.after.version_id,
    input.definition.version,
    input.after.version,
    definitionContentHashMatches,
    input.action,
    input.definition.is_active,
    input.definition.version_status,
    input.owner.tenantId,
    input.owner.statementId,
    input.action,
    input.noop ? 1 : 0,
    input.history?.id ?? receiptId,
  ];

  const receiptMetadataJson = JSON.stringify({
    expected_revision: input.expected.revision,
    expected_withdrawal_generation: input.expected.withdrawalGeneration,
    expected_definition_generation: input.expected.definitionGeneration,
    expected_closed_generation: input.expected.closedGeneration,
    physical_id: input.owner.physicalId,
    restore_epoch: input.owner.restoreEpoch,
  });

  const active = `EXISTS (
    SELECT 1 FROM idempotency_records o
     WHERE o.tenant_id = ?
       AND o.scope = 'statement_consent'
       AND o.idempotency_key = ?
       AND o.response_body = ?
       AND o.status = 'executing'
       AND o.is_noop = 0
  )`;
  const token = [input.owner.tenantId, input.operationId, attemptId];
  const withdrawalDelta = input.action === 'grant' ? 0 : 1;
  const targetRevision = input.noop ? input.expected.revision : input.expected.revision + 1;
  const targetWithdrawalGeneration = input.noop
    ? input.expected.withdrawalGeneration
    : input.expected.withdrawalGeneration + withdrawalDelta;
  const nextEmbeddedHistoryJson = buildEmbeddedHistoryJson(
    input.before?.history_json,
    input.history
  );

  const statements: PreparedStatement[] = [];
  if (pg) {
    statements.push({
      sql: `SELECT scope_id FROM core_coordination_state WHERE scope_id = ? AND namespace = 'schema_metadata' AND state_key IN (?, ?) FOR UPDATE`,
      params: [input.owner.tenantId, STATEMENT_CONSENT_TENANT_GUARD_KEY, statementGuardStateKey],
    });
    statements.push({
      sql: `SELECT id FROM user_consent_records WHERE tenant_id = ? AND user_id = ? AND statement_id = ? AND record_kind = 'statement' FOR UPDATE`,
      params: [input.owner.tenantId, input.owner.userId, input.owner.statementId],
    });
  }

  statements.push({
    sql: `INSERT INTO idempotency_records (
      id, tenant_id, scope, actor_id, actor_type, method, path, resource_id,
      idempotency_key, body_hash, status, response_body,
      user_id, account_id, statement_id, is_noop, metadata_json,
      created_at, updated_at, expires_at
    )
    SELECT ?, ?, 'statement_consent', ?, ?, ?, '', ?,
           ?, ?, CASE WHEN (${admittedSql}) THEN 'executing' ELSE 'rejected' END,
           CASE WHEN (${admittedSql}) THEN ? ELSE NULL END,
           ?, ?, ?, ?, ?,
           ?, ?, ?
    WHERE NOT EXISTS (
      SELECT 1 FROM idempotency_records o
       WHERE o.tenant_id = ? AND o.scope = 'statement_consent' AND o.idempotency_key = ?
    )`,
    params: [
      receiptId,
      input.owner.tenantId,
      input.actor.id,
      input.actor.type,
      input.action,
      input.owner.statementId,
      input.operationId,
      payloadHash,
      ...admittedParams,
      ...admittedParams,
      attemptId,
      input.owner.userId,
      input.owner.accountId,
      input.owner.statementId,
      input.noop ? 1 : 0,
      receiptMetadataJson,
      input.effectAt,
      input.effectAt,
      input.expiresAt,
      input.owner.tenantId,
      input.operationId,
    ],
  });

  if (input.before === null) {
    statements.push({
      sql: `INSERT INTO user_consent_records (
        id, record_kind, tenant_id, user_id, account_id, statement_id, version_id, version, status,
        revision, withdrawal_generation, granted_at, withdrawn_at, expires_at,
        client_id, ip_address_hash, user_agent, receipt_id,
        retain_until, consent_settings_snapshot_at, record_retention_days_snapshot,
        reconsent_interval_days_snapshot, content_hash, history_json, created_at, updated_at
      )
      SELECT ?, 'statement', ?, ?, ?, ?, ?, ?, ?,
             1, ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?,
             ?, ?, ?, ?, ?
       WHERE ${active}`,
      params: [
        input.after.id,
        input.after.tenant_id,
        input.after.user_id,
        input.owner.accountId,
        input.after.statement_id,
        input.after.version_id,
        input.after.version,
        input.after.status,
        withdrawalDelta,
        input.after.granted_at,
        input.after.withdrawn_at,
        input.after.expires_at,
        input.after.client_id,
        input.after.ip_address_hash,
        input.after.user_agent,
        input.after.receipt_id,
        input.after.retain_until,
        input.after.consent_settings_snapshot_at,
        input.after.record_retention_days_snapshot,
        input.after.reconsent_interval_days_snapshot,
        input.after.content_hash,
        nextEmbeddedHistoryJson,
        input.after.created_at,
        input.after.updated_at,
        ...token,
      ],
    });
  } else {
    statements.push({
      sql: `UPDATE user_consent_records
         SET account_id = ?,
             version_id = ?,
             version = ?,
             status = ?,
             revision = revision + 1,
             withdrawal_generation = withdrawal_generation + ?,
             granted_at = ?,
             withdrawn_at = ?,
             expires_at = ?,
             client_id = ?,
             ip_address_hash = ?,
             user_agent = ?,
             receipt_id = ?,
             retain_until = ?,
             consent_settings_snapshot_at = ?,
             record_retention_days_snapshot = ?,
             reconsent_interval_days_snapshot = ?,
             content_hash = ?,
             history_json = ?,
             updated_at = CASE WHEN updated_at > ? THEN updated_at ELSE ? END
       WHERE id = ?
         AND tenant_id = ?
         AND user_id = ?
         AND statement_id = ?
         AND record_kind = 'statement'
         AND revision = ?
         AND withdrawal_generation = ?
         AND ${active}`,
      params: [
        input.owner.accountId,
        input.after.version_id,
        input.after.version,
        input.after.status,
        withdrawalDelta,
        input.after.granted_at,
        input.after.withdrawn_at,
        input.after.expires_at,
        input.after.client_id,
        input.after.ip_address_hash,
        input.after.user_agent,
        input.after.receipt_id,
        input.after.retain_until,
        input.after.consent_settings_snapshot_at,
        input.after.record_retention_days_snapshot,
        input.after.reconsent_interval_days_snapshot,
        input.after.content_hash,
        nextEmbeddedHistoryJson,
        input.after.updated_at,
        input.after.updated_at,
        input.before.id,
        input.owner.tenantId,
        input.owner.userId,
        input.owner.statementId,
        input.expected.revision,
        input.expected.withdrawalGeneration,
        ...token,
      ],
    });
  }

  if (input.history) {
    if (input.before) {
      statements.push({
        sql: `UPDATE core_audit_events
           SET retention_until = ?,
               event_at = ?,
               updated_at = ?
         WHERE tenant_id = ?
           AND event_category = 'consent_item'
           AND subject_id = ?
           AND resource_id = ?
           AND (retention_until IS NULL OR retention_until < ?)
           AND ${active}`,
        params: [
          input.after.retain_until,
          input.after.consent_settings_snapshot_at,
          input.effectAt,
          input.owner.tenantId,
          input.owner.userId,
          input.owner.statementId,
          input.after.retain_until,
          ...token,
        ],
      });
    }
    statements.push({
      sql: `INSERT INTO core_audit_events (
        id, tenant_id, event_category, event_type,
        actor_type, actor_id, account_id, subject_id, subject_type,
        client_id, resource_type, resource_id,
        ip_address_hash, user_agent, payload_json,
        retention_until, event_at, created_at
      )
      SELECT ?, ?, 'consent_item', ?,
             ?, ?, ?, ?, 'user',
             ?, 'consent_statement', ?,
             ?, ?, ?,
             ?, ?, ?
       WHERE ${active}`,
      params: [
        input.history.id,
        input.history.tenant_id,
        input.history.action,
        input.actor.type,
        input.actor.id,
        input.owner.accountId,
        input.history.user_id,
        input.history.client_id,
        input.history.statement_id,
        input.history.ip_address_hash,
        input.history.user_agent,
        buildAuditEventPayloadJson(input.history),
        input.history.retain_until,
        input.history.consent_settings_snapshot_at,
        input.history.created_at,
        ...token,
      ],
    });
  }

  const retentionInvariant =
    input.before !== null && input.history !== null && input.after.retain_until !== null
      ? {
          sql: `AND NOT EXISTS (
            SELECT 1 FROM core_audit_events prior
             WHERE prior.tenant_id = ?
               AND prior.event_category = 'consent_item'
               AND prior.subject_id = ?
               AND prior.resource_id = ?
               AND (prior.retention_until IS NULL OR prior.retention_until < ?)
          )`,
          params: [
            input.owner.tenantId,
            input.owner.userId,
            input.owner.statementId,
            input.after.retain_until,
          ],
        }
      : { sql: '', params: [] };

  const finalizeInvariant = `(${nowExpr} BETWEEN ? AND ?)
    AND (
      is_noop = 1
      OR (
        EXISTS (
          SELECT 1 FROM user_consent_records r
           WHERE r.id = ?
             AND r.tenant_id = ?
             AND r.user_id = ?
             AND r.statement_id = ?
             AND r.record_kind = 'statement'
             AND r.revision = ?
             AND r.withdrawal_generation = ?
        )
        AND EXISTS (
          SELECT 1 FROM core_audit_events h
           WHERE h.id = ?
             AND h.tenant_id = ?
             AND h.event_category = 'consent_item'
        )
        ${retentionInvariant.sql}
      )
    )`;

  statements.push({
    sql: `UPDATE idempotency_records
       SET status = CASE WHEN (${finalizeInvariant}) THEN 'applied' ELSE 'invalid_transition_state' END,
           response_body = NULL,
           updated_at = ?
     WHERE tenant_id = ?
       AND scope = 'statement_consent'
       AND idempotency_key = ?
       AND response_body = ?
       AND status = 'executing'`,
    params: [
      input.issuedAt,
      input.expiresAt,
      input.after.id,
      input.owner.tenantId,
      input.owner.userId,
      input.owner.statementId,
      targetRevision,
      targetWithdrawalGeneration,
      input.history?.id ?? receiptId,
      input.owner.tenantId,
      ...retentionInvariant.params,
      input.effectAt,
      ...token,
    ],
  });

  return { payloadHash, statements };
}

function invalidReceipt(): never {
  throw new Error('statement_consent_receipt_invalid');
}

/** PostgreSQL int8 defaults to a decimal string. Never cast a DB row to a number-shaped type. */
function receiptInteger(value: unknown): number {
  let number: number;
  if (typeof value === 'number') {
    number = value;
  } else if (typeof value === 'string' && value.length <= 16 && /^(0|[1-9]\d*)$/.test(value)) {
    number = Number(value);
  } else {
    return invalidReceipt();
  }
  if (!Number.isSafeInteger(number) || number < 0 || Object.is(number, -0)) return invalidReceipt();
  return number;
}

function receiptText(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 512 ||
    value.includes('\0')
  ) {
    return invalidReceipt();
  }
  return value;
}

function receiptObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function decodeOperationRow(value: unknown): OperationRow {
  if (!receiptObject(value)) return invalidReceipt();
  let meta: Record<string, unknown> | null = null;
  if (typeof value.metadata_json === 'string') {
    try {
      const parsed: unknown = JSON.parse(value.metadata_json);
      if (!receiptObject(parsed)) return invalidReceipt();
      meta = parsed;
    } catch {
      return invalidReceipt();
    }
  } else if (value.metadata_json !== undefined && value.metadata_json !== null) {
    if (!receiptObject(value.metadata_json)) return invalidReceipt();
    meta = value.metadata_json;
  }
  const status = value.status;
  const action = value.action ?? value.method;
  if (status !== 'executing' && status !== 'applied' && status !== 'rejected')
    return invalidReceipt();
  if (action !== 'grant' && action !== 'deny' && action !== 'withdraw') return invalidReceipt();
  const rawTerminal =
    value.is_terminal !== undefined ? value.is_terminal : status === 'executing' ? 0 : 1;
  const terminal = receiptInteger(rawTerminal);
  const noop = receiptInteger(value.is_noop);
  if (terminal > 1 || noop > 1 || (status === 'executing' ? terminal !== 0 : terminal !== 1)) {
    return invalidReceipt();
  }
  const operationId = receiptText(value.operation_id ?? value.idempotency_key);
  const payloadHash = receiptText(value.payload_sha256 ?? value.body_hash);
  if (!/^[a-f0-9]{64}$/.test(operationId) || !/^[a-f0-9]{64}$/.test(payloadHash))
    return invalidReceipt();
  return {
    tenant_id: receiptText(value.tenant_id),
    operation_id: operationId,
    payload_sha256: payloadHash,
    status,
    is_terminal: terminal,
    is_noop: noop,
    expected_revision: receiptInteger(value.expected_revision ?? meta?.expected_revision),
    expected_withdrawal_generation: receiptInteger(
      value.expected_withdrawal_generation ?? meta?.expected_withdrawal_generation
    ),
    action,
    physical_id: receiptText(value.physical_id ?? meta?.physical_id),
    restore_epoch: receiptText(value.restore_epoch ?? meta?.restore_epoch),
  };
}

function receiptAdd(value: number, increment: 0 | 1): number {
  if (increment === 1 && value === MAX_SAFE) return invalidReceipt();
  const sum = value + increment;
  if (!Number.isSafeInteger(sum) || sum < 0) return invalidReceipt();
  return sum;
}

function result(
  value: unknown,
  hash: string,
  input: StatementConsentTransition
): StatementConsentOperationResult {
  const row = decodeOperationRow(value);
  if (row.is_terminal !== 1 || row.status === 'executing')
    throw new Error('statement_consent_result_unknown');
  const applied = row.status === 'applied';
  const changed = applied && row.is_noop !== 1;
  const revision = receiptAdd(row.expected_revision, changed ? 1 : 0);
  const withdrawalGeneration = receiptAdd(
    row.expected_withdrawal_generation,
    changed && row.action !== 'grant' ? 1 : 0
  );
  if (
    row.tenant_id !== input.owner.tenantId ||
    row.operation_id !== input.operationId ||
    row.payload_sha256 !== hash ||
    row.physical_id !== input.owner.physicalId ||
    row.restore_epoch !== input.owner.restoreEpoch ||
    row.expected_revision !== input.expected.revision ||
    row.expected_withdrawal_generation !== input.expected.withdrawalGeneration ||
    row.action !== input.action ||
    row.is_noop !== (input.noop ? 1 : 0)
  ) {
    throw new Error('statement_consent_operation_conflict');
  }
  if (!applied) return { outcome: 'rejected' };
  return {
    outcome: row.is_noop === 1 ? 'noop' : 'applied',
    revision,
    withdrawalGeneration,
  };
}

export async function applyStatementConsentTransition(
  capability: StatementConsentAtomicCapability,
  input: StatementConsentTransition
): Promise<StatementConsentOperationResult> {
  const plan = await prepareStatementConsentTransition(capability, input);
  const read = () =>
    capability.readOperation(
      `SELECT tenant_id, idempotency_key AS operation_id, body_hash AS payload_sha256,
              status, CASE WHEN status IN ('applied', 'rejected') THEN 1 ELSE 0 END AS is_terminal,
              is_noop, method AS action, metadata_json
         FROM idempotency_records
        WHERE tenant_id = ? AND scope = 'statement_consent' AND idempotency_key = ?`,
      [input.owner.tenantId, input.operationId]
    );
  const existing = await read();
  if (existing !== null) return result(existing, plan.payloadHash, input);
  try {
    await capability.executeStatementConsentBatch(plan.statements);
  } catch (error) {
    // Batch may have committed before transport failed. Only a primary receipt can recover it.
    const recovered = await read();
    if (recovered !== null) return result(recovered, plan.payloadHash, input);
    throw error;
  }
  const committed = await read();
  if (committed === null) throw new Error('statement_consent_result_unknown');
  return result(committed, plan.payloadHash, input);
}
