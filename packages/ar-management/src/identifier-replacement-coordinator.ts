import { replacementWebhookStatements } from './account-webhook-replacement';
import {
  NOT_RETIRED_FOR_ACCOUNT_SQL,
  notRetiredForAccountParams,
} from './account-directory-reservation';
import type { D1Database, D1DatabaseSession } from '@cloudflare/workers-types';
import type { DatabaseAdapter } from '@authrim/ar-lib-core';

interface OperationRow {
  operation_id: string;
  tenant_id: string;
  account_id: string;
  identifier_kind: 'email_exact' | 'external_subject';
  state:
    | 'directory_pending'
    | 'authoritative_switch_pending'
    | 'authoritative_switched'
    | 'revocation_pending'
    | 'completed'
    | 'blocked_forward_repair'
    | 'canceled';
  initiating_session_ref: string | null;
  authority: string;
}

interface HistoryRow {
  old_value_json: string | null;
  new_value_json: string | null;
}

interface ProjectionRow {
  identifier_side: 'old' | 'new';
  hmac_key_generation: number;
  normalization_version: number;
  virtual_bucket: number;
  blind_digest: string;
}

interface LookupIdentifierRow {
  route_schema_version: number;
  account_route_generation: number;
  required_binding_route_generation: number;
  residency_policy_id: string;
  route_projection_json: string;
  tenant_lifecycle_state: string;
  runtime_route_status: string;
  lifecycle_state: string;
}

interface ReservationRow {
  account_id: string;
  operation_id: string;
  claim_state: string;
}

interface ReplacementGateRow {
  tenant_id: string;
  account_id: string;
  index_kind: string;
  normalization_version: number;
  hmac_key_generation: number;
  old_virtual_bucket: number;
  old_blind_digest: string;
  virtual_bucket: number;
  identifier_blind_digest: string;
  claim_state: string;
}

const PERMANENT_FAILURES = new Set([
  'identifier_replacement_projection_invalid',
  'identifier_replacement_history_erased',
  'identifier_replacement_history_missing',
  'identifier_replacement_old_value_invalid',
  'identifier_replacement_new_value_invalid',
  'identifier_replacement_old_route_invalid',
  'identifier_replacement_reservation_conflict',
  'identifier_replacement_gate_mismatch',
  'identifier_replacement_pending_route_mismatch',
  'identifier_replacement_authoritative_conflict',
  'identifier_replacement_directory_verification_failed',
  'identifier_replacement_authoritative_verification_failed',
  'identifier_replacement_release_verification_failed',
  'identifier_replacement_gate_completion_failed',
  'identifier_replacement_completion_conflict',
]);

export function isPermanentIdentifierReplacementFailure(error: unknown): boolean {
  return error instanceof Error && PERMANENT_FAILURES.has(error.message);
}

export interface IdentifierReplacementCoordinatorDependencies {
  webhookCoreForAccount?(tenantId: string, userId: string): Promise<DatabaseAdapter>;
  pii: DatabaseAdapter;
  lookupForBucket(virtualBucket: number): Promise<D1Database>;
  revokeCredentials(input: {
    tenantId: string;
    accountId: string;
    initiatingSessionRef: string | null;
  }): Promise<void>;
  enqueueOldIdentifierNotification?(input: {
    operationId: string;
    tenantId: string;
    accountId: string;
    oldValue: string;
  }): Promise<void>;
  now?: () => number;
}

function primary(database: D1Database): D1DatabaseSession {
  if (typeof database.withSession !== 'function') {
    throw new Error('identifier_replacement_sessions_api_required');
  }
  return database.withSession('first-primary');
}

function parseValue(value: string | null, field: 'old' | 'new'): string {
  if (!value) throw new Error('identifier_replacement_history_erased');
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== 'string' || parsed.length < 3) throw new Error('invalid');
    return parsed;
  } catch {
    throw new Error(`identifier_replacement_${field}_value_invalid`);
  }
}

function replacementIdentifierKind(operation: OperationRow): 'email_exact' | 'external_subject' {
  if (
    operation.identifier_kind === 'email_exact' ||
    operation.identifier_kind === 'external_subject'
  ) {
    return operation.identifier_kind;
  }
  throw new Error('identifier_replacement_projection_invalid');
}

function authoritativeValueKey(operation: OperationRow): 'email' | 'preferred_username' {
  return replacementIdentifierKind(operation) === 'email_exact' ? 'email' : 'preferred_username';
}

function directoryAccountId(accountId: string): string {
  return accountId.startsWith('account:') ? accountId : `account:${accountId}`;
}

function pairProjections(rows: ProjectionRow[]): Array<{
  old: ProjectionRow;
  next: ProjectionRow;
}> {
  const oldRows = rows.filter((row) => row.identifier_side === 'old');
  const nextRows = rows.filter((row) => row.identifier_side === 'new');
  if (oldRows.length < 1 || oldRows.length > 2 || oldRows.length !== nextRows.length) {
    throw new Error('identifier_replacement_projection_invalid');
  }
  return oldRows.map((old) => {
    const next = nextRows.find(
      (candidate) => candidate.hmac_key_generation === old.hmac_key_generation
    );
    if (!next || next.normalization_version !== old.normalization_version) {
      throw new Error('identifier_replacement_projection_invalid');
    }
    return { old, next };
  });
}

export class IdentifierReplacementCoordinator {
  private readonly now: () => number;

  constructor(private readonly dependencies: IdentifierReplacementCoordinatorDependencies) {
    this.now = dependencies.now ?? (() => Math.floor(Date.now() / 1000));
  }

  async resume(input: {
    operationId: string;
    tenantId: string;
    accountId: string;
  }): Promise<{ state: OperationRow['state'] }> {
    let operation = await this.loadOperation(input);
    if (operation.state === 'completed' || operation.state === 'canceled') {
      return { state: operation.state };
    }
    if (operation.state === 'blocked_forward_repair') {
      throw new Error('identifier_replacement_blocked');
    }
    const history = await this.loadHistory(operation.operation_id);
    const oldValue = parseValue(history.old_value_json, 'old');
    const newValue = parseValue(history.new_value_json, 'new');
    const pairs = pairProjections(await this.loadProjections(operation.operation_id));

    if (operation.state === 'directory_pending') {
      await this.publishPending(operation, pairs);
      await this.updateOperationState(
        operation,
        'directory_pending',
        'authoritative_switch_pending'
      );
      operation = { ...operation, state: 'authoritative_switch_pending' };
    }

    if (operation.state === 'authoritative_switch_pending') {
      await this.switchAuthoritativeValue(operation, oldValue, newValue);
      operation = { ...operation, state: 'authoritative_switched' };
    }

    if (operation.state === 'authoritative_switched') {
      await this.convergeDirectory(operation, pairs);
      await this.verifyAuthoritativeValue(operation, newValue);
      await this.updateOperationState(operation, 'authoritative_switched', 'revocation_pending');
      operation = { ...operation, state: 'revocation_pending' };
    }

    if (operation.state === 'revocation_pending') {
      await this.dependencies.revokeCredentials({
        tenantId: operation.tenant_id,
        accountId: operation.account_id,
        initiatingSessionRef: operation.initiating_session_ref,
      });
      if (replacementIdentifierKind(operation) === 'email_exact') {
        await this.dependencies.enqueueOldIdentifierNotification?.({
          operationId: operation.operation_id,
          tenantId: operation.tenant_id,
          accountId: operation.account_id,
          oldValue,
        });
      }
      await this.complete(operation, pairs, oldValue, newValue);
      operation = { ...operation, state: 'completed' };
    }

    return { state: operation.state };
  }

  private async loadOperation(input: {
    operationId: string;
    tenantId: string;
    accountId: string;
  }): Promise<OperationRow> {
    const row = await this.dependencies.pii.queryOne<OperationRow>(
      `SELECT operation_id, tenant_id, account_id, identifier_kind, state, initiating_session_ref, authority
         FROM pii_identity_operations
        WHERE operation_id = ? AND operation_kind = 'identifier_replacement'
          AND tenant_id = ? AND account_id = ?`,
      [input.operationId, input.tenantId, input.accountId],
      { consistencyClass: 'primary_required' }
    );
    if (!row) throw new Error('identifier_replacement_not_found');
    return row;
  }

  private async loadHistory(operationId: string): Promise<HistoryRow> {
    const row = await this.dependencies.pii.queryOne<HistoryRow>(
      `SELECT old_value_json, new_value_json
         FROM pii_audit_events
        WHERE operation_id = ? AND event_kind = 'identifier_replacement'`,
      [operationId],
      { consistencyClass: 'primary_required' }
    );
    if (!row) throw new Error('identifier_replacement_history_missing');
    return row;
  }

  private async loadProjections(operationId: string): Promise<ProjectionRow[]> {
    const row = await this.dependencies.pii.queryOne<{ projections_json: string | null }>(
      `SELECT projections_json
         FROM pii_identity_operations
        WHERE operation_id = ? AND operation_kind = 'identifier_replacement'`,
      [operationId],
      { consistencyClass: 'primary_required' }
    );
    if (!row?.projections_json) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.projections_json);
    } catch {
      throw new Error('identifier_replacement_projection_invalid');
    }
    if (!Array.isArray(parsed)) throw new Error('identifier_replacement_projection_invalid');
    return (parsed as ProjectionRow[]).sort((left, right) =>
      left.identifier_side !== right.identifier_side
        ? left.identifier_side.localeCompare(right.identifier_side)
        : Number(right.hmac_key_generation) - Number(left.hmac_key_generation)
    );
  }

  private async updateProjectionStates(
    operationId: string,
    now: number,
    nextStateForSide: (side: 'old' | 'new', current: string) => string
  ): Promise<void> {
    const row = await this.dependencies.pii.queryOne<{ projections_json: string | null }>(
      `SELECT projections_json FROM pii_identity_operations
        WHERE operation_id = ? AND operation_kind = 'identifier_replacement'`,
      [operationId],
      { consistencyClass: 'primary_required' }
    );
    if (!row?.projections_json) return;
    const parsed = JSON.parse(row.projections_json) as Array<
      ProjectionRow & { projection_state?: string }
    >;
    const updated = parsed.map((entry) => ({
      ...entry,
      projection_state: nextStateForSide(
        entry.identifier_side,
        entry.projection_state ?? 'pending'
      ),
    }));
    await this.dependencies.pii.execute(
      `UPDATE pii_identity_operations
          SET projections_json = ?, updated_at = ?
        WHERE operation_id = ? AND operation_kind = 'identifier_replacement'`,
      [JSON.stringify(updated), now, operationId]
    );
  }

  private async publishPending(
    operation: OperationRow,
    pairs: Array<{ old: ProjectionRow; next: ProjectionRow }>
  ): Promise<void> {
    const now = this.now();
    const indexKind = replacementIdentifierKind(operation);
    const lookupAccountId = directoryAccountId(operation.account_id);
    for (const pair of pairs) {
      const oldLookup = primary(await this.dependencies.lookupForBucket(pair.old.virtual_bucket));
      const oldRow = await oldLookup
        .prepare(
          `SELECT route_schema_version, account_route_generation,
                  required_binding_route_generation, residency_policy_id,
                  route_projection_json, tenant_lifecycle_state,
                  runtime_route_status, lifecycle_state
             FROM lookup_identifiers
            WHERE virtual_bucket = ? AND index_kind = '${indexKind}'
              AND normalization_version = ? AND hmac_key_generation = ?
              AND identifier_blind_digest = ? AND tenant_id = ? AND account_id = ?`
        )
        .bind(
          pair.old.virtual_bucket,
          pair.old.normalization_version,
          pair.old.hmac_key_generation,
          pair.old.blind_digest,
          operation.tenant_id,
          lookupAccountId
        )
        .first<LookupIdentifierRow>();
      if (!oldRow || oldRow.lifecycle_state !== 'active') {
        throw new Error('identifier_replacement_old_route_invalid');
      }
      const nextLookup = primary(await this.dependencies.lookupForBucket(pair.next.virtual_bucket));
      const retiredParams = notRetiredForAccountParams(operation.tenant_id, lookupAccountId, {
        virtualBucket: pair.next.virtual_bucket,
        indexKind,
        normalizationVersion: pair.next.normalization_version,
        hmacKeyGeneration: pair.next.hmac_key_generation,
        digest: pair.next.blind_digest,
      });
      await nextLookup
        .prepare(
          `INSERT INTO lookup_identifier_claims (
             claim_kind, virtual_bucket, tenant_id, index_kind, normalization_version,
             hmac_key_generation, identifier_blind_digest, claim_id, account_id,
             claim_state, operation_id, lease_expires_at, created_at, updated_at
           ) SELECT 'reservation', CAST(? AS BIGINT), ?, '${indexKind}', CAST(? AS BIGINT),
                    CAST(? AS BIGINT), ?, '', ?, 'reserved', ?, CAST(? AS BIGINT),
                    CAST(? AS BIGINT), CAST(? AS BIGINT)
              WHERE ${NOT_RETIRED_FOR_ACCOUNT_SQL}
           ON CONFLICT (
             claim_kind, virtual_bucket, tenant_id, index_kind, normalization_version,
             hmac_key_generation, identifier_blind_digest, claim_id
           ) DO UPDATE SET
             account_id = excluded.account_id,
             claim_state = 'reserved',
             operation_id = excluded.operation_id,
             lease_expires_at = excluded.lease_expires_at,
             committed_at = NULL,
             released_at = NULL,
             created_at = excluded.created_at,
             updated_at = excluded.updated_at
           WHERE (lookup_identifier_claims.claim_state = 'released'
              OR (lookup_identifier_claims.claim_state = 'reserved'
                  AND lookup_identifier_claims.lease_expires_at <= excluded.created_at))
             AND ${NOT_RETIRED_FOR_ACCOUNT_SQL}`
        )
        .bind(
          pair.next.virtual_bucket,
          operation.tenant_id,
          pair.next.normalization_version,
          pair.next.hmac_key_generation,
          pair.next.blind_digest,
          lookupAccountId,
          operation.operation_id,
          now + 2 * 60 * 60,
          now,
          now,
          ...retiredParams,
          ...retiredParams
        )
        .run();
      const reservation = await nextLookup
        .prepare(
          `SELECT account_id, operation_id, claim_state
             FROM lookup_identifier_claims
            WHERE claim_kind = 'reservation' AND virtual_bucket = ? AND tenant_id = ?
              AND index_kind = '${indexKind}' AND normalization_version = ?
              AND hmac_key_generation = ? AND identifier_blind_digest = ? AND claim_id = ''`
        )
        .bind(
          pair.next.virtual_bucket,
          operation.tenant_id,
          pair.next.normalization_version,
          pair.next.hmac_key_generation,
          pair.next.blind_digest
        )
        .first<ReservationRow>();
      if (
        !reservation ||
        reservation.account_id !== lookupAccountId ||
        reservation.operation_id !== operation.operation_id ||
        !['reserved', 'committed'].includes(reservation.claim_state)
      ) {
        throw new Error('identifier_replacement_reservation_conflict');
      }
      await nextLookup.batch([
        nextLookup
          .prepare(
            `INSERT INTO lookup_identifier_claims (
               claim_kind, virtual_bucket, tenant_id, index_kind, normalization_version,
               hmac_key_generation, identifier_blind_digest, claim_id, account_id,
               claim_state, operation_id, old_virtual_bucket, old_blind_digest,
               created_at, updated_at
             ) VALUES ('replacement', ?, ?, '${indexKind}', ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)
             ON CONFLICT (
               claim_kind, virtual_bucket, tenant_id, index_kind, normalization_version,
               hmac_key_generation, identifier_blind_digest, claim_id
             ) DO NOTHING`
          )
          .bind(
            pair.next.virtual_bucket,
            operation.tenant_id,
            pair.next.normalization_version,
            pair.next.hmac_key_generation,
            pair.next.blind_digest,
            operation.operation_id,
            lookupAccountId,
            operation.operation_id,
            pair.old.virtual_bucket,
            pair.old.blind_digest,
            now,
            now
          ),
        nextLookup
          .prepare(
            `INSERT INTO lookup_identifiers (
               virtual_bucket, index_kind, normalization_version, hmac_key_generation,
               identifier_blind_digest, tenant_id, account_id, route_schema_version,
               account_route_generation, required_binding_route_generation, residency_policy_id,
               route_projection_json, tenant_lifecycle_state, runtime_route_status,
               lifecycle_state, created_at, updated_at
             ) VALUES (?, '${indexKind}', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
             ON CONFLICT (
               virtual_bucket, index_kind, normalization_version, hmac_key_generation,
               identifier_blind_digest, tenant_id, account_id
             ) DO NOTHING`
          )
          .bind(
            pair.next.virtual_bucket,
            pair.next.normalization_version,
            pair.next.hmac_key_generation,
            pair.next.blind_digest,
            operation.tenant_id,
            lookupAccountId,
            oldRow.route_schema_version,
            oldRow.account_route_generation,
            oldRow.required_binding_route_generation,
            oldRow.residency_policy_id,
            oldRow.route_projection_json,
            oldRow.tenant_lifecycle_state,
            oldRow.runtime_route_status,
            now,
            now
          ),
      ]);
      const [gate, pending] = await Promise.all([
        nextLookup
          .prepare(
            `SELECT tenant_id, account_id, index_kind, normalization_version,
                    hmac_key_generation, old_virtual_bucket, old_blind_digest,
                    virtual_bucket, identifier_blind_digest, claim_state
               FROM lookup_identifier_claims
              WHERE claim_kind = 'replacement' AND claim_id = ? AND hmac_key_generation = ?`
          )
          .bind(operation.operation_id, pair.next.hmac_key_generation)
          .first<ReplacementGateRow>(),
        nextLookup
          .prepare(
            `SELECT route_schema_version, account_route_generation,
                    required_binding_route_generation, residency_policy_id,
                    route_projection_json, tenant_lifecycle_state,
                    runtime_route_status, lifecycle_state
               FROM lookup_identifiers
              WHERE virtual_bucket = ? AND index_kind = '${indexKind}'
                AND normalization_version = ? AND hmac_key_generation = ?
                AND identifier_blind_digest = ? AND tenant_id = ? AND account_id = ?`
          )
          .bind(
            pair.next.virtual_bucket,
            pair.next.normalization_version,
            pair.next.hmac_key_generation,
            pair.next.blind_digest,
            operation.tenant_id,
            lookupAccountId
          )
          .first<LookupIdentifierRow>(),
      ]);
      if (
        !gate ||
        gate.tenant_id !== operation.tenant_id ||
        gate.account_id !== lookupAccountId ||
        gate.index_kind !== indexKind ||
        Number(gate.normalization_version) !== pair.next.normalization_version ||
        Number(gate.hmac_key_generation) !== pair.next.hmac_key_generation ||
        Number(gate.old_virtual_bucket) !== pair.old.virtual_bucket ||
        gate.old_blind_digest !== pair.old.blind_digest ||
        Number(gate.virtual_bucket) !== pair.next.virtual_bucket ||
        gate.identifier_blind_digest !== pair.next.blind_digest ||
        !['pending', 'authoritative_verified', 'completed'].includes(gate.claim_state)
      ) {
        throw new Error('identifier_replacement_gate_mismatch');
      }
      if (
        !pending ||
        Number(pending.route_schema_version) !== Number(oldRow.route_schema_version) ||
        Number(pending.account_route_generation) !== Number(oldRow.account_route_generation) ||
        Number(pending.required_binding_route_generation) !==
          Number(oldRow.required_binding_route_generation) ||
        pending.residency_policy_id !== oldRow.residency_policy_id ||
        pending.route_projection_json !== oldRow.route_projection_json ||
        pending.tenant_lifecycle_state !== oldRow.tenant_lifecycle_state ||
        pending.runtime_route_status !== oldRow.runtime_route_status ||
        !['pending', 'active'].includes(pending.lifecycle_state)
      ) {
        throw new Error('identifier_replacement_pending_route_mismatch');
      }
    }
    await this.updateProjectionStates(operation.operation_id, now, (side, current) =>
      side === 'new' ? 'pending' : current
    );
  }

  private async switchAuthoritativeValue(
    operation: OperationRow,
    oldValue: string,
    newValue: string
  ): Promise<void> {
    const now = this.now();
    const valueKey = authoritativeValueKey(operation);
    // An administrator changes the identifier, not proof of ownership of the new address.
    // Clear verification before the new PII value can become visible, also on background retry.
    if (operation.authority === 'admin' && valueKey === 'email') {
      const core = await this.dependencies.webhookCoreForAccount?.(
        operation.tenant_id,
        operation.account_id
      );
      if (!core) throw new Error('admin_email_verification_store_required');
      await core.execute(
        `UPDATE contact_points SET verification_state = 'unverified', updated_at = ?
          WHERE tenant_id = ? AND account_id IN (
            SELECT id FROM identity_accounts WHERE tenant_id = ? AND user_id = ?
          ) AND contact_type = 'email' AND is_primary = 1`,
        [Date.now(), operation.tenant_id, operation.tenant_id, operation.account_id]
      );
    }
    const normalizedUser = operation.account_id.startsWith('account:')
      ? operation.account_id.slice('account:'.length)
      : operation.account_id;
    const results = await this.dependencies.pii.batch([
      {
        sql: `UPDATE pii_identity_operations
                 SET state = 'authoritative_switched', authoritative_switched_at = ?, updated_at = ?
               WHERE operation_id = ? AND operation_kind = 'identifier_replacement'
                 AND tenant_id = ? AND account_id = ?
                 AND state = 'authoritative_switch_pending'
                 AND EXISTS (
                   SELECT 1 FROM account_pii_records value
                    WHERE value.tenant_id = ? AND value.user_id = ?
                      AND value.lifecycle_state = 'active' AND value.${valueKey} = ?
                 )`,
        params: [
          now,
          now,
          operation.operation_id,
          operation.tenant_id,
          operation.account_id,
          operation.tenant_id,
          normalizedUser,
          oldValue,
        ],
      },
      {
        sql: `UPDATE account_pii_records
                 SET ${valueKey} = ?, version = version + 1, updated_at = ?
               WHERE tenant_id = ? AND user_id = ?
                 AND lifecycle_state = 'active' AND ${valueKey} = ?
                 AND EXISTS (
                   SELECT 1 FROM pii_identity_operations operation
                    WHERE operation.operation_id = ?
                      AND operation.operation_kind = 'identifier_replacement'
                      AND operation.state = 'authoritative_switched'
                 )`,
        params: [
          newValue,
          now,
          operation.tenant_id,
          normalizedUser,
          oldValue,
          operation.operation_id,
        ],
      },
    ]);
    if (results[0]?.rowsAffected === 1 && results[1]?.rowsAffected === 1) return;
    const reflected = await this.dependencies.pii.queryOne<{
      state: string;
      current_value: string | null;
    }>(
      `SELECT operation.state, value.${valueKey} AS current_value
         FROM pii_identity_operations operation
         JOIN account_pii_records value
           ON value.tenant_id = operation.tenant_id AND value.user_id = ?
          AND value.lifecycle_state = 'active'
        WHERE operation.operation_id = ?
          AND operation.operation_kind = 'identifier_replacement'`,
      [normalizedUser, operation.operation_id],
      { consistencyClass: 'primary_required' }
    );
    if (reflected?.state !== 'authoritative_switched' || reflected.current_value !== newValue) {
      throw new Error('identifier_replacement_authoritative_conflict');
    }
  }

  private async convergeDirectory(
    operation: OperationRow,
    pairs: Array<{ old: ProjectionRow; next: ProjectionRow }>
  ): Promise<void> {
    const now = this.now();
    const indexKind = replacementIdentifierKind(operation);
    const lookupAccountId = directoryAccountId(operation.account_id);
    for (const pair of pairs) {
      const nextLookup = primary(await this.dependencies.lookupForBucket(pair.next.virtual_bucket));
      const publicationCounter = await nextLookup
        .prepare(`SELECT 1 AS present FROM lookup_bucket_counters WHERE virtual_bucket = ?`)
        .bind(pair.next.virtual_bucket)
        .first<{ present: number }>();
      if (publicationCounter?.present !== 1) {
        throw new Error('identifier_replacement_publication_counter_missing');
      }
      await nextLookup.batch([
        nextLookup
          .prepare(
            `UPDATE lookup_bucket_counters
                SET estimated_active_identifier_count = estimated_active_identifier_count + 1,
                    reconciliation_cursor = 'identifier-batch',
                    reconciliation_error_code = NULL,
                    updated_at = ?,
                    successful_route_publication_count = successful_route_publication_count + 1,
                    publication_counter_updated_at = CASE
                      WHEN publication_counter_updated_at >= ? THEN publication_counter_updated_at
                      ELSE ?
                    END
              WHERE virtual_bucket = ?
                AND EXISTS (
                  SELECT 1 FROM lookup_identifiers
                   WHERE virtual_bucket = ? AND index_kind = '${indexKind}'
                     AND normalization_version = ? AND hmac_key_generation = ?
                     AND identifier_blind_digest = ? AND tenant_id = ? AND account_id = ?
                     AND tenant_lifecycle_state = 'active' AND runtime_route_status = 'active'
                     AND lifecycle_state = 'pending'
                )`
          )
          .bind(
            now,
            now,
            now,
            pair.next.virtual_bucket,
            pair.next.virtual_bucket,
            pair.next.normalization_version,
            pair.next.hmac_key_generation,
            pair.next.blind_digest,
            operation.tenant_id,
            lookupAccountId
          ),
        nextLookup
          .prepare(
            `UPDATE lookup_identifiers
                SET lifecycle_state = 'active', disabled_at = NULL, updated_at = ?
              WHERE virtual_bucket = ? AND index_kind = '${indexKind}'
                AND normalization_version = ? AND hmac_key_generation = ?
                AND identifier_blind_digest = ? AND tenant_id = ? AND account_id = ?
                AND tenant_lifecycle_state = 'active' AND runtime_route_status = 'active'
                AND lifecycle_state IN ('pending', 'active') AND retired_at IS NULL
                AND EXISTS (
                  SELECT 1 FROM lookup_bucket_counters counter
                   WHERE counter.virtual_bucket = lookup_identifiers.virtual_bucket
                )`
          )
          .bind(
            now,
            pair.next.virtual_bucket,
            pair.next.normalization_version,
            pair.next.hmac_key_generation,
            pair.next.blind_digest,
            operation.tenant_id,
            lookupAccountId
          ),
        nextLookup
          .prepare(
            `UPDATE lookup_identifier_claims
                SET claim_state = 'committed', committed_at = COALESCE(committed_at, ?),
                    lease_expires_at = NULL, updated_at = ?
              WHERE claim_kind = 'reservation' AND virtual_bucket = ? AND tenant_id = ?
                AND index_kind = '${indexKind}' AND normalization_version = ?
                AND hmac_key_generation = ? AND identifier_blind_digest = ? AND claim_id = ''
                AND account_id = ? AND operation_id = ?
                AND claim_state IN ('reserved', 'committed')`
          )
          .bind(
            now,
            now,
            pair.next.virtual_bucket,
            operation.tenant_id,
            pair.next.normalization_version,
            pair.next.hmac_key_generation,
            pair.next.blind_digest,
            lookupAccountId,
            operation.operation_id
          ),
        nextLookup
          .prepare(
            `UPDATE lookup_identifier_claims
                SET claim_state = 'authoritative_verified', authoritative_checked_at = ?, updated_at = ?
              WHERE claim_kind = 'replacement' AND claim_id = ? AND hmac_key_generation = ?
                AND tenant_id = ? AND account_id = ?
                AND claim_state IN ('pending', 'authoritative_verified')`
          )
          .bind(
            now,
            now,
            operation.operation_id,
            pair.next.hmac_key_generation,
            operation.tenant_id,
            lookupAccountId
          ),
      ]);
      const oldLookup = primary(await this.dependencies.lookupForBucket(pair.old.virtual_bucket));
      await oldLookup.batch([
        oldLookup
          .prepare(
            `UPDATE lookup_bucket_counters
                SET estimated_active_identifier_count = CASE
                      WHEN estimated_active_identifier_count > 0
                      THEN estimated_active_identifier_count - 1
                      ELSE 0
                    END,
                    reconciliation_cursor = 'identifier-batch',
                    reconciliation_error_code = NULL,
                    updated_at = ?
              WHERE virtual_bucket = ?
                AND EXISTS (
                  SELECT 1 FROM lookup_identifiers
                   WHERE virtual_bucket = ? AND index_kind = '${indexKind}'
                     AND normalization_version = ? AND hmac_key_generation = ?
                     AND identifier_blind_digest = ? AND tenant_id = ? AND account_id = ?
                     AND lifecycle_state = 'active'
                )`
          )
          .bind(
            now,
            pair.old.virtual_bucket,
            pair.old.virtual_bucket,
            pair.old.normalization_version,
            pair.old.hmac_key_generation,
            pair.old.blind_digest,
            operation.tenant_id,
            lookupAccountId
          ),
        oldLookup
          .prepare(
            `UPDATE lookup_identifiers
                SET lifecycle_state = 'disabled', disabled_at = COALESCE(disabled_at, ?), updated_at = ?
              WHERE virtual_bucket = ? AND index_kind = '${indexKind}'
                AND normalization_version = ? AND hmac_key_generation = ?
                AND identifier_blind_digest = ? AND tenant_id = ? AND account_id = ?
                AND lifecycle_state IN ('active', 'disabled')`
          )
          .bind(
            now,
            now,
            pair.old.virtual_bucket,
            pair.old.normalization_version,
            pair.old.hmac_key_generation,
            pair.old.blind_digest,
            operation.tenant_id,
            lookupAccountId
          ),
        oldLookup
          .prepare(
            `UPDATE lookup_identifier_claims
                SET claim_state = 'releasing', lease_expires_at = NULL, updated_at = ?
              WHERE claim_kind = 'reservation' AND virtual_bucket = ? AND tenant_id = ?
                AND index_kind = '${indexKind}' AND normalization_version = ?
                AND hmac_key_generation = ? AND identifier_blind_digest = ? AND claim_id = ''
                AND account_id = ?
                AND claim_state IN ('reserved', 'committed', 'releasing')`
          )
          .bind(
            now,
            pair.old.virtual_bucket,
            operation.tenant_id,
            pair.old.normalization_version,
            pair.old.hmac_key_generation,
            pair.old.blind_digest,
            lookupAccountId
          ),
      ]);
      const reflectedNew = await nextLookup
        .prepare(
          `SELECT lifecycle_state FROM lookup_identifiers
            WHERE virtual_bucket = ? AND index_kind = '${indexKind}'
              AND normalization_version = ? AND hmac_key_generation = ?
              AND identifier_blind_digest = ? AND tenant_id = ? AND account_id = ?`
        )
        .bind(
          pair.next.virtual_bucket,
          pair.next.normalization_version,
          pair.next.hmac_key_generation,
          pair.next.blind_digest,
          operation.tenant_id,
          lookupAccountId
        )
        .first<{ lifecycle_state: string }>();
      const reflectedOld = await oldLookup
        .prepare(
          `SELECT lifecycle_state FROM lookup_identifiers
            WHERE virtual_bucket = ? AND index_kind = '${indexKind}'
              AND normalization_version = ? AND hmac_key_generation = ?
              AND identifier_blind_digest = ? AND tenant_id = ? AND account_id = ?`
        )
        .bind(
          pair.old.virtual_bucket,
          pair.old.normalization_version,
          pair.old.hmac_key_generation,
          pair.old.blind_digest,
          operation.tenant_id,
          lookupAccountId
        )
        .first<{ lifecycle_state: string }>();
      if (
        reflectedNew?.lifecycle_state !== 'active' ||
        reflectedOld?.lifecycle_state !== 'disabled'
      ) {
        throw new Error('identifier_replacement_directory_verification_failed');
      }
    }
    await this.updateProjectionStates(operation.operation_id, now, (side) =>
      side === 'new' ? 'active' : 'disabled'
    );
  }

  private async verifyAuthoritativeValue(operation: OperationRow, newValue: string): Promise<void> {
    const valueKey = authoritativeValueKey(operation);
    const normalizedUser = operation.account_id.startsWith('account:')
      ? operation.account_id.slice('account:'.length)
      : operation.account_id;
    const reflected = await this.dependencies.pii.queryOne<{ current_value: string | null }>(
      `SELECT ${valueKey} AS current_value FROM account_pii_records
        WHERE tenant_id = ? AND user_id = ?
          AND lifecycle_state = 'active'`,
      [operation.tenant_id, normalizedUser],
      { consistencyClass: 'primary_required' }
    );
    if (reflected?.current_value !== newValue) {
      throw new Error('identifier_replacement_authoritative_verification_failed');
    }
  }

  private async updateOperationState(
    operation: OperationRow,
    from: OperationRow['state'],
    to: OperationRow['state']
  ): Promise<void> {
    const result = await this.dependencies.pii.execute(
      `UPDATE pii_identity_operations
          SET state = ?, updated_at = ?
        WHERE operation_id = ? AND operation_kind = 'identifier_replacement'
          AND tenant_id = ? AND account_id = ? AND state = ?`,
      [to, this.now(), operation.operation_id, operation.tenant_id, operation.account_id, from]
    );
    if (result.rowsAffected === 1) return;
    const reflected = await this.loadOperation({
      operationId: operation.operation_id,
      tenantId: operation.tenant_id,
      accountId: operation.account_id,
    });
    if (reflected.state !== to) throw new Error('identifier_replacement_state_conflict');
  }

  private async complete(
    operation: OperationRow,
    pairs: Array<{ old: ProjectionRow; next: ProjectionRow }>,
    oldValue: string,
    newValue: string
  ): Promise<void> {
    const now = this.now();
    const indexKind = replacementIdentifierKind(operation);
    const lookupAccountId = directoryAccountId(operation.account_id);
    for (const pair of pairs) {
      const nextLookup = primary(await this.dependencies.lookupForBucket(pair.next.virtual_bucket));
      await nextLookup
        .prepare(
          `UPDATE lookup_identifier_claims
              SET claim_state = 'completed', completed_at = COALESCE(completed_at, ?), updated_at = ?
            WHERE claim_kind = 'replacement' AND claim_id = ? AND hmac_key_generation = ?
              AND claim_state IN ('authoritative_verified', 'completed')`
        )
        .bind(now, now, operation.operation_id, pair.next.hmac_key_generation)
        .run();
      const completedGate = await nextLookup
        .prepare(
          `SELECT claim_state FROM lookup_identifier_claims
            WHERE claim_kind = 'replacement' AND claim_id = ? AND hmac_key_generation = ?
              AND tenant_id = ? AND account_id = ?`
        )
        .bind(
          operation.operation_id,
          pair.next.hmac_key_generation,
          operation.tenant_id,
          lookupAccountId
        )
        .first<{ claim_state: string }>();
      if (completedGate?.claim_state !== 'completed') {
        throw new Error('identifier_replacement_gate_completion_failed');
      }
      const oldLookup = primary(await this.dependencies.lookupForBucket(pair.old.virtual_bucket));
      await oldLookup
        .prepare(
          `UPDATE lookup_identifier_claims
              SET claim_state = 'released', released_at = COALESCE(released_at, ?),
                  lease_expires_at = NULL, updated_at = ?
            WHERE claim_kind = 'reservation' AND virtual_bucket = ? AND tenant_id = ?
              AND index_kind = '${indexKind}' AND normalization_version = ?
              AND hmac_key_generation = ? AND identifier_blind_digest = ? AND claim_id = ''
              AND account_id = ?
              AND claim_state IN ('releasing', 'released')`
        )
        .bind(
          now,
          now,
          pair.old.virtual_bucket,
          operation.tenant_id,
          pair.old.normalization_version,
          pair.old.hmac_key_generation,
          pair.old.blind_digest,
          lookupAccountId
        )
        .run();
      const released = await oldLookup
        .prepare(
          `SELECT claim_state FROM lookup_identifier_claims
            WHERE claim_kind = 'reservation' AND virtual_bucket = ? AND tenant_id = ?
              AND index_kind = '${indexKind}' AND normalization_version = ?
              AND hmac_key_generation = ? AND identifier_blind_digest = ? AND claim_id = ''
              AND account_id = ?`
        )
        .bind(
          pair.old.virtual_bucket,
          operation.tenant_id,
          pair.old.normalization_version,
          pair.old.hmac_key_generation,
          pair.old.blind_digest,
          lookupAccountId
        )
        .first<{ claim_state: string }>();
      if (released?.claim_state !== 'released') {
        throw new Error('identifier_replacement_release_verification_failed');
      }
    }
    const webhookStatements =
      replacementIdentifierKind(operation) === 'email_exact' &&
      this.dependencies.webhookCoreForAccount
        ? await replacementWebhookStatements({
            core: await this.dependencies.webhookCoreForAccount(
              operation.tenant_id,
              operation.account_id
            ),
            pii: this.dependencies.pii,
            operationId: operation.operation_id,
            tenantId: operation.tenant_id,
            userId: operation.account_id,
            before: oldValue,
            after: newValue,
            // Subscription authorization compares millisecond timestamps.
            now: Date.now(),
          })
        : [];
    const currentProjRow = await this.dependencies.pii.queryOne<{
      projections_json: string | null;
    }>(
      `SELECT projections_json FROM pii_identity_operations
        WHERE operation_id = ? AND operation_kind = 'identifier_replacement'`,
      [operation.operation_id],
      { consistencyClass: 'primary_required' }
    );
    const parsedProjs = currentProjRow?.projections_json
      ? (JSON.parse(currentProjRow.projections_json) as Array<
          ProjectionRow & { projection_state?: string }
        >)
      : [];
    if (parsedProjs.length !== pairs.length * 2) {
      throw new Error('identifier_replacement_completion_conflict');
    }
    const finalProjectionsJson = JSON.stringify(
      parsedProjs.map((entry) => ({
        ...entry,
        projection_state: entry.identifier_side === 'old' ? 'released' : 'active',
      }))
    );
    const results = await this.dependencies.pii.batch([
      {
        sql: `UPDATE pii_identity_operations
                 SET state = 'completed', completed_at = COALESCE(completed_at, ?),
                     projections_json = ?, error_code = NULL, updated_at = ?
               WHERE operation_id = ? AND operation_kind = 'identifier_replacement'
                 AND state IN ('revocation_pending', 'completed')`,
        params: [now, finalProjectionsJson, now, operation.operation_id],
      },
      {
        sql: `UPDATE pii_event_outbox
                 SET status = 'delivered', delivered_at = COALESCE(delivered_at, ?),
                     lock_owner = NULL, lock_expires_at = NULL, next_attempt_at = 0,
                     last_error = NULL, updated_at = ?
               WHERE topic = 'identifier.replacement' AND partition_key = ?
                 AND status IN ('pending', 'processing', 'retry', 'delivered')`,
        params: [now, now, operation.operation_id],
      },
      ...webhookStatements,
    ]);
    if (results[0]?.rowsAffected !== 1 || results[1]?.rowsAffected !== 1) {
      throw new Error('identifier_replacement_completion_conflict');
    }
  }
}
