import {
  parseStoredTrustPolicyObject,
  type AdminStepUpLevel,
  type ClientTrustPolicyTargetType,
  type DatabaseAdapter,
} from '@authrim/ar-lib-core';
import { requireAdminStepUp } from './admin-step-up-gate';

const DISPLAY_FIELDS = new Set([
  'client_name',
  'description',
  'logo_uri',
  'client_uri',
  'policy_uri',
  'tos_uri',
  'contacts',
]);
const INTERNAL_FIELDS = new Set([
  'client_id',
  'tenant_id',
  'created_at',
  'updated_at',
  'expected_updated_at',
  'enabled',
  'registration_access_token_hash',
  'agent_access_last_used_at',
  'trust_policy_json',
]);
// Match the JSON columns serialized by ClientRepository; scalar strings keep their meaning.
const JSON_FIELDS = new Set([
  'redirect_uris',
  'grant_types',
  'response_types',
  'contacts',
  'post_logout_redirect_uris',
  'jwks',
  'claims_parameter_policy',
  'identity_mapping',
  'information_release_consent',
  'asc_allowed_transformed_claims',
  'allowed_subject_token_clients',
  'allowed_token_exchange_resources',
  'allowed_scopes',
  'requestable_scopes',
  'allowed_redirect_origins',
  'webauthn_related_origins',
  'allowed_channels',
  'device_secret_revoke_trust_groups',
  'device_secret_introspection_trust_groups',
]);
const LOGOUT_FIELDS = new Set([
  'post_logout_redirect_uris',
  'frontchannel_logout_uri',
  'backchannel_logout_uri',
  'frontchannel_logout_session_required',
  'backchannel_logout_session_required',
]);

export interface MaterializedClientTrustPolicyRow {
  id: string;
  tenant_id: string;
  name: string;
  display_name: string;
  description: string | null;
  target_type: ClientTrustPolicyTargetType;
  target_id: string;
  first_party: number;
  trusted: number;
  skip_authorization_consent: number;
  is_active: number;
  created_at: number;
  updated_at: number;
  [key: string]: unknown;
}

const asFlag = (value: unknown, fallback = 0): number => {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') return value !== 0 ? 1 : 0;
  if (typeof value === 'string' && value.trim()) return Number(value) !== 0 ? 1 : 0;
  return fallback;
};

export function materializeClientTrustPolicy(input: {
  tenantId: string;
  targetType: ClientTrustPolicyTargetType;
  targetId: string;
  trustPolicyJson: unknown;
  fallbackCreatedAt?: number | string | null;
  fallbackUpdatedAt?: number | string | null;
}): MaterializedClientTrustPolicyRow | null {
  const parsed = parseStoredTrustPolicyObject(input.trustPolicyJson);
  if (!parsed) return null;
  const defaultName = `${input.targetType}-${input.targetId}-trust`;
  const createdAt = Number(parsed.created_at ?? input.fallbackCreatedAt ?? 0);
  const updatedAt = Number(parsed.updated_at ?? input.fallbackUpdatedAt ?? createdAt);
  return {
    id:
      typeof parsed.id === 'string' && parsed.id
        ? parsed.id
        : `${input.tenantId}:${input.targetType}:${input.targetId}`,
    tenant_id: input.tenantId,
    name: typeof parsed.name === 'string' && parsed.name ? parsed.name : defaultName,
    display_name:
      typeof parsed.display_name === 'string' && parsed.display_name
        ? parsed.display_name
        : defaultName,
    description: typeof parsed.description === 'string' ? parsed.description : null,
    target_type: input.targetType,
    target_id: input.targetId,
    first_party: asFlag(parsed.first_party, 0),
    trusted: asFlag(parsed.trusted, 0),
    skip_authorization_consent: asFlag(parsed.skip_authorization_consent, 0),
    is_active: asFlag(parsed.is_active, 1),
    created_at: createdAt,
    updated_at: updatedAt,
  };
}

/** Object order is immaterial; array order remains part of the configuration. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonical(v)])
    );
  }
  return value;
}

/** Decode repository JSON columns before applying the same patch used by the writer. */
export function clientTrustSettings(value: object): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(
        ([key, v]) => v !== undefined && !DISPLAY_FIELDS.has(key) && !INTERNAL_FIELDS.has(key)
      )
      .map(([key, value]) => {
        if (JSON_FIELDS.has(key) && typeof value === 'string') {
          try {
            const decoded: unknown = JSON.parse(value);
            value = decoded;
          } catch {
            /* Preserve malformed stored values for comparison. */
          }
        }
        if (key === 'web_origin_registry' && value && typeof value === 'object') {
          const origins = (value as { origins?: Record<string, unknown>[] }).origins;
          if (origins)
            value = {
              origins: origins
                .map(({ client_ids: _ids, ...entry }) => entry)
                .sort((a, b) => String(a.origin).localeCompare(String(b.origin))),
            };
        }
        return [key, value];
      })
  );
}

export async function clientTrustDigest(value: unknown): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify(canonical(value)))
  );
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Decide trust once from the effective values, including logout settings used while disabled. */
export function classifyClientTrustTransition(input: {
  before?: Record<string, unknown>;
  after: Record<string, unknown>;
}): AdminStepUpLevel {
  const { before, after } = input;
  if (!before) return after.enabled !== false ? 'L2' : 'L0';
  const previous = clientTrustSettings(before);
  const next = clientTrustSettings(after);
  const changed = [...new Set([...Object.keys(previous), ...Object.keys(next)])].filter(
    (key) => JSON.stringify(canonical(previous[key])) !== JSON.stringify(canonical(next[key]))
  );
  if (changed.some((key) => LOGOUT_FIELDS.has(key))) return 'L2';
  if (before.enabled !== false) {
    if (changed.length) return 'L2';
    return after.enabled === false ? 'L1' : 'L0';
  }
  return after.enabled !== false ? 'L2' : 'L0';
}

/** Read approval inputs from the primary, never from the browser-origin KV cache. */
export async function clientTrustPolicy(
  adapter: DatabaseAdapter,
  tenantId: string,
  targetId: string,
  targetType: ClientTrustPolicyTargetType = 'oidc_client'
): Promise<MaterializedClientTrustPolicyRow | null> {
  if (targetType === 'saml_sp') {
    const row = await adapter.queryOne<{
      id: string;
      trust_policy_json?: string | null;
      created_at?: number | string | null;
      updated_at?: number | string | null;
    }>(
      `SELECT id, trust_policy_json, created_at, updated_at
         FROM external_identity_providers
        WHERE tenant_id = ? AND id = ? AND provider_type = 'saml_sp'`,
      [tenantId, targetId]
    );
    if (!row) return null;
    return materializeClientTrustPolicy({
      tenantId,
      targetType: 'saml_sp',
      targetId: row.id,
      trustPolicyJson: row.trust_policy_json,
      fallbackCreatedAt: row.created_at,
      fallbackUpdatedAt: row.updated_at,
    });
  }

  const row = await adapter.queryOne<{
    client_id: string;
    trust_policy_json?: string | null;
    created_at?: number | string | null;
    updated_at?: number | string | null;
  }>(
    `SELECT client_id, trust_policy_json, created_at, updated_at
       FROM oauth_clients
      WHERE tenant_id = ? AND client_id = ?`,
    [tenantId, targetId]
  );
  if (!row) return null;
  return materializeClientTrustPolicy({
    tenantId,
    targetType: 'oidc_client',
    targetId: row.client_id,
    trustPolicyJson: row.trust_policy_json,
    fallbackCreatedAt: row.created_at,
    fallbackUpdatedAt: row.updated_at,
  });
}

const SUMMARY_NAME_LENGTH = 200;
const SUMMARY_IDS_LENGTH = 4_000;

/**
 * What a second admin is shown about a client operation (L3). Only give values the operation hash
 * covers: a target ID, or a field of the request or of the client at the hashed version.
 */
export function clientApprovalSummary(input: {
  clientIds?: readonly string[];
  clientName?: unknown;
}): Record<string, string> {
  const ids = input.clientIds?.join(', ') ?? '';
  const name = typeof input.clientName === 'string' ? input.clientName.trim() : '';
  return {
    ...(ids
      ? {
          client_id:
            ids.length > SUMMARY_IDS_LENGTH
              ? `${ids.slice(0, SUMMARY_IDS_LENGTH)}… (${input.clientIds?.length})`
              : ids,
        }
      : {}),
    ...(name ? { client_name: name.slice(0, SUMMARY_NAME_LENGTH) } : {}),
  };
}

export function requireClientTrustStepUp(
  c: unknown,
  input: {
    tenantId: string;
    targetIds?: string[];
    level: AdminStepUpLevel;
    resourceVersion?: string;
    params: Record<string, unknown>;
    /** The client's name, where the request or the hashed version of the client gives it. */
    clientName?: unknown;
  }
): Promise<Response | null> {
  if (input.level === 'L0') return Promise.resolve(null);
  const target = {
    targetTenantId: input.tenantId,
    targetIds: input.targetIds,
    resourceVersion: input.resourceVersion,
    params: input.params,
    approvalSummary: clientApprovalSummary({
      clientIds: input.targetIds,
      clientName: input.clientName,
    }),
  };
  return requireAdminStepUp(
    c as Parameters<typeof requireAdminStepUp>[0],
    input.level === 'L1'
      ? { operation: 'client.trust.disable', ...target }
      : { operation: 'client.trust.activate', ...target }
  );
}
