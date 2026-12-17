/**
 * D16 at the assertion entries (the JWT-bearer grant and the ID-JAG subject of Token Exchange):
 * an own token is refused before verification, by its unverified protected header (R1, the
 * ownership marker) or its exact issuer (R2). Only refuses, reads nothing. D17's best-effort
 * report of trust entries that name a known own issuer never removes an entry.
 */
import type { Context } from 'hono';
import {
  buildR2IssuerSet,
  getLogger,
  getTenantBindingPolicyFromContext,
  getTenantIdFromContext,
  parseToken,
  parseTokenHeader,
  r2Matches,
  refuseOwnAssertion,
  tokenFamilyIds,
  type Env,
  type OwnAssertionRule,
} from '@authrim/ar-lib-core';

export const OWN_ASSERTION_REFUSED_DESCRIPTION = 'Assertion issuer is not accepted';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** R1/R2 on already parsed (unverified) parts; null when neither rule applies. */
export function ownAssertionRule(
  c: Context<{ Bindings: Env }>,
  header: unknown,
  payload: unknown
): OwnAssertionRule | null {
  if (!isRecord(header) || !isRecord(payload)) return null;
  const refusal = refuseOwnAssertion(c, { header, payload });
  if (!refusal) return null;
  const log = getLogger(c).module('TOKEN');
  log.warn('Own assertion refused', { code: 'own_assertion_refused', rule: refusal.rule });
  if (refusal.rule === 'R1') {
    // M35 fallback: without a (valid) family id every Authrim-marked assertion is refused, also
    // another deployment's; say why, so an operator can set AUTHRIM_TOKEN_FAMILY_ID.
    let familyState: 'unset' | 'invalid' | 'configured';
    try {
      familyState = tokenFamilyIds(c.env).kind;
    } catch {
      familyState = 'invalid';
    }
    if (familyState !== 'configured') {
      log.warn('Authrim-marked assertion refused: no token family id is configured', {
        code: familyState === 'unset' ? 'token_family_id_unset' : 'token_family_id_invalid',
      });
    }
  }
  return refusal.rule;
}

/** R1/R2 on a compact token; a token that does not parse is left to the entry's own checks. */
export function ownAssertionRuleForToken(
  c: Context<{ Bindings: Env }>,
  token: string
): OwnAssertionRule | null {
  let header: unknown;
  let payload: unknown;
  try {
    header = parseTokenHeader(token);
    payload = parseToken(token);
  } catch {
    return null;
  }
  return ownAssertionRule(c, header, payload);
}

const reportedTrustEntries = new Set<string>();

/**
 * Reports (once per isolate and issuer) the trust entries whose issuer exactly matches a known
 * own issuer (`own_issuer_trust_entry_present`). Nothing is removed. The known set is incomplete.
 */
export function reportOwnIssuerTrustEntries(
  c: Context<{ Bindings: Env }>,
  issuers: Iterable<string>
): void {
  let known: Set<string>;
  try {
    let tenantId: string | null = null;
    try {
      tenantId = getTenantIdFromContext(c) || null;
    } catch {
      tenantId = null;
    }
    known = buildR2IssuerSet({
      env: c.env,
      tenantId,
      request: c.req.raw ?? null,
      policy: getTenantBindingPolicyFromContext(c),
    });
  } catch {
    return;
  }
  for (const issuer of issuers) {
    if (!r2Matches(known, issuer) || reportedTrustEntries.has(issuer)) continue;
    reportedTrustEntries.add(issuer);
    getLogger(c)
      .module('TOKEN')
      .warn('A trusted JWT issuer is an own issuer of this deployment', {
        code: 'own_issuer_trust_entry_present',
        issuer,
        note:
          'This list covers only issuer strings known exactly. Custom issuers of other tenants, ' +
          'former aliases and cached vanity results are not checked. Remove every self-trust ' +
          'entry (own issuers in TRUSTED_JWT_ISSUERS and tokens.id_jag_allowed_issuers) by hand; ' +
          'own tokens are refused there, use token exchange instead.',
      });
  }
}
