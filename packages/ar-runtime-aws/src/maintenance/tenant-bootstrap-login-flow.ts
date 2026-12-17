/**
 * The tenant-default login Flow a new environment's tenant runtime signs in with: passkey only,
 * completed for OpenID Connect.
 *
 * The Core baseline assigns the tenant its seeded Flow (`flow-default-login-no-consent`), whose
 * selector offers an emailed code, an authenticator app, a passkey and an external provider. The
 * settings turn those methods off, but an external provider is refused by the server only through
 * its own provider row, not by those settings, so the tenant runtime does not serve that Flow
 * (tenant/tenant-readiness.ts). While the tenant still has exactly the baseline's assignment, this
 * publishes a separate passkey-only Flow, built and validated with the Flow model's own functions
 * as the Admin API builds and validates one, and assigns it to the tenant, in one Core batch with
 * its `core_audit_events` row. The seeded Flow itself is left as it is.
 *
 * Anything else (another Flow assigned, the seeded Flow published again, the assignment removed or
 * turned off) is an administrator's choice and is never changed: nothing is written, and the
 * readiness check that follows decides whether it can be served.
 */
import {
  FLOW_RUNTIME_CONTRACT_SCHEMA_VERSION,
  getFlowNodeDefinition,
  validateFlowEditorState,
  validateFlowRuntimeContractPackage,
  type FlowEditorState,
  type FlowRuntimeContract,
  type FlowValidationIssue,
} from '@authrim/ar-lib-core';
import { coreBatchGuardStatement, refusedByCoreBatchGuard } from './core-batch-guard';
import {
  ACTOR_ID,
  coreAuditStatement,
  TenantBootstrapError,
  type TenantBootstrapWriteContext,
} from './tenant-bootstrap-writes';

/** The Core baseline's tenant-default login Flow, its published version and its assignment. */
export const BASELINE_LOGIN_FLOW_ID = 'flow-default-login-no-consent';
export const BASELINE_LOGIN_FLOW_VERSION_ID = 'flow-version-default-login-no-consent-v1';
export const BASELINE_LOGIN_ASSIGNMENT_ID = 'flow-assignment-default-login';

/** The passkey-only Flow this module publishes, and its one version. */
export const PASSKEY_LOGIN_FLOW_ID = 'flow-passkey-login';
export const PASSKEY_LOGIN_FLOW_VERSION_ID = 'flow-version-passkey-login-v1';
const PASSKEY_LOGIN_FLOW_SLUG = 'passkey-login';
const PASSKEY_LOGIN_FLOW_NAME = 'Passkey Login';

/** The editor graph: sign-in request, passkey, OpenID Connect completion. */
function passkeyLoginEditor(): FlowEditorState {
  return {
    nodes: [
      {
        id: 'request',
        type: 'entry',
        title: 'Login Request',
        position: { x: 360, y: 0 },
      },
      {
        id: 'authentication',
        type: 'authentication',
        title: 'Authentication Method',
        position: { x: 360, y: 160 },
        config: { authentication_profile_ref: 'default', output_handles: ['passkey'] },
      },
      {
        id: 'oidc-authorization-complete',
        type: 'complete',
        title: 'Complete',
        position: { x: 360, y: 320 },
        config: {
          completion_block: {
            id: 'oidc-authorization-completion',
            label: 'OIDC Authorization Completion',
            protocol: 'oidc',
            purpose: 'authorization',
            role: 'output',
          },
        },
      },
    ],
    edges: [
      {
        id: 'request:next->authentication',
        source: 'request',
        source_handle: 'next',
        target: 'authentication',
      },
      {
        id: 'authentication:passkey->oidc-authorization-complete',
        source: 'authentication',
        source_handle: 'passkey',
        target: 'oidc-authorization-complete',
      },
    ],
  };
}

/** The runtime contract of an editor graph, one entry per node, as the Admin API compiles it. */
function runtimeOf(flowId: string, editor: FlowEditorState): FlowRuntimeContract {
  return {
    flow_kind: 'login',
    flow_id: flowId,
    ui: {
      steps: editor.nodes.map((node) => {
        const definition = getFlowNodeDefinition(node.type);
        if (!definition) throw new TenantBootstrapError('aws_tenant_login_flow_invalid');
        return {
          id: `${node.id}:step`,
          source_node_id: node.id,
          component: definition.runtime_component,
          render: definition.default_render,
          ...(node.config ? { config: node.config } : {}),
        };
      }),
    },
  };
}

/**
 * The Flow's editor graph, runtime contract and validation result, refused
 * (`aws_tenant_login_flow_invalid`) when the Flow model's validation finds an error.
 */
export function passkeyLoginFlowDefinition(): {
  editor: FlowEditorState;
  runtime: FlowRuntimeContract;
  validation: {
    valid: true;
    errors: [];
    warnings: FlowValidationIssue[];
    issues: FlowValidationIssue[];
  };
} {
  const editor = passkeyLoginEditor();
  const runtime = runtimeOf(PASSKEY_LOGIN_FLOW_ID, editor);
  const issues = [
    ...validateFlowEditorState(editor, { for_publish: true }),
    ...validateFlowRuntimeContractPackage({
      schema_version: FLOW_RUNTIME_CONTRACT_SCHEMA_VERSION,
      mode: 'runtime',
      runtime,
      editor,
    }),
  ];
  if (issues.some((issue) => issue.level === 'error'))
    throw new TenantBootstrapError('aws_tenant_login_flow_invalid');
  return {
    editor,
    runtime,
    validation: { valid: true, errors: [], warnings: issues, issues },
  };
}

interface TenantAssignment {
  id: string;
  flow_id: string;
  enabled: number | string;
}

/**
 * What the batch writes over, checked inside it before anything is written: the baseline's
 * assignment of the baseline's Flow, enabled, that Flow still at its seeded version, and no
 * passkey-only Flow yet.
 */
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

/**
 * Publish and assign the passkey-only Flow while the tenant still has the baseline's assignment
 * (see above). Returns whether anything was written. A concurrent change of the assignment between
 * the read and the batch refuses the batch (`aws_tenant_bootstrap_conflict`), nothing written:
 * the batch's first statement checks it, so no row commits even where row counts are compared
 * only after the commit.
 */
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
  // The baseline's Flow still at its seeded version (not published again).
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
  // Published before and assigned away again: an administrator's choice.
  if (existing) return false;

  const { editor, runtime, validation } = passkeyLoginFlowDefinition();
  const editorJson = JSON.stringify(editor);
  const runtimeJson = JSON.stringify(runtime);
  // Flow rows count seconds, as the Admin API writes them.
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
          // Only over the baseline's assignment of the baseline's Flow, still at its seeded version.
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
