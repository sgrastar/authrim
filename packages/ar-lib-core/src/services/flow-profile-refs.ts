/**
 * The profiles a Flow's sign-in or sign-up step names: its authentication method profile
 * (`authentication_profile_ref`) and its session profile (`session_profile_ref`), `default`
 * where it names none. Read from the version an interaction runs, or from the sign-in Flow
 * assigned to an app (or the tenant) for what is decided before any interaction exists.
 */
import type { DatabaseAdapter } from '../db/adapter';
import { readPublishedRuntime } from './registration/interaction-policy';
import { readFlowCompletion, type RegistrationCompletion } from '../types/registration-policy';
import {
  readSignInOnCancel,
  readSignInUnregistered,
  type SignInOnCancel,
  type SignInUnregistered,
} from '../types/login-flow-graph';

/** The runtime components of the steps that hold the profiles. */
const PROFILE_STEP_COMPONENTS = new Set([
  'authentication_method_selector',
  'registration_method_selector',
]);

export interface FlowProfileRefs {
  methodProfileRef: string;
  sessionProfileRef: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function refOf(value: unknown): string {
  return typeof value === 'string' && value.trim() && value.length <= 200
    ? value.trim()
    : 'default';
}

function profileStepConfig(runtime: unknown): Record<string, unknown> {
  const steps = isRecord(runtime) && isRecord(runtime.ui) ? runtime.ui.steps : undefined;
  if (!Array.isArray(steps)) return {};
  const step = steps.find(
    (candidate) =>
      isRecord(candidate) &&
      typeof candidate.component === 'string' &&
      (PROFILE_STEP_COMPONENTS.has(candidate.component) ||
        (candidate.component === 'screen' &&
          isRecord(candidate.config) &&
          (typeof candidate.config.authentication_profile_ref === 'string' ||
            typeof candidate.config.session_profile_ref === 'string')))
  ) as Record<string, unknown> | undefined;
  return step && isRecord(step.config) ? step.config : {};
}

/** The profiles of a runtime contract: the first sign-in or sign-up step's. */
export function flowProfileRefsOfRuntime(runtime: unknown): FlowProfileRefs {
  const config = profileStepConfig(runtime);
  return {
    methodProfileRef: refOf(config.authentication_profile_ref),
    sessionProfileRef: refOf(config.session_profile_ref),
  };
}

/**
 * Where a sign-in Flow sends the person once signed in (its sign-in step's `completion`), or
 * null for the tenant's destination. One that does not read as a completion is null too: it was
 * checked when published, and the tenant's own destination is the safe one.
 */
export function loginCompletionOfRuntime(runtime: unknown): RegistrationCompletion | null {
  const steps = isRecord(runtime) && isRecord(runtime.ui) ? runtime.ui.steps : undefined;
  if (!Array.isArray(steps)) return null;
  const step = steps.find(
    (candidate) => isRecord(candidate) && candidate.component === 'authentication_method_selector'
  ) as Record<string, unknown> | undefined;
  const config = step && isRecord(step.config) ? step.config : {};
  const read = readFlowCompletion(config.completion);
  return read.ok ? read.completion : null;
}

/** What a sign-in Flow does for an address without an account, and when it is stopped. */
export interface SignInOptions {
  unregistered: SignInUnregistered;
  onCancel: SignInOnCancel;
}

/** A runtime contract's sign-in options (its sign-in step's); the safe defaults otherwise. */
export function signInOptionsOfRuntime(runtime: unknown): SignInOptions {
  const steps = isRecord(runtime) && isRecord(runtime.ui) ? runtime.ui.steps : undefined;
  const step = Array.isArray(steps)
    ? (steps.find(
        (candidate) =>
          isRecord(candidate) && candidate.component === 'authentication_method_selector'
      ) as Record<string, unknown> | undefined)
    : undefined;
  const config = step && isRecord(step.config) ? step.config : {};
  return {
    unregistered: readSignInUnregistered(config.unregistered_signin),
    onCancel: readSignInOnCancel(config.on_cancel),
  };
}

/**
 * The profiles of the Flow version an interaction runs. Null when there is no such interaction or
 * its version has no runtime; an unreadable runtime is thrown (a broken Flow sets nothing up).
 */
export async function loadInteractionFlowProfileRefs(
  db: DatabaseAdapter,
  tenantId: string,
  interactionId: string,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): Promise<
  | (FlowProfileRefs & {
      flowKind: string;
      /** A sign-in Flow's destination once signed in (null: the tenant's). */
      completion: RegistrationCompletion | null;
      /** A sign-in Flow's options (the defaults for any other kind). */
      signIn: SignInOptions;
      /** The interaction is live (created or active, not expired). */
      live: boolean;
      /** Finished and still within the interaction's validity period. */
      completed: boolean;
      userId: string | null;
      completedSessionHash: string | null;
      /** The authorization request (challenge) the interaction was started for, if any. */
      authorizationChallengeId: string | null;
      /** The SAML request (stored AuthnRequest id) the interaction was started for, if any. */
      samlRequestId: string | null;
      /** The app the interaction was started for: an OIDC client, or a SAML SP (entity id). */
      clientId: string | null;
      samlSpId: string | null;
      /** The explicitly selected Flow owner, separate from the RP being authorized. */
      targetType: 'tenant' | 'oidc_client' | 'saml_sp';
    })
  | null
> {
  const row = await db.queryOne<{
    runtime_snapshot_json: string | null;
    kind: string | null;
    user_id: string | null;
    state: string | null;
    expires_at: number | null;
    context_json: string | null;
    client_id: string | null;
    saml_sp_id: string | null;
  }>(
    `SELECT v.runtime_snapshot_json AS runtime_snapshot_json, f.kind AS kind,
            i.state AS state, i.user_id AS user_id, i.expires_at AS expires_at, i.context_json AS context_json,
            i.client_id AS client_id, i.saml_sp_id AS saml_sp_id
       FROM flow_interactions i
       JOIN flow_versions v ON v.id = i.flow_version_id AND v.tenant_id = i.tenant_id
       JOIN flows f ON f.id = v.flow_id AND f.tenant_id = v.tenant_id
      WHERE i.tenant_id = ? AND i.id = ?`,
    [tenantId, interactionId]
  );
  if (!row) return null;
  const runtime = readPublishedRuntime(row.runtime_snapshot_json);
  if (!runtime) return null;
  return {
    ...flowProfileRefsOfRuntime(runtime),
    flowKind: row.kind ?? '',
    completion: row.kind === 'login' ? loginCompletionOfRuntime(runtime) : null,
    signIn:
      row.kind === 'login'
        ? signInOptionsOfRuntime(runtime)
        : { unregistered: 'generic', onCancel: 'stay' },
    live:
      (row.state === 'created' || row.state === 'active') && Number(row.expires_at) > nowSeconds,
    completed: row.state === 'completed' && Number(row.expires_at) > nowSeconds,
    userId: row.user_id ?? null,
    completedSessionHash: completedSessionHash(row.context_json),
    authorizationChallengeId: interactionContextString(
      row.context_json,
      'authorization_challenge_id'
    ),
    samlRequestId: interactionContextString(row.context_json, 'saml_request_id'),
    clientId: row.client_id ?? null,
    samlSpId: row.saml_sp_id ?? null,
    targetType: interactionTargetType(row.context_json, row.client_id, row.saml_sp_id),
  };
}

function interactionTargetType(
  contextJson: string | null,
  clientId: string | null,
  samlSpId: string | null
): 'tenant' | 'oidc_client' | 'saml_sp' {
  const context: unknown = JSON.parse(contextJson ?? '{}');
  const type = isRecord(context) ? context.target_type : undefined;
  if (type === 'tenant' || type === 'oidc_client' || type === 'saml_sp') return type;
  // Older interactions recorded only their app. This recovers that recorded owner; it never
  // selects an alternative Flow or creates an assignment.
  return samlSpId ? 'saml_sp' : clientId ? 'oidc_client' : 'tenant';
}

function completedSessionHash(contextJson: string | null): string | null {
  try {
    const parsed: unknown = JSON.parse(contextJson ?? '{}');
    const result = isRecord(parsed) ? parsed.completed_result : null;
    return isRecord(result) && typeof result.session_hash === 'string' ? result.session_hash : null;
  } catch {
    return null;
  }
}

/** A request an interaction's stored request context names (`key`), else null. */
function interactionContextString(
  contextJson: string | null | undefined,
  key: 'authorization_challenge_id' | 'saml_request_id'
): string | null {
  if (!contextJson) return null;
  try {
    const context: unknown = JSON.parse(contextJson);
    const id = isRecord(context) ? context[key] : undefined;
    return typeof id === 'string' && id ? id : null;
  } catch {
    return null;
  }
}

/**
 * The profiles of the published definition assigned for the requested service-flow kind.
 * An OIDC RP without that assignment returns null; no other kind or tenant definition is used.
 * SAML and standalone tenant flows retain their existing tenant lookup.
 */
export async function loadAssignedServiceFlowProfileRefs(
  db: DatabaseAdapter,
  tenantId: string,
  target: { clientId?: string | null; samlSpId?: string | null },
  flowKind: 'login' | 'registration'
): Promise<FlowProfileRefs | null> {
  const specific = target.clientId
    ? { type: 'oidc_client', id: target.clientId }
    : target.samlSpId
      ? { type: 'saml_sp', id: target.samlSpId }
      : null;
  const select = `SELECT v.runtime_snapshot_json AS runtime_snapshot_json
       FROM flow_assignments a
       JOIN flows f ON f.id = a.flow_id AND f.tenant_id = a.tenant_id
       JOIN flow_versions v ON v.id = f.published_version_id AND v.tenant_id = f.tenant_id AND v.flow_id = f.id
      WHERE a.tenant_id = ? AND a.flow_kind = ${flowKind === 'registration' ? "'registration'" : "'login'"} AND a.enabled = TRUE
        AND f.kind = a.flow_kind AND f.status = 'published' AND f.is_active = TRUE AND f.deleted_at IS NULL`;
  let row: { runtime_snapshot_json: string | null } | null = null;
  if (specific) {
    row = await db.queryOne<{ runtime_snapshot_json: string | null }>(
      `${select} AND a.target_type = ? AND a.target_id = ?`,
      [tenantId, specific.type, specific.id]
    );
  }
  if (target.clientId && !row) return null;
  row ??= await db.queryOne<{ runtime_snapshot_json: string | null }>(
    `${select} AND a.target_type = 'tenant' AND a.target_id IS NULL`,
    [tenantId]
  );
  const runtime = row ? readPublishedRuntime(row.runtime_snapshot_json) : null;
  return runtime && runtime.flow_kind === flowKind ? flowProfileRefsOfRuntime(runtime) : null;
}

/** The existing sign-in callers select login explicitly. */
export async function loadAssignedLoginFlowProfileRefs(
  db: DatabaseAdapter,
  tenantId: string,
  target: { clientId?: string | null; samlSpId?: string | null }
): Promise<FlowProfileRefs | null> {
  return loadAssignedServiceFlowProfileRefs(db, tenantId, target, 'login');
}

/**
 * The destination the tenant's own sign-in Flow (the one assigned to the tenant, published) sets
 * once someone is signed in, or null when it sets none or there is no such Flow (then the
 * tenant's post-sign-in destination holds). For a person who is already signed in when they open
 * the sign-in page: there is no interaction to read it from.
 */
export async function loadTenantLoginFlowCompletion(
  db: DatabaseAdapter,
  tenantId: string
): Promise<RegistrationCompletion | null> {
  const row = await db.queryOne<{ runtime_snapshot_json: string | null }>(
    `SELECT v.runtime_snapshot_json AS runtime_snapshot_json
       FROM flow_assignments a
       JOIN flows f ON f.id = a.flow_id AND f.tenant_id = a.tenant_id
       JOIN flow_versions v ON v.id = f.published_version_id AND v.tenant_id = f.tenant_id AND v.flow_id = f.id
      WHERE a.tenant_id = ? AND a.flow_kind = 'login' AND a.enabled = TRUE
        AND f.status = 'published' AND f.deleted_at IS NULL
        AND a.target_type = 'tenant' AND a.target_id IS NULL`,
    [tenantId]
  );
  const runtime = row ? readPublishedRuntime(row.runtime_snapshot_json) : null;
  return runtime ? loginCompletionOfRuntime(runtime) : null;
}
