/**
 * The OIDC protocol surface a deployment mounts (A0 plumbing, §17.1 item 9).
 *
 * Cloudflare sets no surface: everything is mounted, every early-check hook is a no-op and the
 * digest is a constant (the no-op contract). A runtime that mounts less (a later AWS stage) sets
 * `Env.OIDC_PROTOCOL_SURFACE`; its hooks then refuse the unmounted feature before any work, and
 * the digest keys every cache whose content depends on the surface (discovery).
 */

import { createLogger } from './logger';

/** A protocol feature a surface can leave unmounted. */
export type OidcSurfaceFeature =
  /** Fetching a client's `jwks_uri` to verify a signed request object at `/authorize`. */
  'client_jwks_uri';

export interface OidcProtocolSurface {
  readonly version: 1;
  /** Features this deployment does not mount; absent from the list: mounted. */
  readonly unmounted: readonly OidcSurfaceFeature[];
}

const KNOWN_FEATURES: ReadonlySet<string> = new Set<OidcSurfaceFeature>(['client_jwks_uri']);

/** The refusal code of each unmounted feature. */
const UNAVAILABLE_CODE: Record<OidcSurfaceFeature, string> = {
  client_jwks_uri: 'client_jwks_uri_unavailable',
};

const log = createLogger().module('PROTOCOL-SURFACE');

/** A declared surface that is not well formed: every feature counts as unmounted. */
const MALFORMED = 'malformed' as const;

/** Each declared surface object is parsed once (env bindings live as long as the isolate). */
const parsed = new WeakMap<object, OidcProtocolSurface | typeof MALFORMED>();

function isWellFormed(surface: object): surface is OidcProtocolSurface {
  const candidate = surface as { version?: unknown; unmounted?: unknown };
  return (
    candidate.version === 1 &&
    Array.isArray(candidate.unmounted) &&
    (candidate.unmounted as unknown[]).every(
      (feature) => typeof feature === 'string' && KNOWN_FEATURES.has(feature)
    )
  );
}

/**
 * The surface an env declares; null: none (Cloudflare, everything mounted). A declared surface
 * that is not well formed never throws: it is `malformed`, logged once at error level, and fails
 * closed (every hook refuses; discovery keeps serving under its own cache key).
 */
export function protocolSurface(env: {
  OIDC_PROTOCOL_SURFACE?: OidcProtocolSurface;
}): OidcProtocolSurface | typeof MALFORMED | null {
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

/**
 * A stable digest of the mounted surface, for cache keys: `full` with no surface, `invalid` for a
 * malformed one, else the sorted unmounted features.
 */
export function surfaceDigest(env: { OIDC_PROTOCOL_SURFACE?: OidcProtocolSurface }): string {
  const surface = protocolSurface(env);
  if (surface === MALFORMED) return 'invalid';
  if (surface === null || surface.unmounted.length === 0) return 'full';
  return `v1-${[...new Set(surface.unmounted)].sort().join('+')}`;
}

/**
 * The early-check hook of a feature: null when mounted (always, with no surface), else the
 * refusal code the caller answers with before doing any of the feature's work. A malformed
 * surface refuses every feature.
 */
export function surfaceRefusal(
  env: { OIDC_PROTOCOL_SURFACE?: OidcProtocolSurface },
  feature: OidcSurfaceFeature
): string | null {
  const surface = protocolSurface(env);
  if (surface === null) return null;
  if (surface !== MALFORMED && !surface.unmounted.includes(feature)) return null;
  return UNAVAILABLE_CODE[feature];
}
