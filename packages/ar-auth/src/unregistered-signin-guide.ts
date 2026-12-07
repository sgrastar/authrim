/**
 * A sign-in Flow that guides an address without an account (`unregistered_signin: guide`) instead
 * of signing it up: the email code send answers 404 `account_not_found`, creating nothing and
 * sending nothing. It applies to a sign-in only, bound to a live interaction of a `login` Flow.
 */
import type { Context } from 'hono';
import {
  createAuthContextFromHono,
  getLogger,
  loadInteractionFlowProfileRefs,
  loadAssignedServiceFlowProfileRefs,
  resolveEffectiveSettings,
  type Env,
} from '@authrim/ar-lib-core';

type AuthContext = Context<{ Bindings: Env }>;

const INTERACTION_ID = /^[A-Za-z0-9_.:-]{1,128}$/u;

/** A login never creates an account; its setting chooses an explicit guide or a private reply. */
export async function unregisteredSignInBehavior(
  c: AuthContext,
  tenantId: string,
  interactionId: string | undefined,
  hasInvitation = false
): Promise<'guide' | 'generic' | null> {
  if (!interactionId || !INTERACTION_ID.test(interactionId)) return null;
  const refs = await loadInteractionFlowProfileRefs(
    createAuthContextFromHono(c, tenantId).coreAdapter,
    tenantId,
    interactionId
  );
  if (!refs?.live || refs.flowKind !== 'login') return null;
  if (!hasInvitation && refs.signIn.unregistered === 'guide') return 'guide';
  // A Login UI login is not implicit registration either. Account creation belongs to the
  // explicitly selected registration Flow, regardless of whether an RP request is present.
  return 'generic';
}

/**
 * Whether the person can be pointed at a sign-up: the tenant has a published, enabled
 * registration Flow assigned to the same authentication surface, and shows the link between sign-in and sign-up
 * (`login-ui.auth_switch_link_enabled`). Any failure to tell is false.
 */
export async function signUpAvailableForGuide(
  c: AuthContext,
  tenantId: string,
  interactionId: string | undefined
): Promise<boolean> {
  try {
    if (!interactionId) return false;
    const db = createAuthContextFromHono(c, tenantId).coreAdapter;
    const current = await loadInteractionFlowProfileRefs(db, tenantId, interactionId);
    if (!current?.live || current.flowKind !== 'login') return false;
    const registration = await loadAssignedServiceFlowProfileRefs(
      db,
      tenantId,
      {
        clientId: current.targetType === 'oidc_client' ? current.clientId : null,
        samlSpId: current.targetType === 'saml_sp' ? current.samlSpId : null,
      },
      'registration'
    );
    if (!registration) return false;
    const settings = await resolveEffectiveSettings(c.env, 'login-ui', { tenantId });
    return settings['login-ui.auth_switch_link_enabled'] === true;
  } catch (error) {
    getLogger(c)
      .module('DIRECT-AUTH')
      .warn('Could not tell whether sign-up is available for an unregistered address', {
        action: 'unregistered_signin_guide',
        errorType: error instanceof Error ? error.name : 'unknown',
      });
    return false;
  }
}

/** The answer for an address without an account under a `guide` sign-in Flow. */
export function accountNotFoundResponse(c: AuthContext, signUpAvailable: boolean): Response {
  return c.json(
    {
      error: 'account_not_found',
      error_description: 'No account uses this address',
      sign_up_available: signUpAvailable,
    },
    404
  );
}
