import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

const AUDITED_MUTATION_ROUTES = [
  'POST /api/account/guest-upgrade/start',
  'POST /api/account/guest-upgrade/complete',
  'DELETE /api/account/consents/oauth-client',
  'DELETE /api/account/consents/saml-sp',
  'DELETE /api/account/consents/statements/:statementId',
  'DELETE /api/account/devices/:id',
  'DELETE /api/account/passkeys/:id',
  'DELETE /api/account/sessions/:id',
  'DELETE /api/account/totp/:id',
  'DELETE /me/devices/:id',
  'PATCH /api/account/devices/:id',
  'PATCH /api/account/passkeys/:id',
  'PATCH /api/account/profile',
  'PATCH /api/account/totp/:id',
  'PATCH /me/devices/:id',
  'POST /api/account/identifier-replacements/complete',
  'POST /api/account/passkeys/complete',
  'POST /api/account/reauth/email-code/complete',
  'POST /api/account/reauth/passkey/complete',
  'POST /api/account/reauth/totp/complete',
  'POST /api/account/totp/activate',
  'POST /api/account/totp/backup-codes/regenerate',
  'POST /api/account/totp/options',
  // Audited by the credential status transition (credential_status audit row, actor = user).
  'POST /api/account/wallet-credentials/:id/revoke',
] as const;

// These routes only issue or consume short-lived navigation/authentication challenges.
// They do not change durable account profile, credential, device, or session state.
const EPHEMERAL_MUTATION_ROUTES = [
  'POST /api/account/identifier-replacements/start',
  'POST /api/account/passkeys/options',
  'POST /api/account/reauth/email-code/send',
  'POST /api/account/reauth/passkey/options',
  'POST /api/account/return',
  'POST /api/account/return/:id/consume',
] as const;

const ACCOUNT_AUDIT_ACTIONS = [
  'account.guest.created',
  'account.guest.upgrade_failed',
  'account.guest.upgrade_started',
  'account.guest.upgraded',
  'account.consent.withdrawn',
  'account.device.unlinked',
  'account.device.updated',
  'account.email.added',
  'account.email.changed',
  'account.email.reauthenticated',
  'account.passkey.created',
  'account.passkey.deleted',
  'account.passkey.reauthenticated',
  'account.passkey.updated',
  'account.profile.name_updated',
  'account.session.revoked',
  'account.totp.activated',
  'account.totp.backup_codes_regenerated',
  'account.totp.enrollment_started',
  'account.totp.reauthenticated',
  'account.totp.removed',
  'account.totp.updated',
] as const;

const AUDIT_PRODUCER_FILES = [
  'packages/ar-auth/src/guest-login.ts',
  'packages/ar-management/src/account-guest-upgrade.ts',
  'packages/ar-management/src/account-consents.ts',
  'packages/ar-management/src/account-page.ts',
  'packages/ar-management/src/account-identifier-replacement.ts',
  'packages/ar-management/src/account-passkeys.ts',
  'packages/ar-management/src/account-sessions.ts',
  'packages/ar-management/src/account-totp.ts',
  'packages/ar-management/src/identifier-replacement-scheduled.ts',
  'packages/ar-management/src/self-service-devices.ts',
] as const;

function readRepositoryFile(path: string): string {
  return readFileSync(`${REPO_ROOT}${path}`, 'utf8');
}

describe('Account Page audit coverage', () => {
  it('requires every state-changing Account Page route to be classified', () => {
    const indexSource = readRepositoryFile('packages/ar-management/src/index.ts');
    const actualRoutes = [...indexSource.matchAll(/app\.(post|patch|delete)\(\s*'([^']+)'/gu)]
      .map((match) => `${match[1].toUpperCase()} ${match[2]}`)
      .filter((route) => route.includes(' /api/account/') || route.includes(' /me/'))
      .sort();

    expect(actualRoutes).toEqual([...AUDITED_MUTATION_ROUTES, ...EPHEMERAL_MUTATION_ROUTES].sort());
  });

  it('keeps emitted account actions visible in Admin and Account Activity', () => {
    const producerSource = AUDIT_PRODUCER_FILES.map(readRepositoryFile).join('\n');
    const emittedActions = [
      ...new Set(
        [...producerSource.matchAll(/action:\s*'(account\.[^']+)'/gu)].map((match) => match[1])
      ),
    ].sort();
    expect(emittedActions).toEqual([...ACCOUNT_AUDIT_ACTIONS].sort());

    const adminLabels = readRepositoryFile(
      'packages/ar-admin-ui/src/lib/admin/account-audit-action-label.ts'
    );
    const accountActivity = readRepositoryFile(
      'packages/ar-login-ui/src/lib/components/account/widgets/AccountActivityWidget.svelte'
    );
    for (const action of ACCOUNT_AUDIT_ACTIONS) {
      expect(adminLabels).toContain(`'${action}'`);
      expect(accountActivity).toContain(`'${action}'`);
    }
  });

  it('keeps the external identity bridge account actions visible in Admin and Account Activity', () => {
    const bridgeSource = [
      'packages/ar-bridge/src/handlers/link.ts',
      'packages/ar-bridge/src/handlers/callback.ts',
      'packages/ar-bridge/src/services/link-intent.ts',
    ]
      .map(readRepositoryFile)
      .join('\n');
    const emitted = [
      ...new Set(
        [...bridgeSource.matchAll(/'(account\.social_account\.[a-z_]+)'/gu)].map((m) => m[1])
      ),
    ].sort();
    expect(emitted).toEqual(['account.social_account.linked', 'account.social_account.unlinked']);

    const adminLabels = readRepositoryFile(
      'packages/ar-admin-ui/src/lib/admin/account-audit-action-label.ts'
    );
    const accountActivity = readRepositoryFile(
      'packages/ar-login-ui/src/lib/components/account/widgets/AccountActivityWidget.svelte'
    );
    for (const action of emitted) {
      expect(adminLabels).toContain(`'${action}'`);
      expect(accountActivity).toContain(`'${action}'`);
    }
  });

  it('records the names of fields changed by an administrator without copying field values', () => {
    const source = readRepositoryFile('packages/ar-management/src/admin-users.ts');
    expect(source).toContain('changed_fields: changedFields');
    expect(source).toContain('registration_state: existingProjection.registration_state');
  });

  it('preserves guest registration context when the general Admin UI deletes an account', () => {
    const source = readRepositoryFile('packages/ar-management/src/admin-users.ts');
    // Both deletion paths record the operation once: in the admin audit log (the routed path's
    // admin record is the acceptance's lifecycle audit when that was written, so its call may
    // carry adminRecordCoCommitted), and in the user's history (endUser), with the registration
    // state.
    const deleteAuditCalls = [
      ...source.matchAll(
        /recordAdminOperationAudit\(c, \{\s*(?:\.\.\.\(result\.acceptanceAudited[^\n]*\),\s*)?action: 'user\.deleted',\s*resourceType: 'user',\s*resourceId: userId,\s*metadata: \{([^}]*)\},\s*endUser: \{ userId: userId \},\s*\}\)/gu
      ),
    ];

    expect(deleteAuditCalls).toHaveLength(2);
    for (const call of deleteAuditCalls) {
      expect(call[1]).toContain('registration_state: projection?.registration_state');
    }
  });
});
