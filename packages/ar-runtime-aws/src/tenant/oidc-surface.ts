/**
 * The OIDC protocol surface the AWS tenant runtime declares (`Env.OIDC_PROTOCOL_SURFACE`), per
 * runtime stage. Discovery advertises only what is listed, and every early check refuses what is
 * not. A stage without a row here has no surface yet: asking for it throws, so a deployment that
 * names such a stage cannot start serving.
 */
import type { OidcProtocolSurface } from '@authrim/ar-lib-core/types/oidc-protocol-surface';
import { AWS_RUNTIME_STAGE, type AwsRuntimeStage } from '../stage';

export const OIDC_PROTOCOL_SURFACE_INVALID = 'oidc_protocol_surface_invalid';

function frozen(surface: OidcProtocolSurface): OidcProtocolSurface {
  return Object.freeze({
    version: surface.version,
    endpoints: Object.freeze([...surface.endpoints]),
    grantTypes: Object.freeze([...surface.grantTypes]),
    responseTypes: Object.freeze([...surface.responseTypes]),
    responseModes: Object.freeze([...surface.responseModes]),
    subjectTypes: Object.freeze([...surface.subjectTypes]),
    tokenEndpointAuthMethods: Object.freeze([...surface.tokenEndpointAuthMethods]),
    requestObjects: Object.freeze({ byValue: surface.requestObjects.byValue }),
    logout: Object.freeze([...surface.logout]),
    features: Object.freeze([...surface.features]),
  });
}

/** Metadata and keys only: no authorization, token or logout endpoint, no optional feature. */
const METADATA_ONLY = frozen({
  version: 2,
  endpoints: ['discovery', 'jwks', 'webfinger'],
  grantTypes: [],
  responseTypes: [],
  responseModes: [],
  subjectTypes: ['public'],
  tokenEndpointAuthMethods: [],
  requestObjects: { byValue: false },
  logout: [],
  features: [],
});

/**
 * First sign-in: authorization code with PKCE (S256), the ID token and access token at the token
 * endpoint, userinfo and RP-initiated logout. No refresh token (so no `refresh_token` grant and
 * no `offline_access`), no implicit or hybrid response, no PAR or `request_uri`, no request
 * object encryption, no pairwise subjects, no token encryption, no logout propagation, no
 * mTLS. A request object by value is accepted (its signature checked against inline client
 * keys only); `jwks_uri` is never fetched.
 */
const CODE_SIGN_IN = frozen({
  version: 2,
  endpoints: [
    'discovery',
    'jwks',
    'webfinger',
    'authorization',
    'token',
    'userinfo',
    'end_session',
  ],
  grantTypes: ['authorization_code'],
  responseTypes: ['code'],
  responseModes: ['query', 'form_post'],
  subjectTypes: ['public'],
  tokenEndpointAuthMethods: [
    'client_secret_basic',
    'client_secret_post',
    'client_secret_jwt',
    'private_key_jwt',
    'none',
  ],
  requestObjects: { byValue: true },
  logout: ['rp_initiated'],
  features: ['dpop', 'resource_indicators'],
});

/**
 * Code sign-in with the token lifecycle: everything code sign-in mounts, plus the refresh token
 * grant (a code granted with `offline_access` issues a refresh token, rotated at each refresh),
 * token revocation (`/revoke`, and its batch form), token introspection (`/introspect`) and
 * `prompt=create` sign-up initiation. A refresh never fetches anything externally.
 */
const TOKEN_LIFECYCLE = frozen({
  ...CODE_SIGN_IN,
  endpoints: [...CODE_SIGN_IN.endpoints, 'revocation', 'introspection'],
  grantTypes: ['authorization_code', 'refresh_token'],
  features: [...CODE_SIGN_IN.features, 'prompt_create'],
});

export const AWS_OIDC_SURFACE_BY_STAGE: Readonly<
  Partial<Record<AwsRuntimeStage, OidcProtocolSurface>>
> = Object.freeze({
  A: METADATA_ONLY,
  // The login UI's public reads served from this stage are not protocol endpoints: the surface
  // stays metadata only until sign-in itself is served.
  B1: METADATA_ONLY,
  // Passkey enrolment through an administrator's link is not a protocol endpoint either.
  B2: METADATA_ONLY,
  C: CODE_SIGN_IN,
  D: TOKEN_LIFECYCLE,
});

/** The surface of `stage` (default: the stage this build serves); throws when it has none. */
export function awsOidcSurface(stage: AwsRuntimeStage = AWS_RUNTIME_STAGE): OidcProtocolSurface {
  const surface = AWS_OIDC_SURFACE_BY_STAGE[stage];
  if (!surface) throw new Error(OIDC_PROTOCOL_SURFACE_INVALID);
  return surface;
}
