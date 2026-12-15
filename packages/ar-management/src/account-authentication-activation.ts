import type { D1Database } from '@cloudflare/workers-types';
import {
  createEnvAccountAuthStateFollower,
  ensureDatabaseAdapter,
  isCanonicalAccountIdForUser,
  settleAccountLifecycle,
  type AccountDirectoryPublication,
  type Env,
} from '@authrim/ar-lib-core';

/**
 * Once an account's directory publication is active, its authentication state settles from the
 * Core account (Core decides; AccountLifecycleService's adopt rule): an account published active
 * becomes able to sign in, a restricted one stays refused with its sessions revoked. Earlier
 * transitions recorded on the account are settled first, as part of the same adoption.
 */
export async function activatePublishedAccountAuthenticationState(
  env: Pick<Env, 'SESSION_REVOCATION_STORE'>,
  tenantCore: D1Database,
  publication: AccountDirectoryPublication,
  activatedAtSeconds: number
): Promise<void> {
  const userId = publication.accountId.startsWith('account:')
    ? publication.accountId.slice('account:'.length)
    : '';
  if (!isCanonicalAccountIdForUser(publication.accountId, userId)) {
    throw new Error('directory_account_authentication_identity_invalid');
  }
  const activatedAtMs = activatedAtSeconds * 1000;
  if (!Number.isSafeInteger(activatedAtMs) || activatedAtMs < 1) {
    throw new Error('directory_account_authentication_version_invalid');
  }
  const settled = await settleAccountLifecycle(
    {
      core: ensureDatabaseAdapter(tenantCore, 'account-directory-authentication-state'),
      authState: createEnvAccountAuthStateFollower(env),
    },
    { tenantId: publication.tenantId, userId, expectedAccountId: publication.accountId }
  );
  if (!settled) {
    throw new Error('directory_account_authentication_state_invalid');
  }
}
