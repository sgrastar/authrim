/**
 * The deployment token family id (`AUTHRIM_TOKEN_FAMILY_ID`).
 *
 * Every own token-shaped JWS carries it in its protected header (`authrim_own`), and the JWT-bearer
 * grant and the ID-JAG entry refuse an assertion that carries any configured entry. Setup
 * generates the first entry once, keeps it in the environment lock, and emits the list into the
 * generated `vars` of every Worker. The list is never replaced or shortened, only appended to, so
 * earlier tokens stay recognised. It is not a secret (every own token carries it), but Setup does
 * not print it: messages name only the error code.
 */

import { randomBytes } from 'node:crypto';
import { tokenFamilyIds } from '@authrim/ar-lib-core/utils/token-family';

export const TOKEN_FAMILY_ID_VAR = 'AUTHRIM_TOKEN_FAMILY_ID';
export const TOKEN_FAMILY_ID_INVALID = 'token_family_id_invalid';
export const TOKEN_FAMILY_ID_MISMATCH = 'token_family_id_mismatch';

/** A new family id: 128 random bits as 22 base64url characters. */
export function generateTokenFamilyId(): string {
  return randomBytes(16).toString('base64url');
}

/**
 * The validated entries of a family-id list: non-empty, distinct, each 22 base64url characters
 * and never `unset`. Throws `token_family_id_invalid` (the value is not part of the message).
 */
export function parseTokenFamilyIdList(value: string): string[] {
  let parsed: ReturnType<typeof tokenFamilyIds>;
  try {
    parsed = tokenFamilyIds({ AUTHRIM_TOKEN_FAMILY_ID: value });
  } catch {
    throw new Error(TOKEN_FAMILY_ID_INVALID);
  }
  if (parsed.kind !== 'configured') throw new Error(TOKEN_FAMILY_ID_INVALID);
  return parsed.ids;
}

export function isValidTokenFamilyIdList(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    parseTokenFamilyIdList(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * The lock with a family id: an existing list is validated and kept as it is; a lock without one
 * gets a newly generated entry. `generated` says whether the caller must persist the lock.
 */
export function ensureLockTokenFamilyId<L extends { tokenFamilyId?: string }>(
  lock: L
): { lock: L; generated: boolean } {
  if (lock.tokenFamilyId !== undefined) {
    parseTokenFamilyIdList(lock.tokenFamilyId);
    return { lock, generated: false };
  }
  return { lock: { ...lock, tokenFamilyId: generateTokenFamilyId() }, generated: true };
}

/**
 * Refuse a family-id list that does not keep every entry of the previously emitted one, in order
 * (`token_family_id_mismatch`): a re-deploy may only append. Nothing previously emitted: any valid
 * list (or none) is accepted.
 */
export function assertTokenFamilyIdAppendOnly(
  previous: string | undefined,
  next: string | undefined
): void {
  if (next !== undefined) parseTokenFamilyIdList(next);
  if (previous === undefined) return;
  if (next === undefined) throw new Error(TOKEN_FAMILY_ID_MISMATCH);
  let previousIds: string[];
  try {
    previousIds = parseTokenFamilyIdList(previous);
  } catch {
    // An invalid earlier value cannot be kept; only an explicit repair may replace it.
    throw new Error(TOKEN_FAMILY_ID_MISMATCH);
  }
  const nextIds = parseTokenFamilyIdList(next);
  if (
    nextIds.length < previousIds.length ||
    previousIds.some((id, index) => nextIds[index] !== id)
  ) {
    throw new Error(TOKEN_FAMILY_ID_MISMATCH);
  }
}

/**
 * A string var a generated Wrangler TOML carries for `environment` (its `[env.<name>.vars]`
 * section, else the root `[vars]`), or undefined when it carries none. Only Setup's own
 * `KEY = "json string"` lines are read; a malformed or repeated entry fails closed with
 * `generated_var_invalid:<name>`.
 */
export function parseGeneratedStringVar(
  content: string,
  environment: string,
  name: string
): string | undefined {
  if (!/^[A-Z][A-Z0-9_]*$/u.test(name)) throw new Error('generated_var_name_invalid');
  const values: Record<'root' | 'environment', string | undefined> = {
    root: undefined,
    environment: undefined,
  };
  const pattern = new RegExp(`^${name}\\s*=\\s*("(?:[^"\\\\]|\\\\.)*")\\s*(?:#.*)?$`, 'u');
  let scope: 'root' | 'environment' | undefined;
  for (const line of content.split(/\r?\n/u)) {
    const text = line.trim();
    if (text.startsWith('['))
      scope =
        text === `[env.${environment}.vars]`
          ? 'environment'
          : text === '[vars]'
            ? 'root'
            : undefined;
    if (!scope || !new RegExp(`^${name}\\s*=`, 'u').test(text)) continue;
    const match = pattern.exec(text);
    if (!match || values[scope] !== undefined) throw new Error(`generated_var_invalid:${name}`);
    values[scope] = JSON.parse(match[1]) as string;
  }
  return values.environment ?? values.root;
}

/** The family-id list a generated Wrangler TOML carries, or undefined. */
export function parseGeneratedTokenFamilyId(
  content: string,
  environment: string
): string | undefined {
  try {
    return parseGeneratedStringVar(content, environment, TOKEN_FAMILY_ID_VAR);
  } catch {
    throw new Error(TOKEN_FAMILY_ID_INVALID);
  }
}

// =============================================================================
// Self-trust listing (D17): best-effort rollout diagnostic
// =============================================================================

/** Exact issuer comparison: scheme and host lower-cased, one trailing slash removed, path kept. */
function normalizeIssuer(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (!/^https?:\/\//iu.test(trimmed)) return trimmed;
  try {
    const url = new URL(trimmed);
    if (url.search || url.hash || url.username || url.password) return null;
    const path = url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname;
    return `${url.protocol}//${url.host}${path}`;
  } catch {
    return null;
  }
}

/**
 * The issuer strings of a `TRUSTED_JWT_ISSUERS` value, in either of its accepted forms
 * (`issuer:jwks_uri,…` or JSON). Unparseable input yields nothing.
 */
export function trustedJwtIssuerStrings(value: string | undefined): string[] {
  if (!value) return [];
  const trimmed = value.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.flatMap((entry) =>
          entry &&
          typeof entry === 'object' &&
          typeof (entry as { issuer?: unknown }).issuer === 'string'
            ? [(entry as { issuer: string }).issuer]
            : []
        );
      }
      return parsed && typeof parsed === 'object' ? Object.keys(parsed) : [];
    } catch {
      return [];
    }
  }
  return value.split(',').flatMap((entry) => {
    const parts = entry.split(/:(?=https?:\/\/)/u);
    return parts.length === 2 ? [parts[0].trim()] : [];
  });
}

/**
 * The own issuer strings Setup knows from configuration: each configured issuer, with the
 * admin-agent and VCI issuers under it. Other tenants' custom issuers, former aliases and
 * cached vanity results are not known here.
 */
export function knownOwnIssuers(issuers: ReadonlyArray<string | undefined>): Set<string> {
  const set = new Set<string>();
  for (const issuer of issuers) {
    const normalized = issuer ? normalizeIssuer(issuer) : null;
    if (!normalized) continue;
    set.add(normalized);
    if (/^https?:\/\//iu.test(normalized)) {
      set.add(`${normalized}/oauth/admin-agent`);
      set.add(`${normalized}/vci`);
    }
  }
  return set;
}

/**
 * The rollout listing of self-trust entries: entries of `TRUSTED_JWT_ISSUERS` that exactly match a
 * known own issuer. It lists, never removes, and states that the inventory is incomplete.
 */
export function selfTrustListing(input: {
  ownIssuers: ReadonlySet<string>;
  trustedJwtIssuers: ReadonlyArray<{ component: string; value: string | undefined }>;
}): { matches: Array<{ component: string; issuer: string }>; lines: string[] } {
  const matches: Array<{ component: string; issuer: string }> = [];
  for (const source of input.trustedJwtIssuers) {
    for (const issuer of trustedJwtIssuerStrings(source.value)) {
      const normalized = normalizeIssuer(issuer);
      if (normalized && input.ownIssuers.has(normalized)) {
        matches.push({ component: source.component, issuer: normalized });
      }
    }
  }
  const lines = [
    matches.length === 0
      ? 'Self-trust check: no TRUSTED_JWT_ISSUERS entry Setup can see matches a known own issuer.'
      : `Self-trust check: ${matches.length} TRUSTED_JWT_ISSUERS entr${matches.length === 1 ? 'y matches' : 'ies match'} a known own issuer (own_issuer_trust_entry_present):`,
    ...matches.map((match) => `  - ${match.component}: ${match.issuer}`),
    'The inventory is incomplete: it covers only the configured issuers and the TRUSTED_JWT_ISSUERS values Setup deploys. Other tenants’ custom issuers, former aliases, cached vanity results and ID-JAG allowedIssuers stored in tenant settings are not checked.',
    'Own tokens presented as JWT-bearer or ID-JAG assertions are refused from this release on. Remove every self-trust entry by hand (TRUSTED_JWT_ISSUERS and ID-JAG allowedIssuers) and move such callers to token exchange (RFC 8693). Setup removes nothing.',
  ];
  return { matches, lines };
}

/**
 * The self-trust listing for a generated token Worker configuration (ar-token's master TOML):
 * its ISSUER_URL (with the admin-agent and VCI issuers under it) against its TRUSTED_JWT_ISSUERS.
 */
export function selfTrustListingFromGeneratedConfig(
  content: string,
  environment: string,
  component = 'ar-token'
): ReturnType<typeof selfTrustListing> {
  const read = (name: string): string | undefined => {
    try {
      return parseGeneratedStringVar(content, environment, name);
    } catch {
      return undefined;
    }
  };
  return selfTrustListing({
    ownIssuers: knownOwnIssuers([read('ISSUER_URL')]),
    trustedJwtIssuers: [{ component, value: read('TRUSTED_JWT_ISSUERS') }],
  });
}
