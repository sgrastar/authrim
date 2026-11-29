import type { DatabaseAdapter } from '../db/adapter';
import type { Env } from '../types/env';
import {
  loadAssignedLoginFlowProfileRefs,
  loadInteractionFlowProfileRefs,
} from './flow-profile-refs';
import {
  normalizeMethodHandle,
  profileAllowsHandle,
  readAuthenticationProfile,
} from './registration/authentication-profile';
import { signInAttemptInteractionFromMetadata } from './sign-in-attempts';

/** The artifact, never a token request's method/profile fields, identifies its authentication. */
export async function directAuthFlowAllowsMethod(
  env: Env,
  db: DatabaseAdapter,
  tenantId: string,
  clientId: string,
  metadata: Record<string, unknown>,
  options: { managedSession?: boolean } = {}
): Promise<boolean> {
  const usage =
    metadata.method === 'passkey_signup' || metadata.usage === 'signup' ? 'signup' : 'login';
  const rawMethod = metadata.method;
  let handle = typeof rawMethod === 'string' ? rawMethod : '';
  if (handle === 'passkey_signup') handle = 'passkey';
  if (handle === 'email_code' || handle === 'email_otp' || handle === 'email_verification_protocol')
    handle = 'mail_otp';
  if (handle === 'external_idp') {
    handle = '';
    for (const key of ['provider_slug', 'provider_id', 'provider']) {
      if (typeof metadata[key] === 'string' && metadata[key]) {
        handle = normalizeMethodHandle(metadata[key]);
        break;
      }
    }
  }
  const handles =
    rawMethod === 'external_idp'
      ? ['provider_id', 'provider_slug', 'provider'].flatMap((key) =>
          typeof metadata[key] === 'string' && metadata[key]
            ? [normalizeMethodHandle(metadata[key])]
            : []
        )
      : [handle];
  const allows = async (ref: string) => {
    if (ref !== 'default' && !handle) return false;
    const profile = await readAuthenticationProfile(env, tenantId, ref);
    return handles.every((candidate) => profileAllowsHandle(profile, candidate, usage));
  };
  // Omitting the interaction must not bypass the app's assigned sign-in profile. Intersect it
  // with a named interaction, so another, wider interaction cannot broaden this app's methods.
  if (usage === 'login') {
    const assigned = await loadAssignedLoginFlowProfileRefs(db, tenantId, { clientId });
    if (assigned && !(await allows(assigned.methodProfileRef))) return false;
  }
  const interactionId =
    signInAttemptInteractionFromMetadata(metadata) ??
    (typeof metadata.runtime_interaction_id === 'string' ? metadata.runtime_interaction_id : null);
  if (!interactionId) return true;
  const interaction = await loadInteractionFlowProfileRefs(db, tenantId, interactionId);
  if (
    !interaction?.live ||
    (!options.managedSession &&
      (interaction.clientId !== clientId ||
        interaction.samlSpId ||
        interaction.flowKind !== (usage === 'signup' ? 'registration' : 'login'))) ||
    !['login', 'registration'].includes(interaction.flowKind)
  )
    return false;
  const challengeId =
    typeof metadata.authorization_challenge_id === 'string'
      ? metadata.authorization_challenge_id
      : null;
  if (interaction.authorizationChallengeId !== challengeId) return false;
  // A managed Login UI client can run another RP's OIDC/SAML or registration Flow. Its
  // interaction was bound to the artifact at start. Keep both the credential client's assigned
  // restriction above and the service's current assignment; never mistake the Login UI client
  // ID for the service ID or let a wider interaction broaden either policy.
  if (options.managedSession && usage === 'login') {
    const assigned = await loadAssignedLoginFlowProfileRefs(db, tenantId, {
      clientId: interaction.clientId,
      samlSpId: interaction.samlSpId,
    });
    if (assigned && !(await allows(assigned.methodProfileRef))) return false;
  }
  return allows(interaction.methodProfileRef);
}
