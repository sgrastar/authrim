/**
 * The tenant-default sign-up Flow. The Core baseline's one has a branch per method and names no
 * provider but one, so the Flow refuses a first sign-up with any other provider the sign-up page
 * offers. This one is the same Flow with no branch of its own on the method step: it goes on with
 * whichever method the tenant's settings offer. It carries no sign-up policy, as the baseline's
 * does not, so nothing else about signing up changes (no address check step is added, for one).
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
import { coreBatchGuardStatement, refusedByCoreBatchGuard } from '../keys/core-batch-guard';
import {
  ACTOR_ID,
  coreAuditStatement,
  TenantBootstrapError,
  type TenantBootstrapWriteContext,
} from './tenant-seed-writes';

/** The Core baseline's tenant-default sign-up Flow, its published version and its assignment. */
export const BASELINE_SIGN_UP_FLOW_ID = 'flow-default-registration-no-consent';
export const BASELINE_SIGN_UP_FLOW_VERSION_ID = 'flow-version-default-registration-no-consent-v1';
export const BASELINE_SIGN_UP_ASSIGNMENT_ID = 'flow-assignment-default-registration';

export const STANDARD_SIGN_UP_FLOW_ID = 'flow-standard-sign-up';
export const STANDARD_SIGN_UP_FLOW_VERSION_ID = 'flow-version-standard-sign-up-v1';
const STANDARD_SIGN_UP_FLOW_NAME = 'Standard sign-up';
const STANDARD_SIGN_UP_FLOW_SLUG = 'standard-sign-up';

function signUpEditor(): FlowEditorState {
  const at = (row: number) => ({ x: 360, y: row * 144 });
  return {
    nodes: [
      {
        id: 'request',
        type: 'entry',
        title: 'Registration Request',
        position: at(0),
        config: { ui_kind: 'start' },
      },
      {
        id: 'registration-method',
        type: 'registration',
        title: 'Registration Method',
        position: at(1),
        config: {
          ui_kind: 'registration',
          authentication_profile_ref: 'default',
          screen_ref: 'registration',
        },
      },
      {
        id: 'account-create',
        type: 'account_action',
        title: 'Account Creation',
        position: at(2),
        config: { ui_kind: 'account' },
      },
      {
        id: 'output',
        type: 'complete',
        title: 'Complete',
        position: at(3),
        config: { ui_kind: 'end' },
      },
    ],
    edges: [
      {
        id: 'request:next->registration-method',
        source: 'request',
        source_handle: 'next',
        target: 'registration-method',
      },
      {
        id: 'account-create:completed->output',
        source: 'account-create',
        source_handle: 'completed',
        target: 'output',
      },
    ],
    viewport: { x: 36, y: 36, zoom: 1 },
  };
}

export function standardSignUpFlowDefinition(): {
  editor: FlowEditorState;
  runtime: FlowRuntimeContract;
  validation: {
    valid: true;
    errors: [];
    warnings: FlowValidationIssue[];
    issues: FlowValidationIssue[];
  };
} {
  const editor = signUpEditor();
  const runtime: FlowRuntimeContract = {
    flow_kind: 'registration',
    flow_id: STANDARD_SIGN_UP_FLOW_ID,
    ui: {
      steps: editor.nodes.map((node) => {
        const definition = getFlowNodeDefinition(node.type);
        if (!definition) throw new TenantBootstrapError('aws_tenant_sign_up_flow_invalid');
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
    throw new TenantBootstrapError('aws_tenant_sign_up_flow_invalid');
  return { editor, runtime, validation: { valid: true, errors: [], warnings: issues, issues } };
}

/** The tenant still has the baseline's sign-up Flow, published, and not yet this one. */
function baselineStillAssigned(tenantId: string): { sql: string; params: unknown[] } {
  return {
    sql: `EXISTS (SELECT 1 FROM flow_assignments
                   WHERE tenant_id = ? AND id = ? AND target_type = 'tenant' AND target_id IS NULL
                     AND flow_kind = 'registration' AND flow_id = ? AND enabled = 1)
          AND EXISTS (SELECT 1 FROM flows
                       WHERE tenant_id = ? AND id = ? AND published_version_id = ?
                         AND status = 'published' AND deleted_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM flows WHERE tenant_id = ? AND id = ?)`,
    params: [
      tenantId,
      BASELINE_SIGN_UP_ASSIGNMENT_ID,
      BASELINE_SIGN_UP_FLOW_ID,
      tenantId,
      BASELINE_SIGN_UP_FLOW_ID,
      BASELINE_SIGN_UP_FLOW_VERSION_ID,
      tenantId,
      STANDARD_SIGN_UP_FLOW_ID,
    ],
  };
}

/**
 * Publishes the Flow and gives it to the tenant in place of the baseline's, with its audit record
 * in the same batch. Returns false, and writes nothing, once the tenant's sign-up Flow is another
 * one (an administrator's choice is kept).
 */
export async function writeTenantSignUpFlow(
  context: TenantBootstrapWriteContext
): Promise<boolean> {
  const { tenantId, coreOwner } = context;
  const precondition = baselineStillAssigned(tenantId);
  const unchanged = await coreOwner.queryOne<{ id: string }>(
    `SELECT id FROM tenants WHERE id = ? AND ${precondition.sql}`,
    [tenantId, ...precondition.params],
    { consistencyClass: 'primary_required' }
  );
  if (!unchanged) return false;

  const { editor, runtime, validation } = standardSignUpFlowDefinition();
  const editorJson = JSON.stringify(editor);
  const runtimeJson = JSON.stringify(runtime);
  const now = Math.floor(context.now() / 1000);
  try {
    await coreOwner.batch(
      [
        coreBatchGuardStatement(tenantId, precondition),
        {
          sql: `INSERT INTO flows (
                  id, tenant_id, client_id, profile_id, name, description, graph_definition,
                  compiled_plan, version, is_active, is_builtin, created_by, created_at,
                  updated_by, updated_at, slug, display_name, kind, status, draft_editor_json,
                  draft_runtime_base_json, published_version_id, deleted_at, template_id
                ) VALUES (?, ?, NULL, 'human-basic', ?, NULL, ?, ?, '1.0.0', 1, 0, ?, ?, ?, ?, ?,
                  ?, 'registration', 'published', ?, ?, ?, NULL, NULL)`,
          params: [
            STANDARD_SIGN_UP_FLOW_ID,
            tenantId,
            STANDARD_SIGN_UP_FLOW_NAME,
            editorJson,
            runtimeJson,
            ACTOR_ID,
            now,
            ACTOR_ID,
            now,
            STANDARD_SIGN_UP_FLOW_SLUG,
            STANDARD_SIGN_UP_FLOW_NAME,
            editorJson,
            runtimeJson,
            STANDARD_SIGN_UP_FLOW_VERSION_ID,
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
            STANDARD_SIGN_UP_FLOW_VERSION_ID,
            tenantId,
            STANDARD_SIGN_UP_FLOW_ID,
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
                   AND flow_kind = 'registration' AND flow_id = ? AND enabled = 1`,
          params: [
            STANDARD_SIGN_UP_FLOW_ID,
            now,
            tenantId,
            BASELINE_SIGN_UP_ASSIGNMENT_ID,
            BASELINE_SIGN_UP_FLOW_ID,
          ],
          expectedRowsAffected: 1,
        },
        coreAuditStatement(context, {
          eventType: 'tenant_runtime.sign_up_flow.assigned',
          resourceType: 'flow',
          resourceId: STANDARD_SIGN_UP_FLOW_ID,
          details: {
            flowId: STANDARD_SIGN_UP_FLOW_ID,
            flowVersionId: STANDARD_SIGN_UP_FLOW_VERSION_ID,
            previousFlowId: BASELINE_SIGN_UP_FLOW_ID,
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
