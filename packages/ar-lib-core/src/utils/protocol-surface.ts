/**
 * The OIDC protocol surface a deployment mounts.
 *
 * Cloudflare sets no surface: everything is mounted, every early-check hook is a no-op and the
 * digest is a constant (the no-op contract). A runtime that mounts less sets
 * `Env.OIDC_PROTOCOL_SURFACE`; its hooks then refuse what is not mounted before any work, and
 * the digest keys every cache whose content depends on the surface (discovery).
 */

import { createLogger } from './logger';
import type {
  OidcProtocolSurface,
  OidcSurfaceEndpoint,
  OidcSurfaceFeature,
  OidcSurfaceLogout,
  OidcSurfaceSubjectType,
} from '../types/oidc-protocol-surface';

const KNOWN_ENDPOINTS: ReadonlySet<string> = new Set<OidcSurfaceEndpoint>([
  'discovery',
  'jwks',
  'webfinger',
  'authorization',
  'token',
  'userinfo',
  'end_session',
  'introspection',
  'revocation',
  'par',
  'registration',
  'device_authorization',
  'backchannel_authentication',
  'check_session',
]);

const KNOWN_FEATURES: ReadonlySet<string> = new Set<OidcSurfaceFeature>([
  'client_jwks_uri',
  'request_uri_https',
  'par',
  'request_object_encryption',
  'mtls',
  'pairwise_subject',
  'token_encryption',
  'logout_propagation',
  'prompt_create',
  'dpop',
  'resource_indicators',
  'claims_parameter',
  'native_sso',
  'rar',
  'id_jag',
  'token_exchange',
  'dynamic_registration',
]);

const KNOWN_GRANT_TYPES: ReadonlySet<string> = new Set([
  'authorization_code',
  'refresh_token',
  'implicit',
  'client_credentials',
  'urn:ietf:params:oauth:grant-type:device_code',
  'urn:openid:params:grant-type:ciba',
  'urn:ietf:params:oauth:grant-type:token-exchange',
  'urn:ietf:params:oauth:grant-type:jwt-bearer',
]);

const KNOWN_RESPONSE_TYPES: ReadonlySet<string> = new Set([
  'code',
  'token',
  'id_token',
  'id_token token',
  'code id_token',
  'code token',
  'code id_token token',
  'none',
]);

const KNOWN_RESPONSE_MODES: ReadonlySet<string> = new Set([
  'query',
  'fragment',
  'form_post',
  'jwt',
  'query.jwt',
  'fragment.jwt',
  'form_post.jwt',
]);

const KNOWN_SUBJECT_TYPES: ReadonlySet<string> = new Set<OidcSurfaceSubjectType>([
  'public',
  'pairwise',
]);

const KNOWN_AUTH_METHODS: ReadonlySet<string> = new Set([
  'none',
  'client_secret_basic',
  'client_secret_post',
  'client_secret_jwt',
  'private_key_jwt',
  'tls_client_auth',
  'self_signed_tls_client_auth',
  'attest_jwt_client_auth',
]);

const KNOWN_LOGOUT: ReadonlySet<string> = new Set<OidcSurfaceLogout>([
  'rp_initiated',
  'frontchannel',
  'backchannel',
]);

/** Features whose refusal code is not simply `<feature>_unavailable`. */
const UNAVAILABLE_CODE_OVERRIDES: Partial<Record<OidcSurfaceFeature, string>> = {
  request_uri_https: 'request_uri_unavailable',
};

function unavailableCode(feature: OidcSurfaceFeature): string {
  return UNAVAILABLE_CODE_OVERRIDES[feature] ?? `${feature}_unavailable`;
}

const log = createLogger().module('PROTOCOL-SURFACE');

/** A declared surface that is not well formed: everything counts as unmounted. */
const MALFORMED = 'malformed' as const;

/** Each declared surface object is parsed once (env bindings live as long as the isolate). */
const parsed = new WeakMap<object, OidcProtocolSurface | typeof MALFORMED>();

type SurfaceEnv = { OIDC_PROTOCOL_SURFACE?: OidcProtocolSurface };

function isListOf(value: unknown, known: ReadonlySet<string>): boolean {
  return (
    Array.isArray(value) &&
    (value as unknown[]).every((member) => typeof member === 'string' && known.has(member))
  );
}

/** A declaration that mounts something without the feature that backs it contradicts itself. */
function isConsistent(surface: OidcProtocolSurface): boolean {
  const has = (feature: OidcSurfaceFeature) => surface.features.includes(feature);
  if (surface.subjectTypes.includes('pairwise') && !has('pairwise_subject')) return false;
  if (
    (surface.tokenEndpointAuthMethods.includes('tls_client_auth') ||
      surface.tokenEndpointAuthMethods.includes('self_signed_tls_client_auth')) &&
    !has('mtls')
  ) {
    return false;
  }
  if (
    (surface.logout.includes('frontchannel') ||
      surface.logout.includes('backchannel') ||
      surface.endpoints.includes('check_session')) &&
    !has('logout_propagation')
  ) {
    return false;
  }
  if (surface.endpoints.includes('par') && !has('par')) return false;
  if (surface.endpoints.includes('registration') && !has('dynamic_registration')) return false;
  if (
    surface.grantTypes.includes('urn:ietf:params:oauth:grant-type:token-exchange') &&
    !has('token_exchange')
  ) {
    return false;
  }
  return true;
}

function isWellFormed(surface: object): surface is OidcProtocolSurface {
  return hasValidShape(surface) && isConsistent(surface);
}

function hasValidShape(surface: object): surface is OidcProtocolSurface {
  const candidate = surface as Record<string, unknown>;
  const requestObjects = candidate.requestObjects as { byValue?: unknown } | null | undefined;
  return (
    candidate.version === 2 &&
    isListOf(candidate.endpoints, KNOWN_ENDPOINTS) &&
    isListOf(candidate.grantTypes, KNOWN_GRANT_TYPES) &&
    isListOf(candidate.responseTypes, KNOWN_RESPONSE_TYPES) &&
    isListOf(candidate.responseModes, KNOWN_RESPONSE_MODES) &&
    isListOf(candidate.subjectTypes, KNOWN_SUBJECT_TYPES) &&
    isListOf(candidate.tokenEndpointAuthMethods, KNOWN_AUTH_METHODS) &&
    typeof requestObjects === 'object' &&
    requestObjects !== null &&
    typeof requestObjects.byValue === 'boolean' &&
    isListOf(candidate.logout, KNOWN_LOGOUT) &&
    isListOf(candidate.features, KNOWN_FEATURES)
  );
}

/**
 * The surface an env declares; null: none (Cloudflare, everything mounted). A declared surface
 * that is not well formed never throws: it is `malformed`, logged once at error level, and fails
 * closed (every hook refuses; discovery keeps serving under its own cache key).
 */
export function protocolSurface(env: SurfaceEnv): OidcProtocolSurface | typeof MALFORMED | null {
  const surface: unknown = env.OIDC_PROTOCOL_SURFACE;
  if (surface === undefined) return null;
  if (typeof surface !== 'object' || surface === null) return MALFORMED;
  const known = parsed.get(surface);
  if (known !== undefined) return known;
  const result = isWellFormed(surface) ? surface : MALFORMED;
  if (result === MALFORMED) {
    log.error('OIDC_PROTOCOL_SURFACE is malformed; every surface hook refuses', {
      metric: 'oidc_protocol_surface_invalid',
    });
  }
  parsed.set(surface, result);
  return result;
}

function sortedUnique(list: readonly string[]): string[] {
  return [...new Set(list)].sort();
}

/**
 * A stable digest of the mounted surface, for cache keys: `full` with no surface, `invalid` for a
 * malformed one, else `v2-` and the canonical JSON of the surface with every list sorted.
 */
export function surfaceDigest(env: SurfaceEnv): string {
  const surface = protocolSurface(env);
  if (surface === MALFORMED) return 'invalid';
  if (surface === null) return 'full';
  return `v2-${JSON.stringify({
    endpoints: sortedUnique(surface.endpoints),
    features: sortedUnique(surface.features),
    grantTypes: sortedUnique(surface.grantTypes),
    logout: sortedUnique(surface.logout),
    requestObjects: { byValue: surface.requestObjects.byValue },
    responseModes: sortedUnique(surface.responseModes),
    responseTypes: sortedUnique(surface.responseTypes),
    subjectTypes: sortedUnique(surface.subjectTypes),
    tokenEndpointAuthMethods: sortedUnique(surface.tokenEndpointAuthMethods),
    version: 2,
  })}`;
}

/**
 * The early-check hook of a feature: null when mounted (always, with no surface), else the
 * refusal code the caller answers with before doing any of the feature's work. A malformed
 * surface refuses every feature.
 */
export function surfaceRefusal(env: SurfaceEnv, feature: OidcSurfaceFeature): string | null {
  const surface = protocolSurface(env);
  if (surface === null) return null;
  if (surface !== MALFORMED && surface.features.includes(feature)) return null;
  return unavailableCode(feature);
}

/** What a caller asks the surface about. */
export type SurfaceMemberKind =
  | 'endpoint'
  | 'grant'
  | 'responseType'
  | 'responseMode'
  | 'subjectType'
  | 'authMethod';

/**
 * Whether the surface mounts a value: always true with no surface, always false for a malformed
 * one.
 */
export function surfaceAllows(env: SurfaceEnv, kind: SurfaceMemberKind, value: string): boolean {
  const surface = protocolSurface(env);
  if (surface === null) return true;
  if (surface === MALFORMED) return false;
  const list: readonly string[] =
    kind === 'endpoint'
      ? surface.endpoints
      : kind === 'grant'
        ? surface.grantTypes
        : kind === 'responseType'
          ? surface.responseTypes
          : kind === 'responseMode'
            ? surface.responseModes
            : kind === 'subjectType'
              ? surface.subjectTypes
              : surface.tokenEndpointAuthMethods;
  return list.includes(value);
}
