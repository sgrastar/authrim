/**
 * Admin Flow Management API.
 *
 * This file owns the new LoginUI runtime Flow management surface. Legacy Flow
 * Designer handlers were intentionally replaced by draft/publish/import/export
 * operations that match the Flow runtime contract model.
 */

import { ADMIN_PERMISSIONS, AuditLogDeliveryError } from '@authrim/ar-lib-core';
import {
  requirePlatformTenantManagementAuthority,
  hasPlatformTenantManagementAuthority,
  getAdminAuth,
} from './admin-tenant-access';
import { Context } from 'hono';
import type {
  Env,
  AdminAuthContext,
  AdminSignInRowChange,
  DatabaseAdapter,
  FlowAssignmentTargetType,
  FlowEditorState,
  FlowKind,
  FlowRuntimeContract,
  FlowRuntimeContractPackage,
  FlowValidationIssue,
} from '@authrim/ar-lib-core';
import { runLiteGuardedWrite } from './lite-mode-guard';
import { liteIssuesOfFlowRuntime, liteIssuesOfFlowSteps } from './lite-mode-readiness';
import {
  LITE_FLOW_KINDS,
  FLOW_NODE_DEFINITIONS,
  FLOW_RUNTIME_CONTRACT_SCHEMA_VERSION,
  createAuthContextFromHono,
  generateId,
  getFlowNodeDefinition,
  getLogger,
  getTenantIdFromContext,
  isFlowNodeType,
  sanitizeImportedFlowContract,
  validateFlowEditorState,
  validateFlowRuntimeContractPackage,
  AuthenticationMethodProfileRepository,
  PlatformProfileRepository,
  SessionProfileRepository,
  isPlatformProfileId,
  buildRegistrationFlowEditor,
  defaultRegistrationFlowSpec,
  readFlowCompletion,
  readRegistrationPolicy,
  requireDedicatedAdminDatabaseAdapter,
  readFlowConsentStatements,
  MAX_FLOW_CONSENT_STATEMENTS,
  resolveRuntimeScreenRow,
  screenShowsConsentWidget,
  type ScreenField,
} from '@authrim/ar-lib-core';
import { runAuditedCoreBatch } from './admin-audited-core-batch';
import { changeWouldStopSignInBody, judgeSignInChange } from './aws-admin-settings-save-guard';

type AdminContext = Context<{ Bindings: Env; Variables: { adminAuth?: AdminAuthContext } }>;
type BaseContext = Context<{ Bindings: Env }>;

type FlowStatus = 'draft' | 'published' | 'disabled';

interface FlowRow {
  id: string;
  tenant_id: string;
  client_id: string | null;
  profile_id: string | null;
  name: string;
  description: string | null;
  graph_definition: string | null;
  compiled_plan: string | null;
  version: string;
  is_active: number;
  is_builtin: number;
  created_by: string | null;
  created_at: number;
  updated_by: string | null;
  updated_at: number;
  slug: string | null;
  display_name: string | null;
  kind: string;
  status: string;
  draft_editor_json: string | null;
  draft_runtime_base_json: string | null;
  published_version_id: string | null;
  deleted_at: number | null;
  template_id: string | null;
}

interface FlowVersionRow {
  id: string;
  tenant_id: string;
  flow_id: string;
  version_number: number;
  schema_version: string;
  runtime_snapshot_json: string;
  editor_snapshot_json: string | null;
  validation_result_json: string;
  published_by: string | null;
  published_at: number;
  created_at: number;
}

interface FlowAssignmentRow {
  id: string;
  tenant_id: string;
  target_type: FlowAssignmentTargetType;
  target_id: string | null;
  flow_kind: FlowKind;
  flow_id: string;
  enabled: number;
  created_at: number;
  updated_at: number;
}

interface CreateFlowBody {
  slug?: string;
  name?: string;
  display_name?: string;
  description?: string | null;
  template_id?: string | null;
  kind?: FlowKind;
  editor?: FlowEditorState;
  runtime?: FlowRuntimeContract;
  status?: FlowStatus;
}

interface UpdateFlowBody {
  slug?: string;
  name?: string;
  display_name?: string;
  description?: string | null;
  template_id?: string | null;
  kind?: FlowKind;
  editor?: FlowEditorState;
  runtime?: FlowRuntimeContract;
  status?: FlowStatus;
}

const STANDARD_FLOW_KINDS = new Set<FlowKind>([
  'login',
  'registration',
  'approve',
  'account',
  'credential_issuance',
  'attribute_elevation',
]);
const FLOW_STATUSES = new Set<FlowStatus>(['draft', 'published', 'disabled']);
const FLOW_ASSIGNMENT_TARGET_TYPES = new Set<FlowAssignmentTargetType>([
  'tenant',
  'oidc_client',
  'saml_sp',
  'credential_profile',
]);

function asBaseContext(c: AdminContext): BaseContext {
  return c as unknown as BaseContext;
}

function getCoreAdapter(c: BaseContext, tenantId: string): DatabaseAdapter {
  return createAuthContextFromHono(c, tenantId).coreAdapter;
}

function getAdminUserId(c: AdminContext): string | null {
  return c.get('adminAuth')?.userId ?? null;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) {
    return fallback;
  }
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function normalizeSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 96);
}

function normalizeDisplayName(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 200) {
    return null;
  }
  return trimmed;
}

function isAllowedFlowKind(value: unknown): value is FlowKind {
  if (typeof value !== 'string') {
    return false;
  }
  if (STANDARD_FLOW_KINDS.has(value as FlowKind)) {
    return true;
  }
  if (!value.startsWith('custom:')) {
    return false;
  }
  return /^custom:[a-z0-9][a-z0-9_-]{0,63}$/.test(value);
}

function isAllowedFlowStatus(value: unknown): value is FlowStatus {
  return typeof value === 'string' && FLOW_STATUSES.has(value as FlowStatus);
}

function isAllowedAssignmentTargetType(value: unknown): value is FlowAssignmentTargetType {
  return (
    typeof value === 'string' && FLOW_ASSIGNMENT_TARGET_TYPES.has(value as FlowAssignmentTargetType)
  );
}

function normalizeRuntime(
  flowId: string,
  kind: FlowKind,
  editor: FlowEditorState,
  runtime?: FlowRuntimeContract | null
): FlowRuntimeContract {
  const base = runtime ?? buildRuntimeFromEditor(flowId, kind, editor);
  return {
    ...base,
    flow_id: flowId,
    flow_kind: kind,
  };
}

async function slugExists(
  db: DatabaseAdapter,
  tenantId: string,
  slug: string,
  excludeFlowId?: string
): Promise<boolean> {
  const row = await db.queryOne<{ id: string }>(
    excludeFlowId
      ? 'SELECT id FROM flows WHERE tenant_id = ? AND slug = ? AND id <> ? AND deleted_at IS NULL'
      : 'SELECT id FROM flows WHERE tenant_id = ? AND slug = ? AND deleted_at IS NULL',
    excludeFlowId ? [tenantId, slug, excludeFlowId] : [tenantId, slug]
  );
  return row !== null;
}

async function makeUniqueSlug(
  db: DatabaseAdapter,
  tenantId: string,
  preferredSlug: string
): Promise<string> {
  const base = normalizeSlug(preferredSlug) || `flow-${generateId()}`;
  if (!(await slugExists(db, tenantId, base))) {
    return base;
  }

  for (let i = 2; i <= 100; i++) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, 96 - suffix.length)}${suffix}`;
    if (!(await slugExists(db, tenantId, candidate))) {
      return candidate;
    }
  }

  return normalizeSlug(`${base}-${generateId()}`);
}

function defaultEditorState(kind: FlowKind): FlowEditorState {
  const entryTitle = kind === 'registration' ? 'Registration Request' : 'Login Request';
  return {
    nodes: [
      {
        id: 'entry',
        type: 'entry',
        title: entryTitle,
        position: { x: 0, y: 0 },
      },
      {
        id: 'complete',
        type: 'complete',
        title: 'Complete',
        position: { x: 0, y: 160 },
      },
    ],
    edges: [
      {
        id: 'edge-entry-complete',
        source: 'entry',
        source_handle: 'next',
        target: 'complete',
      },
    ],
  };
}

export function buildRuntimeFromEditor(
  flowId: string,
  kind: FlowKind,
  editor: FlowEditorState
): FlowRuntimeContract {
  const steps = editor.nodes
    .filter((node) => isFlowNodeType(node.type))
    .map((node) => {
      const definition = getFlowNodeDefinition(node.type);
      return {
        id: `${node.id}:step`,
        source_node_id: node.id,
        component: definition?.runtime_component ?? `custom:${node.type}`,
        render: definition?.default_render ?? true,
        config: node.config,
      };
    });

  return {
    flow_kind: kind,
    flow_id: flowId,
    ui: {
      steps,
    },
  };
}

function splitIssues(issues: FlowValidationIssue[]): {
  valid: boolean;
  errors: FlowValidationIssue[];
  warnings: FlowValidationIssue[];
  issues: FlowValidationIssue[];
} {
  const errors = issues.filter((issue) => issue.level === 'error');
  const warnings = issues.filter((issue) => issue.level === 'warning');
  return {
    valid: errors.length === 0,
    errors,
    warnings,
    issues,
  };
}

function validateRuntimePackage(
  runtime: FlowRuntimeContract,
  editor: FlowEditorState
): FlowValidationIssue[] {
  return validateFlowRuntimeContractPackage({
    schema_version: FLOW_RUNTIME_CONTRACT_SCHEMA_VERSION,
    mode: 'runtime',
    runtime,
    editor,
  });
}

function validateDraft(editor: unknown, forPublish: boolean): FlowValidationIssue[] {
  return validateFlowEditorState(editor, { for_publish: forPublish }).filter(
    (issue) => !isAllowedSessionCheckOutputHandleIssue(issue)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAllowedSessionCheckOutputHandleIssue(issue: FlowValidationIssue): boolean {
  if (issue.code !== 'invalid_output_handle') return false;
  if (issue.ref?.type !== 'handle') return false;
  if (issue.ref.id !== 'continue' && issue.ref.id !== 'authenticate') return false;
  return issue.message.includes('node type session_check');
}

function readConfigString(config: unknown, key: string): string | null {
  if (!isRecord(config)) return null;
  const value = config[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function readConfigRecord(config: unknown, key: string): Record<string, unknown> | null {
  if (!isRecord(config)) return null;
  const value = config[key];
  return isRecord(value) ? value : null;
}

function readCompletionBlockProtocol(config: unknown): string | null {
  const block = readConfigRecord(config, 'completion_block');
  const value = block?.protocol;
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function editorCompletionProtocols(editor: FlowEditorState): Set<string> {
  const protocols = new Set<string>();
  for (const node of editor.nodes) {
    const protocol = readCompletionBlockProtocol(node.config);
    if (protocol) protocols.add(protocol);
  }
  return protocols;
}

function consentReferenceIssueLevel(
  editorProtocols: Set<string>,
  node: FlowEditorState['nodes'][number]
): FlowValidationIssue['level'] {
  const protocol = readCompletionBlockProtocol(node.config);
  if (!protocol || editorProtocols.size <= 1) return 'error';
  return 'warning';
}

/** Which kind of profile a step names: its methods, or its session. */
type ProfileKind = 'method' | 'session';

/**
 * Whether the tenant may name a profile of the kind: one of its own, or one of the platform's
 * that is not being deleted (a Flow takes no new reference to a profile on its way out).
 */
function profileExistsIn(c: AdminContext, tenantId: string) {
  return async (id: string, kind: ProfileKind = 'method'): Promise<boolean> => {
    try {
      const adapter = requireDedicatedAdminDatabaseAdapter(c.env, 'admin-flows');
      if (isPlatformProfileId(kind, id)) {
        const platform = await new PlatformProfileRepository(adapter, kind).find(id);
        return platform !== null && platform.state === 'active';
      }
      const repository =
        kind === 'session'
          ? new SessionProfileRepository(adapter)
          : new AuthenticationMethodProfileRepository(adapter);
      return (await repository.find(tenantId, id)) !== null;
    } catch {
      return false;
    }
  };
}

/**
 * The profiles the runtime that is published names (it is kept as given, beside the editor):
 * each must be one the tenant may name, as the editor's are, so a runtime cannot name a profile
 * the editor's check never saw (another's, one being deleted, one not there).
 */
export async function validateRuntimeProfileRefs(
  runtime: FlowRuntimeContract,
  profileExists: (id: string, kind?: ProfileKind) => Promise<boolean>
): Promise<FlowValidationIssue[]> {
  const issues: FlowValidationIssue[] = [];
  // Each distinct reference once (repeats take no room), and a runtime too deep or naming too
  // many to be checked is refused rather than passed unchecked.
  const found = new Map<string, { key: string; id: string; kind: ProfileKind }>();
  let tooLarge = false;
  const visit = (value: unknown, depth: number): void => {
    if (tooLarge) return;
    if (depth > 64 || found.size > 256) {
      tooLarge = true;
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (!isRecord(value)) return;
    for (const [key, item] of Object.entries(value)) {
      if (
        (key === 'authentication_profile_ref' || key === 'session_profile_ref') &&
        typeof item === 'string' &&
        item &&
        item !== 'default'
      ) {
        found.set(`${key}:${item}`, {
          key,
          id: item,
          kind: key === 'session_profile_ref' ? 'session' : 'method',
        });
      }
      visit(item, depth + 1);
    }
  };
  visit(runtime, 0);
  if (tooLarge) {
    issues.push({
      level: 'error',
      code: 'runtime_profile_refs_unchecked',
      message: 'The runtime names too many profiles, or is too deep, for them to be checked.',
      path: '$.runtime',
    });
    return issues;
  }
  for (const ref of found.values()) {
    if (await profileExists(ref.id, ref.kind)) continue;
    issues.push({
      level: 'error',
      code:
        ref.kind === 'session'
          ? 'unsupported_session_profile'
          : 'unsupported_authentication_profile',
      message: `${ref.kind === 'session' ? 'Session' : 'Authentication method'} profile is not available: ${ref.id}.`,
      path: '$.runtime',
      ref: { type: 'reference', id: ref.id, key: ref.key },
    });
  }
  return issues;
}

async function validateDraftReferences(
  db: DatabaseAdapter,
  tenantId: string,
  editor: FlowEditorState,
  /** Whether the tenant has the profile (not `default`, always there). */
  profileExists: (id: string, kind?: ProfileKind) => Promise<boolean> = async () => false
): Promise<FlowValidationIssue[]> {
  const issues: FlowValidationIssue[] = [];
  const completionProtocols = editorCompletionProtocols(editor);

  for (const [index, node] of editor.nodes.entries()) {
    const path = `$.editor.nodes[${index}].config`;
    if (node.type === 'registration' || node.type === 'authentication') {
      const profileRef = readConfigString(node.config, 'authentication_profile_ref');
      if (profileRef && profileRef !== 'default' && !(await profileExists(profileRef))) {
        issues.push({
          level: 'error',
          code: 'unsupported_authentication_profile',
          message: `Authentication method profile is not available: ${profileRef}.`,
          path: `${path}.authentication_profile_ref`,
          node_id: node.id,
          ref: { type: 'reference', id: profileRef, key: 'authentication_profile_ref' },
        });
      }
      const sessionRef = readConfigString(node.config, 'session_profile_ref');
      if (sessionRef && sessionRef !== 'default' && !(await profileExists(sessionRef, 'session'))) {
        issues.push({
          level: 'error',
          code: 'unsupported_session_profile',
          message: `Session profile is not available: ${sessionRef}.`,
          path: `${path}.session_profile_ref`,
          node_id: node.id,
          ref: { type: 'reference', id: sessionRef, key: 'session_profile_ref' },
        });
      }
    }
    // A registration step's policy (who may sign up, an address in use…), checked as it is
    // saved: the runtime reads it field by field and would quietly fall back on a bad one.
    if (node.type === 'registration' && isRecord(node.config)) {
      const policy = node.config.registration_policy;
      if (policy !== undefined) {
        const read = readRegistrationPolicy(policy, true);
        if (!read.ok) {
          issues.push({
            level: 'error',
            code: 'invalid_registration_policy',
            message: `Registration policy ${read.field}: ${read.reason}.`,
            path: `${path}.registration_policy.${read.field}`,
            node_id: node.id,
          });
        }
      }
    }

    // A sign-in step's destination once signed in, checked as a sign-up's is: the runtime would
    // quietly use the tenant's own destination for one it cannot read.
    if (node.type === 'authentication' && isRecord(node.config) && node.config.completion != null) {
      const read = readFlowCompletion(node.config.completion);
      if (!read.ok) {
        issues.push({
          level: 'error',
          code: 'invalid_login_completion',
          message: `Sign-in completion: ${read.reason}.`,
          path: `${path}.completion`,
          node_id: node.id,
        });
      }
    }

    // A sign-in step's options take a fixed set of values: one the runtime does not know would
    // quietly fall back to the default (the safe one), so it is refused here instead.
    if (node.type === 'authentication' && isRecord(node.config)) {
      for (const [key, allowed] of [
        ['unregistered_signin', ['generic', 'guide']],
        ['on_cancel', ['stay', 'error']],
      ] as const) {
        const value = node.config[key];
        if (value != null && !(allowed as readonly unknown[]).includes(value)) {
          issues.push({
            level: 'error',
            code: 'invalid_login_option',
            message: `Sign-in ${key} must be one of: ${allowed.join(', ')}.`,
            path: `${path}.${key}`,
            node_id: node.id,
          });
        }
      }
    }

    if (
      node.type === 'consent' ||
      (isRecord(node.config) &&
        (node.config.statements !== undefined || node.config.consent_policy_ref !== undefined))
    ) {
      const issueLevel =
        node.type === 'consent' ? consentReferenceIssueLevel(completionProtocols, node) : 'error';
      issues.push(...(await validateConsentStatements(db, tenantId, node, path, issueLevel)));
    }

    if (node.type === 'consent') {
      const screenRef = readConfigString(node.config, 'screen_ref');
      if (screenRef && screenRef !== 'basic_profile' && screenRef !== 'consent') {
        issues.push(
          ...(await validateConsentScreenReference(db, tenantId, node.id, path, screenRef))
        );
      }
    }

    // A screen that asks for consent itself (its own statements, agreed to with its own submit)
    // needs a consent box that is shown: without one the person cannot agree, and a required
    // statement would stop them for good.
    if (
      (node.type === 'registration' || node.type === 'screen') &&
      (readFlowConsentStatements(node.config)?.length ?? 0) > 0
    ) {
      const screenRef = readConfigString(node.config, 'screen_ref');
      if (screenRef) {
        issues.push(
          ...(await validateConsentScreenReference(db, tenantId, node.id, path, screenRef, true))
        );
      } else {
        issues.push({
          level: 'error',
          code: 'missing_consent_screen',
          message: 'A step that asks for consent on its screen must name the screen (screen_ref).',
          path: `${path}.screen_ref`,
          node_id: node.id,
        });
      }
    }
  }

  return issues;
}

async function validateConsentScreenReference(
  db: DatabaseAdapter,
  tenantId: string,
  nodeId: string,
  path: string,
  screenRef: string,
  /** The consent box must also be shown (a screen that asks for consent on its own submit). */
  shownOnly = false,
  /** The step's component: what the generic `basic_profile` ref (and a missing screen) shows. */
  component?: string
): Promise<FlowValidationIssue[]> {
  // A step that asks for consent on its screen is judged by the screen a person would see: the
  // runtime's own resolution (the generic ref, the system screen of a built-in key).
  const resolved = shownOnly
    ? await resolveRuntimeScreenRow(db, tenantId, screenRef, component)
    : null;
  const screen = resolved
    ? { id: resolved.id, is_active: 1, fields_json: resolved.fields_json ?? '[]' }
    : await db.queryOne<{
        id: string;
        is_active: number;
        fields_json: string;
      }>(
        `SELECT id, is_active, fields_json
       FROM screens
      WHERE tenant_id = ? AND (id = ? OR screen_key = ?)
      LIMIT 1`,
        [tenantId, screenRef, screenRef]
      );
  if (!screen) {
    return [
      {
        level: 'error',
        code: 'missing_consent_screen',
        message: `Consent screen does not exist: ${screenRef}.`,
        path: `${path}.screen_ref`,
        node_id: nodeId,
        ref: { type: 'reference', id: screenRef, key: 'screen_ref' },
      },
    ];
  }

  if (screen.is_active !== 1) {
    return [
      {
        level: 'error',
        code: 'inactive_consent_screen',
        message: `Consent screen is inactive: ${screenRef}.`,
        path: `${path}.screen_ref`,
        node_id: nodeId,
        ref: { type: 'reference', id: screenRef, key: 'screen_ref' },
      },
    ];
  }

  let fields: unknown = [];
  try {
    fields = JSON.parse(screen.fields_json);
  } catch {
    // Invalid screen JSON cannot safely render consent controls.
  }
  if (
    !Array.isArray(fields) ||
    !(shownOnly
      ? screenShowsConsentWidget(fields.filter((field): field is ScreenField => isRecord(field)))
      : fields.some((field) => isRecord(field) && field.block_type === 'consent_widget'))
  ) {
    return [
      {
        level: 'error',
        code: 'missing_consent_widget',
        message: `Consent screen must contain a consent widget: ${screenRef}.`,
        path: `${path}.screen_ref`,
        node_id: nodeId,
        ref: { type: 'reference', id: screen.id, key: 'screen_ref' },
      },
    ];
  }

  return [];
}

/**
 * A step's `statements` (the consent statements it asks for): a well-formed list of statements
 * that exist, are active and have a current version. Consent policies are gone: a node that still
 * names one (`consent_policy_ref`) is refused, so it is not published asking for nothing.
 */
async function validateConsentStatements(
  db: DatabaseAdapter,
  tenantId: string,
  node: FlowEditorState['nodes'][number],
  path: string,
  blockingLevel: FlowValidationIssue['level']
): Promise<FlowValidationIssue[]> {
  const config = isRecord(node.config) ? node.config : {};
  const issues: FlowValidationIssue[] = [];
  if (config.consent_policy_ref !== undefined) {
    issues.push({
      level: 'error',
      code: 'consent_policy_removed',
      message: 'Consent policies were removed; list the consent statements in statements.',
      path: `${path}.consent_policy_ref`,
      node_id: node.id,
      ref: { type: 'config', key: 'consent_policy_ref' },
    });
  }
  if (config.statements === undefined) return issues;
  const statements = readFlowConsentStatements(config);
  if (!statements) {
    issues.push({
      level: 'error',
      code: 'invalid_consent_statements',
      message: `statements must be a list of up to ${MAX_FLOW_CONSENT_STATEMENTS} distinct { statement_id, required } entries.`,
      path: `${path}.statements`,
      node_id: node.id,
      ref: { type: 'config', key: 'statements' },
    });
    return issues;
  }
  for (const [index, entry] of statements.entries()) {
    const row = await db.queryOne<{
      is_active: number | string;
      current_version_id: string | null;
    }>(
      `SELECT s.is_active, v.id AS current_version_id
         FROM consent_statements s
         LEFT JOIN consent_statement_versions v
           ON v.tenant_id = s.tenant_id AND v.statement_id = s.id
          AND v.is_current = 1 AND v.status = 'active'
        WHERE s.tenant_id = ? AND s.id = ? AND s.retired_at IS NULL`,
      [tenantId, entry.statement_id]
    );
    if (!row || Number(row.is_active) !== 1) {
      issues.push({
        level: blockingLevel,
        code: 'inactive_consent_statement',
        message: `Consent statement is inactive or missing: ${entry.statement_id}.`,
        path: `${path}.statements[${index}]`,
        node_id: node.id,
        ref: { type: 'reference', id: entry.statement_id, key: 'statement_id' },
      });
    } else if (!row.current_version_id) {
      issues.push({
        level: blockingLevel,
        code: 'missing_current_consent_statement_version',
        message: `Consent statement has no published version: ${entry.statement_id}.`,
        path: `${path}.statements[${index}]`,
        node_id: node.id,
        ref: { type: 'reference', id: entry.statement_id, key: 'current_version' },
      });
    }
  }
  return issues;
}

/** The step components that show a screen: one with statements asks for consent on its own submit. */
const SCREEN_CONSENT_COMPONENTS: ReadonlySet<string> = new Set([
  'screen',
  'registration_method_selector',
  'authentication_method_selector',
]);

/**
 * The statements of every runtime step, as published (also for a Flow imported without an editor
 * that lists them): checked as the editor's nodes are, always as publish-blocking errors.
 */
async function validateRuntimeConsentStatements(
  db: DatabaseAdapter,
  tenantId: string,
  runtime: FlowRuntimeContract
): Promise<FlowValidationIssue[]> {
  const issues: FlowValidationIssue[] = [];
  for (const [index, step] of runtime.ui.steps.entries()) {
    const config = isRecord(step.config) ? step.config : undefined;
    if (!config || (config.statements === undefined && config.consent_policy_ref === undefined)) {
      continue;
    }
    // Always, and blocking: the editor's checks may only warn (a Flow for several protocols), but
    // what is published must not require a statement that cannot be asked for.
    issues.push(
      ...(await validateConsentStatements(
        db,
        tenantId,
        { id: step.source_node_id, type: 'consent', config },
        `$.runtime.ui.steps[${index}].config`,
        'error'
      ))
    );
    // A screen that asks for consent on its own submit must show a consent box, whether its
    // contract came from the editor or was imported as it is.
    if (
      SCREEN_CONSENT_COMPONENTS.has(step.component) &&
      (readFlowConsentStatements(config)?.length ?? 0) > 0
    ) {
      const path = `$.runtime.ui.steps[${index}].config`;
      const screenRef = readConfigString(config, 'screen_ref');
      issues.push(
        ...(screenRef
          ? await validateConsentScreenReference(
              db,
              tenantId,
              step.source_node_id,
              path,
              screenRef,
              true,
              step.component
            )
          : [
              {
                level: 'error' as const,
                code: 'missing_consent_screen',
                message:
                  'A step that asks for consent on its screen must name the screen (screen_ref).',
                path: `${path}.screen_ref`,
                node_id: step.source_node_id,
              },
            ])
      );
    }
  }
  issues.push(...duplicateScreenConsentIssues(runtime));
  return issues;
}

/**
 * A statement a screen asks for on its own submit and a standalone consent step asks for too
 * would be asked twice (an answer given before sign-in is only recorded when the Flow completes,
 * so the later step cannot tell it was answered): reported at publish.
 */
function duplicateScreenConsentIssues(runtime: FlowRuntimeContract): FlowValidationIssue[] {
  const onScreens = new Map<string, string>();
  for (const step of runtime.ui.steps) {
    if (!SCREEN_CONSENT_COMPONENTS.has(step.component)) continue;
    for (const entry of readFlowConsentStatements(step.config) ?? []) {
      if (!onScreens.has(entry.statement_id))
        onScreens.set(entry.statement_id, step.source_node_id);
    }
  }
  const issues: FlowValidationIssue[] = [];
  for (const [index, step] of runtime.ui.steps.entries()) {
    if (step.component !== 'consent_policy') continue;
    for (const entry of readFlowConsentStatements(step.config) ?? []) {
      const screenNode = onScreens.get(entry.statement_id);
      if (!screenNode) continue;
      issues.push({
        // A warning: the two steps may sit on branches that never meet (a condition between them),
        // which only the Flow's author can tell.
        level: 'warning',
        code: 'duplicate_consent_statement',
        message: `The statement ${entry.statement_id} is asked on the screen ${screenNode} and again in this consent step: ask it once.`,
        path: `$.runtime.ui.steps[${index}].config.statements`,
        node_id: step.source_node_id,
        ref: { type: 'reference', id: entry.statement_id, key: 'statement_id' },
      });
    }
  }
  return issues;
}

function rowToFlow(row: FlowRow) {
  const displayName = row.display_name || row.name;
  const slug = row.slug || row.id;
  const kind = (row.kind || 'login') as FlowKind;
  const editor = parseJson<FlowEditorState | null>(
    row.draft_editor_json ?? row.graph_definition,
    null
  );
  const runtime = parseJson<FlowRuntimeContract | null>(
    row.draft_runtime_base_json ?? row.compiled_plan,
    null
  );

  return {
    id: row.id,
    tenant_id: row.tenant_id,
    slug,
    name: row.name,
    display_name: displayName,
    description: row.description,
    kind,
    status: (row.status || (row.is_active === 1 ? 'published' : 'disabled')) as FlowStatus,
    editor,
    runtime,
    template_id: row.template_id ?? null,
    published_version_id: row.published_version_id,
    is_active: row.is_active === 1,
    is_builtin: row.is_builtin === 1,
    read_only: row.is_builtin === 1,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_by: row.updated_by,
    updated_at: row.updated_at,
  };
}

function rowToVersion(row: FlowVersionRow) {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    flow_id: row.flow_id,
    version_number: row.version_number,
    schema_version: row.schema_version,
    runtime_snapshot: parseJson<FlowRuntimeContract | null>(row.runtime_snapshot_json, null),
    editor_snapshot: parseJson<FlowEditorState | null>(row.editor_snapshot_json, null),
    validation_result: parseJson(row.validation_result_json, { valid: false, issues: [] }),
    published_by: row.published_by,
    published_at: row.published_at,
    created_at: row.created_at,
  };
}

function rowToAssignment(row: FlowAssignmentRow) {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    target_type: row.target_type,
    target_id: row.target_id,
    flow_kind: row.flow_kind,
    flow_id: row.flow_id,
    enabled: row.enabled === 1,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function getFlowRow(db: DatabaseAdapter, tenantId: string, flowId: string) {
  return db.queryOne<FlowRow>(
    'SELECT * FROM flows WHERE tenant_id = ? AND id = ? AND deleted_at IS NULL',
    [tenantId, flowId]
  );
}

function invalidRequest(c: AdminContext | BaseContext, description: string, details?: unknown) {
  return c.json(
    {
      error: 'invalid_request',
      error_description: description,
      details,
    },
    400
  );
}

function getPathId(c: AdminContext | BaseContext): string | null {
  const value = c.req.param('id');
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export async function adminFlowsListHandler(c: BaseContext) {
  try {
    const tenantId = getTenantIdFromContext(c);
    const db = getCoreAdapter(c, tenantId);
    const { kind, status, search, page = '1', limit = '20' } = c.req.query();
    const pageNum = Math.max(1, Number.parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 20));
    const offset = (pageNum - 1) * limitNum;

    const where: string[] = ['tenant_id = ?', 'deleted_at IS NULL'];
    const params: unknown[] = [tenantId];
    if (kind) {
      if (!isAllowedFlowKind(kind)) {
        return invalidRequest(c, 'kind is invalid');
      }
      where.push('kind = ?');
      params.push(kind);
    }
    if (status) {
      if (!isAllowedFlowStatus(status)) {
        return invalidRequest(c, 'status is invalid');
      }
      where.push('status = ?');
      params.push(status);
    }
    if (search) {
      where.push('(name LIKE ? OR display_name LIKE ? OR description LIKE ? OR slug LIKE ?)');
      params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    }

    const whereSql = `WHERE ${where.join(' AND ')}`;
    const countResult = await db.queryOne<{ count: number }>(
      `SELECT COUNT(*) AS count FROM flows ${whereSql}`,
      params
    );
    const rows = await db.query<FlowRow>(
      `SELECT * FROM flows ${whereSql} ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
      [...params, limitNum, offset]
    );

    return c.json({
      flows: rows.map(rowToFlow),
      pagination: {
        page: pageNum,
        limit: limitNum,
        total: countResult?.count ?? 0,
        total_pages: Math.ceil((countResult?.count ?? 0) / limitNum),
      },
    });
  } catch (error) {
    getLogger(c)
      .module('ADMIN-FLOWS')
      .error('Failed to list flows', {}, error as Error);
    return c.json({ error: 'server_error', error_description: 'Failed to list flows' }, 500);
  }
}

export async function adminFlowGetHandler(c: BaseContext) {
  try {
    const tenantId = getTenantIdFromContext(c);
    const db = getCoreAdapter(c, tenantId);
    const flowId = getPathId(c);
    if (!flowId) {
      return invalidRequest(c, 'id is required');
    }
    const row = await getFlowRow(db, tenantId, flowId);
    if (!row) {
      return c.json({ error: 'not_found', error_description: 'Flow not found' }, 404);
    }

    const assignments = await db.query<FlowAssignmentRow>(
      'SELECT * FROM flow_assignments WHERE tenant_id = ? AND flow_id = ? ORDER BY target_type, target_id',
      [tenantId, flowId]
    );

    return c.json({
      flow: {
        ...rowToFlow(row),
        can_manage_protection: hasPlatformTenantManagementAuthority(
          getAdminAuth(c),
          ADMIN_PERMISSIONS.SETTINGS_WRITE
        ),
      },
      assignments: assignments.map(rowToAssignment),
    });
  } catch (error) {
    getLogger(c)
      .module('ADMIN-FLOWS')
      .error('Failed to get flow', {}, error as Error);
    return c.json({ error: 'server_error', error_description: 'Failed to get flow' }, 500);
  }
}

export async function adminFlowCreateHandler(c: AdminContext) {
  try {
    const tenantId = getTenantIdFromContext(asBaseContext(c));
    const db = getCoreAdapter(asBaseContext(c), tenantId);
    const body = await c.req.json<CreateFlowBody>();
    const displayName = normalizeDisplayName(body.display_name ?? body.name);
    if (!displayName) {
      return invalidRequest(c, 'display_name is required');
    }

    const kind = body.kind ?? 'login';
    if (!isAllowedFlowKind(kind)) {
      return invalidRequest(c, 'kind is invalid');
    }
    if (body.status !== undefined && !isAllowedFlowStatus(body.status)) {
      return invalidRequest(c, 'status is invalid');
    }
    if (body.status === 'published') {
      return invalidRequest(c, 'Use the publish endpoint to publish a Flow');
    }
    const slug = normalizeSlug(body.slug || displayName);
    if (!slug) {
      return invalidRequest(c, 'slug is required');
    }

    if (await slugExists(db, tenantId, slug)) {
      return c.json(
        { error: 'conflict', error_description: 'A Flow with this slug already exists' },
        409
      );
    }

    const flowId = generateId();
    const now = nowSeconds();
    const editor = body.editor ?? defaultEditorState(kind);
    const issues = validateDraft(editor, false);
    const runtime = normalizeRuntime(flowId, kind, editor, body.runtime);
    const adminUserId = getAdminUserId(c);

    await runAuditedCoreBatch(asBaseContext(c), {
      action: 'flow_create',
      resourceId: flowId,
      core: db,
      statements: [
        {
          sql: `INSERT INTO flows (
        id, tenant_id, client_id, profile_id, name, description, graph_definition,
        compiled_plan, version, is_active, is_builtin, created_by, created_at, updated_by,
        updated_at, slug, display_name, kind, status, draft_editor_json, draft_runtime_base_json,
        template_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            flowId,
            tenantId,
            null,
            'human-basic',
            displayName,
            body.description ?? null,
            JSON.stringify(editor),
            JSON.stringify(runtime),
            '1.0.0',
            body.status === 'disabled' ? 0 : 1,
            0,
            adminUserId,
            now,
            adminUserId,
            now,
            slug,
            displayName,
            kind,
            body.status ?? 'draft',
            JSON.stringify(editor),
            JSON.stringify(runtime),
            body.template_id ?? null,
          ],
        },
      ],
      metadata: {
        slug,
        kind,
      },
    });

    return c.json(
      {
        flow: rowToFlow({
          id: flowId,
          tenant_id: tenantId,
          client_id: null,
          profile_id: 'human-basic',
          name: displayName,
          description: body.description ?? null,
          graph_definition: JSON.stringify(editor),
          compiled_plan: JSON.stringify(runtime),
          version: '1.0.0',
          is_active: body.status === 'disabled' ? 0 : 1,
          is_builtin: 0,
          created_by: adminUserId,
          created_at: now,
          updated_by: adminUserId,
          updated_at: now,
          slug,
          display_name: displayName,
          kind,
          status: body.status ?? 'draft',
          draft_editor_json: JSON.stringify(editor),
          draft_runtime_base_json: JSON.stringify(runtime),
          published_version_id: null,
          deleted_at: null,
          template_id: body.template_id ?? null,
        }),
        validation: splitIssues(issues),
      },
      201
    );
  } catch (error) {
    getLogger(asBaseContext(c))
      .module('ADMIN-FLOWS')
      .error('Failed to create flow', {}, error as Error);
    return c.json({ error: 'server_error', error_description: 'Failed to create flow' }, 500);
  }
}

export async function adminFlowUpdateHandler(c: AdminContext) {
  try {
    const tenantId = getTenantIdFromContext(asBaseContext(c));
    const db = getCoreAdapter(asBaseContext(c), tenantId);
    const flowId = getPathId(c);
    if (!flowId) {
      return invalidRequest(c, 'id is required');
    }
    const existing = await getFlowRow(db, tenantId, flowId);
    if (!existing) {
      return c.json({ error: 'not_found', error_description: 'Flow not found' }, 404);
    }
    if (existing.is_builtin === 1) {
      return c.json(
        { error: 'forbidden', error_description: 'Builtin flows cannot be modified' },
        403
      );
    }

    const body = await c.req.json<UpdateFlowBody>();
    const updates: string[] = [];
    const params: unknown[] = [];
    let nextKind = (existing.kind || 'login') as FlowKind;
    let nextEditor =
      parseJson<FlowEditorState | null>(existing.draft_editor_json, null) ??
      defaultEditorState(nextKind);
    let shouldRewriteRuntime = false;

    if (body.slug !== undefined) {
      const slug = normalizeSlug(body.slug);
      if (!slug) {
        return invalidRequest(c, 'slug is invalid');
      }
      if (await slugExists(db, tenantId, slug, flowId)) {
        return c.json(
          { error: 'conflict', error_description: 'A Flow with this slug already exists' },
          409
        );
      }
      updates.push('slug = ?');
      params.push(slug);
    }
    if (body.display_name !== undefined || body.name !== undefined) {
      const displayName = normalizeDisplayName(body.display_name ?? body.name);
      if (!displayName) {
        return invalidRequest(c, 'display_name is invalid');
      }
      updates.push('display_name = ?', 'name = ?');
      params.push(displayName, displayName);
    }
    if (body.description !== undefined) {
      updates.push('description = ?');
      params.push(body.description ?? null);
    }
    if (body.template_id !== undefined) {
      updates.push('template_id = ?');
      params.push(body.template_id ?? null);
    }
    if (body.kind !== undefined) {
      if (!isAllowedFlowKind(body.kind)) {
        return invalidRequest(c, 'kind is invalid');
      }
      nextKind = body.kind;
      shouldRewriteRuntime = true;
      updates.push('kind = ?');
      params.push(body.kind);
    }
    if (body.status !== undefined) {
      if (!isAllowedFlowStatus(body.status)) {
        return invalidRequest(c, 'status is invalid');
      }
      if (body.status === 'published') {
        return invalidRequest(c, 'Use the publish endpoint to publish a Flow');
      }
      updates.push('status = ?', 'is_active = ?');
      params.push(body.status, body.status === 'disabled' ? 0 : 1);
    }
    if (body.editor !== undefined) {
      nextEditor = body.editor;
      shouldRewriteRuntime = true;
      updates.push('draft_editor_json = ?', 'graph_definition = ?');
      params.push(JSON.stringify(body.editor), JSON.stringify(body.editor));
    }
    if (body.runtime !== undefined || shouldRewriteRuntime) {
      const nextRuntime = normalizeRuntime(
        flowId,
        nextKind,
        nextEditor,
        body.runtime ?? (shouldRewriteRuntime ? null : undefined)
      );
      updates.push('draft_runtime_base_json = ?', 'compiled_plan = ?');
      params.push(JSON.stringify(nextRuntime), JSON.stringify(nextRuntime));
    }

    if (updates.length === 0) {
      return c.json({ success: true });
    }

    const changed = () =>
      c.json(
        {
          error: 'conflict',
          error_description: 'Service flow is protected or changed; reload before saving',
        },
        409
      );
    const { status } = body;
    const judged =
      status === undefined
        ? {}
        : await judgeSignInChange(c.env, tenantId, () => [
            { table: 'flows', where: { tenant_id: tenantId, id: flowId }, set: { status } },
          ]);
    if (judged.refusal) return c.json(changeWouldStopSignInBody(judged.refusal), 400);
    if (judged.conflict) return changed();

    const now = nowSeconds();
    const adminUserId = getAdminUserId(c);
    updates.push('updated_by = ?', 'updated_at = ?');
    params.push(adminUserId, now, tenantId, flowId);
    const { applied } = await runAuditedCoreBatch(asBaseContext(c), {
      fence: judged.fence,
      action: 'flow_update',
      resourceId: flowId,
      core: db,
      statements: [
        {
          sql: `UPDATE flows SET ${updates.join(', ')} WHERE tenant_id = ? AND id = ? AND is_builtin = 0`,
          params,
          expectedRowsAffected: 1,
        },
      ],
      metadata: {
        fields: Object.keys(body),
      },
    });
    if (!applied) return changed();

    const updated = await getFlowRow(db, tenantId, flowId);
    return c.json({ flow: updated ? rowToFlow(updated) : null });
  } catch (error) {
    getLogger(asBaseContext(c))
      .module('ADMIN-FLOWS')
      .error('Failed to update flow', {}, error as Error);
    return c.json({ error: 'server_error', error_description: 'Failed to update flow' }, 500);
  }
}

export async function adminFlowDeleteHandler(c: AdminContext) {
  try {
    const tenantId = getTenantIdFromContext(asBaseContext(c));
    const db = getCoreAdapter(asBaseContext(c), tenantId);
    const flowId = getPathId(c);
    if (!flowId) {
      return invalidRequest(c, 'id is required');
    }
    const existing = await getFlowRow(db, tenantId, flowId);
    if (!existing) {
      return c.json({ error: 'not_found', error_description: 'Flow not found' }, 404);
    }
    if (existing.is_builtin === 1) {
      return c.json(
        { error: 'forbidden', error_description: 'Builtin flows cannot be deleted' },
        403
      );
    }
    const assignment = await db.queryOne<{ id: string }>(
      'SELECT id FROM flow_assignments WHERE tenant_id = ? AND flow_id = ? LIMIT 1',
      [tenantId, flowId]
    );
    if (assignment) {
      return c.json(
        { error: 'conflict', error_description: 'Flow is assigned and cannot be deleted' },
        409
      );
    }

    const now = nowSeconds();
    const { applied } = await runAuditedCoreBatch(asBaseContext(c), {
      action: 'flow_delete',
      resourceId: flowId,
      core: db,
      statements: [
        {
          sql: 'UPDATE flows SET deleted_at = ?, status = ?, is_active = 0, updated_at = ? WHERE tenant_id = ? AND id = ? AND is_builtin = 0 AND NOT EXISTS (SELECT 1 FROM flow_assignments a WHERE a.tenant_id=flows.tenant_id AND a.flow_id=flows.id)',
          params: [now, 'disabled', now, tenantId, flowId],
          expectedRowsAffected: 1,
        },
      ],
      metadata: {
        slug: existing.slug,
      },
    });
    if (!applied)
      return c.json(
        {
          error: 'conflict',
          error_description: 'Service flow is protected or changed; reload before deleting',
        },
        409
      );
    return c.json({ success: true });
  } catch (error) {
    getLogger(asBaseContext(c))
      .module('ADMIN-FLOWS')
      .error('Failed to delete flow', {}, error as Error);
    return c.json({ error: 'server_error', error_description: 'Failed to delete flow' }, 500);
  }
}

export async function adminFlowValidateHandler(c: AdminContext) {
  try {
    const tenantId = getTenantIdFromContext(asBaseContext(c));
    const db = getCoreAdapter(asBaseContext(c), tenantId);
    const flowId = c.req.param('id');
    const body = await c.req
      .json<{ editor?: FlowEditorState; contract?: unknown }>()
      .catch((): { editor?: FlowEditorState; contract?: unknown } => ({}));

    if (body.contract) {
      return c.json(splitIssues(validateFlowRuntimeContractPackage(body.contract)));
    }

    let editor: FlowEditorState | undefined = body.editor;
    if (!editor && flowId) {
      const existing = await getFlowRow(db, tenantId, flowId);
      editor = existing
        ? parseJson<FlowEditorState | undefined>(existing.draft_editor_json, undefined)
        : undefined;
    }
    if (!editor) {
      return invalidRequest(c, 'editor is required');
    }

    return c.json(
      splitIssues([
        ...validateDraft(editor, true),
        ...(await validateDraftReferences(db, tenantId, editor, profileExistsIn(c, tenantId))),
      ])
    );
  } catch (error) {
    getLogger(asBaseContext(c))
      .module('ADMIN-FLOWS')
      .error('Failed to validate flow', {}, error as Error);
    return c.json({ error: 'server_error', error_description: 'Failed to validate flow' }, 500);
  }
}

/** The rows a tenant signs in with, as publishing `runtime` as the flow's version changes them. */
function publishedVersionChanges(input: {
  tenantId: string;
  flowId: string;
  versionId: string;
  runtime: unknown;
  editor: FlowEditorState;
  /** The flow is made by the same write. */
  newFlow?: boolean;
}): AdminSignInRowChange[] {
  const { tenantId, flowId, versionId } = input;
  const published = { status: 'published', deleted_at: null, published_version_id: versionId };
  return [
    {
      table: 'flow_versions',
      insert: {
        id: versionId,
        tenant_id: tenantId,
        flow_id: flowId,
        runtime_snapshot_json: JSON.stringify(input.runtime),
        editor_snapshot_json: JSON.stringify(input.editor),
      },
    },
    input.newFlow
      ? { table: 'flows', insert: { tenant_id: tenantId, id: flowId, ...published } }
      : { table: 'flows', where: { tenant_id: tenantId, id: flowId }, set: published },
  ];
}

async function adminFlowPublishUnguarded(c: AdminContext) {
  try {
    const tenantId = getTenantIdFromContext(asBaseContext(c));
    const db = getCoreAdapter(asBaseContext(c), tenantId);
    const flowId = getPathId(c);
    if (!flowId) {
      return invalidRequest(c, 'id is required');
    }
    const existing = await getFlowRow(db, tenantId, flowId);
    if (!existing) {
      return c.json({ error: 'not_found', error_description: 'Flow not found' }, 404);
    }

    if (existing.is_builtin === 1)
      return c.json(
        { error: 'forbidden', error_description: 'Read-only service flows cannot be published' },
        403
      );

    const editor = parseJson<FlowEditorState | null>(existing.draft_editor_json, null);
    if (!editor) {
      return invalidRequest(c, 'Flow draft editor state is missing');
    }

    const kind = (existing.kind || 'login') as FlowKind;
    const runtime = normalizeRuntime(
      flowId,
      kind,
      editor,
      parseJson<FlowRuntimeContract | null>(existing.draft_runtime_base_json, null)
    );
    const validation = splitIssues([
      ...validateDraft(editor, true),
      ...validateRuntimePackage(runtime, editor),
      ...(await validateDraftReferences(db, tenantId, editor, profileExistsIn(c, tenantId))),
      ...(await validateRuntimeProfileRefs(runtime, profileExistsIn(c, tenantId))),
      ...(await validateRuntimeConsentStatements(db, tenantId, runtime)),
    ]);
    if (!validation.valid) {
      return c.json(
        {
          error: 'invalid_flow',
          error_description: 'Flow has publish-blocking validation errors',
          validation,
        },
        400
      );
    }

    const latest = await db.queryOne<{ version_number: number }>(
      'SELECT MAX(version_number) AS version_number FROM flow_versions WHERE tenant_id = ? AND flow_id = ?',
      [tenantId, flowId]
    );
    const nextVersion = Number(latest?.version_number ?? 0) + 1;
    const versionId = generateId();
    const now = nowSeconds();
    const adminUserId = getAdminUserId(c);

    const changed = () =>
      c.json(
        {
          error: 'conflict',
          error_description: 'Service flow is protected or changed; reload before publishing',
        },
        409
      );
    const judged = await judgeSignInChange(c.env, tenantId, () =>
      publishedVersionChanges({ tenantId, flowId, versionId, runtime, editor })
    );
    if (judged.refusal) return c.json(changeWouldStopSignInBody(judged.refusal), 400);
    if (judged.conflict) return changed();

    const { applied } = await runAuditedCoreBatch(asBaseContext(c), {
      fence: judged.fence,
      action: 'flow_publish',
      resourceId: flowId,
      core: db,
      statements: [
        {
          sql: `INSERT INTO flow_versions (
          id, tenant_id, flow_id, version_number, schema_version, runtime_snapshot_json,
          editor_snapshot_json, validation_result_json, published_by, published_at, created_at
        ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM flows
          WHERE tenant_id = ? AND id = ? AND is_builtin = 0 AND deleted_at IS NULL`,
          params: [
            versionId,
            tenantId,
            flowId,
            nextVersion,
            FLOW_RUNTIME_CONTRACT_SCHEMA_VERSION,
            JSON.stringify(runtime),
            JSON.stringify(editor),
            JSON.stringify(validation),
            adminUserId,
            now,
            now,
            tenantId,
            flowId,
          ],
          expectedRowsAffected: 1,
        },
        {
          sql: `UPDATE flows SET status = ?, is_active = 1, published_version_id = ?, updated_by = ?, updated_at = ?
          WHERE tenant_id = ? AND id = ? AND is_builtin = 0 AND deleted_at IS NULL`,
          params: ['published', versionId, adminUserId, now, tenantId, flowId],
          expectedRowsAffected: 1,
        },
      ],
      metadata: {
        flow_version_id: versionId,
        version_number: nextVersion,
      },
    });
    if (!applied) return changed();

    return c.json({
      version: {
        id: versionId,
        version_number: nextVersion,
        flow_id: flowId,
        schema_version: FLOW_RUNTIME_CONTRACT_SCHEMA_VERSION,
        published_at: now,
      },
      validation,
    });
  } catch (error) {
    getLogger(asBaseContext(c))
      .module('ADMIN-FLOWS')
      .error('Failed to publish flow', {}, error as Error);
    return c.json({ error: 'server_error', error_description: 'Failed to publish flow' }, 500);
  }
}

export async function adminFlowVersionsHandler(c: BaseContext) {
  try {
    const tenantId = getTenantIdFromContext(c);
    const db = getCoreAdapter(c, tenantId);
    const flowId = getPathId(c);
    if (!flowId) {
      return invalidRequest(c, 'id is required');
    }
    const rows = await db.query<FlowVersionRow>(
      'SELECT * FROM flow_versions WHERE tenant_id = ? AND flow_id = ? ORDER BY version_number DESC',
      [tenantId, flowId]
    );
    return c.json({ versions: rows.map(rowToVersion) });
  } catch (error) {
    getLogger(c)
      .module('ADMIN-FLOWS')
      .error('Failed to list flow versions', {}, error as Error);
    return c.json(
      { error: 'server_error', error_description: 'Failed to list flow versions' },
      500
    );
  }
}

export async function adminFlowExportHandler(c: BaseContext) {
  try {
    const tenantId = getTenantIdFromContext(c);
    const db = getCoreAdapter(c, tenantId);
    const flowId = getPathId(c);
    if (!flowId) {
      return invalidRequest(c, 'id is required');
    }
    const row = await getFlowRow(db, tenantId, flowId);
    if (!row) {
      return c.json({ error: 'not_found', error_description: 'Flow not found' }, 404);
    }
    const editor = parseJson<FlowEditorState | null>(row.draft_editor_json, null);
    const kind = (row.kind || 'login') as FlowKind;
    const runtime = normalizeRuntime(
      flowId,
      kind,
      editor ?? defaultEditorState(kind),
      parseJson<FlowRuntimeContract | null>(row.draft_runtime_base_json, null)
    );
    const payload: FlowRuntimeContractPackage = {
      schema_version: FLOW_RUNTIME_CONTRACT_SCHEMA_VERSION,
      mode: 'export',
      runtime,
      preview: {
        flow_id: row.id,
        slug: row.slug ?? row.id,
        display_name: row.display_name ?? row.name,
        template_id: row.template_id ?? null,
      },
      editor: editor ?? defaultEditorState(kind),
    };
    return c.json(payload);
  } catch (error) {
    getLogger(c)
      .module('ADMIN-FLOWS')
      .error('Failed to export flow', {}, error as Error);
    return c.json({ error: 'server_error', error_description: 'Failed to export flow' }, 500);
  }
}

export async function adminFlowImportHandler(c: AdminContext) {
  try {
    const tenantId = getTenantIdFromContext(asBaseContext(c));
    const db = getCoreAdapter(asBaseContext(c), tenantId);
    const raw = await c.req.json<unknown>();
    const sanitized = sanitizeImportedFlowContract(raw);
    const validation = splitIssues(validateFlowRuntimeContractPackage(sanitized));
    if (!validation.valid) {
      return c.json(
        {
          error: 'invalid_flow_import',
          error_description: 'Imported Flow JSON is invalid',
          validation,
        },
        400
      );
    }
    const payload = sanitized as FlowRuntimeContractPackage;
    const flowId = generateId();
    const now = nowSeconds();
    const kind = payload.runtime.flow_kind;
    if (!isAllowedFlowKind(kind)) {
      return invalidRequest(c, 'Imported Flow kind is invalid');
    }
    const displayName = normalizeDisplayName(payload.preview?.display_name) ?? 'Imported Flow';
    const slug = await makeUniqueSlug(
      db,
      tenantId,
      typeof payload.preview?.slug === 'string' ? payload.preview.slug : `${displayName}-${flowId}`
    );
    const editor = payload.editor ?? defaultEditorState(kind);
    const runtime = normalizeRuntime(flowId, kind, editor, payload.runtime);
    const adminUserId = getAdminUserId(c);

    await runAuditedCoreBatch(asBaseContext(c), {
      action: 'flow_import',
      resourceId: flowId,
      core: db,
      statements: [
        {
          sql: `INSERT INTO flows (
        id, tenant_id, client_id, profile_id, name, description, graph_definition,
        compiled_plan, version, is_active, is_builtin, created_by, created_at, updated_by,
        updated_at, slug, display_name, kind, status, draft_editor_json, draft_runtime_base_json,
        template_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            flowId,
            tenantId,
            null,
            'human-basic',
            displayName,
            null,
            JSON.stringify(editor),
            JSON.stringify(runtime),
            '1.0.0',
            1,
            0,
            adminUserId,
            now,
            adminUserId,
            now,
            slug,
            displayName,
            kind,
            'draft',
            JSON.stringify(editor),
            JSON.stringify(runtime),
            typeof payload.preview?.template_id === 'string' ? payload.preview.template_id : null,
          ],
        },
      ],
      metadata: {
        slug,
        kind,
      },
    });

    return c.json(
      {
        flow_id: flowId,
        validation,
      },
      201
    );
  } catch (error) {
    getLogger(asBaseContext(c))
      .module('ADMIN-FLOWS')
      .error('Failed to import flow', {}, error as Error);
    return c.json({ error: 'server_error', error_description: 'Failed to import flow' }, 500);
  }
}

/** The RP service-flow definition. No tenant/default lookup and no draft presented as active. */
type RpServiceFlowKind = 'login' | 'registration';
function rpServiceFlowKind(c: AdminContext): RpServiceFlowKind | null {
  const kind = c.req.query('kind') ?? 'login';
  return kind === 'login' || kind === 'registration' ? kind : null;
}
async function readRpServiceFlow(
  db: DatabaseAdapter,
  tenantId: string,
  clientId: string,
  kind: RpServiceFlowKind
) {
  return db.queryOne<{
    id: string;
    published_version_id: string | null;
    editor_snapshot_json: string | null;
    enabled: number | boolean;
    status: string;
    is_builtin: number;
    is_active: number | boolean;
  }>(
    `SELECT f.id, f.published_version_id, v.editor_snapshot_json, a.enabled, f.status, f.is_builtin, f.is_active
       FROM flow_assignments a JOIN flows f ON f.id = a.flow_id AND f.tenant_id = a.tenant_id
       LEFT JOIN flow_versions v ON v.id = f.published_version_id AND v.flow_id = f.id AND v.tenant_id = f.tenant_id
      WHERE a.tenant_id = ? AND a.target_type = 'oidc_client' AND a.target_id = ? AND a.flow_kind = ? AND f.kind = a.flow_kind AND f.deleted_at IS NULL`,
    [tenantId, clientId, kind]
  );
}

async function rpServiceClient(db: DatabaseAdapter, tenantId: string, clientId: string) {
  return db.queryOne<{ client_id: string }>(
    'SELECT client_id FROM oauth_clients WHERE tenant_id = ? AND client_id = ?',
    [tenantId, clientId]
  );
}

export async function adminRpServiceFlowGetHandler(c: AdminContext) {
  const tenantId = getTenantIdFromContext(asBaseContext(c));
  const clientId = getPathId(c);
  if (!clientId) return invalidRequest(c, 'Client id is required');
  const kind = rpServiceFlowKind(c);
  if (!kind) return invalidRequest(c, 'kind must be login or registration');
  try {
    const db = getCoreAdapter(asBaseContext(c), tenantId);
    if (!(await rpServiceClient(db, tenantId, clientId)))
      return c.json({ error: 'not_found', error_description: 'Client not found' }, 404);
    const row = await readRpServiceFlow(db, tenantId, clientId, kind);
    return c.json({
      service_flow: row
        ? {
            kind,
            flow_id: row.id,
            read_only: row.is_builtin === 1,
            can_manage_protection: hasPlatformTenantManagementAuthority(
              getAdminAuth(asBaseContext(c)),
              ADMIN_PERMISSIONS.SETTINGS_WRITE
            ),
            editor: parseJson<FlowEditorState | null>(row.editor_snapshot_json, null),
            version_id: row.published_version_id,
            active:
              (row.enabled === 1 || row.enabled === true) &&
              (row.is_active === 1 || row.is_active === true) &&
              row.status === 'published',
          }
        : null,
    });
  } catch (error) {
    getLogger(asBaseContext(c))
      .module('RP-SERVICE-FLOW')
      .error('Failed to read RP service flow', {}, error as Error);
    return c.json(
      { error: 'server_error', error_description: 'Failed to read RP service flow' },
      500
    );
  }
}

/** Save, validate and activate one RP-owned definition as one atomic operation. */
export async function adminRpServiceFlowPutHandler(c: AdminContext) {
  const tenantId = getTenantIdFromContext(asBaseContext(c));
  const clientId = getPathId(c);
  if (!clientId) return invalidRequest(c, 'Client id is required');
  const kind = rpServiceFlowKind(c);
  if (!kind) return invalidRequest(c, 'kind must be login or registration');
  try {
    const db = getCoreAdapter(asBaseContext(c), tenantId);
    if (!(await rpServiceClient(db, tenantId, clientId)))
      return c.json({ error: 'not_found', error_description: 'Client not found' }, 404);
    const body = await c.req
      .json<{
        editor: FlowEditorState;
        expected_version_id: string | null;
      }>()
      .catch(() => null);
    if (
      !body ||
      !body.editor ||
      !(body.expected_version_id === null || typeof body.expected_version_id === 'string')
    )
      return invalidRequest(c, 'editor and expected_version_id are required');
    const current = await readRpServiceFlow(db, tenantId, clientId, kind);
    if ((current?.published_version_id ?? null) !== body.expected_version_id)
      return c.json(
        { error: 'conflict', error_description: 'The service flow changed; reload before saving' },
        409
      );
    const flowId = `rp-service:${tenantId}:${clientId}${kind === 'registration' ? ':registration' : ''}`;
    const kindSql = kind === 'login' ? "'login'" : "'registration'";
    const owned = await db.queryOne<FlowRow>('SELECT * FROM flows WHERE tenant_id = ? AND id = ?', [
      tenantId,
      flowId,
    ]);
    if (owned?.is_builtin === 1)
      return c.json(
        { error: 'forbidden', error_description: 'Read-only service flows cannot be modified' },
        403
      );
    if (owned && owned.client_id !== clientId)
      return c.json(
        { error: 'conflict', error_description: 'Service flow ownership mismatch' },
        409
      );
    const methodNodeType = kind === 'registration' ? 'registration' : 'authentication';
    if (
      !Array.isArray(body.editor.nodes) ||
      !body.editor.nodes.some((node) => node.type === methodNodeType)
    )
      return invalidRequest(c, `The ${kind} service flow requires a ${methodNodeType} step`);
    const structural = splitIssues(validateDraft(body.editor, true));
    if (!structural.valid)
      return c.json(
        {
          error: 'invalid_flow',
          error_description: 'Service flow validation failed',
          validation: structural,
        },
        400
      );
    const runtime = buildRuntimeFromEditor(flowId, kind, body.editor);
    const validation = splitIssues([
      ...validateDraft(body.editor, true),
      ...validateRuntimePackage(runtime, body.editor),
      ...(await validateDraftReferences(db, tenantId, body.editor, profileExistsIn(c, tenantId))),
      ...(await validateRuntimeProfileRefs(runtime, profileExistsIn(c, tenantId))),
      ...(await validateRuntimeConsentStatements(db, tenantId, runtime)),
    ]);
    if (!validation.valid)
      return c.json(
        { error: 'invalid_flow', error_description: 'Service flow validation failed', validation },
        400
      );
    return await runLiteGuardedWrite(asBaseContext(c), tenantId, {
      check: () => liteIssuesOfFlowSteps(db, tenantId, flowId, runtime.ui.steps),
      write: async () => {
        const versionId = generateId(),
          now = nowSeconds(),
          actor = getAdminUserId(c);
        const latest = await db.queryOne<{ n: number }>(
          'SELECT MAX(version_number) AS n FROM flow_versions WHERE tenant_id = ? AND flow_id = ?',
          [tenantId, flowId]
        );
        const editorJson = JSON.stringify(body.editor),
          runtimeJson = JSON.stringify(runtime);
        const expected = body.expected_version_id;
        const changed = () =>
          c.json(
            {
              error: 'conflict',
              error_description: 'The service flow changed; reload before saving',
            },
            409
          );
        // The client's own flow may also be the one the tenant signs in with, once it exists.
        const judged = await judgeSignInChange(c.env, tenantId, () =>
          publishedVersionChanges({
            tenantId,
            flowId,
            versionId,
            runtime,
            editor: body.editor,
            newFlow: !owned,
          })
        );
        if (judged.refusal) return c.json(changeWouldStopSignInBody(judged.refusal), 400);
        if (judged.conflict) return changed();
        const assignmentPredicate =
          expected === null
            ? `NOT EXISTS (SELECT 1 FROM flow_assignments WHERE tenant_id = ? AND target_type = 'oidc_client' AND target_id = ? AND flow_kind = ${kindSql})`
            : `EXISTS (SELECT 1 FROM flow_assignments a JOIN flows f ON f.id = a.flow_id AND f.tenant_id = a.tenant_id WHERE a.tenant_id = ? AND a.target_type = 'oidc_client' AND a.target_id = ? AND a.flow_kind = ${kindSql} AND f.published_version_id = ?)`;
        const predicate = `(${assignmentPredicate}) AND NOT EXISTS (SELECT 1 FROM flows WHERE tenant_id = ? AND id = ? AND is_builtin = 1)`;
        // The version's NOT NULL id makes a stale assignment abort the complete batch.
        const statements = [
          ...(!owned
            ? [
                {
                  sql: `INSERT INTO flows (id,tenant_id,client_id,profile_id,name,graph_definition,compiled_plan,version,is_active,is_builtin,created_by,created_at,updated_by,updated_at,slug,display_name,kind,status,draft_editor_json,draft_runtime_base_json)
            VALUES (?,?,?,'human-basic',?,?,?,'1.0.0',1,0,?,?,?,?,?,?,${kindSql},'draft',?,?)`,
                  params: [
                    flowId,
                    tenantId,
                    clientId,
                    clientId,
                    editorJson,
                    runtimeJson,
                    actor,
                    now,
                    actor,
                    now,
                    `rp-${generateId()}`,
                    clientId,
                    editorJson,
                    runtimeJson,
                  ],
                },
              ]
            : []),
          {
            sql: `INSERT INTO flow_versions (id,tenant_id,flow_id,version_number,schema_version,runtime_snapshot_json,editor_snapshot_json,validation_result_json,published_by,published_at,created_at)
            VALUES (CASE WHEN ${predicate} THEN ? ELSE NULL END,?,?,?,?,?,?,?,?,?,?)`,
            params: [
              tenantId,
              clientId,
              ...(expected === null ? [] : [expected]),
              tenantId,
              flowId,
              versionId,
              tenantId,
              flowId,
              Number(latest?.n ?? 0) + 1,
              FLOW_RUNTIME_CONTRACT_SCHEMA_VERSION,
              runtimeJson,
              editorJson,
              JSON.stringify(validation),
              actor,
              now,
              now,
            ],
          },
          {
            sql: `UPDATE flows SET graph_definition = ?, compiled_plan = ?, draft_editor_json = ?, draft_runtime_base_json = ?, status = 'published', is_active = 1, deleted_at = NULL, published_version_id = ?, updated_by = ?, updated_at = ? WHERE tenant_id = ? AND id = ?`,
            params: [
              editorJson,
              runtimeJson,
              editorJson,
              runtimeJson,
              versionId,
              actor,
              now,
              tenantId,
              flowId,
            ],
          },
          {
            sql: `DELETE FROM flow_assignments WHERE tenant_id = ? AND target_type = 'oidc_client' AND target_id = ? AND flow_kind = ${kindSql}`,
            params: [tenantId, clientId],
          },
          {
            sql: `INSERT INTO flow_assignments (id,tenant_id,target_type,target_id,flow_kind,flow_id,enabled,created_at,updated_at) VALUES (?,?,'oidc_client',?,${kindSql},?,1,?,?)`,
            params: [generateId(), tenantId, clientId, flowId, now, now],
          },
        ];
        try {
          const { applied } = await runAuditedCoreBatch(asBaseContext(c), {
            fence: judged.fence,
            action: 'rp_service_flow_save',
            resourceId: clientId,
            core: db,
            statements,
            metadata: { flow_id: flowId, flow_version_id: versionId },
          });
          if (!applied) return changed();
        } catch (error) {
          // The save committed and only its record failed: not a stale save.
          if (error instanceof AuditLogDeliveryError) throw error;
          const read = await readRpServiceFlow(db, tenantId, clientId, kind);
          if (read?.is_builtin === 1)
            return c.json(
              {
                error: 'forbidden',
                error_description: 'Read-only service flows cannot be modified',
              },
              403
            );
          if ((read?.published_version_id ?? null) !== expected) return changed();
          throw error;
        }
        return c.json({
          service_flow: {
            kind,
            flow_id: flowId,
            read_only: false,
            can_manage_protection: hasPlatformTenantManagementAuthority(
              getAdminAuth(asBaseContext(c)),
              ADMIN_PERMISSIONS.SETTINGS_WRITE
            ),
            editor: body.editor,
            version_id: versionId,
            active: true,
          },
        });
      },
    });
  } catch (error) {
    getLogger(asBaseContext(c))
      .module('RP-SERVICE-FLOW')
      .error('Failed to save RP service flow', {}, error as Error);
    return c.json(
      { error: 'server_error', error_description: 'Failed to save RP service flow' },
      500
    );
  }
}

export async function adminFlowAssignmentsListHandler(c: BaseContext) {
  try {
    const tenantId = getTenantIdFromContext(c);
    const db = getCoreAdapter(c, tenantId);
    const { flow_id, target_type, target_id } = c.req.query();
    const where: string[] = ['tenant_id = ?'];
    const params: unknown[] = [tenantId];
    if (flow_id) {
      where.push('flow_id = ?');
      params.push(flow_id);
    }
    if (target_type) {
      if (!isAllowedAssignmentTargetType(target_type)) {
        return invalidRequest(c, 'target_type is invalid');
      }
      where.push('target_type = ?');
      params.push(target_type);
    }
    if (target_id) {
      where.push('target_id = ?');
      params.push(target_id);
    }
    const rows = await db.query<FlowAssignmentRow>(
      `SELECT * FROM flow_assignments WHERE ${where.join(' AND ')} ORDER BY target_type, target_id`,
      params
    );
    return c.json({ assignments: rows.map(rowToAssignment) });
  } catch (error) {
    getLogger(c)
      .module('ADMIN-FLOWS')
      .error('Failed to list flow assignments', {}, error as Error);
    return c.json(
      { error: 'server_error', error_description: 'Failed to list flow assignments' },
      500
    );
  }
}

async function adminFlowAssignmentUpsertUnguarded(c: AdminContext) {
  try {
    const tenantId = getTenantIdFromContext(asBaseContext(c));
    const db = getCoreAdapter(asBaseContext(c), tenantId);
    const body = await c.req.json<{
      target_type: FlowAssignmentTargetType;
      target_id?: string | null;
      flow_kind: FlowKind;
      flow_id: string;
      enabled?: boolean;
    }>();

    if (!body.target_type || !body.flow_kind || !body.flow_id) {
      return invalidRequest(c, 'target_type, flow_kind, and flow_id are required');
    }
    if (!isAllowedAssignmentTargetType(body.target_type)) {
      return invalidRequest(c, 'target_type is invalid');
    }
    if (!isAllowedFlowKind(body.flow_kind)) {
      return invalidRequest(c, 'flow_kind is invalid');
    }
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
      return invalidRequest(c, 'enabled must be a boolean');
    }
    const rawTargetId =
      typeof body.target_id === 'string' ? body.target_id.trim() : (body.target_id ?? null);
    const targetId = body.target_type === 'tenant' ? null : rawTargetId;
    if (body.target_type !== 'tenant' && (typeof targetId !== 'string' || targetId.length === 0)) {
      return invalidRequest(c, 'target_id is required for Client/SP Flow assignments');
    }

    const flow = await getFlowRow(db, tenantId, body.flow_id);
    if (!flow) {
      return c.json({ error: 'not_found', error_description: 'Flow not found' }, 404);
    }
    if ((flow.kind || 'login') !== body.flow_kind) {
      return invalidRequest(c, 'Assigned Flow kind does not match flow_kind');
    }
    if (body.enabled !== false && (flow.status !== 'published' || !flow.published_version_id)) {
      return invalidRequest(c, 'Only published Flows can be enabled for runtime assignment');
    }

    const now = nowSeconds();
    const enabled = body.enabled !== false ? 1 : 0;

    const changed = () =>
      c.json(
        {
          error: 'conflict',
          error_description: 'Service flows changed at the same moment; try again',
        },
        409
      );
    const target = {
      tenant_id: tenantId,
      target_type: body.target_type,
      target_id: targetId,
      flow_kind: body.flow_kind,
    };
    const judged = await judgeSignInChange(c.env, tenantId, () => [
      { table: 'flow_assignments', where: target, delete: true },
      { table: 'flow_assignments', insert: { ...target, flow_id: body.flow_id, enabled } },
    ]);
    if (judged.refusal) return c.json(changeWouldStopSignInBody(judged.refusal), 400);
    if (judged.conflict) return changed();

    // Replacing an override is one atomic write: a failed insert must retain the old assignment.
    const { applied } = await runAuditedCoreBatch(asBaseContext(c), {
      fence: judged.fence,
      action: 'flow_assignment_upsert',
      resourceId: body.flow_id,
      core: db,
      statements: [
        {
          sql:
            body.target_type === 'tenant'
              ? `DELETE FROM flow_assignments
             WHERE tenant_id = ? AND target_type = ? AND target_id IS NULL AND flow_kind = ?`
              : `DELETE FROM flow_assignments
             WHERE tenant_id = ? AND target_type = ? AND target_id = ? AND flow_kind = ?`,
          params:
            body.target_type === 'tenant'
              ? [tenantId, body.target_type, body.flow_kind]
              : [tenantId, body.target_type, targetId, body.flow_kind],
        },
        {
          sql: `INSERT INTO flow_assignments (
          id, tenant_id, target_type, target_id, flow_kind, flow_id, enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            generateId(),
            tenantId,
            body.target_type,
            targetId,
            body.flow_kind,
            body.flow_id,
            enabled,
            now,
            now,
          ],
        },
      ],
      metadata: {
        target_type: body.target_type,
        target_id: targetId,
        flow_kind: body.flow_kind,
        enabled: enabled === 1,
      },
    });
    if (!applied) return changed();

    return c.json({ success: true });
  } catch (error) {
    getLogger(asBaseContext(c))
      .module('ADMIN-FLOWS')
      .error('Failed to upsert flow assignment', {}, error as Error);
    return c.json(
      { error: 'server_error', error_description: 'Failed to upsert flow assignment' },
      500
    );
  }
}

export async function adminFlowAssignmentDeleteHandler(c: AdminContext) {
  try {
    const tenantId = getTenantIdFromContext(asBaseContext(c));
    const db = getCoreAdapter(asBaseContext(c), tenantId);
    const body = await c.req.json<{
      target_type: FlowAssignmentTargetType;
      target_id?: string | null;
      flow_kind: FlowKind;
    }>();

    if (!body.target_type || !body.flow_kind) {
      return invalidRequest(c, 'target_type and flow_kind are required');
    }
    if (!isAllowedAssignmentTargetType(body.target_type)) {
      return invalidRequest(c, 'target_type is invalid');
    }
    if (!isAllowedFlowKind(body.flow_kind)) {
      return invalidRequest(c, 'flow_kind is invalid');
    }

    const rawTargetId =
      typeof body.target_id === 'string' ? body.target_id.trim() : (body.target_id ?? null);
    const targetId = body.target_type === 'tenant' ? null : rawTargetId;
    if (body.target_type !== 'tenant' && (typeof targetId !== 'string' || targetId.length === 0)) {
      return invalidRequest(c, 'target_id is required for Client/SP Flow assignments');
    }

    await runAuditedCoreBatch(asBaseContext(c), {
      action: 'flow_assignment_delete',
      resourceId: `${body.target_type}:${targetId ?? 'tenant'}:${body.flow_kind}`,
      core: db,
      statements: [
        {
          sql:
            body.target_type === 'tenant'
              ? `DELETE FROM flow_assignments
           WHERE tenant_id = ? AND target_type = ? AND target_id IS NULL AND flow_kind = ?`
              : `DELETE FROM flow_assignments
           WHERE tenant_id = ? AND target_type = ? AND target_id = ? AND flow_kind = ?`,
          params:
            body.target_type === 'tenant'
              ? [tenantId, body.target_type, body.flow_kind]
              : [tenantId, body.target_type, targetId, body.flow_kind],
        },
      ],
      metadata: {
        target_type: body.target_type,
        target_id: targetId,
        flow_kind: body.flow_kind,
      },
    });

    return c.json({ success: true });
  } catch (error) {
    getLogger(asBaseContext(c))
      .module('ADMIN-FLOWS')
      .error('Failed to delete flow assignment', {}, error as Error);
    return c.json(
      { error: 'server_error', error_description: 'Failed to delete flow assignment' },
      500
    );
  }
}

export async function adminFlowNodeTypesHandler(c: BaseContext) {
  return c.json({
    node_types: FLOW_NODE_DEFINITIONS,
  });
}

export async function adminFlowCopyHandler(c: AdminContext) {
  try {
    const tenantId = getTenantIdFromContext(asBaseContext(c));
    const db = getCoreAdapter(asBaseContext(c), tenantId);
    const flowId = getPathId(c);
    if (!flowId) {
      return invalidRequest(c, 'id is required');
    }
    const row = await getFlowRow(db, tenantId, flowId);
    if (!row) {
      return c.json({ error: 'not_found', error_description: 'Flow not found' }, 404);
    }
    const body = await c.req
      .json<{ display_name?: string; slug?: string }>()
      .catch((): { display_name?: string; slug?: string } => ({}));
    const source = rowToFlow(row);
    const kind = source.kind;
    const displayName = normalizeDisplayName(body.display_name) ?? `${source.display_name} Copy`;
    const explicitSlug = typeof body.slug === 'string' && body.slug.trim().length > 0;
    const slug =
      explicitSlug && typeof body.slug === 'string'
        ? normalizeSlug(body.slug)
        : await makeUniqueSlug(db, tenantId, `${source.slug}-copy`);
    if (!slug) {
      return invalidRequest(c, 'slug is invalid');
    }
    if (explicitSlug && (await slugExists(db, tenantId, slug))) {
      return c.json(
        { error: 'conflict', error_description: 'A Flow with this slug already exists' },
        409
      );
    }

    const newFlowId = generateId();
    const now = nowSeconds();
    const adminUserId = getAdminUserId(c);
    const editor = source.editor ?? defaultEditorState(kind);
    const runtime = normalizeRuntime(newFlowId, kind, editor, source.runtime);
    const validation = splitIssues(validateDraft(editor, false));

    await runAuditedCoreBatch(asBaseContext(c), {
      action: 'flow_copy',
      resourceId: newFlowId,
      core: db,
      statements: [
        {
          sql: `INSERT INTO flows (
        id, tenant_id, client_id, profile_id, name, description, graph_definition,
        compiled_plan, version, is_active, is_builtin, created_by, created_at, updated_by,
        updated_at, slug, display_name, kind, status, draft_editor_json, draft_runtime_base_json,
        template_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            newFlowId,
            tenantId,
            null,
            'human-basic',
            displayName,
            source.description,
            JSON.stringify(editor),
            JSON.stringify(runtime),
            '1.0.0',
            1,
            0,
            adminUserId,
            now,
            adminUserId,
            now,
            slug,
            displayName,
            kind,
            'draft',
            JSON.stringify(editor),
            JSON.stringify(runtime),
            source.template_id,
          ],
        },
      ],
      metadata: {
        source_flow_id: flowId,
        slug,
        kind,
      },
    });

    const copied = await getFlowRow(db, tenantId, newFlowId);
    return c.json({ flow: copied ? rowToFlow(copied) : null, validation }, 201);
  } catch (error) {
    getLogger(asBaseContext(c))
      .module('ADMIN-FLOWS')
      .error('Failed to copy flow', {}, error as Error);
    return c.json({ error: 'server_error', error_description: 'Failed to copy flow' }, 500);
  }
}

export async function adminFlowCompileHandler(c: AdminContext) {
  return adminFlowPublishHandler(c);
}

/**
 * Publishing a sign-in or sign-up Flow of a tenant in lite mode: refused when the new version has
 * a component the lite Login UI cannot drive (lite-mode-guard.ts).
 */
export async function adminFlowPublishHandler(c: AdminContext) {
  const tenantId = getTenantIdFromContext(asBaseContext(c));
  return runLiteGuardedWrite(asBaseContext(c), tenantId, {
    check: async () => {
      const flowId = getPathId(c);
      if (!flowId) return [];
      const db = getCoreAdapter(asBaseContext(c), tenantId);
      const existing = await getFlowRow(db, tenantId, flowId);
      const kind = (existing?.kind || 'login') as FlowKind;
      const editor = parseJson<FlowEditorState | null>(existing?.draft_editor_json, null);
      if (!existing || !editor || !(LITE_FLOW_KINDS as readonly string[]).includes(kind)) return [];
      const runtime = normalizeRuntime(
        flowId,
        kind,
        editor,
        parseJson<FlowRuntimeContract | null>(existing.draft_runtime_base_json, null)
      );
      return liteIssuesOfFlowSteps(db, tenantId, flowId, runtime.ui.steps);
    },
    write: () => adminFlowPublishUnguarded(c),
  });
}

/**
 * Assigning a Flow for sign-in or sign-up in a tenant in lite mode: refused when its published
 * version has a component the lite Login UI cannot drive.
 */
export async function adminFlowAssignmentUpsertHandler(c: AdminContext) {
  const tenantId = getTenantIdFromContext(asBaseContext(c));
  return runLiteGuardedWrite(asBaseContext(c), tenantId, {
    check: async () => {
      const body = await c.req
        .json<{ flow_kind?: unknown; flow_id?: unknown; enabled?: unknown }>()
        .catch(() => null);
      if (
        !body ||
        body.enabled === false ||
        typeof body.flow_id !== 'string' ||
        !(LITE_FLOW_KINDS as readonly string[]).includes(String(body.flow_kind))
      ) {
        return [];
      }
      const db = getCoreAdapter(asBaseContext(c), tenantId);
      const flow = await getFlowRow(db, tenantId, body.flow_id);
      if (!flow?.published_version_id) return [];
      const version = await db.queryOne<{ runtime_snapshot_json: string | null }>(
        'SELECT runtime_snapshot_json FROM flow_versions WHERE tenant_id = ? AND flow_id = ? AND id = ?',
        [tenantId, flow.id, flow.published_version_id]
      );
      return liteIssuesOfFlowRuntime(db, tenantId, flow.id, version?.runtime_snapshot_json ?? null);
    },
    write: () => adminFlowAssignmentUpsertUnguarded(c),
  });
}

/**
 * A new tenant's sign-up: the default registration Flow (`defaultRegistrationFlowSpec`, its
 * built-in screen, its own methods, the safer policy), published and assigned to the tenant, so
 * people can sign up as soon as it exists. Nothing is done when the tenant already has a
 * registration Flow assigned.
 */
export function seedDefaultRegistrationFlow(
  db: DatabaseAdapter,
  tenantId: string,
  now: number = nowSeconds()
): Promise<{ flowId: string } | null> {
  return seedDefaultTenantFlow(db, tenantId, now, {
    kind: 'registration',
    name: 'Standard sign-up',
    slug: 'standard-sign-up',
    editor: buildRegistrationFlowEditor(defaultRegistrationFlowSpec()),
  });
}

async function seedDefaultTenantFlow(
  db: DatabaseAdapter,
  tenantId: string,
  now: number,
  seed: { kind: 'registration' | 'login'; name: string; slug: string; editor: FlowEditorState }
): Promise<{ flowId: string } | null> {
  const { kind, name, slug, editor } = seed;
  const assigned = await db.queryOne<{ flow_id: string }>(
    `SELECT flow_id FROM flow_assignments
      WHERE tenant_id = ? AND target_type = ? AND target_id IS NULL AND flow_kind = ?`,
    [tenantId, 'tenant', kind]
  );
  if (assigned) return null;
  const flowId = generateId();
  const versionId = generateId();
  const runtime = buildRuntimeFromEditor(flowId, kind, editor);
  const issues = validateDraft(editor, true);
  const validation = splitIssues([...issues, ...validateRuntimePackage(runtime, editor)]);
  if (!validation.valid) throw new Error(`default_${kind}_flow_invalid`);
  // The same statements as a draft made and published through the API.
  // One batch: D1 applies it all or nothing, so a retry never finds half a Flow.
  await db.batch([
    {
      sql: `INSERT INTO flows (
        id, tenant_id, client_id, profile_id, name, description, graph_definition,
        compiled_plan, version, is_active, is_builtin, created_by, created_at, updated_by,
        updated_at, slug, display_name, kind, status, draft_editor_json, draft_runtime_base_json,
        template_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        flowId,
        tenantId,
        null,
        'human-basic',
        name,
        null,
        JSON.stringify(editor),
        JSON.stringify(runtime),
        '1.0.0',
        1,
        0,
        'system',
        now,
        'system',
        now,
        slug,
        name,
        kind,
        'draft',
        JSON.stringify(editor),
        JSON.stringify(runtime),
        null,
      ],
    },
    {
      sql: `INSERT INTO flow_versions (
        id, tenant_id, flow_id, version_number, schema_version, runtime_snapshot_json,
        editor_snapshot_json, validation_result_json, published_by, published_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        versionId,
        tenantId,
        flowId,
        1,
        FLOW_RUNTIME_CONTRACT_SCHEMA_VERSION,
        JSON.stringify(runtime),
        JSON.stringify(editor),
        JSON.stringify(validation),
        'system',
        now,
        now,
      ],
    },
    {
      sql: `UPDATE flows
       SET status = ?, is_active = 1, published_version_id = ?, updated_by = ?, updated_at = ?
       WHERE tenant_id = ? AND id = ?`,
      params: ['published', versionId, 'system', now, tenantId, flowId],
    },
    {
      sql: `INSERT INTO flow_assignments (
        id, tenant_id, target_type, target_id, flow_kind, flow_id, enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [generateId(), tenantId, 'tenant', null, kind, flowId, 1, now, now],
    },
  ]);
  return { flowId };
}

/** The existing built-in protection flag also protects platform-managed service-flow copies.
 * Only platform administrators may lock/unlock; normal mutations never bypass this flag. */
export async function adminFlowProtectionHandler(c: AdminContext) {
  const forbidden = await requirePlatformTenantManagementAuthority(
    asBaseContext(c),
    ADMIN_PERMISSIONS.SETTINGS_WRITE
  );
  if (forbidden) return forbidden;
  const body = await c.req.json<{ read_only?: unknown }>().catch(() => null);
  if (!body || typeof body.read_only !== 'boolean' || Object.keys(body).length !== 1)
    return invalidRequest(c, 'read_only must be a boolean');
  const tenantId = getTenantIdFromContext(asBaseContext(c));
  const db = getCoreAdapter(asBaseContext(c), tenantId);
  const id = getPathId(c);
  if (!id || !(await getFlowRow(db, tenantId, id))) return c.json({ error: 'not_found' }, 404);
  const { applied } = await runAuditedCoreBatch(asBaseContext(c), {
    action: 'flow_protection_change',
    resourceId: id,
    core: db,
    statements: [
      {
        sql: 'UPDATE flows SET is_builtin = ?, updated_by = ?, updated_at = ? WHERE tenant_id = ? AND id = ? AND deleted_at IS NULL',
        params: [body.read_only ? 1 : 0, getAdminUserId(c), nowSeconds(), tenantId, id],
        expectedRowsAffected: 1,
      },
    ],
    metadata: { read_only: body.read_only },
  });
  if (!applied)
    return c.json(
      {
        error: 'conflict',
        error_description: 'Service flow changed; reload before setting protection',
      },
      409
    );
  return c.json({ read_only: body.read_only });
}
