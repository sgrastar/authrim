import type { DatabaseSource } from '../db';
import type { Env } from '../types/env';
import {
  buildRefreshTokenRotatorInstanceName,
  createRefreshTokenJti,
  generateRefreshTokenRandomPart,
  getRefreshTokenShardConfig,
  getRefreshTokenShardIndex,
  parseRefreshTokenJti,
} from '../utils/refresh-token-sharding';
import type {
  CreateFamilyRequestV3,
  CreateFamilyResult,
  RefreshTokenAuthContext,
  RefreshTokenLifetimePolicy,
  RotateTokenRequestV2,
  RotateTokenResponseV2,
  TokenFamilyV2,
} from '../durable-objects/RefreshTokenRotator';
import type {
  ClampLegacyFamilyBoundRequest,
  ClampLegacyFamilyBoundResponse,
  FamilyBoundInput,
  RevokeFamilyIfCurrentResponse,
  SettleFamilyObligationResponse,
} from '../durable-objects/refresh-family-bound';
import { classifyDoCallFailure, provesDoCapability } from '../utils/do-capability';
import type { RefreshFamilyRpc, RefreshTokenFamiliesPort } from '../types/auth-runtime-ports';
import {
  listRefreshTokenFamiliesByUser,
  markRefreshTokenFamiliesRevoked,
} from './refresh-token-family-index';

export interface RefreshTokenRotatorRpcStub {
  /** `bound` is absent from a rotator that predates A0 (parse it with parseStoredFamilyBound). */
  createFamilyRpc(request: CreateFamilyRequestV3): Promise<CreateFamilyResult>;
  rotateRpc(request: RotateTokenRequestV2): Promise<RotateTokenResponseV2>;
  revokeByJtiRpc(jti: string, reason?: string): Promise<boolean>;
  revokeFamilyRpc(userId: string, reason?: string): Promise<void>;
  revokeFamilyIfFirstJtiRpc(userId: string, firstJti: string, reason?: string): Promise<boolean>;
  getFamilyRpc(userId: string): Promise<TokenFamilyV2 | null>;
  settleFamilyObligationRpc(input: {
    firstJti: string;
    ownerHint?: string;
  }): Promise<SettleFamilyObligationResponse>;
  revokeFamilyIfCurrentRpc(
    userId: string,
    lastJti: string,
    version: number,
    reason?: string
  ): Promise<RevokeFamilyIfCurrentResponse>;
  clampLegacyFamilyBoundRpc(
    request: ClampLegacyFamilyBoundRequest
  ): Promise<ClampLegacyFamilyBoundResponse>;
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface RefreshTokenRotatorResolution {
  instanceName: string;
  generation: number;
  shardIndex: number | null;
  tenantId: string;
  jti?: string;
}

export interface CreateRefreshTokenFamilyInput {
  userId: string;
  clientId: string;
  scope: string;
  ttl: number;
  tenantId: string;
  resourceAudience?: string | string[];
  /** How the user authenticated for the grant beginning the family (RefreshTokenAuthContext). */
  authContext?: RefreshTokenAuthContext;
  /** The user's consent withdrawal generation for the client the grant was given under. */
  consentGeneration?: number;
  /** The claim names the grant's information release was approved for. */
  releaseApproval?: string[];
  /** The sub the grant's ID token carried (after the app's identity mapping): kept so a refresh gives the same one. */
  issuedSubject?: string;
  /**
   * The family's grant bound (A0). Without it the rotator assigns the Tier-2 bound itself
   * (`store_assigned`, or `store_unbounded` when its epoch read fails).
   */
  bound?: FamilyBoundInput;
  /** The browser session the grant came from, kept by the family. */
  sessionId?: string;
  /** The RP-facing `sid` the grant's ID token carried, so a refreshed ID token carries it too. */
  sid?: string;
  /**
   * The lifetime model the family will be rotated under. Only a refresh port receives it (it
   * refuses a model it could not rotate under); the rotator's request does not carry it.
   */
  lifetime?: RefreshTokenLifetimePolicy;
}

export interface CreateRefreshTokenFamilyResult {
  jti: string;
  /** The rotator's answer; its `bound` echo is absent from a rotator that predates A0. */
  family: CreateFamilyResult;
  resolution: RefreshTokenRotatorResolution;
}

/** The runtime's refresh family port, when it has one (it then replaces the rotator binding). */
function refreshFamiliesPort(env: Env): RefreshTokenFamiliesPort | undefined {
  return env.AUTH_RUNTIME_PORTS?.refreshTokens;
}

function normalizedTenant(tenantId: string): string {
  const normalized = tenantId.trim();
  if (!normalized) {
    throw new Error('Refresh token rotator lookup requires tenantId');
  }
  return normalized;
}

function ensureRefreshTokenRotator(env: Env): Env['REFRESH_TOKEN_ROTATOR'] {
  if (!env.REFRESH_TOKEN_ROTATOR) {
    throw new Error('REFRESH_TOKEN_ROTATOR Durable Object not available');
  }

  return env.REFRESH_TOKEN_ROTATOR;
}

export function getRefreshTokenRotatorStubByJti(
  env: Env,
  clientId: string,
  jti: string,
  tenantId: string
): {
  stub: RefreshTokenRotatorRpcStub;
  resolution: RefreshTokenRotatorResolution;
} {
  const normalizedTenantId = tenantId.trim();
  if (!normalizedTenantId) {
    throw new Error('Refresh token rotator lookup requires tenantId');
  }

  const namespace = ensureRefreshTokenRotator(env);
  const parsedJti = parseRefreshTokenJti(jti);
  const instanceName = buildRefreshTokenRotatorInstanceName(
    clientId,
    parsedJti.generation,
    parsedJti.shardIndex,
    normalizedTenantId
  );
  const id = namespace.idFromName(instanceName);

  return {
    stub: namespace.get(id),
    resolution: {
      instanceName,
      generation: parsedJti.generation,
      shardIndex: parsedJti.shardIndex,
      tenantId: normalizedTenantId,
      jti,
    },
  };
}

/**
 * The operations on the refresh family a JWT ID belongs to: through the runtime's refresh port when
 * it has one, else on the rotator instance the JWT ID routes to. Both answer the rotator's RPC
 * names, requests and answers. A missing binding throws, as the rotator lookup does.
 */
export function refreshFamilyRpcByJti(
  env: Env,
  clientId: string,
  jti: string,
  tenantId: string
): RefreshFamilyRpc {
  const port = refreshFamiliesPort(env);
  if (port) {
    return port.forFamily({ tenantId: normalizedTenant(tenantId), clientId, jti });
  }
  return getRefreshTokenRotatorStubByJti(env, clientId, jti, tenantId)
    .stub as unknown as RefreshFamilyRpc;
}

/** The fields of a new family the caller supplied, as the rotator's request names them. */
function familyRequestFields(input: CreateRefreshTokenFamilyInput) {
  return {
    userId: input.userId,
    clientId: input.clientId,
    scope: input.scope,
    ttl: input.ttl,
    tenantId: input.tenantId,
    ...(input.resourceAudience && { resourceAudience: input.resourceAudience }),
    ...(input.authContext && { authContext: input.authContext }),
    ...(input.consentGeneration !== undefined && { consentGeneration: input.consentGeneration }),
    ...(input.releaseApproval !== undefined && { releaseApproval: input.releaseApproval }),
    ...(input.issuedSubject !== undefined && { issuedSubject: input.issuedSubject }),
    ...(input.bound !== undefined && { bound: input.bound }),
    ...(input.sessionId !== undefined && { sessionId: input.sessionId }),
    ...(input.sid !== undefined && { sid: input.sid }),
  };
}

/**
 * The port keeps a tenant's families by client and user, not by rotator instance: a new family's
 * JWT ID uses one fixed generation and shard, which only keeps the format every JWT ID parser
 * expects. No shard configuration is read.
 */
const PORT_FAMILY_GENERATION = 1;
const PORT_FAMILY_SHARD_INDEX = 0;

async function createRefreshTokenFamilyOnPort(
  port: RefreshTokenFamiliesPort,
  input: CreateRefreshTokenFamilyInput
): Promise<CreateRefreshTokenFamilyResult> {
  const tenantId = normalizedTenant(input.tenantId);
  const jti = createRefreshTokenJti(
    PORT_FAMILY_GENERATION,
    PORT_FAMILY_SHARD_INDEX,
    generateRefreshTokenRandomPart()
  );
  const family = await port.forFamily({ tenantId, clientId: input.clientId, jti }).createFamilyRpc({
    jti,
    ...familyRequestFields({ ...input, tenantId }),
    ...(input.lifetime !== undefined && { lifetime: input.lifetime }),
  });
  return {
    jti,
    family,
    resolution: {
      instanceName: '',
      generation: PORT_FAMILY_GENERATION,
      shardIndex: PORT_FAMILY_SHARD_INDEX,
      tenantId,
      jti,
    },
  };
}

export async function createRefreshTokenFamily(
  env: Env,
  input: CreateRefreshTokenFamilyInput
): Promise<CreateRefreshTokenFamilyResult> {
  const port = refreshFamiliesPort(env);
  if (port) return createRefreshTokenFamilyOnPort(port, input);
  const namespace = ensureRefreshTokenRotator(env);
  const shardConfig = await getRefreshTokenShardConfig(env, input.clientId, input.tenantId);
  const shardIndex = await getRefreshTokenShardIndex(
    input.userId,
    input.clientId,
    shardConfig.currentShardCount
  );
  const jti = createRefreshTokenJti(
    shardConfig.currentGeneration,
    shardIndex,
    generateRefreshTokenRandomPart()
  );
  const instanceName = buildRefreshTokenRotatorInstanceName(
    input.clientId,
    shardConfig.currentGeneration,
    shardIndex,
    input.tenantId
  );
  const id = namespace.idFromName(instanceName);
  const stub = namespace.get(id) as unknown as RefreshTokenRotatorRpcStub;
  const family = await stub.createFamilyRpc({
    jti,
    ...familyRequestFields(input),
    generation: shardConfig.currentGeneration,
    shardIndex,
  });

  return {
    jti,
    family,
    resolution: {
      instanceName,
      generation: shardConfig.currentGeneration,
      shardIndex,
      tenantId: input.tenantId,
      jti,
    },
  };
}

/**
 * Revoke a user's refresh-token families, optionally only those of one client, then mark them
 * revoked in the family index. `db` must hold the index rows: ar-token writes them to the user's
 * account database, so pass the account adapter, not the tenant metadata one.
 *
 * Every family the index has not marked revoked is revoked, whatever its indexed expiry: a
 * rotation records a later expiry in the background, so an indexed expiry may lag the family's.
 * A rotator instance (client, generation, shard) holds at most one family per user, and it is
 * revoked by user, not by the indexed JWT ID (the family's first one, gone once it has rotated):
 * one revocation per distinct instance. Only the listed rows are marked revoked, so a family
 * issued meanwhile stays findable. A failure throws before the index is touched, so a retry can
 * complete the revocation.
 *
 * With a refresh port the port holds the user's families itself (no index is written for them):
 * it revokes every live one, and `db` is not read. Both counts are then its count of families.
 */
export async function revokeUserRefreshTokenFamilies(
  env: Env,
  db: DatabaseSource,
  input: {
    tenantId: string;
    userId: string;
    clientId?: string | null;
    reason: string;
  }
): Promise<{ familyCount: number; instanceCount: number }> {
  const port = refreshFamiliesPort(env);
  if (port) {
    const { revoked } = await port.revokeUserFamilies({
      tenantId: normalizedTenant(input.tenantId),
      userId: input.userId,
      ...(input.clientId ? { clientId: input.clientId } : {}),
      reason: input.reason,
    });
    return { familyCount: revoked, instanceCount: revoked };
  }
  const families = await listRefreshTokenFamiliesByUser(db, {
    tenantId: input.tenantId,
    userId: input.userId,
    clientId: input.clientId,
    unrevokedOnly: true,
  });
  const revokedInstances = new Set<string>();
  for (const family of families) {
    const { stub, resolution } = getRefreshTokenRotatorStubByJti(
      env,
      family.client_id,
      family.jti,
      input.tenantId
    );
    if (revokedInstances.has(resolution.instanceName)) continue;
    await stub.revokeFamilyRpc(input.userId, input.reason);
    revokedInstances.add(resolution.instanceName);
  }
  await markRefreshTokenFamiliesRevoked(db, {
    tenantId: input.tenantId,
    jtis: families.map((family) => family.jti),
  });
  return { familyCount: families.length, instanceCount: revokedInstances.size };
}

/** The proven outcome of a family obligation, or why it stays pending (§3.5, §3.9). */
export type FamilyObligationSettlement =
  | { kind: 'proven'; outcome: 'revoked' | 'absent' | 'replaced'; owner?: string }
  | { kind: 'pending'; reason: 'unresolved' | 'unsupported' | 'failure' };

/**
 * Settles a code-replay family obligation on the rotator that holds the family (routed by its
 * first JWT ID). Only a `v:1` answer of `revoked`, `absent` or `replaced` is proof; an old
 * rotator (unsupported), an unversioned answer, `unresolved` and every error stay pending.
 */
export async function settleFamilyObligation(
  env: Env,
  input: { tenantId: string; clientId: string; firstJti: string; ownerHint?: string }
): Promise<FamilyObligationSettlement> {
  let response: unknown;
  try {
    const stub = refreshFamilyRpcByJti(env, input.clientId, input.firstJti, input.tenantId);
    response = await stub.settleFamilyObligationRpc({
      firstJti: input.firstJti,
      ...(input.ownerHint !== undefined ? { ownerHint: input.ownerHint } : {}),
    });
  } catch (error) {
    return { kind: 'pending', reason: classifyDoCallFailure(error) };
  }
  if (!provesDoCapability(response, 'v', 1)) return { kind: 'pending', reason: 'unsupported' };
  const { outcome, owner } = response as SettleFamilyObligationResponse;
  if (outcome === 'revoked' || outcome === 'absent' || outcome === 'replaced') {
    return {
      kind: 'proven',
      outcome,
      ...(typeof owner === 'string' && owner.length > 0 ? { owner } : {}),
    };
  }
  return { kind: 'pending', reason: outcome === 'unresolved' ? 'unresolved' : 'failure' };
}

/**
 * Revokes the user's family only while the presented token is its current one. An old rotator
 * (method missing, or an unversioned answer) falls back to revoking the user's family on that
 * rotator; any other error is thrown (the caller answers 503). A refresh port has no older form:
 * an answer it does not version is an invalid answer, never a by-user revocation.
 */
export async function revokeRefreshTokenFamilyIfCurrent(
  env: Env,
  input: {
    tenantId: string;
    clientId: string;
    userId: string;
    lastJti: string;
    version: number;
    reason: string;
  }
): Promise<RevokeFamilyIfCurrentResponse['outcome'] | 'revoked_by_user_fallback'> {
  const port = refreshFamiliesPort(env);
  const stub: Pick<RefreshTokenRotatorRpcStub, 'revokeFamilyIfCurrentRpc'> = port
    ? refreshFamilyRpcByJti(env, input.clientId, input.lastJti, input.tenantId)
    : getRefreshTokenRotatorStubByJti(env, input.clientId, input.lastJti, input.tenantId).stub;
  let response: unknown;
  try {
    response = await stub.revokeFamilyIfCurrentRpc(
      input.userId,
      input.lastJti,
      input.version,
      input.reason
    );
  } catch (error) {
    if (port || classifyDoCallFailure(error) === 'failure') throw error;
    response = undefined;
  }
  if (provesDoCapability(response, 'v', 1)) {
    const outcome = (response as RevokeFamilyIfCurrentResponse).outcome;
    if (outcome === 'revoked' || outcome === 'absent' || outcome === 'not_current') return outcome;
    throw new Error('refresh_token_family_revocation_invalid_response');
  }
  if (port) throw new Error('refresh_token_family_revocation_invalid_response');
  await (stub as RefreshTokenRotatorRpcStub).revokeFamilyRpc(input.userId, input.reason);
  return 'revoked_by_user_fallback';
}
