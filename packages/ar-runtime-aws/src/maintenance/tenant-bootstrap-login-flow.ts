/**
 * The tenant-default login Flow a new environment's tenant runtime signs in with: passkey only,
 * completed for OpenID Connect.
 */
import { FLOW_RUNTIME_CONTRACT_SCHEMA_VERSION } from '@authrim/ar-lib-core';
import {
  BASELINE_LOGIN_ASSIGNMENT_ID,
  BASELINE_LOGIN_FLOW_ID,
  BASELINE_LOGIN_FLOW_VERSION_ID,
  PASSKEY_LOGIN_FLOW_ID,
  PASSKEY_LOGIN_FLOW_VERSION_ID,
  passkeyLoginFlowDefinition,
} from '../tenant/passkey-login-flow-definition';
import { coreBatchGuardStatement, refusedByCoreBatchGuard } from './core-batch-guard';
import {
  ACTOR_ID,
  coreAuditStatement,
  TenantBootstrapError,
  type TenantBootstrapWriteContext,
} from './tenant-bootstrap-writes';

export {
  BASELINE_LOGIN_ASSIGNMENT_ID,
  BASELINE_LOGIN_FLOW_ID,
  BASELINE_LOGIN_FLOW_VERSION_ID,
  PASSKEY_LOGIN_FLOW_ID,
  PASSKEY_LOGIN_FLOW_VERSION_ID,
  passkeyLoginFlowDefinition,
};

const PASSKEY_LOGIN_FLOW_SLUG = 'passkey-login';
const PASSKEY_LOGIN_FLOW_NAME = 'Passkey Login';

interface TenantAssignment {
  id: string;
  flow_id: string;
  enabled: number | string;
}

function assignmentPrecondition(tenantId: string): { sql: string; params: unknown[] } {
  return {
    sql: `EXISTS (SELECT 1 FROM flow_assignments
                   WHERE tenant_id = ? AND id = ? AND target_type = 'tenant' AND target_id IS NULL
                     AND flow_kind = 'login' AND flow_id = ? AND enabled = 1)
          AND EXISTS (SELECT 1 FROM flows
                       WHERE tenant_id = ? AND id = ? AND published_version_id = ?
                         AND status = 'published' AND deleted_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM flows WHERE tenant_id = ? AND id = ?)`,
    params: [
      tenantId,
      BASELINE_LOGIN_ASSIGNMENT_ID,
      BASELINE_LOGIN_FLOW_ID,
      tenantId,
      BASELINE_LOGIN_FLOW_ID,
      BASELINE_LOGIN_FLOW_VERSION_ID,
      tenantId,
      PASSKEY_LOGIN_FLOW_ID,
    ],
  };
}

export async function writeTenantPasskeyLoginFlow(
  context: TenantBootstrapWriteContext
): Promise<boolean> {
  const { tenantId, coreOwner } = context;
  const assignment = await coreOwner.queryOne<TenantAssignment>(
    `SELECT id, flow_id, enabled FROM flow_assignments
      WHERE tenant_id = ? AND target_type = 'tenant' AND target_id IS NULL AND flow_kind = 'login'`,
    [tenantId],
    { consistencyClass: 'primary_required' }
  );
  if (
    !assignment ||
    assignment.id !== BASELINE_LOGIN_ASSIGNMENT_ID ||
    assignment.flow_id !== BASELINE_LOGIN_FLOW_ID ||
    Number(assignment.enabled) !== 1
  )
    return false;
  const baseline = await coreOwner.queryOne<{ id: string }>(
    `SELECT id FROM flows WHERE tenant_id = ? AND id = ? AND published_version_id = ?
        AND status = 'published' AND deleted_at IS NULL`,
    [tenantId, BASELINE_LOGIN_FLOW_ID, BASELINE_LOGIN_FLOW_VERSION_ID],
    { consistencyClass: 'primary_required' }
  );
  if (!baseline) return false;
  const existing = await coreOwner.queryOne<{ id: string }>(
    'SELECT id FROM flows WHERE tenant_id = ? AND id = ?',
    [tenantId, PASSKEY_LOGIN_FLOW_ID],
    { consistencyClass: 'primary_required' }
  );
  if (existing) return false;

  const { editor, runtime, validation } = passkeyLoginFlowDefinition();
  const editorJson = JSON.stringify(editor);
  const runtimeJson = JSON.stringify(runtime);
  const now = Math.floor(context.now() / 1000);
  try {
    await coreOwner.batch(
      [
        coreBatchGuardStatement(tenantId, assignmentPrecondition(tenantId)),
        {
          sql: `INSERT INTO flows (
                  id, tenant_id, client_id, profile_id, name, description, graph_definition,
                  compiled_plan, version, is_active, is_builtin, created_by, created_at,
                  updated_by, updated_at, slug, display_name, kind, status, draft_editor_json,
                  draft_runtime_base_json, published_version_id, deleted_at, template_id
                ) VALUES (?, ?, NULL, 'human-basic', ?, NULL, ?, ?, '1.0.0', 1, 0, ?, ?, ?, ?, ?,
                  ?, 'login', 'published', ?, ?, ?, NULL, NULL)`,
          params: [
            PASSKEY_LOGIN_FLOW_ID,
            tenantId,
            PASSKEY_LOGIN_FLOW_NAME,
            editorJson,
            runtimeJson,
            ACTOR_ID,
            now,
            ACTOR_ID,
            now,
            PASSKEY_LOGIN_FLOW_SLUG,
            PASSKEY_LOGIN_FLOW_NAME,
            editorJson,
            runtimeJson,
            PASSKEY_LOGIN_FLOW_VERSION_ID,
          ],
          expectedRowsAffected: 1,
        },
        {
          sql: `INSERT INTO flow_versions (
                  id, tenant_id, flow_id, version_number, schema_version, runtime_snapshot_json,
                  editor_snapshot_json, validation_result_json, published_by, published_at,
                  created_at
                ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            PASSKEY_LOGIN_FLOW_VERSION_ID,
            tenantId,
            PASSKEY_LOGIN_FLOW_ID,
            FLOW_RUNTIME_CONTRACT_SCHEMA_VERSION,
            runtimeJson,
            editorJson,
            JSON.stringify(validation),
            ACTOR_ID,
            now,
            now,
          ],
          expectedRowsAffected: 1,
        },
        {
          sql: `UPDATE flow_assignments SET flow_id = ?, updated_at = ?
                 WHERE tenant_id = ? AND id = ? AND target_type = 'tenant' AND target_id IS NULL
                   AND flow_kind = 'login' AND flow_id = ? AND enabled = 1
                   AND EXISTS (SELECT 1 FROM flows
                                WHERE tenant_id = ? AND id = ? AND published_version_id = ?
                                  AND status = 'published' AND deleted_at IS NULL)`,
          params: [
            PASSKEY_LOGIN_FLOW_ID,
            now,
            tenantId,
            BASELINE_LOGIN_ASSIGNMENT_ID,
            BASELINE_LOGIN_FLOW_ID,
            tenantId,
            BASELINE_LOGIN_FLOW_ID,
            BASELINE_LOGIN_FLOW_VERSION_ID,
          ],
          expectedRowsAffected: 1,
        },
        coreAuditStatement(context, {
          eventType: 'tenant_runtime.login_flow.assigned',
          resourceType: 'flow',
          resourceId: PASSKEY_LOGIN_FLOW_ID,
          details: {
            flowId: PASSKEY_LOGIN_FLOW_ID,
            flowVersionId: PASSKEY_LOGIN_FLOW_VERSION_ID,
            previousFlowId: BASELINE_LOGIN_FLOW_ID,
          },
        }),
      ],
      { retry: false }
    );
  } catch (error) {
    if (
      (error instanceof Error && error.message === 'database_batch_rows_affected_mismatch') ||
      refusedByCoreBatchGuard(error)
    )
      throw new TenantBootstrapError('aws_tenant_bootstrap_conflict');
    throw error;
  }
  return true;
}
