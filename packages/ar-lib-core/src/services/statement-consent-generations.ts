import type { DatabaseAdapter, PreparedStatement } from '../db/adapter';
import {
  statementConsentGuardCorrelationId,
  statementConsentGuardKey,
} from './statement-consent-transitions';
import {
  ensureStatementConsentTenantGuard,
  readStatementConsentGuard,
  statementConsentAtomicCapability,
} from './statement-consent-writes';

export const statementConsentProjectionJobKey = (statementId: string): string =>
  `consent_projection:${statementId}`;

/** Enqueued in the metadata mutation's own transaction, so a lost response cannot lose work. */
export function enqueueStatementConsentProjection(
  tenantId: string,
  statementId: string,
  now: number,
  activation?: { versionId: string; token: string }
): PreparedStatement {
  const stateKey = statementConsentProjectionJobKey(statementId);
  return {
    sql: `INSERT INTO core_coordination_state (
      scope_id, namespace, state_key, status, epoch_or_version, fencing_token,
      correlation_id, value_json, lease_owner, created_at, updated_at
    )
    SELECT tenant_id, 'schema_metadata', ?,
           CASE WHEN is_active = 0 OR retired_at IS NOT NULL THEN 'closed' ELSE 'enforced' END,
           definition_generation, closed_generation,
           NULL, NULL, id, ?, ?
      FROM consent_statements
     WHERE tenant_id = ? AND id = ?
       ${activation ? 'AND EXISTS (SELECT 1 FROM consent_statement_versions v WHERE v.tenant_id = consent_statements.tenant_id AND v.statement_id = consent_statements.id AND v.id = ? AND v.current_statement_guard = ?)' : ''}
    ON CONFLICT (scope_id, namespace, state_key) DO UPDATE SET
      status = excluded.status,
      epoch_or_version = excluded.epoch_or_version,
      fencing_token = excluded.fencing_token,
      correlation_id = NULL,
      value_json = NULL,
      lease_owner = excluded.lease_owner,
      updated_at = excluded.updated_at`,
    params: [
      stateKey,
      now,
      now,
      tenantId,
      statementId,
      ...(activation ? [activation.versionId, activation.token] : []),
    ],
  };
}

export interface StatementConsentProjection {
  statement_id: string;
  definition_generation: number;
  closed_generation: number;
  mode: 'enforced' | 'closed';
}

/** Monotone across retries and out-of-order workers; never repairs a restored physical identity. */
export async function projectStatementConsentGeneration(
  account: DatabaseAdapter,
  tenantId: string,
  projection: StatementConsentProjection
): Promise<void> {
  statementConsentAtomicCapability(account);
  for (const generation of [projection.definition_generation, projection.closed_generation]) {
    if (!Number.isSafeInteger(generation) || generation < 0)
      throw new Error('statement_consent_projection_invalid');
  }
  const now = Date.now();
  const tenant = await ensureStatementConsentTenantGuard(account, tenantId, now);
  const stateKey = statementConsentGuardKey(projection.statement_id);
  const existing = await readStatementConsentGuard(account, tenantId, stateKey);
  if (
    existing &&
    (existing.account_id !== tenant.account_id ||
      existing.physical_id !== tenant.physical_id ||
      existing.restore_epoch !== tenant.restore_epoch)
  ) {
    throw new Error('statement_consent_restore_rebind_required');
  }

  const correlationId = statementConsentGuardCorrelationId(
    tenant.account_id,
    tenant.physical_id,
    tenant.restore_epoch
  );
  const valueJson = JSON.stringify({
    account_id: tenant.account_id,
    physical_id: tenant.physical_id,
    restore_epoch: tenant.restore_epoch,
  });

  const statements: PreparedStatement[] = [
    {
      sql: `UPDATE core_coordination_state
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
      params: [
        projection.mode,
        projection.definition_generation,
        projection.closed_generation,
        now,
        now,
        tenantId,
        stateKey,
        correlationId,
        projection.definition_generation,
        projection.closed_generation,
        projection.mode,
        projection.definition_generation,
      ],
    },
    {
      sql: `INSERT INTO core_coordination_state (
              scope_id, namespace, state_key, status, epoch_or_version, fencing_token,
              correlation_id, value_json, created_at, updated_at
            )
            SELECT ?, 'schema_metadata', ?, ?, ?, ?, ?, ?, ?, ?
             WHERE NOT EXISTS (
               SELECT 1 FROM core_coordination_state
                WHERE scope_id = ? AND namespace = 'schema_metadata' AND state_key = ?
             )`,
      params: [
        tenantId,
        stateKey,
        projection.mode,
        projection.definition_generation,
        projection.closed_generation,
        correlationId,
        valueJson,
        now,
        now,
        tenantId,
        stateKey,
      ],
    },
  ];
  try {
    const results = await account.batch(statements);
    if (results.length !== 2 || results.some((r) => !r.success))
      throw new Error('statement_consent_projection_result_unknown');
    if (results.reduce((n, r) => n + Number(r.rowsAffected), 0) !== 1)
      throw new Error('statement_consent_projection_stale');
  } catch (error) {
    // A lost response is recoverable only from the exact projected primary state. A
    // concurrent creation of a different generation remains a retryable failure.
    const row = await readStatementConsentGuard(account, tenantId, stateKey);
    if (
      row &&
      row.account_id === tenant.account_id &&
      row.physical_id === tenant.physical_id &&
      row.restore_epoch === tenant.restore_epoch &&
      row.definition_generation === projection.definition_generation &&
      row.closed_generation === projection.closed_generation &&
      row.mode === projection.mode
    )
      return;
    throw error;
  }
}
