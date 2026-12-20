/**
 * The wallet grant registry (phase 1B): the two combinations, the views that decide where a scope
 * is refused or allowed, the purpose a code has, and that the views agree with the allowlist's
 * scope list while end-user issuance is unavailable.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const availability = vi.hoisted(() => ({ endUser: false }));
vi.mock('../credential-issuance-settings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../credential-issuance-settings')>();
  return { ...actual, isEndUserHaipIssuanceAvailable: () => availability.endUser };
});

import {
  ADMIN_CREDENTIAL_SCOPE,
  ALL_WALLET_GRANTS,
  IDENTITY_CREDENTIAL_SCOPE,
  allWalletOnlyScopes,
  effectiveCodePurpose,
  enabledWalletGrants,
  enabledWalletScopes,
  includesWalletOnlyScope,
  isWalletGrantPurpose,
  isWalletGrantSubjectType,
  isWalletOnlyScope,
  walletGrantForConfigurationId,
  walletGrantForScope,
  WALLET_GRANT_END_USER_CLAIM,
  WALLET_GRANT_PURPOSE_CLAIM,
  endUserGrantClaimValue,
  parseEndUserGrantClaim,
  WALLET_GRANT_SUBJECT_TYPE_CLAIM,
  walletGrantMatches,
  walletScopesAreExclusive,
} from '../wallet-grants';
import {
  WALLET_ALLOWLIST_SCOPES,
  WALLET_ONLY_SCOPE,
  walletEntryToClient,
  walletScopeAllowed,
} from '../wallet-allowlist';
import { END_USER_HAIP_ISSUANCE_AVAILABLE } from '../credential-issuance-settings';

const ADMIN = ADMIN_CREDENTIAL_SCOPE;
const IDENTITY = IDENTITY_CREDENTIAL_SCOPE;
const MDL = 'authrim_mdl_credential';

beforeEach(() => {
  availability.endUser = false;
});

describe('registry', () => {
  it('has exactly the three combinations', () => {
    expect(ALL_WALLET_GRANTS).toEqual([
      {
        scope: 'authrim_admin_credential',
        subjectType: 'admin_user',
        purpose: 'admin_credential',
        configurationId: 'AuthrimAdminCredential',
      },
      {
        scope: 'authrim_identity_credential',
        subjectType: 'end_user',
        purpose: 'end_user_identity_credential',
        configurationId: 'AuthrimIdentityCredential',
      },
      {
        scope: 'authrim_mdl_credential',
        subjectType: 'end_user',
        purpose: 'end_user_identity_credential',
        configurationId: 'org.iso.18013.5.1.mDL',
      },
    ]);
  });

  it('has the constant on: wallet grants are enabled in production', () => {
    expect(END_USER_HAIP_ISSUANCE_AVAILABLE).toBe(true);
  });

  it('enables the administrator grant always and end-user grants only when available', () => {
    expect(enabledWalletGrants().map((grant) => grant.scope)).toEqual([ADMIN]);
    availability.endUser = true;
    expect(enabledWalletGrants().map((grant) => grant.scope)).toEqual([ADMIN, IDENTITY, MDL]);
    // An explicit option wins over the switch.
    expect(enabledWalletGrants({ endUserAvailable: false }).map((grant) => grant.scope)).toEqual([
      ADMIN,
    ]);
    availability.endUser = false;
    expect(enabledWalletGrants({ endUserAvailable: true })).toHaveLength(3);
  });

  it('lists every wallet scope however the switch is set, and the enabled ones apart', () => {
    expect(allWalletOnlyScopes()).toEqual([ADMIN, IDENTITY, MDL]);
    expect(enabledWalletScopes()).toEqual([ADMIN]);
    availability.endUser = true;
    expect(allWalletOnlyScopes()).toEqual([ADMIN, IDENTITY, MDL]);
    expect(enabledWalletScopes()).toEqual([ADMIN, IDENTITY, MDL]);
  });

  it('does not let a caller change the table', () => {
    expect(() => (ALL_WALLET_GRANTS as unknown[]).push({})).toThrow();
    expect(() => {
      (ALL_WALLET_GRANTS[0] as { scope: string }).scope = 'x';
    }).toThrow();
  });
});

describe('wallet-only scopes (what an ordinary client is refused)', () => {
  it('names both scopes, enabled or not', () => {
    expect(isWalletOnlyScope(ADMIN)).toBe(true);
    expect(isWalletOnlyScope(IDENTITY)).toBe(true);
    availability.endUser = true;
    expect(isWalletOnlyScope(IDENTITY)).toBe(true);
    for (const scope of ['openid', 'profile', '', 'authrim_admin_credential2', 'Authrim_Admin']) {
      expect(isWalletOnlyScope(scope), scope).toBe(false);
    }
  });

  it('finds a wallet scope anywhere in a scope string', () => {
    expect(includesWalletOnlyScope(`openid ${IDENTITY}`)).toBe(true);
    expect(includesWalletOnlyScope(`${ADMIN}  openid`)).toBe(true);
    expect(includesWalletOnlyScope('openid profile')).toBe(false);
    expect(includesWalletOnlyScope('')).toBe(false);
    expect(includesWalletOnlyScope(undefined)).toBe(false);
  });

  it('splits on any whitespace, in a string and in a list', () => {
    for (const separator of ['\t', '\n', '  ', ' \t\n ']) {
      expect(
        includesWalletOnlyScope(`openid${separator}${IDENTITY}`),
        JSON.stringify(separator)
      ).toBe(true);
      expect(includesWalletOnlyScope([`openid${separator}${ADMIN}`])).toBe(true);
    }
    expect(includesWalletOnlyScope(['openid', ADMIN])).toBe(true);
    expect(includesWalletOnlyScope(['openid', 'profile'])).toBe(false);
    expect(includesWalletOnlyScope([])).toBe(false);
  });
});

describe('walletGrantForScope', () => {
  it('maps exactly one enabled scope to its combination', () => {
    expect(walletGrantForScope(ADMIN)?.purpose).toBe('admin_credential');
    expect(walletGrantForScope(IDENTITY)).toBeUndefined();
    availability.endUser = true;
    expect(walletGrantForScope(IDENTITY)?.purpose).toBe('end_user_identity_credential');
  });

  it('refuses no scope, several scopes and foreign scopes', () => {
    availability.endUser = true;
    for (const scope of [undefined, '', ' ', `${ADMIN} ${IDENTITY}`, `openid ${ADMIN}`, 'openid']) {
      expect(walletGrantForScope(scope), String(scope)).toBeUndefined();
    }
  });
});

describe('scope allowlist views', () => {
  it('derives the virtual wallet client scope from the enabled view, equal to the admin list today', () => {
    const entry = {
      clientId: 'w',
      label: 'W',
      redirectUris: ['https://w.example.com/cb'],
      enabled: true,
    } as Parameters<typeof walletEntryToClient>[0];
    expect(walletEntryToClient(entry, 't1', 1).scope).toBe(WALLET_ALLOWLIST_SCOPES.join(' '));
    expect(walletEntryToClient(entry, 't1', 1).scope).toBe(ADMIN);
    expect(WALLET_ONLY_SCOPE).toBe(ADMIN);
    availability.endUser = true;
    expect(walletEntryToClient(entry, 't1', 1).scope).toBe(`${ADMIN} ${IDENTITY} ${MDL}`);
  });

  it('lets a wallet ask only for enabled wallet scopes', () => {
    expect(walletScopeAllowed(ADMIN)).toBe(true);
    for (const scope of [
      IDENTITY,
      `${ADMIN} ${IDENTITY}`,
      'openid',
      `openid ${ADMIN}`,
      '',
      undefined,
    ]) {
      expect(walletScopeAllowed(scope), String(scope)).toBe(false);
    }
    availability.endUser = true;
    expect(walletScopeAllowed(IDENTITY)).toBe(true);
    expect(walletScopeAllowed(`${ADMIN} ${IDENTITY}`)).toBe(true);
    expect(walletScopeAllowed(`openid ${IDENTITY}`)).toBe(false);
  });
});

describe('effectiveCodePurpose', () => {
  it('takes the purpose a code records', () => {
    expect(effectiveCodePurpose({ purpose: 'end_user_identity_credential' })).toBe(
      'end_user_identity_credential'
    );
    expect(effectiveCodePurpose({ purpose: 'admin_credential', scope: 'x' })).toBe(
      'admin_credential'
    );
  });

  it('derives the administrator purpose only for an exact administrator code of the default server', () => {
    const legacy = { subjectType: 'admin_user', authorizationServer: 'default', scope: ADMIN };
    expect(effectiveCodePurpose(legacy)).toBe('admin_credential');
    // A stored scope may carry surrounding spaces; more than one scope is not derived.
    expect(effectiveCodePurpose({ subjectType: 'admin_user', scope: ` ${ADMIN} ` })).toBe(
      'admin_credential'
    );
    expect(
      effectiveCodePurpose({ subjectType: 'admin_user', scope: `${ADMIN} openid` })
    ).toBeUndefined();
    // A record from before the authorization server existed is the default one.
    expect(effectiveCodePurpose({ subjectType: 'admin_user', scope: ADMIN })).toBe(
      'admin_credential'
    );
    for (const record of [
      { ...legacy, authorizationServer: 'admin_agent' },
      { ...legacy, subjectType: 'end_user' },
      { ...legacy, subjectType: undefined },
      { ...legacy, scope: `${ADMIN} openid` },
      { ...legacy, scope: 'openid' },
      { ...legacy, scope: IDENTITY },
    ]) {
      expect(effectiveCodePurpose(record), JSON.stringify(record)).toBeUndefined();
    }
  });

  it('never derives the end-user purpose', () => {
    for (const record of [
      { subjectType: 'end_user', scope: IDENTITY },
      { subjectType: 'end_user', authorizationServer: 'default', scope: `openid ${IDENTITY}` },
      { subjectType: 'admin_user', scope: IDENTITY },
      {},
    ]) {
      expect(effectiveCodePurpose(record), JSON.stringify(record)).toBeUndefined();
    }
  });
});

describe('walletGrantMatches', () => {
  const adminGrant = {
    scope: ADMIN,
    subjectType: 'admin_user',
    purpose: 'admin_credential',
  } as const;
  const identityGrant = {
    scope: IDENTITY,
    subjectType: 'end_user',
    purpose: 'end_user_identity_credential',
  } as const;
  const adminCode = { scope: ADMIN, subjectType: 'admin_user', authorizationServer: 'default' };
  const identityCode = {
    scope: IDENTITY,
    subjectType: 'end_user',
    authorizationServer: 'default',
    purpose: 'end_user_identity_credential',
  } as const;

  it('matches the one combination a code is, and only that', () => {
    expect(walletGrantMatches([adminGrant, identityGrant], adminCode)).toBe(true);
    expect(walletGrantMatches([adminGrant, identityGrant], identityCode)).toBe(true);
    expect(walletGrantMatches([adminGrant], adminCode)).toBe(true);
    expect(walletGrantMatches([adminGrant], identityCode)).toBe(false);
    expect(walletGrantMatches([identityGrant], adminCode)).toBe(false);
  });

  it('refuses every mixed combination', () => {
    const both = [adminGrant, identityGrant];
    for (const code of [
      // administrator scope, end-user subject
      { ...adminCode, subjectType: 'end_user' },
      { ...adminCode, subjectType: 'end_user', purpose: 'admin_credential' as const },
      // identity scope, administrator subject
      { ...identityCode, subjectType: 'admin_user' },
      // identity scope, end-user subject, no purpose (an old end-user code)
      { scope: IDENTITY, subjectType: 'end_user', authorizationServer: 'default' },
      // identity scope with the administrator purpose, and the reverse
      { ...identityCode, purpose: 'admin_credential' as const },
      { ...adminCode, purpose: 'end_user_identity_credential' as const },
      // another authorization server
      { ...adminCode, authorizationServer: 'admin_agent' },
      // no scope at all
      { subjectType: 'admin_user', purpose: 'admin_credential' as const },
    ]) {
      expect(walletGrantMatches(both, code), JSON.stringify(code)).toBe(false);
    }
  });

  it('treats a missing subject type as an end user, and matches nothing against an empty list', () => {
    expect(
      walletGrantMatches([identityGrant], {
        scope: IDENTITY,
        purpose: 'end_user_identity_credential',
      })
    ).toBe(true);
    expect(walletGrantMatches([], adminCode)).toBe(false);
  });

  it('is satisfied by an extra scope next to the entry scope (exactly one scope is a separate check)', () => {
    expect(walletGrantMatches([adminGrant], { ...adminCode, scope: `${ADMIN} openid` })).toBe(
      false
    );
    expect(
      walletGrantMatches([adminGrant], {
        ...adminCode,
        purpose: 'admin_credential',
        scope: `${ADMIN} openid`,
      })
    ).toBe(true);
  });
});

describe('wallet grant claims and configuration lookup (B4/B5)', () => {
  it('names the two token claims', () => {
    expect(WALLET_GRANT_PURPOSE_CLAIM).toBe('authrim_grant_purpose');
    expect(WALLET_GRANT_SUBJECT_TYPE_CLAIM).toBe('authrim_grant_subject_type');
  });

  it('finds the combination of a configuration, enabled or not, and none for another', () => {
    expect(walletGrantForConfigurationId('AuthrimAdminCredential')).toMatchObject({
      purpose: 'admin_credential',
      subjectType: 'admin_user',
    });
    availability.endUser = false;
    expect(walletGrantForConfigurationId('AuthrimIdentityCredential')).toMatchObject({
      purpose: 'end_user_identity_credential',
      subjectType: 'end_user',
    });
    expect(walletGrantForConfigurationId('AuthrimAgeVerification')).toBeUndefined();
  });

  it('knows exactly the purposes and subject types of the registry', () => {
    expect(isWalletGrantPurpose('admin_credential')).toBe(true);
    expect(isWalletGrantPurpose('end_user_identity_credential')).toBe(true);
    for (const value of ['', 'admin', undefined, null, 1, ['admin_credential']]) {
      expect(isWalletGrantPurpose(value)).toBe(false);
    }
    expect(isWalletGrantSubjectType('admin_user')).toBe(true);
    expect(isWalletGrantSubjectType('end_user')).toBe(true);
    for (const value of ['', 'user', undefined, null, 1]) {
      expect(isWalletGrantSubjectType(value)).toBe(false);
    }
  });
});

describe('the end-user grant claim (1C C3)', () => {
  const valid = {
    consent_id: 'consent-1',
    claims_digest: 'a'.repeat(64),
    claims_digest_key_generation: 2,
    policy_revision: 5,
    wallet_instance_key_thumbprint: 'K'.repeat(43),
  };

  it('is named, and round-trips through the parser', () => {
    expect(WALLET_GRANT_END_USER_CLAIM).toBe('authrim_end_user_grant');
    const parsed = parseEndUserGrantClaim(valid);
    expect(parsed).toEqual({
      consentId: 'consent-1',
      claimsDigest: 'a'.repeat(64),
      claimsDigestKeyGeneration: 2,
      policyRevision: 5,
      walletInstanceKeyThumbprint: 'K'.repeat(43),
    });
    if (!parsed) throw new Error('claim expected');
    expect(endUserGrantClaimValue(parsed)).toEqual(valid);
  });

  it('refuses a missing field, a wrong type, an unknown field and a malformed value', () => {
    for (const field of Object.keys(valid)) {
      const { [field]: _removed, ...without } = valid as Record<string, unknown>;
      expect(parseEndUserGrantClaim(without), `without ${field}`).toBeUndefined();
    }
    const bad: Record<string, unknown>[] = [
      { ...valid, consent_id: '' },
      { ...valid, consent_id: 'x'.repeat(257) },
      { ...valid, consent_id: 1 },
      { ...valid, claims_digest: '' },
      { ...valid, claims_digest: 'A'.repeat(64) },
      { ...valid, claims_digest: 'a'.repeat(63) },
      { ...valid, claims_digest_key_generation: 0 },
      { ...valid, claims_digest_key_generation: 1.5 },
      { ...valid, claims_digest_key_generation: '2' },
      { ...valid, claims_digest_key_generation: Number.MAX_SAFE_INTEGER + 1 },
      { ...valid, policy_revision: 0 },
      { ...valid, policy_revision: '5' },
      { ...valid, wallet_instance_key_thumbprint: '' },
      { ...valid, wallet_instance_key_thumbprint: 'K'.repeat(42) },
      { ...valid, extra: true },
    ];
    for (const value of bad) expect(parseEndUserGrantClaim(value)).toBeUndefined();
    for (const value of [undefined, null, 'x', 5, [], [valid]]) {
      expect(parseEndUserGrantClaim(value)).toBeUndefined();
    }
  });
});

describe('walletScopesAreExclusive (C9)', () => {
  it('is true without the identity scope, whatever else is asked (the administrator path is unchanged)', () => {
    for (const scope of ['', 'openid', ADMIN, `openid ${ADMIN}`, `${ADMIN} email`]) {
      expect(walletScopesAreExclusive(scope), scope).toBe(true);
    }
  });

  it('is true only when the identity scope stands alone, on any whitespace', () => {
    expect(walletScopesAreExclusive(IDENTITY)).toBe(true);
    expect(walletScopesAreExclusive(`  ${IDENTITY}\t`)).toBe(true);
  });

  it('is false when the identity scope rides with anything else', () => {
    for (const scope of [
      `${IDENTITY} openid`,
      `openid\t${IDENTITY}`,
      `${ADMIN} ${IDENTITY}`,
      `${IDENTITY}\n${ADMIN}`,
      // A repeated scope is not "exactly the one scope": refused, not normalised.
      `${IDENTITY} ${IDENTITY}`,
    ]) {
      expect(walletScopesAreExclusive(scope), scope).toBe(false);
    }
  });
});
