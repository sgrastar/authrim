import {
  registerSessionClientInStore,
  requiredEffect,
  RuntimePortUnavailableError,
  type Env,
} from '@authrim/ar-lib-core';

/** What a session-client registration records: the session, the app and the sid it was given. */
export interface SessionClientAlias {
  sessionId: string;
  clientId: string;
  oidcSid?: string;
  /** The sub the app receives, so a logout token names the user as the app knows them. */
  oidcSub?: string;
}

/**
 * Record a session's app and its sid alias where that record is required (a runtime with ports:
 * logout finds the session by it, so a token is not returned without it). Returns null once it is
 * recorded, or the error description of the 503 to answer.
 */
export async function recordRequiredSidAlias(
  env: Env,
  tenantId: string,
  alias: SessionClientAlias
): Promise<string | null> {
  try {
    await requiredEffect(env, 'oidc_sid_alias', () =>
      registerSessionClientInStore(env, tenantId, {
        session_id: alias.sessionId,
        client_id: alias.clientId,
        ...(alias.oidcSid ? { oidc_sid: alias.oidcSid } : {}),
        ...(alias.oidcSub ? { oidc_sub: alias.oidcSub } : {}),
      })
    );
    return null;
  } catch (error) {
    return error instanceof RuntimePortUnavailableError ? error.code : 'oidc_sid_alias_unavailable';
  }
}
