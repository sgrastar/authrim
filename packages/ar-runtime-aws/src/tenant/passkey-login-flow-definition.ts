/**
 * The OpenID Connect sign-in Flow used by tenant runtime preparation and online multi-tenant
 * creation. It was passkey only once, and its stored ids and name still say so; its sign-in step
 * takes every method the tenant's settings offer (a passkey, an emailed code, external providers).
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
import { TenantBootstrapError } from './tenant-seed-writes';

/** The Core baseline's tenant-default login Flow, its published version and its assignment. */
export const BASELINE_LOGIN_FLOW_ID = 'flow-default-login-no-consent';
export const BASELINE_LOGIN_FLOW_VERSION_ID = 'flow-version-default-login-no-consent-v1';
export const BASELINE_LOGIN_ASSIGNMENT_ID = 'flow-assignment-default-login';

/** The Flow this module publishes, and its one version. */
export const PASSKEY_LOGIN_FLOW_ID = 'flow-passkey-login';
export const PASSKEY_LOGIN_FLOW_VERSION_ID = 'flow-version-passkey-login-v1';

/** The screen the Flow's sign-in step shows: the built-in sign-in screen's key. */
export const LOGIN_FLOW_SCREEN_REF = 'login';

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
        // The login UI draws a sign-in step only from its screen; a step that names none shows
        // "no screen is set" instead of the methods. `login` is the built-in sign-in screen.
        // No method is named here and the step has no branch of its own: whichever offered method
        // is chosen goes on to the next step, so a provider added later needs no new Flow. A
        // branch per method would refuse every provider it does not name.
        config: {
          authentication_profile_ref: 'default',
          screen_ref: LOGIN_FLOW_SCREEN_REF,
        },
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
    ],
  };
}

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
