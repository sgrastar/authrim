/**
 * The OIDC protocol surface a runtime mounts. A deployment that mounts everything (Cloudflare)
 * declares none; a runtime that mounts less declares exactly what it serves, and discovery, the
 * early-check hooks and the cache keys follow that declaration.
 */

/** An HTTP endpoint a surface can mount. */
export type OidcSurfaceEndpoint =
  | 'discovery'
  | 'jwks'
  | 'webfinger'
  | 'authorization'
  | 'token'
  | 'userinfo'
  | 'end_session'
  | 'introspection'
  | 'revocation'
  | 'par'
  | 'registration'
  | 'device_authorization'
  | 'backchannel_authentication'
  | 'check_session';

/** A protocol feature a surface can leave unmounted. */
export type OidcSurfaceFeature =
  /** Fetching a client's `jwks_uri` to verify a signed request object at `/authorize`. */
  | 'client_jwks_uri'
  | 'request_uri_https'
  | 'par'
  | 'request_object_encryption'
  | 'mtls'
  | 'pairwise_subject'
  /** ID token, userinfo and JARM encryption. */
  | 'token_encryption'
  /** Front-channel, back-channel and check_session logout propagation. */
  | 'logout_propagation'
  | 'prompt_create'
  | 'dpop'
  | 'resource_indicators'
  | 'claims_parameter'
  | 'native_sso'
  | 'rar'
  | 'id_jag'
  | 'token_exchange'
  | 'dynamic_registration';

export type OidcSurfaceLogout = 'rp_initiated' | 'frontchannel' | 'backchannel';

export type OidcSurfaceSubjectType = 'public' | 'pairwise';

export interface OidcProtocolSurface {
  readonly version: 2;
  readonly endpoints: readonly OidcSurfaceEndpoint[];
  /** For example `authorization_code`, `refresh_token`. */
  readonly grantTypes: readonly string[];
  /** For example `code`. */
  readonly responseTypes: readonly string[];
  /** For example `query`, `form_post`. */
  readonly responseModes: readonly string[];
  readonly subjectTypes: readonly OidcSurfaceSubjectType[];
  readonly tokenEndpointAuthMethods: readonly string[];
  readonly requestObjects: { readonly byValue: boolean };
  readonly logout: readonly OidcSurfaceLogout[];
  /** Mounted features. A feature not listed is unmounted. */
  readonly features: readonly OidcSurfaceFeature[];
}
