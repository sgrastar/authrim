import type { RuntimeChallengeStore } from './flow-authentication-context';
import type { Context } from 'hono';
import {
  createAuthContextFromHono,
  isManagedLoginUiClient,
  getChallengeStoreByChallengeId,
  SIGN_IN_ATTEMPT_INTERACTION_HEADER,
  type Env,
} from '@authrim/ar-lib-core';
import { directAuthFlowAllowsMethod } from '@authrim/ar-lib-core/services/direct-auth-flow-policy';

/** Reauthentication is an existing server-issued challenge, never an RP Flow fallback. */
export async function isManagedLoginUiReauthentication(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  clientId: string,
  challengeId?: string
): Promise<boolean> {
  if (
    !challengeId ||
    !(await isManagedLoginUiClient(
      createAuthContextFromHono(c, tenantId).coreAdapter,
      tenantId,
      clientId
    ))
  )
    return false;
  const store = (await getChallengeStoreByChallengeId(
    c.env,
    challengeId,
    tenantId
  )) as RuntimeChallengeStore;
  const challenge = await store.getChallengeRpc(challengeId);
  return (
    !!challenge &&
    challenge.tenantId === tenantId &&
    challenge.type === 'reauth' &&
    !challenge.consumed &&
    challenge.expiresAt > Date.now() &&
    typeof (challenge.metadata?.sessionUserId ?? challenge.userId) === 'string' &&
    (challenge.metadata?.sessionUserId ?? challenge.userId) !== 'anonymous'
  );
}

/** RP credentials are a step of an explicitly started service Flow. */
export async function requireDirectServiceFlow(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  clientId: string,
  method: string,
  authorizationChallengeId?: string,
  interactionId?: string
): Promise<Response | null> {
  const named = interactionId ?? c.req.header(SIGN_IN_ATTEMPT_INTERACTION_HEADER);
  if (!named && method !== 'passkey_signup' && authorizationChallengeId) {
    try {
      if (await isManagedLoginUiReauthentication(c, tenantId, clientId, authorizationChallengeId))
        return null;
    } catch {
      /* The ordinary explicit Flow path fails closed below. */
    }
  }
  if (!named)
    return c.json(
      {
        error: 'flow_interaction_required',
        error_description: 'Start the configured service Flow before authenticating.',
      },
      409
    );
  try {
    const db = createAuthContextFromHono(c, tenantId).coreAdapter;
    const managedSession = await isManagedLoginUiClient(db, tenantId, clientId);
    const allowed = await directAuthFlowAllowsMethod(
      c.env,
      db,
      tenantId,
      clientId,
      {
        method,
        runtime_interaction_id: named,
        authorization_challenge_id: authorizationChallengeId,
      },
      { managedSession }
    );
    return allowed
      ? null
      : c.json(
          {
            error: 'service_flow_not_allowed',
            error_description: 'The configured service Flow does not allow this authentication.',
          },
          403
        );
  } catch {
    return c.json(
      {
        error: 'temporarily_unavailable',
        error_description: 'Service Flow settings are temporarily unavailable.',
      },
      503
    );
  }
}
