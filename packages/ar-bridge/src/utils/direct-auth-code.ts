import type { StoreCodeRequest } from '@authrim/ar-lib-core/durable-objects/AuthorizationCodeStore';
import type { Env, StoreChallengeRequest } from '@authrim/ar-lib-core';
import {
  buildDOInstanceName,
  getChallengeStoreByChallengeId,
  resolveEffectiveSettings,
  computeAAL,
  aalToAcr,
  sessionAssuranceEvidence,
  tier2CodeBound,
} from '@authrim/ar-lib-core';

/** A Direct Auth finish consumes both records. Keep their code, PKCE and lifetime identical. */
export async function generateAuthCode(
  env: Env,
  tenantId: string,
  userId: string,
  codeChallenge: string,
  metadata: Record<string, unknown> = {},
  binding: { dpopJkt?: string; authTime?: number; sessionData?: Record<string, unknown> } = {}
): Promise<string> {
  const clientId = metadata.client_id;
  if (typeof clientId !== 'string' || !clientId)
    throw new Error('Missing Direct Auth client binding');
  const assurance = await resolveEffectiveSettings(env, 'assurance', { tenantId });
  const evidence = sessionAssuranceEvidence(
    binding.sessionData ?? {
      amr: ['external_idp'],
      ...(metadata.upstream_acr ? { upstream_acr: metadata.upstream_acr } : {}),
    }
  );
  const provenAmr = evidence.amr.filter((method) => !evidence.unverifiedMethods?.includes(method));
  const aal = assurance['assurance.enabled'] === true ? computeAAL(evidence) : undefined;
  const acr = aal ? aalToAcr(aal) : null;
  const code = crypto.randomUUID();
  const request: StoreCodeRequest = {
    code,
    tenantId,
    clientId,
    userId,
    ttlSeconds: 60,
    redirectUri: 'https://authrim.local/direct-auth/callback',
    scope: typeof metadata.scope === 'string' ? metadata.scope : 'openid profile email',
    codeChallenge,
    codeChallengeMethod: 'S256',
    authTime: binding.authTime ?? Math.floor(Date.now() / 1000),
    ...(aal && assurance['assurance.include_in_id_token'] === true
      ? acr
        ? { acr }
        : {}
      : { acr: 'urn:mace:incommon:iap:bronze' }),
    ...(aal
      ? { aal, amr: provenAmr, assuranceAmr: provenAmr, ...(acr ? { assuranceAcr: acr } : {}) }
      : {}),
    ...(binding.dpopJkt ? { dpopJkt: binding.dpopJkt } : {}),
    // Tier 2 (D15): provenance unchanged; the code stores the read-only epoch-relative bound.
    bound: await tier2CodeBound(env, { tenantId, userId }),
  };
  if (env.AUTH_RUNTIME_PORTS) {
    const store = env.AUTH_RUNTIME_PORTS.authorizationCodes;
    if (!store) throw new Error('auth_runtime_authorization_code_store_unavailable');
    await store.store(request);
  } else {
    const id = env.AUTH_CODE_STORE.idFromName(buildDOInstanceName('auth-code', tenantId));
    await env.AUTH_CODE_STORE.get(id).storeCodeRpc(request);
  }
  const challengeStore = (await getChallengeStoreByChallengeId(env, code, tenantId)) as {
    storeChallengeRpc(input: StoreChallengeRequest): Promise<unknown>;
  };
  await challengeStore.storeChallengeRpc({
    id: `direct_auth:${code}`,
    tenantId,
    userId,
    type: 'direct_auth_code',
    challenge: codeChallenge,
    ttl: 60,
    metadata: { ...metadata, code_data: request, channel: 'browser', created_at: Date.now() },
  });
  return code;
}
