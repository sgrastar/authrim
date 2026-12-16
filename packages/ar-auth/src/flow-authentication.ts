import type { RuntimeChallengeStore } from './flow-authentication-context';
import type { Context, MiddlewareHandler } from 'hono';
import {
  admitGrant,
  buildDOInstanceName,
  createAuthContextFromHono,
  getChallengeStoreByChallengeId,
  getSessionStoreBySessionId,
  getTenantIdFromContext,
  signInAttemptInteractionFromMetadata,
  validateDPoPProof,
  type Env,
  type Session,
} from '@authrim/ar-lib-core';
import type { StoreCodeRequest } from '@authrim/ar-lib-core/durable-objects/AuthorizationCodeStore';
import { createDirectManagedSession, validateDirectAuthClient } from './direct-auth';

import { FLOW_AUTHORIZATION_HEADER, FLOW_SESSION_CONTEXT } from './flow-authentication-context';
export { FLOW_AUTHORIZATION_HEADER, FLOW_SESSION_CONTEXT } from './flow-authentication-context';
const DIRECT_REDIRECT_URI = 'https://authrim.local/direct-auth/callback';
type AuthContext = Context<{ Bindings: Env }>;
type FlowGrant = {
  id: string;
  userId: string;
  expiresAt: number;
  metadata: {
    interaction_id: string;
    client_id: string;
    session_id: string;
    final_artifact: string;
    dpop_jkt?: string;
  };
};

function failure(
  c: AuthContext,
  error: string,
  description: string,
  status: 400 | 401 | 403 | 409 | 503
) {
  c.header('Cache-Control', 'no-store');
  return c.json({ error, error_description: description }, status);
}

function sameSecret(expected: string, actual: unknown): boolean {
  if (typeof actual !== 'string' || actual.length !== expected.length) return false;
  let difference = 0;
  for (let i = 0; i < expected.length; i++)
    difference |= expected.charCodeAt(i) ^ actual.charCodeAt(i);
  return difference === 0;
}

async function proofFor(c: AuthContext, clientId: string, tenantId: string, token?: string) {
  const proof = c.req.header('DPoP');
  if (!proof) return null;
  return validateDPoPProof(proof, c.req.method, c.req.url, token, c.env, clientId, tenantId);
}

/**
 * The proof bound of a Direct Auth artifact: `null` without one; `'malformed'` when it is not a
 * positive safe integer or differs from the bound its code stored.
 */
function flowProofBound(
  metadata: Record<string, unknown>,
  codeData: StoreCodeRequest
): number | null | 'malformed' {
  if (!Object.prototype.hasOwnProperty.call(metadata, 'proof_bound_at_ms')) return null;
  const bound = metadata.proof_bound_at_ms;
  if (typeof bound !== 'number' || !Number.isSafeInteger(bound) || bound < 1) return 'malformed';
  if (codeData.bound?.kind === 'bound' && codeData.bound.ms !== bound) return 'malformed';
  return bound;
}

/** Only Runtime routes understand this credential. It is neither an OP session ID nor an RP token. */
export const flowAuthenticationMiddleware: MiddlewareHandler<{ Bindings: Env }> = async (
  c,
  next
) => {
  const authorization = c.req.header(FLOW_AUTHORIZATION_HEADER);
  if (!authorization) return next();
  if (!authorization.startsWith('flow_auth:') || authorization.length > 128)
    return failure(
      c,
      'invalid_flow_authorization',
      'Flow authentication is invalid or expired.',
      401
    );
  const tenantId = getTenantIdFromContext(c);
  let verifiedGrant: FlowGrant;
  try {
    const path = new URL(c.req.url).pathname;
    const component = path.match(/\/interactions\/([^/]+)/u)?.[1];
    const body: unknown = component === 'start' ? await c.req.json() : null;
    const interactionId =
      component === 'start'
        ? (body as { resume_interaction_id?: unknown } | null)?.resume_interaction_id
        : component
          ? decodeURIComponent(component)
          : null;
    if (typeof interactionId !== 'string')
      return failure(
        c,
        'invalid_flow_authorization',
        'A Flow credential can only resume its own interaction.',
        401
      );
    const store = (await getChallengeStoreByChallengeId(
      c.env,
      authorization,
      tenantId
    )) as RuntimeChallengeStore;
    const record = await store.getChallengeRpc(authorization);
    if (
      !record ||
      record.type !== 'flow_authentication' ||
      record.consumed ||
      record.expiresAt <= Date.now() ||
      record.tenantId !== tenantId ||
      record.metadata?.interaction_id !== interactionId ||
      typeof record.metadata.session_id !== 'string' ||
      typeof record.metadata.client_id !== 'string' ||
      typeof record.metadata.final_artifact !== 'string' ||
      (record.metadata.dpop_jkt !== undefined && typeof record.metadata.dpop_jkt !== 'string')
    ) {
      return failure(
        c,
        'invalid_flow_authorization',
        'Flow authentication is invalid or expired.',
        401
      );
    }
    const grant: FlowGrant = {
      id: record.id,
      userId: record.userId,
      expiresAt: record.expiresAt,
      metadata: {
        interaction_id: interactionId,
        client_id: record.metadata.client_id,
        session_id: record.metadata.session_id,
        final_artifact: record.metadata.final_artifact,
        ...(typeof record.metadata.dpop_jkt === 'string'
          ? { dpop_jkt: record.metadata.dpop_jkt }
          : {}),
      },
    };
    if (grant.metadata.dpop_jkt) {
      const proof = await proofFor(c, grant.metadata.client_id, tenantId, authorization);
      if (!proof?.valid || proof.jkt !== grant.metadata.dpop_jkt) {
        return failure(
          c,
          'invalid_dpop_proof',
          'The Flow credential requires its bound DPoP key.',
          401
        );
      }
    }
    const db = createAuthContextFromHono(c, tenantId).coreAdapter;
    const interaction = await db.queryOne<{
      client_id: string | null;
      user_id: string | null;
      state: string;
      expires_at: number;
    }>(
      'SELECT client_id,user_id,state,expires_at FROM flow_interactions WHERE tenant_id=? AND id=?',
      [tenantId, interactionId]
    );
    if (
      !interaction ||
      interaction.client_id !== grant.metadata.client_id ||
      !['active', 'created', 'completed'].includes(interaction.state) ||
      interaction.expires_at <= Date.now() / 1000 ||
      (interaction.user_id && interaction.user_id !== grant.userId)
    ) {
      return failure(
        c,
        'invalid_flow_authorization',
        'Flow authentication does not match this interaction.',
        401
      );
    }
    const { stub } = getSessionStoreBySessionId(c.env, grant.metadata.session_id, tenantId);
    const session = (await stub.getSessionRpc(grant.metadata.session_id)) as Session | null;
    if (
      !session ||
      session.expiresAt <= Date.now() ||
      session.userId !== grant.userId ||
      session.data?.flow_authentication !== interactionId ||
      session.data.client_id !== grant.metadata.client_id
    ) {
      return failure(c, 'invalid_flow_authorization', 'Flow authentication has expired.', 401);
    }
    c.set(FLOW_SESSION_CONTEXT, session);
    verifiedGrant = grant;
  } catch {
    return failure(c, 'temporarily_unavailable', 'Flow authentication could not be verified.', 503);
  }
  await next();
  if (c.res.status !== 200 || !c.res.headers.get('Content-Type')?.includes('application/json'))
    return;
  const response = await c.res.json<Record<string, unknown>>();
  const result = response.interaction as { id?: string; state?: string } | undefined;
  if (result?.id === verifiedGrant.metadata.interaction_id && result.state === 'completed') {
    const remaining = Math.floor((verifiedGrant.expiresAt - Date.now()) / 1000);
    if (remaining <= 0)
      return failure(c, 'invalid_flow_authorization', 'Flow authentication has expired.', 403);
    response.authentication = {
      direct_auth_artifact: verifiedGrant.metadata.final_artifact,
      expires_in: remaining,
    };
  }
  c.res = new Response(JSON.stringify(response), { status: c.res.status, headers: c.res.headers });
};

async function flowCredential(
  c: AuthContext,
  interactionId: string,
  artifact: string,
  verifier: string
): Promise<string> {
  if (!c.env.FLOW_RUNTIME_HMAC_SECRET) throw new Error('flow_runtime_secret_missing');
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(c.env.FLOW_RUNTIME_HMAC_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(
      JSON.stringify([getTenantIdFromContext(c), interactionId, artifact, verifier])
    )
  );
  return `flow_auth:${Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/** Redeem a credential proof into one bounded Flow. No browser session or RP token is returned. */
export async function loginRuntimeAuthenticateHandler(c: AuthContext) {
  const tenantId = getTenantIdFromContext(c);
  const interactionId = c.req.param('interaction_id');
  const body = await c.req
    .json<{
      client_id?: string;
      direct_auth_artifact?: string;
      code_verifier?: string;
      contract_hash?: string;
      signature?: string;
      channel?: string;
      provider_id?: string;
    }>()
    .catch(() => null);
  if (
    !body ||
    typeof body.client_id !== 'string' ||
    !body.client_id ||
    body.client_id.length > 128 ||
    typeof body.direct_auth_artifact !== 'string' ||
    !body.direct_auth_artifact ||
    body.direct_auth_artifact.length > 128 ||
    typeof body.code_verifier !== 'string' ||
    !/^[A-Za-z0-9._~-]{43,128}$/.test(body.code_verifier) ||
    !interactionId
  ) {
    return failure(
      c,
      'invalid_request',
      'Client, credential proof, PKCE and interaction are required.',
      400
    );
  }
  try {
    const db = createAuthContextFromHono(c, tenantId).coreAdapter;
    const interaction = await db.queryOne<{
      client_id: string | null;
      user_id: string | null;
      state: string;
      expires_at: number;
      contract_hash: string;
      signature: string;
      current_step_id: string | null;
    }>(
      'SELECT client_id,user_id,state,expires_at,contract_hash,signature,current_step_id FROM flow_interactions WHERE tenant_id=? AND id=?',
      [tenantId, interactionId]
    );
    if (
      !interaction ||
      !['active', 'created'].includes(interaction.state) ||
      interaction.expires_at <= Date.now() / 1000 ||
      interaction.client_id !== body.client_id ||
      !sameSecret(interaction.contract_hash, body.contract_hash) ||
      !sameSecret(interaction.signature, body.signature)
    ) {
      return failure(
        c,
        'invalid_flow_authorization',
        'The credential proof must answer the current RP Flow contract.',
        403
      );
    }
    const clientValidation = await validateDirectAuthClient(
      c,
      body.client_id,
      'browser',
      c.req.raw.headers.get('Origin')
    );
    if (!clientValidation.valid)
      return (
        clientValidation.errorResponse ??
        failure(c, 'invalid_client', 'The direct authentication client is unavailable.', 403)
      );
    const authorization = await flowCredential(
      c,
      interactionId,
      body.direct_auth_artifact,
      body.code_verifier
    );
    const grantStore = (await getChallengeStoreByChallengeId(
      c.env,
      authorization,
      tenantId
    )) as RuntimeChallengeStore;
    const existing = await grantStore.getChallengeRpc(authorization);
    if (
      existing &&
      existing.type === 'flow_authentication' &&
      !existing.consumed &&
      existing.expiresAt > Date.now() &&
      existing.tenantId === tenantId &&
      existing.metadata?.interaction_id === interactionId &&
      existing.metadata.client_id === body.client_id &&
      existing.metadata.channel === body.channel &&
      existing.metadata.request_provider_id === body.provider_id &&
      (!interaction.user_id || interaction.user_id === existing.userId)
    ) {
      if (existing.metadata.dpop_jkt) {
        const retryProof = await proofFor(c, body.client_id, tenantId);
        if (!retryProof?.valid || retryProof.jkt !== existing.metadata.dpop_jkt)
          return failure(
            c,
            'invalid_dpop_proof',
            'Flow recovery requires its bound DPoP key.',
            401
          );
      }
      const { stub } = getSessionStoreBySessionId(
        c.env,
        existing.metadata.session_id as string,
        tenantId
      );
      const session = (await stub.getSessionRpc(
        existing.metadata.session_id as string
      )) as Session | null;
      if (
        !session ||
        session.expiresAt <= Date.now() ||
        session.userId !== existing.userId ||
        session.data?.flow_authentication !== interactionId ||
        session.data.client_id !== body.client_id
      )
        return failure(c, 'invalid_grant', 'Flow authentication has expired.', 403);
      const remaining = Math.floor((existing.expiresAt - Date.now()) / 1000);
      if (remaining <= 0)
        return failure(c, 'invalid_grant', 'Flow authentication has expired.', 403);
      c.header('Cache-Control', 'no-store');
      return c.json({
        flow_authorization: authorization,
        expires_in: remaining,
      });
    }
    const source = (await getChallengeStoreByChallengeId(
      c.env,
      body.direct_auth_artifact,
      tenantId
    )) as RuntimeChallengeStore;
    const artifact = await source.getChallengeRpc(`direct_auth:${body.direct_auth_artifact}`);
    const metadata = artifact?.metadata;
    const named =
      metadata &&
      (signInAttemptInteractionFromMetadata(metadata) ?? metadata.runtime_interaction_id);
    const codeData = metadata?.code_data as StoreCodeRequest | undefined;
    if (
      !artifact ||
      artifact.type !== 'direct_auth_code' ||
      artifact.consumed ||
      artifact.expiresAt <= Date.now() ||
      artifact.tenantId !== tenantId ||
      metadata?.client_id !== body.client_id ||
      named !== interactionId ||
      !codeData ||
      codeData.clientId !== body.client_id ||
      codeData.userId !== artifact.userId ||
      codeData.tenantId !== tenantId ||
      codeData.redirectUri !== DIRECT_REDIRECT_URI ||
      (interaction.user_id && interaction.user_id !== artifact.userId)
    ) {
      return failure(
        c,
        'invalid_grant',
        'The credential proof does not belong to this RP interaction.',
        403
      );
    }
    const proof = await proofFor(c, body.client_id, tenantId);
    if (
      (c.req.header('DPoP') && !proof?.valid) ||
      (codeData.dpopJkt && proof?.jkt !== codeData.dpopJkt)
    ) {
      return failure(
        c,
        'invalid_dpop_proof',
        'The credential proof requires its bound DPoP key.',
        401
      );
    }
    // The original proof bound (§4.7, §4.8): admitted before the session, carried unchanged into
    // the session (exact mode) and the final code, and admitted again before publication. An
    // artifact without one (pre-A0, or a Tier-2 method) is handled as before.
    const proofBound = flowProofBound(metadata ?? {}, codeData);
    if (proofBound === 'malformed')
      return failure(c, 'invalid_grant', 'The credential proof has an invalid grant bound.', 403);
    if (proofBound !== null) {
      const admitted = await admitGrant(c.env, {
        tenantId,
        userId: artifact.userId,
        boundAtMs: proofBound,
      });
      if (admitted.outcome === 'unavailable')
        return failure(c, 'temporarily_unavailable', 'The account state is unavailable.', 503);
      if (admitted.outcome === 'deny')
        return failure(c, 'invalid_grant', 'The credential proof is no longer valid.', 403);
    }
    const authenticated = await createDirectManagedSession(c, {
      interactionId,
      ...(proofBound !== null ? { proofBoundAtMs: proofBound } : {}),
    });
    if (authenticated.status !== 200) return authenticated;
    const established = await authenticated.json<{
      session_id: string;
      user_id: string;
      expires_in: number;
      revocation_bound_at_ms?: number;
    }>();
    // The final code's bound: the proof's (no max), else the session's own registration.
    const finalBound =
      proofBound ??
      (typeof established.revocation_bound_at_ms === 'number' &&
      Number.isSafeInteger(established.revocation_bound_at_ms) &&
      established.revocation_bound_at_ms > 0
        ? established.revocation_bound_at_ms
        : null);
    const withdraw = async () => {
      const { stub } = getSessionStoreBySessionId(c.env, established.session_id, tenantId);
      await stub.invalidateSessionRpc(established.session_id).catch(() => undefined);
    };
    const claimed = await db.execute(
      `UPDATE flow_interactions SET user_id=? WHERE tenant_id=? AND id=? AND state IN ('created','active') AND expires_at>? AND current_step_id=? AND (user_id IS NULL OR user_id=?)`,
      [
        established.user_id,
        tenantId,
        interactionId,
        Date.now() / 1000,
        interaction.current_step_id,
        established.user_id,
      ]
    );
    if (claimed.rowsAffected !== 1)
      return failure(c, 'flow_conflict', 'The Flow has changed; resume it before continuing.', 409);
    const ttl = Math.floor(
      Math.min(interaction.expires_at - Date.now() / 1000, established.expires_in)
    );
    if (ttl <= 0) return failure(c, 'invalid_grant', 'The Flow authentication has expired.', 403);
    const finalArtifact = crypto.randomUUID();
    const { bound: _sourceBound, ...sourceCode } = codeData;
    const pending: StoreCodeRequest = {
      ...sourceCode,
      code: finalArtifact,
      ttlSeconds: ttl,
      ...(proof?.jkt ? { dpopJkt: proof.jkt } : {}),
      ...(finalBound !== null ? { bound: { kind: 'bound', ms: finalBound } } : {}),
    };
    if (proofBound !== null) {
      const rechecked = await admitGrant(c.env, {
        tenantId,
        userId: established.user_id,
        boundAtMs: proofBound,
      });
      if (rechecked.outcome !== 'allow') {
        await withdraw();
        return rechecked.outcome === 'unavailable'
          ? failure(c, 'temporarily_unavailable', 'The account state is unavailable.', 503)
          : failure(c, 'invalid_grant', 'The credential proof is no longer valid.', 403);
      }
    }
    if (c.env.AUTH_RUNTIME_PORTS) {
      const codes = c.env.AUTH_RUNTIME_PORTS.authorizationCodes;
      if (!codes) throw new Error('auth_runtime_authorization_code_store_unavailable');
      await codes.store(pending);
    } else {
      const id = c.env.AUTH_CODE_STORE.idFromName(buildDOInstanceName('auth-code', tenantId));
      await c.env.AUTH_CODE_STORE.get(id).storeCodeRpc(pending);
    }
    const finalStore = (await getChallengeStoreByChallengeId(
      c.env,
      finalArtifact,
      tenantId
    )) as RuntimeChallengeStore;
    await finalStore.storeChallengeRpc({
      id: `direct_auth:${finalArtifact}`,
      tenantId,
      type: 'direct_auth_code',
      userId: established.user_id,
      challenge: artifact.challenge,
      ttl,
      metadata: {
        ...metadata,
        code_data: pending,
        flow_final_artifact: true,
        flow_session_id: established.session_id,
        transaction_id: interactionId,
      },
    });
    await grantStore.storeChallengeRpc({
      id: authorization,
      tenantId,
      type: 'flow_authentication',
      userId: established.user_id,
      challenge: authorization,
      ttl,
      metadata: {
        interaction_id: interactionId,
        client_id: body.client_id,
        session_id: established.session_id,
        final_artifact: finalArtifact,
        channel: body.channel,
        ...(body.provider_id ? { request_provider_id: body.provider_id } : {}),
        ...(proof?.jkt ? { dpop_jkt: proof.jkt } : {}),
      },
    });
    c.header('Cache-Control', 'no-store');
    return c.json({ flow_authorization: authorization, expires_in: ttl });
  } catch {
    return failure(
      c,
      'temporarily_unavailable',
      'Flow authentication could not be established.',
      503
    );
  }
}
