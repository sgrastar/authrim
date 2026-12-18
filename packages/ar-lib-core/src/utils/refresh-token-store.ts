import type { Env } from '../types/env';
import type { RefreshTokenData } from '../types/oidc';
import type { RefreshFamilyRecord, RefreshFamilyRpc } from '../types/auth-runtime-ports';
import { resolveEffectiveSettings } from '../services/effective-settings';
import { createLogger } from './logger';
import {
  familyBoundForRefresh,
  type FamilyBoundInput,
} from '../durable-objects/refresh-family-bound';

const log = createLogger().module('REFRESH_TOKEN_STORE');

/** A refresh token's data with the session its family was granted in (absent for older families). */
export type RefreshTokenFamilyData = RefreshTokenData & {
  /** The browser session the family's grant came from. */
  family_session_id?: string;
  /** The RP-facing `sid` the grant's ID token carried. */
  family_sid?: string;
};

/** 90 days, the `oauth.refresh_token_expiry` default. */
const DEFAULT_REFRESH_TOKEN_TTL_SECONDS = 7776000;

/**
 * The runtime's refresh port for the family of `jti`, or null on a runtime that uses the rotator
 * binding. The port keeps families by tenant, client and user: no shard is derived from the JWT ID.
 */
function refreshFamilyPort(
  env: Env,
  clientId: string,
  jti: string,
  tenantId: string
): RefreshFamilyRpc | null {
  const port = env.AUTH_RUNTIME_PORTS?.refreshTokens;
  if (!port) return null;
  const normalizedTenantId = tenantId.trim();
  if (!normalizedTenantId) {
    throw new Error('Refresh token family lookup requires tenantId');
  }
  return port.forFamily({ tenantId: normalizedTenantId, clientId, jti });
}

/**
 * Store refresh token metadata using RefreshTokenRotator DO (or the runtime's refresh port).
 *
 * Canonical path for refresh token family creation in the current sharded model.
 */
export async function storeRefreshToken(
  env: Env,
  jti: string,
  data: RefreshTokenData,
  tenantId: string,
  /** The family's grant bound (A0); without it the rotator assigns the Tier-2 bound itself. */
  options: { bound?: FamilyBoundInput } = {}
): Promise<void> {
  const port = refreshFamilyPort(env, data.client_id, jti, tenantId);
  if (!port && !env.REFRESH_TOKEN_ROTATOR) {
    throw new Error('REFRESH_TOKEN_ROTATOR Durable Object not available');
  }

  // The refresh token lifetime for the client, as the Settings API resolves it.
  const refreshTokenTTL = async () => {
    const configuredTTL = (
      await resolveEffectiveSettings(env, 'oauth', {
        tenantId,
        clientId: data.client_id,
      })
    )['oauth.refresh_token_expiry'];
    return typeof configuredTTL === 'number' &&
      Number.isSafeInteger(configuredTTL) &&
      configuredTTL > 0
      ? configuredTTL
      : DEFAULT_REFRESH_TOKEN_TTL_SECONDS;
  };

  if (port) {
    await port.createFamilyRpc({
      jti,
      userId: data.sub,
      clientId: data.client_id,
      scope: data.scope || '',
      ttl: await refreshTokenTTL(),
      tenantId: tenantId.trim(),
      ...(data.resource_aud && { resourceAudience: data.resource_aud }),
      ...(data.auth_context && { authContext: data.auth_context }),
      ...(options.bound !== undefined && { bound: options.bound }),
    });
    return;
  }

  const rotator = env.REFRESH_TOKEN_ROTATOR;
  const { parseRefreshTokenJti, buildRefreshTokenRotatorInstanceName } =
    await import('./refresh-token-sharding');
  const parsedJti = parseRefreshTokenJti(jti);
  const instanceName = buildRefreshTokenRotatorInstanceName(
    data.client_id,
    parsedJti.generation,
    parsedJti.shardIndex,
    tenantId
  );

  const id = rotator.idFromName(instanceName);
  const stub = rotator.get(id);

  await stub.createFamilyRpc({
    jti,
    userId: data.sub,
    clientId: data.client_id,
    scope: data.scope || '',
    ttl: await refreshTokenTTL(),
    tenantId,
    ...(data.resource_aud && { resourceAudience: data.resource_aud }),
    ...(data.auth_context && { authContext: data.auth_context }),
    ...(options.bound !== undefined && { bound: options.bound }),
    ...(parsedJti.generation > 0 &&
      parsedJti.shardIndex !== null && {
        generation: parsedJti.generation,
        shardIndex: parsedJti.shardIndex,
      }),
  });
}

/**
 * Retrieve refresh token metadata through RefreshTokenRotator DO (or the runtime's refresh port).
 *
 * Note: current model validates by userId/version/clientId/jti, not by a flat KV key.
 *
 * Resolves to null when the token is not valid for this family; rejects when the store cannot be read.
 */
export async function getRefreshToken(
  env: Env,
  userId: string,
  version: number,
  clientId: string,
  jti: string,
  tenantId: string
): Promise<RefreshTokenFamilyData | null> {
  const port = refreshFamilyPort(env, clientId, jti, tenantId);
  const rotator = env.REFRESH_TOKEN_ROTATOR;
  if (!port && !rotator) {
    throw new Error('REFRESH_TOKEN_ROTATOR Durable Object not available');
  }

  let validate: () => Promise<{ valid: boolean; family?: RefreshFamilyRecord }>;
  if (port) {
    validate = () => port.validateRpc(userId, version, clientId, jti);
  } else {
    const { parseRefreshTokenJti, buildRefreshTokenRotatorInstanceName } =
      await import('./refresh-token-sharding');
    const parsedJti = parseRefreshTokenJti(jti);
    const instanceName = buildRefreshTokenRotatorInstanceName(
      clientId,
      parsedJti.generation,
      parsedJti.shardIndex,
      tenantId
    );

    const id = rotator.idFromName(instanceName);
    const stub = rotator.get(id);
    validate = () => stub.validateRpc(userId, version, clientId, jti);
  }

  try {
    // Only the family's latest token: one from a family made earlier for the same user and client
    // must not read the current family (its evidence and authentication).
    const result = await validate();

    if (!result.valid || !result.family) {
      return null;
    }

    // Absent vs malformed (§3.7): classification returns a value and never throws.
    const familyBound = familyBoundForRefresh(result.family);
    return {
      jti,
      client_id: clientId,
      sub: userId,
      scope: result.family.allowed_scope || '',
      resource_aud: result.family.resource_aud,
      ...(result.family.auth_context && { auth_context: result.family.auth_context }),
      ...(typeof result.family.created_at === 'number' && {
        family_created_at: result.family.created_at,
      }),
      ...(typeof result.family.consent_generation === 'number' && {
        family_consent_generation: result.family.consent_generation,
      }),
      ...(Array.isArray(result.family.release_approval) && {
        family_release_approval: result.family.release_approval,
      }),
      ...(typeof result.family.issued_subject === 'string' && {
        family_issued_subject: result.family.issued_subject,
      }),
      ...(typeof result.family.first_jti === 'string' && {
        family_first_jti: result.family.first_jti,
      }),
      ...(Number.isSafeInteger(result.family.version) && {
        family_version: result.family.version,
      }),
      ...(familyBound.boundSource !== undefined && {
        family_bound_source: familyBound.boundSource,
      }),
      family_revocation_bound_at_ms: familyBound.revocationBoundAtMs,
      ...(typeof result.family.session_id === 'string' && {
        family_session_id: result.family.session_id,
      }),
      ...(typeof result.family.sid === 'string' && { family_sid: result.family.sid }),
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor((result.family.expires_at || Date.now()) / 1000),
      familyId: `${userId}:${clientId}`,
    };
  } catch (error) {
    // A read failure (DO/transport/storage) is not "no such token": callers must tell an invalid
    // token (null) from an unavailable store, or they would treat a live token as unknown (revoke
    // only its access-token form, reject a valid grant as invalid, report it inactive).
    log.error('Failed to get refresh token', {}, error as Error);
    throw error;
  }
}

/**
 * Delete refresh token by revoking the family through RefreshTokenRotator DO (or the runtime's
 * refresh port).
 *
 * `familyJti` is the presented token's `fid` (its family's first JWT ID). The refresh port then
 * revokes that family whether or not the token is its latest (RFC 7009: the token's grant ends);
 * the rotator binding revokes only the family whose latest token is `jti`, as it always has.
 */
export async function deleteRefreshToken(
  env: Env,
  jti: string,
  client_id: string,
  tenantId: string,
  familyJti?: string
): Promise<void> {
  const port = refreshFamilyPort(env, client_id, jti, tenantId);
  // An already-revoked or unknown jti is not an error (revokeByJti resolves to false), so any
  // exception here is a real failure (DO/transport/storage) and must reach the caller: swallowing
  // it would report success while the token stays valid.
  if (port) {
    await port.revokeByJtiRpc(
      jti,
      'Token revocation requested',
      ...(familyJti !== undefined ? [familyJti] : [])
    );
    return;
  }

  if (!env.REFRESH_TOKEN_ROTATOR) {
    throw new Error('REFRESH_TOKEN_ROTATOR Durable Object not available');
  }

  const { parseRefreshTokenJti, buildRefreshTokenRotatorInstanceName } =
    await import('./refresh-token-sharding');
  const parsedJti = parseRefreshTokenJti(jti);
  const instanceName = buildRefreshTokenRotatorInstanceName(
    client_id,
    parsedJti.generation,
    parsedJti.shardIndex,
    tenantId
  );

  const id = env.REFRESH_TOKEN_ROTATOR.idFromName(instanceName);
  const stub = env.REFRESH_TOKEN_ROTATOR.get(id);

  await stub.revokeByJtiRpc(jti, 'Token revocation requested');
}
