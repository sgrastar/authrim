/**
 * K3 refuses an absent subject, so every K3 write must run after the subject's Core row is
 * committed. Every caller of the K3 entry points (H0–H8 and the helpers that reach them) is listed
 * by path, so a new caller fails here until it is classified:
 * - `after`: a creation path; in its function the call comes after the account write or
 *   resolution named (the Creation-order table of the account-deletion spec);
 * - `existing`: the subject exists by definition (an update, an admin or job action on a resolved
 *   subject, a sign-in or profile change of the signed-in account);
 * - `helper`: a shared helper whose own callers are listed here.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PACKAGES_DIR = fileURLToPath(new URL('../../../../', import.meta.url));

const CALL =
  /\b(withGroupInputWrite|withGroupInputWriteReporting|beginGroupInputBoundary|persistCustomClaimWrite|customClaimCopyStep|applyInvitationAssignments|completeSignupInvitation|assignScopedRoleToUser|assignTenantRoleToUser|joinInvitationGroup|upsertGroupMembership|adminUpsertGroupMembership|writeGroupMembership|replaceSourceMemberships|createRoleAssignment)\(|\b(?:passkey|passkeys|passkeyRepo)\.create\(/g;

type Classification = { after: RegExp } | 'existing' | 'helper';

const ACCOUNT_RESOLVED = /resolveAccountDataContext(?:FromHono|ByIdentifier)?\(/;
const REGISTRATION_SETTLED = /settleRegistrationPending\(/;
const ACCOUNT_WRITTEN = /writeCanonicalAccountAuthoritative\(/;

/** `file :: function :: call` → classification, one entry per call site. */
const CALLERS: Record<string, Classification> = {
  // Passkey sign-up and add: after the account the sign-up created (or the signed-in one).
  'ar-auth/src/direct-auth.ts :: directPasskeySignupFinishHandler :: passkey.create': {
    after: ACCOUNT_RESOLVED,
  },
  'ar-auth/src/direct-auth.ts :: directPasskeySignupFinishHandler :: completeSignupInvitation': {
    after: REGISTRATION_SETTLED,
  },
  'ar-auth/src/direct-auth.ts :: completeDirectEmailVerification :: withGroupInputWrite': {
    after: REGISTRATION_SETTLED,
  },
  'ar-auth/src/direct-auth.ts :: completeDirectEmailVerification :: completeSignupInvitation': {
    after: REGISTRATION_SETTLED,
  },
  'ar-auth/src/direct-auth.ts :: directPasskeyRegisterFinishHandler :: passkey.create': {
    after: ACCOUNT_RESOLVED,
  },
  'ar-auth/src/passkey.ts :: passkeyRegisterVerifyHandler :: passkey.create': {
    after: ACCOUNT_RESOLVED,
  },
  'ar-auth/src/email-code.ts :: emailCodeVerifyHandler :: withGroupInputWrite': {
    after: REGISTRATION_SETTLED,
  },
  'ar-auth/src/totp.ts :: totpSignupActivateHandler :: completeSignupInvitation': {
    after: ACCOUNT_RESOLVED,
  },
  // Called by the registration paths above, after settleRegistrationPending.
  'ar-auth/src/registration-field-utils.ts :: persistRegistrationFieldValues :: persistCustomClaimWrite':
    'helper',
  'ar-auth/src/invitation-redemption.ts :: completeSignupInvitation :: applyInvitationAssignments':
    'helper',
  // The directory-migration passkey of an account the directory store already holds.
  'ar-auth/src/directory-password-login.ts :: directoryMigrationPasskeyVerifyHandler :: passkey.create':
    'existing',
  // Profile completion of the signed-in account.
  'ar-auth/src/login-runtime-flow.ts :: getLogger :: persistCustomClaimWrite': 'existing',
  // CSV import: the account first, then the boundary (C3a order); the update path is existing.
  'ar-management/src/user-import-jobs.ts :: writeAuthoritative :: withGroupInputWrite': {
    after: ACCOUNT_WRITTEN,
  },
  'ar-management/src/user-import-jobs.ts :: writeAuthoritative :: persistCustomClaimWrite': {
    after: ACCOUNT_WRITTEN,
  },
  'ar-management/src/user-import-jobs.ts :: updateImportedUser :: withGroupInputWrite': 'existing',
  'ar-management/src/user-import-jobs.ts :: updateImportedUser :: persistCustomClaimWrite':
    'existing',
  // Admin create, then admin updates and the PII-only erasure of an existing user.
  'ar-management/src/admin-users.ts :: writeAuthoritative :: persistCustomClaimWrite': {
    after: ACCOUNT_WRITTEN,
  },
  'ar-management/src/admin-users.ts :: adminUserUpdateHandler :: withGroupInputWriteReporting':
    'existing',
  'ar-management/src/admin-users.ts :: adminUserUpdateHandler :: customClaimCopyStep': 'existing',
  'ar-management/src/admin-users.ts :: adminUserDeletePiiHandler :: withGroupInputWrite':
    'existing',
  // SCIM create (and Bulk create, through the same writer), then updates of a resolved resource.
  'ar-management/src/scim.ts :: persistScimCustomClaimWrite :: persistCustomClaimWrite': 'helper',
  'ar-management/src/scim.ts :: writeAuthoritative :: persistCustomClaimWrite': {
    after: ACCOUNT_WRITTEN,
  },
  'ar-management/src/scim.ts :: scimAssuranceSchema :: withGroupInputWrite': 'existing',
  'ar-management/src/scim.ts :: processUserOperation :: withGroupInputWrite': 'existing',
  // Group admin, SCIM groups and control-plane materialization act on an existing subject.
  'ar-management/src/admin-groups.ts :: adminGroupMemberAddHandler :: adminUpsertGroupMembership':
    'existing',
  'ar-management/src/scim-groups.ts :: setOwnedScimMembers :: upsertGroupMembership': 'existing',
  'ar-management/src/group-role-management.ts :: adminUpsertGroupMembership :: upsertGroupMembership':
    'helper',
  'ar-management/src/identity-mapping-control-plane.ts :: writeSubjectMembership :: writeGroupMembership':
    'existing',
  // Self-service passkey of the signed-in account.
  'ar-management/src/account-passkeys.ts :: completeAccountPasskeyRegistrationHandler :: passkey.create':
    'existing',
  // External sign-up: SAML and bridge JIT after the account resolution.
  'ar-saml/src/sp/acs.ts :: provisionSamlJitAccount :: persistCustomClaimWrite': {
    after: ACCOUNT_RESOLVED,
  },
  'ar-bridge/src/services/identity-stitching.ts :: applyTenantD1JITPlan :: persistCustomClaimWrite':
    { after: ACCOUNT_RESOLVED },
  'ar-bridge/src/services/identity-stitching.ts :: applyTenantD1JITPlan :: upsertGroupMembership': {
    after: ACCOUNT_RESOLVED,
  },
  'ar-bridge/src/services/identity-stitching.ts :: applyTenantD1JITPlan :: assignScopedRoleToUser':
    { after: ACCOUNT_RESOLVED },
  // Helpers inside ar-lib-core.
  'ar-lib-core/src/services/external-signup-invitation.ts :: applyExternalSignupInvitation :: applyInvitationAssignments':
    'helper',
  'ar-lib-core/src/services/invitation-auth-core.ts :: joinInvitationGroup :: upsertGroupMembership':
    'helper',
  'ar-lib-core/src/services/invitation-auth-core.ts :: applyInvitationAssignments :: assignTenantRoleToUser':
    'helper',
  'ar-lib-core/src/services/invitation-auth-core.ts :: applyInvitationAssignments :: joinInvitationGroup':
    'helper',
  'ar-lib-core/src/services/dynamic-groups/write-boundary.ts :: withGroupInputWrite :: beginGroupInputBoundary':
    'helper',
  'ar-lib-core/src/services/dynamic-groups/write-boundary.ts :: withGroupInputWriteReporting :: beginGroupInputBoundary':
    'helper',
  'ar-lib-core/src/services/custom-claims/write-validator.ts :: persistCustomClaimWrite :: withGroupInputWrite':
    'helper',
  // The update's copy step (run by updateExistingUserProfile under its lease, on the account the
  // update holds).
  'ar-lib-core/src/services/custom-claims/write-validator.ts :: customClaimCopyStep :: persistCustomClaimWrite':
    'helper',
};

// A function, a one-line method signature, or a method whose parameters span lines.
const FUNCTION_START =
  /\n(?:export\s+)?(?:async\s+)?function\s+\w+|\n\s+(?:(?:private|public|protected)\s+)?(?:async\s+)?\w+\([^)\n]*\)[^\n{;]*\{\n|\n\s+(?:private|public|protected)\s+(?:async\s+)?\w+\(\n/g;

function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (['node_modules', 'dist', '__tests__', '__fixtures__', '.svelte-kit'].includes(entry.name))
      return [];
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(ts|js)$/.test(entry.name) && !/\.(test|spec|stories|d)\./.test(entry.name)
      ? [path]
      : [];
  });
}

/** Every call site: its key, and the text of its function before the call. */
function callSites(): Array<{ key: string; before: string }> {
  return readdirSync(PACKAGES_DIR, { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory()) return [];
    let files: string[];
    try {
      files = sourceFiles(join(PACKAGES_DIR, entry.name, 'src'));
    } catch {
      return [];
    }
    return files.flatMap((path) => {
      const file = relative(PACKAGES_DIR, path);
      const source = withoutComments(readFileSync(path, 'utf8'));
      return [...source.matchAll(CALL)].flatMap((match) => {
        const index = match.index ?? 0;
        // A declaration of the entry point itself is not a call (nor an interface member).
        if (file === 'ar-lib-core/src/storage/interfaces.ts') return [];
        if (/(?:function\s+|async\s+)$/.test(source.slice(Math.max(0, index - 16), index)))
          return [];
        let start = 0;
        for (const fn of source.matchAll(FUNCTION_START)) {
          if ((fn.index ?? 0) < index) start = fn.index ?? 0;
          else break;
        }
        const before = source.slice(start, index);
        const name = before.match(
          /(?:function\s+(\w+)|(\w+)\([^)\n]*\)[^\n{;]*\{|(?:private|public|protected)\s+(?:async\s+)?(\w+)\(\n)/
        );
        return [
          {
            key: `${file} :: ${name?.[1] ?? name?.[2] ?? name?.[3] ?? '?'} :: ${match[1] ?? 'passkey.create'}`,
            before,
          },
        ];
      });
    });
  });
}

describe('K3 writes run only after the account exists', () => {
  const sites = callSites();

  it('classifies every caller of a K3 entry point', () => {
    expect([...new Set(sites.map((site) => site.key))].sort()).toEqual(Object.keys(CALLERS).sort());
  });

  it('calls a creation path only after the account write or resolution', () => {
    const early = sites.filter((site) => {
      const classification = CALLERS[site.key];
      return typeof classification === 'object' && !classification.after.test(site.before);
    });
    expect(early.map((site) => site.key)).toEqual([]);
  });
});
