/**
 * What a published sign-in Flow must look like for the page that runs it. The SAML page offers a
 * passkey and nothing else. The OpenID Connect sign-in is drawn by the login UI, which also offers
 * an emailed code and the tenant's external providers: its Flow needs a passkey, not only one (the
 * exported names and the error codes date from when it did).
 */
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { resolveRuntimeScreenRow } from '@authrim/ar-lib-core/services/runtime-screen-resolution';

type RecordValue = Record<string, unknown>;

interface AssignedFlow {
  flow_id: string;
  published_version_id: string | null;
}

interface FlowVersion {
  runtime_snapshot_json: string;
  editor_snapshot_json: string | null;
}

interface LoginClient {
  client_id: string;
  application_type: string | null;
  allowed_channels: string | null;
  client_secret_hash: string | null;
  enabled: number;
}

function record(value: unknown): RecordValue | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as RecordValue)
    : null;
}

/** The screen an OpenID Connect login Flow's sign-in step names: the built-in sign-in screen. */
export const LOGIN_SCREEN_REF = 'login';
/** The step component that screen is resolved for (runtime-screen-resolution.ts). */
const LOGIN_SCREEN_COMPONENT = 'authentication_method_selector';

function unsupported(): never {
  throw new Error('aws_login_flow_profile_unsupported');
}

function empty(value: unknown): boolean {
  const item = record(value);
  return value === undefined || (item !== null && Object.keys(item).length === 0);
}

/** Methods the login UI has a form for that no runtime this check guards serves. */
const UNSERVED_METHODS: ReadonlySet<string> = new Set(['totp', 'directory_password', 'guest']);
/** A handle as the runtime names one (a method, or a provider's slug or id). */
const METHOD_HANDLE = /^[a-z0-9_-]{1,200}$/u;

/** The methods a sign-in step names as its branches. */
function namesUsableMethods(handles: unknown, completion: LoginFlowCompletion): boolean {
  // None named: the step goes on to the one after it with whichever method the tenant offers.
  if (handles === undefined) return completion === 'oidc';
  return (
    Array.isArray(handles) &&
    handles.includes('passkey') &&
    new Set(handles).size === handles.length &&
    handles.every(
      (handle) =>
        typeof handle === 'string' &&
        (completion === 'oidc'
          ? METHOD_HANDLE.test(handle) && !UNSERVED_METHODS.has(handle)
          : handle === 'passkey')
    )
  );
}

/** The protocol a login Flow's completion step may name: the one the caller serves. */
export type LoginFlowCompletion = 'saml' | 'oidc';

/**
 * The SAML login page executes the published Flow, but renders only a passkey selector; the login
 * UI renders the sign-in step's screen with the methods the tenant offers.
 * Reject anything whose policy or user-visible input it cannot represent. The completion step may
 * carry a completion block only for `options.completion`'s protocol (or none at all).
 */
export function assertPasskeyOnlyLoginRuntimeProfile(
  value: unknown,
  options: { completion: LoginFlowCompletion }
): void {
  const runtime = record(value);
  const ui = record(runtime?.ui);
  const steps = ui?.steps;
  if (
    runtime?.flow_kind !== 'login' ||
    !Array.isArray(steps) ||
    ![2, 3].includes(steps.length) ||
    (!empty(runtime.capabilities) &&
      !(Array.isArray(runtime.capabilities) && runtime.capabilities.length === 0)) ||
    !empty(runtime.runtime_bindings)
  ) {
    unsupported();
  }

  const parsed = steps.map(record);
  if (
    parsed.some(
      (step) =>
        !step ||
        (step.capability_ids !== undefined &&
          (!Array.isArray(step.capability_ids) || step.capability_ids.length > 0))
    )
  )
    unsupported();
  const [entry, auth, completion] = parsed.length === 3 ? parsed : [null, parsed[0], parsed[1]];
  if (
    (entry &&
      (entry.component !== 'interaction_context' ||
        entry.render !== false ||
        !empty(entry.content) ||
        !empty(entry.config) ||
        !empty(entry.bindings))) ||
    !auth ||
    auth.component !== 'authentication_method_selector' ||
    auth.render !== true ||
    !empty(auth.content) ||
    !empty(auth.bindings) ||
    !completion ||
    completion.component !== 'completion' ||
    !empty(completion.content) ||
    !empty(completion.bindings)
  ) {
    unsupported();
  }

  const authConfig = record(auth.config);
  const handles = authConfig?.output_handles;
  // The OpenID Connect completion is served by the login UI, which also reads the selector's method
  // profile; only the tenant's own (`default`: its methods as they are) is accepted. The SAML page
  // reads none.
  // It also draws the step from a screen and shows nothing to sign in with when the step names
  // none, so the step must name the built-in sign-in screen (`login`); the SAML page has its own
  // form and takes no screen.
  const configKeys =
    options.completion === 'oidc'
      ? ['output_handles', 'on_cancel', 'authentication_profile_ref', 'screen_ref']
      : ['output_handles', 'on_cancel'];
  if (
    !authConfig ||
    Object.keys(authConfig).some((key) => !configKeys.includes(key)) ||
    (authConfig.authentication_profile_ref !== undefined &&
      authConfig.authentication_profile_ref !== 'default') ||
    (options.completion === 'oidc' && authConfig.screen_ref !== LOGIN_SCREEN_REF) ||
    // "Back to the app" (the embedded page offers it when the interaction says it is available).
    (authConfig.on_cancel !== undefined &&
      authConfig.on_cancel !== 'stay' &&
      authConfig.on_cancel !== 'error') ||
    !namesUsableMethods(handles, options.completion)
  ) {
    unsupported();
  }

  const completionConfig = record(completion.config);
  if (completionConfig && Object.keys(completionConfig).some((key) => key !== 'completion_block')) {
    unsupported();
  }
  if (completionConfig?.completion_block !== undefined) {
    const block = record(completionConfig.completion_block);
    if (!block || block.protocol !== options.completion) unsupported();
  }

  const ids = parsed.map((step) => step?.id);
  const nodes = parsed.map((step) => step?.source_node_id);
  if (
    ids.some((id) => typeof id !== 'string' || id.length === 0) ||
    nodes.some((id) => typeof id !== 'string' || id.length === 0) ||
    new Set(ids).size !== ids.length ||
    new Set(nodes).size !== nodes.length
  ) {
    unsupported();
  }
}

/** The SAML login page's profile: assertPasskeyOnlyLoginRuntimeProfile for SAML completion. */
export function assertPasskeyOnlySamlRuntimeProfile(value: unknown): void {
  assertPasskeyOnlyLoginRuntimeProfile(value, { completion: 'saml' });
}

function assertEditorMatchesProfile(runtime: RecordValue, value: unknown): void {
  if (value === null) return;
  const editor = record(value);
  const ui = record(runtime.ui);
  const steps = ui?.steps;
  if (
    !editor ||
    !Array.isArray(editor.nodes) ||
    !Array.isArray(editor.edges) ||
    !Array.isArray(steps)
  ) {
    unsupported();
  }
  const nodes = steps.map((step) => record(step)?.source_node_id);
  const editorNodes = editor.nodes.map((node) => record(node)?.id);
  if (editorNodes.length !== nodes.length || nodes.some((node) => !editorNodes.includes(node))) {
    unsupported();
  }
  const authStep = record(steps.length === 3 ? steps[1] : steps[0]);
  // A step that names no methods has no branch of its own either (any branch would refuse the
  // methods it does not name).
  const authHandles = record(authStep?.config)?.output_handles ?? [];
  if (!Array.isArray(authHandles)) unsupported();
  const expectedAuthEdges = nodes.length === 3 ? 1 + authHandles.length : authHandles.length;
  if (editor.edges.length !== expectedAuthEdges) unsupported();
  let seenEntryEdge = false;
  const seenAuthHandles = new Set<string>();
  for (let index = 0; index < editor.edges.length; index += 1) {
    const edge = record(editor.edges[index]);
    if (!edge) unsupported();
    if (nodes.length === 3 && edge.source === nodes[0] && edge.target === nodes[1]) {
      if (seenEntryEdge || (edge.source_handle !== 'next' && edge.source_handle !== undefined)) {
        unsupported();
      }
      seenEntryEdge = true;
      continue;
    }
    const authNode = nodes.length === 3 ? nodes[1] : nodes[0];
    const completionNode = nodes.length === 3 ? nodes[2] : nodes[1];
    if (
      edge.source !== authNode ||
      edge.target !== completionNode ||
      typeof edge.source_handle !== 'string' ||
      !authHandles.includes(edge.source_handle) ||
      seenAuthHandles.has(edge.source_handle)
    ) {
      unsupported();
    }
    seenAuthHandles.add(edge.source_handle);
  }
  if ((nodes.length === 3 && !seenEntryEdge) || seenAuthHandles.size !== authHandles.length) {
    unsupported();
  }
}

type QueryOne = Pick<DatabaseAdapter, 'queryOne'>;

/** The login origin and client id a check names, before anything is read. */
function validLoginTarget(origin: string, clientId: string): boolean {
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    throw new Error('aws_login_origin_invalid');
  }
  return (
    parsedOrigin.protocol === 'https:' &&
    parsedOrigin.origin === origin &&
    /^[A-Za-z0-9_.:-]{1,128}$/u.test(clientId)
  );
}

/** The tenant's own login Flow assignment (no SP or client target), when published. */
function tenantDefaultAssignment(db: QueryOne, tenantId: string): Promise<AssignedFlow | null> {
  return db.queryOne<AssignedFlow>(
    `SELECT a.flow_id, f.published_version_id FROM flow_assignments a
       JOIN flows f ON f.id = a.flow_id AND f.tenant_id = a.tenant_id
       WHERE a.tenant_id = ? AND a.target_type = 'tenant' AND a.target_id IS NULL
         AND a.flow_kind = 'login' AND a.enabled = 1
         AND f.status = 'published' AND f.deleted_at IS NULL`,
    [tenantId]
  );
}

/** The assigned Flow's published version: the profile, and its editor graph matching it. */
async function assertPublishedProfile(
  db: QueryOne,
  tenantId: string,
  assignment: AssignedFlow | null,
  completion: LoginFlowCompletion
): Promise<void> {
  if (!assignment?.published_version_id) throw new Error('aws_login_flow_assignment_missing');
  const version = await db.queryOne<FlowVersion>(
    `SELECT runtime_snapshot_json, editor_snapshot_json FROM flow_versions
       WHERE tenant_id = ? AND flow_id = ? AND id = ?`,
    [tenantId, assignment.flow_id, assignment.published_version_id]
  );
  if (!version) throw new Error('aws_login_flow_version_missing');
  let runtime: unknown;
  let editor: unknown = null;
  try {
    runtime = JSON.parse(version.runtime_snapshot_json);
    if (version.editor_snapshot_json) editor = JSON.parse(version.editor_snapshot_json);
  } catch {
    unsupported();
  }
  assertPasskeyOnlyLoginRuntimeProfile(runtime, { completion });
  assertEditorMatchesProfile(runtime as RecordValue, editor);
}

/**
 * The login client (`clientId`: a web client, enabled, with no secret, allowed on the browser
 * channel) and its approved origin (`origin`, handoff allowed and active), in the tenant's Core
 * database. Throws `aws_login_client_unavailable`, `aws_login_client_channel_unavailable`,
 * `aws_login_client_channels_invalid` or `aws_login_origin_unavailable`.
 */
export async function assertLoginClientAndOrigin(
  db: QueryOne,
  tenantId: string,
  origin: string,
  clientId: string
): Promise<void> {
  const client = await db.queryOne<LoginClient>(
    `SELECT client_id, application_type, allowed_channels, client_secret_hash, enabled FROM oauth_clients
     WHERE tenant_id = ? AND client_id = ?`,
    [tenantId, clientId]
  );
  if (
    !client ||
    client.enabled === 0 ||
    client.client_id !== clientId ||
    client.application_type !== 'web' ||
    client.client_secret_hash !== null
  ) {
    throw new Error('aws_login_client_unavailable');
  }
  if (!client.allowed_channels) throw new Error('aws_login_client_channel_unavailable');
  {
    let channels: unknown;
    try {
      channels = JSON.parse(client.allowed_channels);
    } catch {
      throw new Error('aws_login_client_channels_invalid');
    }
    if (!Array.isArray(channels) || !channels.includes('browser')) {
      throw new Error('aws_login_client_channel_unavailable');
    }
  }
  const approvedOrigin = await db.queryOne<{ origin: string }>(
    `SELECT origin FROM web_origin_registry
     WHERE tenant_id = ? AND client_id = ? AND origin = ?
       AND handoff_allowed = 1 AND is_active = 1`,
    [tenantId, clientId, origin]
  );
  if (approvedOrigin?.origin !== origin) {
    throw new Error('aws_login_origin_unavailable');
  }
}

/** Assert every imported SAML SP resolves to a published Flow the DR UI can execute. */
export async function assertPasskeyOnlySamlFlowReady(
  db: QueryOne,
  tenantId: string,
  spEntityIds: readonly string[],
  origin: string,
  clientId = 'login-ui'
): Promise<void> {
  if (
    !validLoginTarget(origin, clientId) ||
    !tenantId ||
    spEntityIds.length === 0 ||
    new Set(spEntityIds).size !== spEntityIds.length
  ) {
    throw new Error('aws_login_flow_inventory_invalid');
  }
  for (const spEntityId of spEntityIds) {
    if (!spEntityId || spEntityId.length > 512) throw new Error('aws_login_flow_inventory_invalid');
    const specific = await db.queryOne<AssignedFlow>(
      `SELECT a.flow_id, f.published_version_id FROM flow_assignments a
       JOIN flows f ON f.id = a.flow_id AND f.tenant_id = a.tenant_id
       WHERE a.tenant_id = ? AND a.target_type = 'saml_sp' AND a.target_id = ?
         AND a.flow_kind = 'login' AND a.enabled = 1
         AND f.status = 'published' AND f.deleted_at IS NULL`,
      [tenantId, spEntityId]
    );
    const assignment = specific ?? (await tenantDefaultAssignment(db, tenantId));
    await assertPublishedProfile(db, tenantId, assignment, 'saml');
  }
  await assertLoginClientAndOrigin(db, tenantId, origin, clientId);
}

/**
 * Assert the tenant's default login Flow (the tenant-wide assignment) is published and one the
 * login UI can run with a passkey (and the other methods the tenant offers), with no completion block or an OpenID Connect one, and that the login client and its
 * approved origin are usable (assertLoginClientAndOrigin), and that the sign-in screen the Flow
 * names resolves. Reads `flow_assignments`, `flows`, `flow_versions`, `screens`, `oauth_clients`
 * and `web_origin_registry` only, so a SELECT-only connection on the Core database is enough.
 */
export async function assertPasskeyOnlyOidcFlowReady(
  db: QueryOne,
  tenantId: string,
  origin: string,
  clientId = 'login-ui'
): Promise<void> {
  if (!validLoginTarget(origin, clientId) || !tenantId) {
    throw new Error('aws_login_flow_inventory_invalid');
  }
  await assertPublishedProfile(db, tenantId, await tenantDefaultAssignment(db, tenantId), 'oidc');
  // The profile makes the sign-in step name the built-in screen; without an active row behind it
  // the login UI has nothing to draw.
  if (!(await resolveRuntimeScreenRow(db, tenantId, LOGIN_SCREEN_REF, LOGIN_SCREEN_COMPONENT))) {
    throw new Error('aws_login_screen_missing');
  }
  await assertLoginClientAndOrigin(db, tenantId, origin, clientId);
}
