import { storedClientKeySettingsProblem } from './admin-client-advanced';
import {
  clientEnableBlockers,
  requiresClientConfigurationValidation,
} from './client-configuration';
import {
  classifyClientTrustTransition,
  clientTrustDigest,
  clientTrustPolicy,
  clientTrustSettings,
  materializeClientTrustPolicy,
  requireClientTrustStepUp,
  type MaterializedClientTrustPolicyRow,
} from './client-trust';
import { Context } from 'hono';
import type {
  ClientTrustPolicyTargetType,
  DatabaseAdapter,
  PreparedStatement,
  Env,
  SignInConfirmationMode,
} from '@authrim/ar-lib-core';
import {
  createAuthContextFromHono,
  getLogger,
  getTenantIdFromContext,
  invalidateClientCache,
  getWebOriginRegistry,
} from '@authrim/ar-lib-core';

type Row = Record<string, unknown>;

const TRUST_TARGET_TYPES = new Set<ClientTrustPolicyTargetType>(['oidc_client', 'saml_sp']);
const SIGN_IN_MODES = new Set<SignInConfirmationMode>(['disabled', 'first_time', 'every_time']);

function invalid(c: Context, error_description: string): Response {
  return c.json({ error: 'invalid_request', error_description }, 400);
}

function notFound(c: Context, error_description: string): Response {
  return c.json({ error: 'not_found', error_description }, 404);
}

function readTrimmed(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function readOptionalString(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function readBool(value: unknown, fallback = false): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  return fallback;
}

function readIntegerInRange(
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number
): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum) {
    return fallback;
  }
  return value;
}

function normalizeTargetId(_targetType: string, targetId: unknown): string {
  return readTrimmed(targetId) ?? '';
}

async function oidcClientExists(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  clientId: string
): Promise<boolean> {
  const authCtx = createAuthContextFromHono(c, tenantId);
  const rows = await authCtx.coreAdapter.query(
    'SELECT client_id FROM oauth_clients WHERE tenant_id = ? AND client_id = ?',
    [tenantId, clientId]
  );
  return rows.length > 0;
}

async function hasEnabledAppLogin(env: Env, tenantId: string, clientId: string): Promise<boolean> {
  if (!env.SETTINGS) return false;
  const raw = await env.SETTINGS.get(`settings:client:${tenantId}:${clientId}:client`);
  if (!raw) return false;
  const parsed = JSON.parse(raw) as unknown;
  return (
    parsed !== null &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    (parsed as Record<string, unknown>)['client.app_login_enabled'] === true
  );
}

async function listTenantClientTrustPolicies(
  adapter: DatabaseAdapter,
  tenantId: string
): Promise<MaterializedClientTrustPolicyRow[]> {
  const [clients, providers] = await Promise.all([
    adapter.query<{
      client_id: string;
      trust_policy_json?: string | null;
      created_at?: number | string | null;
      updated_at?: number | string | null;
    }>(
      `SELECT client_id, trust_policy_json, created_at, updated_at
         FROM oauth_clients
        WHERE tenant_id = ?`,
      [tenantId]
    ),
    adapter.query<{
      id: string;
      trust_policy_json?: string | null;
      created_at?: number | string | null;
      updated_at?: number | string | null;
    }>(
      `SELECT id, trust_policy_json, created_at, updated_at
         FROM external_identity_providers
        WHERE tenant_id = ? AND provider_type = 'saml_sp'`,
      [tenantId]
    ),
  ]);

  const policies: MaterializedClientTrustPolicyRow[] = [];
  for (const client of clients) {
    const materialized = materializeClientTrustPolicy({
      tenantId,
      targetType: 'oidc_client',
      targetId: client.client_id,
      trustPolicyJson: client.trust_policy_json,
      fallbackCreatedAt: client.created_at,
      fallbackUpdatedAt: client.updated_at,
    });
    if (materialized) policies.push(materialized);
  }
  for (const provider of providers) {
    const materialized = materializeClientTrustPolicy({
      tenantId,
      targetType: 'saml_sp',
      targetId: provider.id,
      trustPolicyJson: provider.trust_policy_json,
      fallbackCreatedAt: provider.created_at,
      fallbackUpdatedAt: provider.updated_at,
    });
    if (materialized) policies.push(materialized);
  }

  return policies.sort((left, right) => {
    const targetCmp = left.target_type.localeCompare(right.target_type);
    return targetCmp !== 0 ? targetCmp : right.updated_at - left.updated_at;
  });
}

export async function adminClientTrustPoliciesListHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('ADMIN_CONSENT_POLICIES');
  try {
    const tenantId = getTenantIdFromContext(c);
    const authCtx = createAuthContextFromHono(c, tenantId);
    const policies = await listTenantClientTrustPolicies(authCtx.coreAdapter, tenantId);
    return c.json({ policies });
  } catch (error) {
    log.error('Failed to list client trust policies', { action: 'list_trust' }, error as Error);
    return c.json(
      { error: 'server_error', error_description: 'Failed to list client trust policies' },
      500
    );
  }
}

export async function adminClientTrustPolicyUpsertHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('ADMIN_CONSENT_POLICIES');
  try {
    const tenantId = getTenantIdFromContext(c);
    const authCtx = createAuthContextFromHono(c, tenantId);
    const body = await c.req.json<Row>();
    const targetType = readTrimmed(body.target_type);
    if (!targetType || !TRUST_TARGET_TYPES.has(targetType as ClientTrustPolicyTargetType)) {
      return invalid(c, 'target_type is invalid');
    }
    const typedTargetType = targetType as ClientTrustPolicyTargetType;
    const targetId = normalizeTargetId(typedTargetType, body.target_id);
    if (!targetId) return invalid(c, 'target_id is required');
    if (typedTargetType === 'oidc_client' && !(await oidcClientExists(c, tenantId, targetId))) {
      return notFound(c, 'OIDC client was not found');
    }
    if (
      typedTargetType === 'oidc_client' &&
      (!readBool(body.first_party) || !readBool(body.is_active, true)) &&
      (await hasEnabledAppLogin(c.env, tenantId, targetId))
    ) {
      return invalid(
        c,
        'An active first-party Client Trust Policy is required while App Login is enabled'
      );
    }
    const client =
      typedTargetType === 'oidc_client'
        ? await authCtx.repositories.client.findByClientId(targetId)
        : null;
    if (typedTargetType === 'oidc_client' && !client)
      return notFound(c, 'OIDC client was not found');

    if (typedTargetType === 'saml_sp') {
      const spRows = await authCtx.coreAdapter.query<{ id: string }>(
        `SELECT id FROM external_identity_providers
          WHERE tenant_id = ? AND id = ? AND provider_type = 'saml_sp'`,
        [tenantId, targetId]
      );
      if (spRows.length === 0) {
        return notFound(c, 'SAML SP was not found');
      }
    }

    const name = `${typedTargetType}-${targetId}-trust`;
    const policy = {
      name,
      display_name: readTrimmed(body.display_name) ?? name,
      description: readOptionalString(body.description),
      first_party: readBool(body.first_party) ? 1 : 0,
      trusted: readBool(body.trusted) ? 1 : 0,
      skip_authorization_consent: readBool(body.skip_authorization_consent) ? 1 : 0,
      is_active: readBool(body.is_active, true) ? 1 : 0,
    };
    const previous = await clientTrustPolicy(
      authCtx.coreAdapter,
      tenantId,
      targetId,
      typedTargetType
    );
    if (client) {
      const trustSettings = (row: Row | null) =>
        row
          ? {
              first_party: readBool(row.first_party),
              trusted: readBool(row.trusted),
              skip_authorization_consent: readBool(row.skip_authorization_consent),
              is_active: readBool(row.is_active, true),
            }
          : null;
      const level = classifyClientTrustTransition({
        before: { ...client, trust_policy: trustSettings(previous) },
        after: { ...client, trust_policy: trustSettings(policy) },
      });
      if (requiresClientConfigurationValidation(client.enabled, level)) {
        const missing = clientEnableBlockers(client);
        if (missing.length)
          return c.json({ error: 'client_configuration_required_to_enable', missing }, 400);
        const keyError = await storedClientKeySettingsProblem(
          client,
          client.token_endpoint_auth_method,
          true,
          true
        );
        if (keyError) return c.json({ error: 'invalid_request', error_description: keyError }, 400);
      }
    }
    if (client?.enabled) {
      const refused = await requireClientTrustStepUp(c, {
        tenantId,
        targetIds: [targetId],
        level: 'L2',
        resourceVersion: String(client.updated_at),
        clientName: client.client_name,
        params: {
          action: 'client.trust_policy.upsert',
          enabled: true,
          expected_updated_at: client.updated_at,
          trust_sha256: await clientTrustDigest(policy),
          effective_trust_sha256: await clientTrustDigest({
            ...clientTrustSettings(client),
            web_origin_registry: await getWebOriginRegistry(
              c.env,
              tenantId,
              targetId,
              authCtx.coreAdapter,
              { bypassCache: true }
            ),
            trust_policy: { ...previous, ...policy },
          }),
        },
      });
      if (refused) return refused;
    }

    const now = Date.now();
    const storedPolicyJson = JSON.stringify({
      id: previous?.id ?? crypto.randomUUID(),
      ...policy,
      created_at: previous?.created_at ?? now,
      updated_at: now,
    });

    const statements: PreparedStatement[] = [];
    if (client) {
      const guardParams = [tenantId, targetId, client.updated_at];
      if (authCtx.coreAdapter.getType() === 'postgres') {
        statements.push({
          sql: 'SELECT 1 FROM oauth_clients WHERE tenant_id = ? AND client_id = ? AND updated_at = ? FOR UPDATE',
          params: guardParams,
        });
      }
      statements.push({
        sql: 'UPDATE oauth_clients SET trust_policy_json = ?, updated_at = ? WHERE tenant_id = ? AND client_id = ? AND updated_at = ?',
        params: [storedPolicyJson, Math.max(now, client.updated_at + 1), ...guardParams],
      });
    } else {
      statements.push({
        sql: `UPDATE external_identity_providers
                 SET trust_policy_json = ?, updated_at = ?
               WHERE tenant_id = ? AND id = ? AND provider_type = 'saml_sp'`,
        params: [storedPolicyJson, now, tenantId, targetId],
      });
    }

    const results = await authCtx.coreAdapter.batch(statements);
    if (client && !results[results.length - 1].rowsAffected)
      return c.json({ error: 'conflict', reason: 'version_conflict' }, 409);
    if (client) await invalidateClientCache(c.env, targetId, tenantId);
    return adminClientTrustPoliciesListHandler(c);
  } catch (error) {
    log.error('Failed to upsert client trust policy', { action: 'upsert_trust' }, error as Error);
    return c.json(
      { error: 'server_error', error_description: 'Failed to upsert client trust policy' },
      500
    );
  }
}

interface StoredSignInConfirmationPolicy {
  id: string;
  tenant_id: string;
  name: string;
  display_name: string;
  description: string | null;
  trigger_type: string;
  mode: SignInConfirmationMode;
  remember_duration_days: number;
  show_application_context: number;
  show_tenant_context: number;
  is_active: number;
  created_at: number;
  updated_at: number;
}

function parseSignInPoliciesJson(tenantId: string, raw: unknown): StoredSignInConfirmationPolicy[] {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return [];
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  const out: StoredSignInConfirmationPolicy[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    const mode = typeof entry.mode === 'string' ? (entry.mode as SignInConfirmationMode) : null;
    if (!mode || !SIGN_IN_MODES.has(mode)) continue;
    const triggerType =
      typeof entry.trigger_type === 'string' && entry.trigger_type ? entry.trigger_type : 'login';
    out.push({
      id: typeof entry.id === 'string' && entry.id ? entry.id : crypto.randomUUID(),
      tenant_id: tenantId,
      name:
        typeof entry.name === 'string' && entry.name ? entry.name : 'login-sign-in-confirmation',
      display_name:
        typeof entry.display_name === 'string' && entry.display_name
          ? entry.display_name
          : 'Login sign-in confirmation',
      description: typeof entry.description === 'string' ? entry.description : null,
      trigger_type: triggerType,
      mode,
      remember_duration_days: Number(entry.remember_duration_days ?? 365),
      show_application_context: readBool(entry.show_application_context, true) ? 1 : 0,
      show_tenant_context: readBool(entry.show_tenant_context, true) ? 1 : 0,
      is_active: readBool(entry.is_active, true) ? 1 : 0,
      created_at: Number(entry.created_at ?? 0),
      updated_at: Number(entry.updated_at ?? 0),
    });
  }
  return out.sort((a, b) => a.trigger_type.localeCompare(b.trigger_type));
}

export async function adminSignInConfirmationPoliciesListHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('ADMIN_CONSENT_POLICIES');
  try {
    const tenantId = getTenantIdFromContext(c);
    const authCtx = createAuthContextFromHono(c, tenantId);
    const rows = await authCtx.coreAdapter.query<{
      sign_in_confirmation_policies_json?: string | null;
    }>(`SELECT sign_in_confirmation_policies_json FROM tenants WHERE id = ?`, [tenantId]);
    const policies =
      rows.length > 0
        ? parseSignInPoliciesJson(tenantId, rows[0].sign_in_confirmation_policies_json)
        : [];
    return c.json({ policies });
  } catch (error) {
    log.error(
      'Failed to list sign-in confirmation policies',
      { action: 'list_signin' },
      error as Error
    );
    return c.json(
      { error: 'server_error', error_description: 'Failed to list sign-in confirmation policies' },
      500
    );
  }
}

export async function adminSignInConfirmationPolicyUpsertHandler(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('ADMIN_CONSENT_POLICIES');
  try {
    const tenantId = getTenantIdFromContext(c);
    const authCtx = createAuthContextFromHono(c, tenantId);
    const body = await c.req.json<Row>();
    const mode = readTrimmed(body.mode) ?? 'disabled';
    if (!SIGN_IN_MODES.has(mode as SignInConfirmationMode)) {
      return invalid(c, 'mode must be disabled, first_time, or every_time');
    }
    const triggerType = 'login';
    const name = 'login-sign-in-confirmation';
    const displayName = readTrimmed(body.display_name) ?? 'Login sign-in confirmation';
    const now = Date.now();
    const tenantRows = await authCtx.coreAdapter.query<{
      sign_in_confirmation_policies_json?: string | null;
    }>(`SELECT sign_in_confirmation_policies_json FROM tenants WHERE id = ?`, [tenantId]);
    const currentList =
      tenantRows.length > 0
        ? parseSignInPoliciesJson(tenantId, tenantRows[0].sign_in_confirmation_policies_json)
        : [];
    const existing = currentList.find((item) => item.trigger_type === triggerType);
    const updatedPolicy: StoredSignInConfirmationPolicy = {
      id: existing?.id ?? crypto.randomUUID(),
      tenant_id: tenantId,
      name,
      display_name: displayName,
      description: readOptionalString(body.description),
      trigger_type: triggerType,
      mode: mode as SignInConfirmationMode,
      remember_duration_days: readIntegerInRange(body.remember_duration_days, 365, 0, 3650),
      show_application_context: readBool(body.show_application_context, true) ? 1 : 0,
      show_tenant_context: readBool(body.show_tenant_context, true) ? 1 : 0,
      is_active: readBool(body.is_active, true) ? 1 : 0,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };
    const nextList = [
      ...currentList.filter((item) => item.trigger_type !== triggerType),
      updatedPolicy,
    ].sort((a, b) => a.trigger_type.localeCompare(b.trigger_type));

    await authCtx.coreAdapter.execute(
      `UPDATE tenants
          SET sign_in_confirmation_policies_json = ?,
              updated_at = CASE WHEN updated_at >= ? THEN updated_at + 1 ELSE ? END
        WHERE id = ?`,
      // `tenants.updated_at` is in seconds (the policy's own timestamps are milliseconds), and
      // is the tenant's version: it does not go back.
      [JSON.stringify(nextList), Math.floor(now / 1000), Math.floor(now / 1000), tenantId]
    );
    return adminSignInConfirmationPoliciesListHandler(c);
  } catch (error) {
    log.error(
      'Failed to upsert sign-in confirmation policy',
      { action: 'upsert_signin' },
      error as Error
    );
    return c.json(
      { error: 'server_error', error_description: 'Failed to upsert sign-in confirmation policy' },
      500
    );
  }
}
