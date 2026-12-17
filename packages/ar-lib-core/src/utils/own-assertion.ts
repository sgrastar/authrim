/**
 * Own assertions are refused on the JWT-bearer grant and the ID-JAG entry (D16). Both rules read
 * the UNVERIFIED protected header and payload; they only refuse, so a forged header can only get
 * the forger's own assertion refused. Neither rule makes a read.
 *
 * - R1, the guarantee: the protected header carries this deployment's ownership marker
 *   (`authrim_own`, set at every class-T signing primitive and covered by the signature).
 * - R2, best effort: `iss` exactly equals an issuer string this deployment is known to answer as.
 *   A lookup that did not happen only makes the set smaller; R2 never throws.
 *
 * Not wired into the grant handlers yet (a later step of PR A0).
 */
import type { Env } from '../types/env';
import {
  buildIssuerUrl,
  buildRequestIdentifier,
  buildRequestIssuerUrl,
  type IssuerEnvLike,
} from './issuer';
import type { TenantBindingPolicy } from './tenant-binding-policy';
import {
  GRANT_BOUND_HEADER,
  OWN_TOKEN_HEADER,
  TOKEN_FAMILY_ID_UNSET,
  tokenFamilyIds,
  type TokenFamilyEnv,
} from './token-family';
import {
  getTenantBindingPolicyFromContext,
  getTenantIdFromContext,
} from '../middleware/request-context';

export type OwnAssertionRule = 'R1' | 'R2';

const ADMIN_AGENT_ISSUER_PATH = '/oauth/admin-agent';
const VCI_ISSUER_PATH = '/vci';

function has(header: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(header, key);
}

/**
 * R1: refuses when
 * 1. `authrim_own` equals a configured family id, or the reserved `unset`;
 * 2. `authrim_gb` is present without `authrim_own` (no signer produces that);
 * 3. the family id is not configured (or is invalid) and either member is present.
 * Another deployment's family id is not refused.
 */
export function r1Refuses(header: object, env: TokenFamilyEnv | undefined): boolean {
  const own = has(header, OWN_TOKEN_HEADER);
  const marked = has(header, GRANT_BOUND_HEADER);
  if (!own && !marked) return false;
  if (!own) return true;
  const value = (header as Record<string, unknown>)[OWN_TOKEN_HEADER];
  if (value === TOKEN_FAMILY_ID_UNSET) return true;
  let family: ReturnType<typeof tokenFamilyIds>;
  try {
    family = tokenFamilyIds(env);
  } catch {
    // An invalid configuration mints nothing; refuse every marker, as when unset.
    return true;
  }
  // M35 fallback: a deployment without a family id refuses every Authrim-marked assertion.
  if (family.kind === 'unset') return true;
  return typeof value === 'string' && family.ids.includes(value);
}

/**
 * A full issuer for exact comparison: for an http(s) URL, scheme and host lower-cased, the default
 * port and one trailing slash removed, the path kept (no origin or prefix match). A URL with user
 * info, a query or a fragment is not an issuer (null). Any other identifier (`did:web:…`) is
 * compared as it is. null for anything unusable.
 */
export function normalizeIssuerExact(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return null;
  if (!/^https?:\/\//iu.test(value)) return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash || value.includes('#')) return null;
  if (value.includes('?')) return null;
  const path = url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname;
  return `${url.protocol}//${url.host}${path}`;
}

/**
 * The exact issuer strings R2 refuses, from configuration, the request and reads that already
 * happened; nothing here reads. Entries: ISSUER_URL; the tenant's canonical issuer; the request
 * issuer and its did:web form; each of those URL issuers with `/oauth/admin-agent` and `/vci`; and,
 * when the router read it, the binding policy's allowed hosts' issuers and allowed identifiers.
 */
export function buildR2IssuerSet(input: {
  env: Partial<IssuerEnvLike> & Pick<Partial<Env>, 'ISSUER_URL'>;
  tenantId: string | null;
  request: Request | null;
  policy: TenantBindingPolicy | null;
}): Set<string> {
  const set = new Set<string>();
  const add = (value: unknown) => {
    const normalized = normalizeIssuerExact(value);
    if (normalized) set.add(normalized);
  };
  const attempt = (fn: () => unknown) => {
    try {
      return fn();
    } catch {
      return undefined;
    }
  };
  const { env, tenantId, request, policy } = input;
  const base: unknown[] = [env.ISSUER_URL];
  if (tenantId) {
    base.push(attempt(() => buildIssuerUrl(env, tenantId)));
    if (request) {
      base.push(attempt(() => buildRequestIssuerUrl(request, env, tenantId)));
      add(attempt(() => buildRequestIdentifier(request, env, tenantId)));
    }
  }
  for (const issuer of base) {
    const normalized = normalizeIssuerExact(issuer);
    if (!normalized || !/^https?:\/\//iu.test(normalized)) {
      add(issuer);
      continue;
    }
    set.add(normalized);
    add(`${normalized}${ADMIN_AGENT_ISSUER_PATH}`);
    add(`${normalized}${VCI_ISSUER_PATH}`);
  }
  if (policy && tenantId) {
    for (const host of policy.allowedHosts) {
      add(attempt(() => buildRequestIssuerUrl(new Request(`https://${host}/`), env, tenantId)));
    }
    for (const identifier of policy.allowedIdentifiers) add(identifier);
  }
  return set;
}

/** R2: exact equality of the normalized `iss` with an entry of the set. */
export function r2Matches(issuers: ReadonlySet<string>, iss: unknown): boolean {
  const normalized = normalizeIssuerExact(iss);
  return normalized !== null && issuers.has(normalized);
}

/**
 * The D16 refusal for an assertion's unverified header and payload: R1, then R2. null when
 * neither applies. Synchronous and read-free: only the environment, the request and what the
 * request context middleware already left on the context are used.
 */
export function refuseOwnAssertion(
  c: {
    env: Partial<Env>;
    req: { raw: Request };
    get(key: string): unknown;
  },
  input: { header: object; payload: Record<string, unknown> }
): { rule: OwnAssertionRule } | null {
  if (r1Refuses(input.header, c.env)) return { rule: 'R1' };
  let tenantId: string | null = null;
  try {
    tenantId =
      getTenantIdFromContext(c as unknown as Parameters<typeof getTenantIdFromContext>[0]) || null;
  } catch {
    tenantId = null;
  }
  const issuers = buildR2IssuerSet({
    env: c.env,
    tenantId,
    request: c.req.raw ?? null,
    policy: getTenantBindingPolicyFromContext(c),
  });
  return r2Matches(issuers, input.payload.iss) ? { rule: 'R2' } : null;
}
