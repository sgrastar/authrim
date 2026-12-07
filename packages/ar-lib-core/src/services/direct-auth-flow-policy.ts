import { timingSafeEqual } from '../utils/crypto';
import type { DatabaseAdapter } from '../db/adapter';
import type { Env } from '../types/env';
import {
  loadAssignedServiceFlowProfileRefs,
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
  options: {
    managedSession?: boolean;
    requireCompleted?: boolean;
    completedSession?: { id: string; userId: string };
  } = {}
): Promise<boolean> {
  let usage: 'signup' | 'login' =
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
  const interactionId =
    signInAttemptInteractionFromMetadata(metadata) ??
    (typeof metadata.runtime_interaction_id === 'string' ? metadata.runtime_interaction_id : null);
  // Credentials must belong to an explicitly started service Flow.
  if (!interactionId) return false;
  const interaction = await loadInteractionFlowProfileRefs(db, tenantId, interactionId);
  if (interaction?.flowKind === 'registration') usage = 'signup';
  const flowKind = usage === 'signup' ? 'registration' : 'login';
  if (
    !interaction ||
    !(options.requireCompleted ? interaction?.completed : interaction?.live) ||
    interaction.flowKind !== flowKind ||
    (!options.managedSession &&
      (interaction.targetType !== 'oidc_client' ||
        interaction.clientId !== clientId ||
        interaction.samlSpId ||
        interaction.flowKind !== (usage === 'signup' ? 'registration' : 'login'))) ||
    !['login', 'registration'].includes(interaction.flowKind)
  )
    return false;
  if (options.completedSession) {
    const session = options.completedSession;
    if (
      !interaction.completed ||
      !session.id ||
      interaction.userId !== session.userId ||
      !interaction.completedSessionHash
    )
      return false;
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(`${tenantId}:${interactionId}:${session.id}`)
    );
    const hash = btoa(String.fromCharCode(...new Uint8Array(digest)))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');
    if (!timingSafeEqual(hash, interaction.completedSessionHash)) return false;
  }
  const challengeId =
    typeof metadata.authorization_challenge_id === 'string'
      ? metadata.authorization_challenge_id
      : null;
  if (interaction.authorizationChallengeId !== challengeId) return false;
  // RP credentials use only the RP definition. Login UI credentials use its explicitly assigned
  // tenant Flow, even when the interaction continues an authorization request for another RP.
  if (!options.managedSession) {
    const assigned = await loadAssignedServiceFlowProfileRefs(db, tenantId, { clientId }, flowKind);
    if (!assigned || !(await allows(assigned.methodProfileRef))) return false;
  }
  if (options.managedSession) {
    if (interaction.targetType === 'oidc_client') return false;
    const service = await loadAssignedServiceFlowProfileRefs(
      db,
      tenantId,
      {
        samlSpId: interaction.targetType === 'saml_sp' ? interaction.samlSpId : null,
      },
      flowKind
    );
    if (!service || !(await allows(service.methodProfileRef))) return false;
  }
  return allows(interaction.methodProfileRef);
}
