/**
 * Provider Store
 * CRUD operations for upstream provider configurations
 */

import type { Env, ExternalProviderWrite } from '@authrim/ar-lib-core';
import {
  type DatabaseAdapter,
  resolveAuthCorePersistenceAdapterFromEnv,
} from '@authrim/ar-lib-core';
import type { UpstreamProvider, TokenEndpointAuthMethod } from '../types';
import { databaseInteger } from '../utils/database-values';

async function getCoreAdapter(
  env: Env,
  partition: string,
  tenantId: string
): Promise<DatabaseAdapter> {
  return resolveAuthCorePersistenceAdapterFromEnv(env, partition, { tenantId });
}

/**
 * Get provider by ID
 */
export async function getProvider(
  env: Env,
  tenantId: string,
  id: string
): Promise<UpstreamProvider | null> {
  const coreAdapter = await getCoreAdapter(env, 'bridge-provider-store:get', tenantId);
  const result = await coreAdapter.queryOne<DbUpstreamProvider>(
    `SELECT * FROM external_identity_providers
      WHERE id = ? AND tenant_id = ? AND protocol IN ('oidc', 'oauth2')`,
    [id, tenantId]
  );

  if (!result) return null;
  return mapDbToProvider(result);
}

/**
 * Get provider by ID or slug (for routing)
 * Tries to find by slug first, then by ID
 */
export async function getProviderByIdOrSlug(
  env: Env,
  idOrSlug: string,
  tenantId: string
): Promise<UpstreamProvider | null> {
  const coreAdapter = await getCoreAdapter(
    env,
    'bridge-provider-store:get-by-id-or-slug',
    tenantId
  );

  // First try by slug (case-insensitive)
  let result = await coreAdapter.queryOne<DbUpstreamProvider>(
    `SELECT * FROM external_identity_providers
      WHERE LOWER(slug) = LOWER(?) AND tenant_id = ? AND protocol IN ('oidc', 'oauth2')`,
    [idOrSlug, tenantId]
  );

  // If not found by slug, try by ID
  if (!result) {
    result = await coreAdapter.queryOne<DbUpstreamProvider>(
      `SELECT * FROM external_identity_providers
        WHERE id = ? AND tenant_id = ? AND protocol IN ('oidc', 'oauth2')`,
      [idOrSlug, tenantId]
    );
  }

  if (!result) return null;
  return mapDbToProvider(result);
}

/**
 * Get provider by name (for routing)
 */
export async function getProviderByName(
  env: Env,
  name: string,
  tenantId: string
): Promise<UpstreamProvider | null> {
  const coreAdapter = await getCoreAdapter(env, 'bridge-provider-store:get-by-name', tenantId);
  const result = await coreAdapter.queryOne<DbUpstreamProvider>(
    `SELECT * FROM external_identity_providers
      WHERE name = ? AND tenant_id = ? AND protocol IN ('oidc', 'oauth2') AND enabled = 1`,
    [name, tenantId]
  );

  if (!result) return null;
  return mapDbToProvider(result);
}

/**
 * List all enabled providers (for login UI)
 */
export async function listEnabledProviders(
  env: Env,
  tenantId: string
): Promise<UpstreamProvider[]> {
  const coreAdapter = await getCoreAdapter(env, 'bridge-provider-store:list-enabled', tenantId);
  const result = await coreAdapter.query<DbUpstreamProvider>(
    `SELECT * FROM external_identity_providers
      WHERE tenant_id = ? AND protocol IN ('oidc', 'oauth2') AND enabled = 1
      ORDER BY priority ASC, name ASC`,
    [tenantId]
  );

  return result.map(mapDbToProvider);
}

/**
 * List all providers (for admin)
 */
export async function listAllProviders(env: Env, tenantId: string): Promise<UpstreamProvider[]> {
  const coreAdapter = await getCoreAdapter(env, 'bridge-provider-store:list-all', tenantId);
  const result = await coreAdapter.query<DbUpstreamProvider>(
    `SELECT * FROM external_identity_providers
      WHERE tenant_id = ? AND protocol IN ('oidc', 'oauth2')
      ORDER BY priority ASC, name ASC`,
    [tenantId]
  );

  return result.map(mapDbToProvider);
}

/** Runs one provider change, with its audit record where the runtime commits them together. */
async function writeProvider(
  env: Env,
  write: Omit<ExternalProviderWrite, 'statement'>,
  sql: string,
  params: unknown[]
): Promise<boolean> {
  const port = env.EXTERNAL_PROVIDER_WRITE_PORT;
  if (port) return (await port.commit({ ...write, statement: { sql, params } })).applied;
  return (await write.core.execute(sql, params)).rowsAffected > 0;
}

/**
 * Create new provider
 */
export async function createProvider(
  env: Env,
  provider: Omit<UpstreamProvider, 'id' | 'createdAt' | 'updatedAt'>
): Promise<UpstreamProvider> {
  const id = crypto.randomUUID();
  const now = Date.now();

  const coreAdapter = await getCoreAdapter(env, 'bridge-provider-store:create', provider.tenantId);
  await writeProvider(
    env,
    { action: 'create', tenantId: provider.tenantId, providerId: id, core: coreAdapter },
    `INSERT INTO external_identity_providers (
      id, tenant_id, slug, name, protocol, provider_type, enabled, priority,
      issuer, client_id, client_secret_encrypted,
      authorization_endpoint, token_endpoint, userinfo_endpoint, jwks_uri,
      scopes, token_endpoint_auth_method, attribute_mapping, auto_link_email, jit_provisioning, require_email_verified, always_fetch_userinfo, enable_sso,
      provider_quirks, icon_url, icon_name, button_color, button_color_dark, button_text,
      use_request_object, request_object_signing_alg, private_key_jwk_encrypted, public_key_jwk,
      profile_update_fields, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      provider.tenantId,
      provider.slug || null,
      provider.name,
      provider.providerType,
      provider.providerType,
      provider.enabled ? 1 : 0,
      provider.priority || 0,
      provider.issuer || null,
      provider.clientId,
      provider.clientSecretEncrypted,
      provider.authorizationEndpoint || null,
      provider.tokenEndpoint || null,
      provider.userinfoEndpoint || null,
      provider.jwksUri || null,
      provider.scopes,
      provider.tokenEndpointAuthMethod || 'client_secret_post',
      JSON.stringify(provider.attributeMapping || {}),
      provider.autoLinkEmail ? 1 : 0,
      provider.jitProvisioning ? 1 : 0,
      provider.requireEmailVerified ? 1 : 0,
      provider.alwaysFetchUserinfo ? 1 : 0,
      provider.enableSso !== false ? 1 : 0,
      serializeProviderQuirks(provider.providerQuirks, provider.trustEmail),
      provider.iconUrl || null,
      provider.iconName || null,
      provider.buttonColor || null,
      provider.buttonColorDark || null,
      provider.buttonText || null,
      provider.useRequestObject ? 1 : 0,
      provider.requestObjectSigningAlg || null,
      provider.privateKeyJwkEncrypted || null,
      provider.publicKeyJwk ? JSON.stringify(provider.publicKeyJwk) : null,
      serializeProfileUpdateFields(provider.profileUpdateFields),
      now,
      now,
    ]
  );

  return {
    ...provider,
    id,
    createdAt: now,
    updatedAt: now,
  };
}

function mergeStoredInboundIdentityMapping(
  candidateQuirks: Record<string, unknown> | undefined,
  rawStoredQuirks: string | null | undefined
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...(candidateQuirks || {}) };
  delete merged.inboundIdentityMapping;
  if (rawStoredQuirks) {
    try {
      const parsed = JSON.parse(rawStoredQuirks) as Record<string, unknown>;
      if (
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        parsed.inboundIdentityMapping !== undefined &&
        parsed.inboundIdentityMapping !== null
      ) {
        merged.inboundIdentityMapping = parsed.inboundIdentityMapping;
      }
    } catch {
      // Ignore malformed stored quirks JSON and drop inboundIdentityMapping override.
    }
  }
  return merged;
}

/**
 * Update provider
 */
export async function updateProvider(
  env: Env,
  tenantId: string,
  id: string,
  updates: Partial<Omit<UpstreamProvider, 'id' | 'createdAt' | 'updatedAt'>>,
  expectedUpdatedAt?: number
): Promise<UpstreamProvider | null> {
  const coreAdapter = await getCoreAdapter(env, 'bridge-provider-store:update', tenantId);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const existingRow = await coreAdapter.queryOne<DbUpstreamProvider>(
      `SELECT * FROM external_identity_providers
        WHERE id = ? AND tenant_id = ? AND protocol IN ('oidc', 'oauth2')`,
      [id, tenantId]
    );
    if (
      !existingRow ||
      (expectedUpdatedAt !== undefined &&
        databaseInteger(existingRow.updated_at) !== expectedUpdatedAt)
    ) {
      return null;
    }

    const existing = mapDbToProvider(existingRow);
    const now = Math.max(Date.now(), existing.updatedAt + 1);
    const baseUpdated = { ...existing, ...updates, updatedAt: now };
    const mergedQuirks = mergeStoredInboundIdentityMapping(
      baseUpdated.providerQuirks,
      existingRow.provider_quirks
    );
    const updated: UpstreamProvider = {
      ...baseUpdated,
      providerQuirks: mergedQuirks,
    };
    const expectedQuirks = existingRow.provider_quirks ?? '{}';

    const applied = await writeProvider(
      env,
      { action: 'update', tenantId, providerId: id, core: coreAdapter },
      `UPDATE external_identity_providers SET
        slug = ?, name = ?, protocol = ?, provider_type = ?, enabled = ?, priority = ?,
        issuer = ?, client_id = ?, client_secret_encrypted = ?,
        authorization_endpoint = ?, token_endpoint = ?, userinfo_endpoint = ?, jwks_uri = ?,
        scopes = ?, token_endpoint_auth_method = ?, attribute_mapping = ?, auto_link_email = ?, jit_provisioning = ?, require_email_verified = ?, always_fetch_userinfo = ?, enable_sso = ?,
        provider_quirks = ?, icon_url = ?, icon_name = ?, button_color = ?, button_color_dark = ?, button_text = ?,
        use_request_object = ?, request_object_signing_alg = ?, private_key_jwk_encrypted = ?, public_key_jwk = ?,
        profile_update_fields = ?, updated_at = ?
      WHERE id = ? AND tenant_id = ? AND protocol IN ('oidc', 'oauth2')
        AND updated_at = ? AND COALESCE(provider_quirks, '{}') = ?`,
      [
        updated.slug || null,
        updated.name,
        updated.providerType,
        updated.providerType,
        updated.enabled ? 1 : 0,
        updated.priority,
        updated.issuer || null,
        updated.clientId,
        updated.clientSecretEncrypted,
        updated.authorizationEndpoint || null,
        updated.tokenEndpoint || null,
        updated.userinfoEndpoint || null,
        updated.jwksUri || null,
        updated.scopes,
        updated.tokenEndpointAuthMethod || 'client_secret_post',
        JSON.stringify(updated.attributeMapping || {}),
        updated.autoLinkEmail ? 1 : 0,
        updated.jitProvisioning ? 1 : 0,
        updated.requireEmailVerified ? 1 : 0,
        updated.alwaysFetchUserinfo ? 1 : 0,
        updated.enableSso !== false ? 1 : 0,
        serializeProviderQuirks(mergedQuirks, updated.trustEmail),
        updated.iconUrl || null,
        updated.iconName || null,
        updated.buttonColor || null,
        updated.buttonColorDark || null,
        updated.buttonText || null,
        updated.useRequestObject ? 1 : 0,
        updated.requestObjectSigningAlg || null,
        updated.privateKeyJwkEncrypted || null,
        updated.publicKeyJwk ? JSON.stringify(updated.publicKeyJwk) : null,
        serializeProfileUpdateFields(updated.profileUpdateFields),
        now,
        id,
        tenantId,
        existing.updatedAt,
        expectedQuirks,
      ]
    );

    if (applied) {
      return updated;
    }
  }

  return null;
}

/**
 * Delete provider
 */
export async function deleteProvider(env: Env, tenantId: string, id: string): Promise<boolean> {
  const coreAdapter = await getCoreAdapter(env, 'bridge-provider-store:delete', tenantId);
  return writeProvider(
    env,
    { action: 'delete', tenantId, providerId: id, core: coreAdapter },
    `DELETE FROM external_identity_providers
      WHERE id = ? AND tenant_id = ? AND protocol IN ('oidc', 'oauth2')`,
    [id, tenantId]
  );
}

// =============================================================================
// Internal Types and Mappers
// =============================================================================

interface DbUpstreamProvider {
  id: string;
  tenant_id: string;
  slug: string | null;
  name: string;
  provider_type: string;
  enabled: number;
  priority: number;
  issuer: string | null;
  client_id: string;
  client_secret_encrypted: string;
  authorization_endpoint: string | null;
  token_endpoint: string | null;
  userinfo_endpoint: string | null;
  jwks_uri: string | null;
  scopes: string;
  token_endpoint_auth_method: string | null;
  attribute_mapping: string;
  auto_link_email: number;
  jit_provisioning: number;
  require_email_verified: number;
  always_fetch_userinfo: number;
  enable_sso: number;
  provider_quirks: string;
  icon_url: string | null;
  icon_name: string | null;
  button_color: string | null;
  button_color_dark: string | null;
  button_text: string | null;
  // Request Object (JAR - RFC 9101) fields
  use_request_object: number | null;
  request_object_signing_alg: string | null;
  private_key_jwk_encrypted: string | null;
  public_key_jwk: string | null;
  profile_update_fields: string | null;
  created_at: number;
  updated_at: number;
}

/** The provider's own profile update fields as stored: NULL follows the tenant. */
function serializeProfileUpdateFields(fields: string[] | null | undefined): string | null {
  return Array.isArray(fields) ? JSON.stringify(fields) : null;
}

/**
 * The stored list as written (the admin API validates its names), or null. A value that is not a
 * list of names reads as an empty one: it updates nothing rather than following the tenant.
 */
function parseStoredProfileUpdateFields(value: string | null | undefined): string[] | null {
  if (value === null || value === undefined) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) && parsed.every((item) => typeof item === 'string') ? parsed : [];
  } catch {
    return [];
  }
}

/** Quirks key that carries the provider's `trustEmail` (no column of its own). */
const TRUST_EMAIL_QUIRK = 'trustEmail';

/** The quirks as stored: `trustEmail` is kept only when on, whatever a caller put in them. */
function serializeProviderQuirks(
  quirks: Record<string, unknown> | undefined,
  trustEmail: boolean | undefined
): string {
  const stored: Record<string, unknown> = { ...(quirks || {}) };
  delete stored[TRUST_EMAIL_QUIRK];
  if (trustEmail === true) stored[TRUST_EMAIL_QUIRK] = true;
  return JSON.stringify(stored);
}

function mapDbToProvider(db: DbUpstreamProvider): UpstreamProvider {
  const providerQuirks = JSON.parse(db.provider_quirks || '{}') as Record<string, unknown>;
  const trustEmail = providerQuirks[TRUST_EMAIL_QUIRK] === true;
  delete providerQuirks[TRUST_EMAIL_QUIRK];
  return {
    id: db.id,
    tenantId: db.tenant_id,
    slug: db.slug || undefined,
    name: db.name,
    providerType: db.provider_type as 'oidc' | 'oauth2',
    enabled: databaseInteger(db.enabled) === 1,
    priority: databaseInteger(db.priority),
    issuer: db.issuer || undefined,
    clientId: db.client_id,
    clientSecretEncrypted: db.client_secret_encrypted,
    authorizationEndpoint: db.authorization_endpoint || undefined,
    tokenEndpoint: db.token_endpoint || undefined,
    userinfoEndpoint: db.userinfo_endpoint || undefined,
    jwksUri: db.jwks_uri || undefined,
    scopes: db.scopes,
    tokenEndpointAuthMethod:
      (db.token_endpoint_auth_method as TokenEndpointAuthMethod) || undefined,
    attributeMapping: JSON.parse(db.attribute_mapping || '{}'),
    autoLinkEmail: databaseInteger(db.auto_link_email) === 1,
    jitProvisioning: databaseInteger(db.jit_provisioning) === 1,
    requireEmailVerified: databaseInteger(db.require_email_verified) === 1,
    trustEmail,
    alwaysFetchUserinfo: databaseInteger(db.always_fetch_userinfo) === 1,
    enableSso: databaseInteger(db.enable_sso) === 1,
    providerQuirks,
    iconUrl: db.icon_url || undefined,
    iconName: db.icon_name || undefined,
    buttonColor: db.button_color || undefined,
    buttonColorDark: db.button_color_dark || undefined,
    buttonText: db.button_text || undefined,
    // Request Object (JAR - RFC 9101) fields
    useRequestObject: databaseInteger(db.use_request_object) === 1,
    requestObjectSigningAlg: db.request_object_signing_alg || undefined,
    privateKeyJwkEncrypted: db.private_key_jwk_encrypted || undefined,
    publicKeyJwk: db.public_key_jwk ? JSON.parse(db.public_key_jwk) : undefined,
    profileUpdateFields: parseStoredProfileUpdateFields(db.profile_update_fields),
    createdAt: databaseInteger(db.created_at),
    updatedAt: databaseInteger(db.updated_at),
  };
}
