import { protocolSurface, surfaceRefusal, type Env } from '@authrim/ar-lib-core';

/** The registration fields an answer is refused for when unmounted. */
export interface SurfaceCheckedClient {
  subject_type?: string;
  userinfo_encrypted_response_alg?: string;
}

/**
 * The refusal code for an app registered for something the runtime's declared protocol surface
 * does not mount, or null. A pairwise sub and an encrypted UserInfo response cannot be produced
 * there, so the app is refused rather than handed a public sub or an unencrypted answer it did
 * not register for. A runtime that declares no surface (Cloudflare) mounts everything: never
 * refused.
 */
export function clientSurfaceRefusal(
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
  if (client.userinfo_encrypted_response_alg) {
    const refusal = surfaceRefusal(env, 'token_encryption');
    if (refusal) return refusal;
  }
  return null;
}
