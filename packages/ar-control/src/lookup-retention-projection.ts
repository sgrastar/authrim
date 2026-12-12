import type { D1Database, D1DatabaseSession } from '@cloudflare/workers-types';
import type {
  ControlAccountLegalHoldProjectionRequest,
  ControlAccountLegalHoldProjectionView,
  ControlLookupRetentionPolicyProjectionRequest,
  ControlLookupRetentionPolicyProjectionView,
  ControlLookupRetentionProjectionStatus,
} from '@authrim/ar-lib-core/control-plane';

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;

interface RawPolicyRow {
  tenant_id: string | null;
  generation: number | string;
  source_operation_id: string | null;
  source_updated_at: number | string | null;
  updated_at: number | string;
  payload_json: string;
}

interface RawHoldRow {
  tenant_id: string | null;
  account_id: string | null;
  status: 'active' | 'inactive';
  generation: number | string;
  source_operation_id: string | null;
  source_updated_at: number | string | null;
  updated_at: number | string;
  payload_json: string;
}

function primary(database: D1Database): D1DatabaseSession {
  if (typeof database.withSession !== 'function') throw new Error('d1_sessions_api_required');
  return database.withSession('first-primary');
}

function safeId(value: unknown, code: string): string {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) throw new Error(code);
  return value;
}

function positiveInteger(value: unknown, code: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error(code);
  return value as number;
}

function storedInteger(value: number | string | null, code: string): number {
  if (value === null) throw new Error(code);
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(code);
  return parsed;
}

function parsePayload(raw: string, code: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error(code);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(code);
  }
  return parsed as Record<string, unknown>;
}

function policyView(row: RawPolicyRow): ControlLookupRetentionPolicyProjectionView {
  const payload = parsePayload(row.payload_json, 'control_lookup_retention_projection_invalid');
  return {
    tenantId: safeId(row.tenant_id, 'control_lookup_retention_projection_invalid'),
    policyGeneration: storedInteger(row.generation, 'control_lookup_retention_projection_invalid'),
    retentionDays: storedInteger(
      payload.retentionDays as number | string | null,
      'control_lookup_retention_projection_invalid'
    ),
    sourceOperationId: safeId(
      row.source_operation_id,
      'control_lookup_retention_projection_invalid'
    ),
    sourceUpdatedAt: storedInteger(
      row.source_updated_at,
      'control_lookup_retention_projection_invalid'
    ),
    projectedAt: storedInteger(row.updated_at, 'control_lookup_retention_projection_invalid'),
  };
}

function holdView(row: RawHoldRow): ControlAccountLegalHoldProjectionView {
  if (!['active', 'inactive'].includes(row.status)) {
    throw new Error('control_account_legal_hold_projection_invalid');
  }
  const payload = parsePayload(row.payload_json, 'control_account_legal_hold_projection_invalid');
  return {
    tenantId: safeId(row.tenant_id, 'control_account_legal_hold_projection_invalid'),
    accountId: safeId(row.account_id, 'control_account_legal_hold_projection_invalid'),
    holdId: safeId(payload.holdId, 'control_account_legal_hold_projection_invalid'),
    projectionGeneration: storedInteger(
      row.generation,
      'control_account_legal_hold_projection_invalid'
    ),
    holdVersion: storedInteger(
      payload.holdVersion as number | string | null,
      'control_account_legal_hold_projection_invalid'
    ),
    projectionState: row.status,
    sourceOperationId: safeId(
      row.source_operation_id,
      'control_account_legal_hold_projection_invalid'
    ),
    sourceUpdatedAt: storedInteger(
      row.source_updated_at,
      'control_account_legal_hold_projection_invalid'
    ),
    projectedAt: storedInteger(row.updated_at, 'control_account_legal_hold_projection_invalid'),
  };
}

export class LookupRetentionProjectionService {
  constructor(
    private readonly database: D1Database,
    private readonly now: () => number
  ) {}

  async applyPolicy(
    environmentId: string,
    input: ControlLookupRetentionPolicyProjectionRequest
  ): Promise<ControlLookupRetentionPolicyProjectionView> {
    const environment = safeId(environmentId, 'control_lookup_retention_projection_invalid');
    const tenantId = safeId(input.tenantId, 'control_lookup_retention_projection_invalid');
    const sourceOperationId = safeId(
      input.sourceOperationId,
      'control_lookup_retention_projection_invalid'
    );
    const policyGeneration = positiveInteger(
      input.policyGeneration,
      'control_lookup_retention_projection_invalid'
    );
    if (
      !Number.isSafeInteger(input.retentionDays) ||
      input.retentionDays < 30 ||
      input.retentionDays > 3650
    ) {
      throw new Error('control_lookup_retention_projection_invalid');
    }
    const sourceUpdatedAt = positiveInteger(
      input.sourceUpdatedAt,
      'control_lookup_retention_projection_invalid'
    );
    const projectedAt = positiveInteger(this.now(), 'control_lookup_retention_projection_invalid');
    if (projectedAt < sourceUpdatedAt) {
      throw new Error('control_lookup_retention_projection_clock_invalid');
    }
    const payloadJson = JSON.stringify({ retentionDays: input.retentionDays });
    const result = await primary(this.database)
      .prepare(
        `INSERT INTO control_governance_projections (
           environment_id, projection_kind, projection_key, tenant_id, status,
           generation, source_operation_id, source_updated_at, payload_json,
           created_at, updated_at
         ) VALUES (?, 'lookup_retention_policy', ?, ?, 'active', ?, ?, ?, ?, ?, ?)
         ON CONFLICT (environment_id, projection_kind, projection_key) DO UPDATE SET
           tenant_id = excluded.tenant_id,
           status = excluded.status,
           generation = excluded.generation,
           source_operation_id = excluded.source_operation_id,
           source_updated_at = excluded.source_updated_at,
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at
         WHERE excluded.generation > control_governance_projections.generation`
      )
      .bind(
        environment,
        tenantId,
        tenantId,
        policyGeneration,
        sourceOperationId,
        sourceUpdatedAt,
        payloadJson,
        projectedAt,
        projectedAt
      )
      .run();
    const row = await this.policy(environment, tenantId);
    if (!row) throw new Error('control_lookup_retention_projection_not_reflected');
    const view = policyView(row);
    if (
      (result.meta.changes ?? 0) !== 1 &&
      (view.policyGeneration !== policyGeneration ||
        view.retentionDays !== input.retentionDays ||
        view.sourceOperationId !== sourceOperationId ||
        view.sourceUpdatedAt !== sourceUpdatedAt)
    ) {
      throw new Error('control_lookup_retention_projection_stale');
    }
    return view;
  }

  async applyLegalHold(
    environmentId: string,
    input: ControlAccountLegalHoldProjectionRequest
  ): Promise<ControlAccountLegalHoldProjectionView> {
    const environment = safeId(environmentId, 'control_account_legal_hold_projection_invalid');
    const tenantId = safeId(input.tenantId, 'control_account_legal_hold_projection_invalid');
    const accountId = safeId(input.accountId, 'control_account_legal_hold_projection_invalid');
    const holdId = safeId(input.holdId, 'control_account_legal_hold_projection_invalid');
    const sourceOperationId = safeId(
      input.sourceOperationId,
      'control_account_legal_hold_projection_invalid'
    );
    const projectionGeneration = positiveInteger(
      input.projectionGeneration,
      'control_account_legal_hold_projection_invalid'
    );
    const holdVersion = positiveInteger(
      input.holdVersion,
      'control_account_legal_hold_projection_invalid'
    );
    if (!['active', 'inactive'].includes(input.projectionState)) {
      throw new Error('control_account_legal_hold_projection_invalid');
    }
    const sourceUpdatedAt = positiveInteger(
      input.sourceUpdatedAt,
      'control_account_legal_hold_projection_invalid'
    );
    const projectedAt = positiveInteger(
      this.now(),
      'control_account_legal_hold_projection_invalid'
    );
    if (projectedAt < sourceUpdatedAt) {
      throw new Error('control_account_legal_hold_projection_clock_invalid');
    }
    const projectionKey = `${tenantId}:${accountId}`;
    const payloadJson = JSON.stringify({ holdId, holdVersion });
    const result = await primary(this.database)
      .prepare(
        `INSERT INTO control_governance_projections (
           environment_id, projection_kind, projection_key, tenant_id, account_id,
           status, generation, source_operation_id, source_updated_at, payload_json,
           created_at, updated_at
         ) VALUES (?, 'account_legal_hold', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (environment_id, projection_kind, projection_key) DO UPDATE SET
           tenant_id = excluded.tenant_id,
           account_id = excluded.account_id,
           status = excluded.status,
           generation = excluded.generation,
           source_operation_id = excluded.source_operation_id,
           source_updated_at = excluded.source_updated_at,
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at
         WHERE excluded.generation > control_governance_projections.generation`
      )
      .bind(
        environment,
        projectionKey,
        tenantId,
        accountId,
        input.projectionState,
        projectionGeneration,
        sourceOperationId,
        sourceUpdatedAt,
        payloadJson,
        projectedAt,
        projectedAt
      )
      .run();
    const row = await this.legalHold(environment, tenantId, accountId);
    if (!row) throw new Error('control_account_legal_hold_projection_not_reflected');
    const view = holdView(row);
    if (
      (result.meta.changes ?? 0) !== 1 &&
      (view.projectionGeneration !== projectionGeneration ||
        view.holdId !== holdId ||
        view.holdVersion !== holdVersion ||
        view.projectionState !== input.projectionState ||
        view.sourceOperationId !== sourceOperationId ||
        view.sourceUpdatedAt !== sourceUpdatedAt)
    ) {
      throw new Error('control_account_legal_hold_projection_stale');
    }
    return view;
  }

  async status(
    environmentId: string,
    tenantId: string,
    accountId: string
  ): Promise<ControlLookupRetentionProjectionStatus> {
    const environment = safeId(environmentId, 'control_lookup_retention_projection_invalid');
    const tenant = safeId(tenantId, 'control_lookup_retention_projection_invalid');
    const account = safeId(accountId, 'control_account_legal_hold_projection_invalid');
    const [policy, legalHold] = await Promise.all([
      this.policy(environment, tenant),
      this.legalHold(environment, tenant, account),
    ]);
    return {
      policy: policy ? policyView(policy) : null,
      legalHold: legalHold ? holdView(legalHold) : null,
    };
  }

  private policy(environmentId: string, tenantId: string): Promise<RawPolicyRow | null> {
    return primary(this.database)
      .prepare(
        `SELECT tenant_id, generation, source_operation_id, source_updated_at,
                updated_at, payload_json
           FROM control_governance_projections
          WHERE environment_id = ?
            AND projection_kind = 'lookup_retention_policy'
            AND projection_key = ?`
      )
      .bind(environmentId, tenantId)
      .first<RawPolicyRow>();
  }

  private legalHold(
    environmentId: string,
    tenantId: string,
    accountId: string
  ): Promise<RawHoldRow | null> {
    return primary(this.database)
      .prepare(
        `SELECT tenant_id, account_id, status, generation, source_operation_id,
                source_updated_at, updated_at, payload_json
           FROM control_governance_projections
          WHERE environment_id = ?
            AND projection_kind = 'account_legal_hold'
            AND projection_key = ?`
      )
      .bind(environmentId, `${tenantId}:${accountId}`)
      .first<RawHoldRow>();
  }
}
