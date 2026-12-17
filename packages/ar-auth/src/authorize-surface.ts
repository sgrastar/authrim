import { protocolSurface, surfaceRefusal, type Env } from '@authrim/ar-lib-core';

/** The client registration fields an authorization request is refused for when unmounted. */
export interface SurfaceCheckedClient {
  subject_type?: string;
  id_token_encrypted_response_alg?: string;
  userinfo_encrypted_response_alg?: string;
  authorization_encrypted_response_alg?: string;
  backchannel_logout_uri?: string | null;
  frontchannel_logout_uri?: string | null;
  logout_webhook_uri?: string | null;
}

/**
 * The refusal code for a client registered for a feature the runtime's declared protocol surface
 * does not mount, or null. Pairwise subjects and encrypted ID tokens, userinfo responses or
 * authorization responses cannot be produced there, nor can a sign-out be propagated to a client,
 * and handing such a client a code would only fail later (or, worse, hand it a public subject or an unencrypted token it did not register
 * for). A runtime without a declared surface mounts everything: never refused.
 */
export function refuseClientBeyondSurface(
  env: Pick<Env, 'OIDC_PROTOCOL_SURFACE'>,
  client: SurfaceCheckedClient
): string | null {
  const surface = protocolSurface(env);
  if (surface === null) return null;
  if (client.subject_type === 'pairwise') {
    const refusal = surfaceRefusal(env, 'pairwise_subject');
    if (refusal) return refusal;
    if (surface === 'malformed' || !surface.subjectTypes.includes('pairwise')) {
      return 'pairwise_subject_unavailable';
    }
  }
  if (
    client.id_token_encrypted_response_alg ||
    client.userinfo_encrypted_response_alg ||
    client.authorization_encrypted_response_alg
  ) {
    const refusal = surfaceRefusal(env, 'token_encryption');
    if (refusal) return refusal;
  }
  // A client that registered to be told when its user signs out would never be told here: a
  // sign-in whose sign-out it cannot learn of is refused rather than quietly left unpropagated.
  if (
    client.backchannel_logout_uri ||
    client.frontchannel_logout_uri ||
    client.logout_webhook_uri
  ) {
    const refusal = surfaceRefusal(env, 'logout_propagation');
    if (refusal) return refusal;
  }
  return null;
}
