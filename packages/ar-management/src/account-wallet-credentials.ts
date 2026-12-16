/**
 * Account API for the end user's own wallet credentials (Phase 1C, C13; no UI in 1C):
 * - GET  /api/account/wallet-credentials              : the end-user identity credentials issued
 *   to this user, with the issuance switch (`enabled`)
 * - POST /api/account/wallet-credentials/:id/revoke   : revoke one of them
 *
 * Ownership is in the queries, never in the handler: the credential must be of this tenant, this
 * session's user, the identity configuration and the end-user issuance mode, so another user's
 * credential, another tenant's, an administrator-mode credential of the same user id and a legacy
 * pre-authorized row all read as "not found". A user who no longer qualifies (or whose tenant
 * turned the setting off) still sees and revokes their own. Revoking needs a fresh
 * re-authentication, is idempotent (a revoked credential answers 200 again, nothing more is
 * written) and writes its audit row in the same atomic unit as the status change.
 */
import type { Context } from 'hono';
import type { Env } from '@authrim/ar-lib-core';
import {
  ACCOUNT_REAUTH_REQUIRED_ERROR,
  IDENTITY_CREDENTIAL_CONFIGURATION_ID,
  IssuedCredentialRepository,
  ensureDatabaseAdapter,
  getLogger,
  getTenantIdFromContext,
  isAccountReauthFresh,
  isEndUserHaipIssuanceAvailable,
  loadEndUserIssuanceSetting,
  resolveAccountReauthTtlSeconds,
  resolveTenantMetadataContext,
  transitionCredentialStatus,
  type DatabaseAdapter,
} from '@authrim/ar-lib-core';
import { requireAccountSession } from './account-page';

export const ACCOUNT_WALLET_CREDENTIAL_LIST_LIMIT = 50;
const MAX_ID_LENGTH = 256;
export const ACCOUNT_WALLET_CREDENTIAL_REVOKED_REASON = 'revoked_by_user';

function setNoStore(c: Context<{ Bindings: Env }>): void {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
}

async function metadataAdapter(
  c: Context<{ Bindings: Env }>,
  tenantId: string
): Promise<DatabaseAdapter> {
  const metadata = await resolveTenantMetadataContext(c.env, tenantId);
  return ensureDatabaseAdapter(metadata.coreDb, 'account-wallet-credentials');
}

const iso = (ms: number) => new Date(ms).toISOString();

export async function listAccountWalletCredentialsHandler(
  c: Context<{ Bindings: Env }>
): Promise<Response> {
  setNoStore(c);
  const accountSession = await requireAccountSession(c);
  if (accountSession instanceof Response) return accountSession;
  const log = getLogger(c).module('ACCOUNT-WALLET-CREDENTIALS');
  const tenantId = getTenantIdFromContext(c);
  try {
    const adapter = await metadataAdapter(c, tenantId);
    // "Enabled" is a hint for a UI: the credentials below are the user's own whatever it says.
    let enabled = false;
    try {
      const setting = await loadEndUserIssuanceSetting(adapter, tenantId);
      enabled = setting.state === 'enabled' && isEndUserHaipIssuanceAvailable();
    } catch (error) {
      log.warn('End-user issuance setting is unreadable', {
        action: 'list',
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
    const rows = await new IssuedCredentialRepository(adapter).listEndUserCredentialsForHolder(
      tenantId,
      accountSession.userId,
      IDENTITY_CREDENTIAL_CONFIGURATION_ID,
      ACCOUNT_WALLET_CREDENTIAL_LIST_LIMIT
    );
    return c.json({
      enabled,
      credentials: rows.map((row) => ({
        id: row.id,
        wallet_label: row.walletLabel,
        status: row.status,
        issued_at: iso(row.issuedAt),
        expires_at: row.expiresAt === null ? null : iso(row.expiresAt * 1000),
        claim_names: row.claimNames ?? [],
        ...(row.status === 'revoked' && row.revokedReason
          ? { revoked_reason: row.revokedReason }
          : {}),
      })),
    });
  } catch (error) {
    log.error('Failed to list wallet credentials', { action: 'list' }, error as Error);
    return c.json(
      { error: 'temporarily_unavailable', error_description: 'The credentials are unreadable' },
      503
    );
  }
}

export async function revokeAccountWalletCredentialHandler(
  c: Context<{ Bindings: Env }>
): Promise<Response> {
  setNoStore(c);
  const accountSession = await requireAccountSession(c);
  if (accountSession instanceof Response) return accountSession;
  const log = getLogger(c).module('ACCOUNT-WALLET-CREDENTIALS');
  const tenantId = getTenantIdFromContext(c);

  // Before anything about the credential is looked at: a stale session learns nothing about it.
  const ttlSeconds = await resolveAccountReauthTtlSeconds(c.env, tenantId);
  if (!isAccountReauthFresh(accountSession.authTime, undefined, ttlSeconds)) {
    return c.json(ACCOUNT_REAUTH_REQUIRED_ERROR, 403);
  }

  const credentialId = c.req.param('id');
  const notFound = () =>
    c.json({ error: 'not_found', error_description: 'Credential was not found' }, 404);
  if (!credentialId || credentialId.length > MAX_ID_LENGTH) return notFound();

  let outcome: Awaited<ReturnType<typeof transitionCredentialStatus>>;
  try {
    const adapter = await metadataAdapter(c, tenantId);
    outcome = await transitionCredentialStatus(adapter, {
      tenantId,
      credentialId,
      from: ['active', 'suspended'],
      to: 'revoked',
      reason: ACCOUNT_WALLET_CREDENTIAL_REVOKED_REASON,
      owner: {
        userId: accountSession.userId,
        credentialConfigurationId: IDENTITY_CREDENTIAL_CONFIGURATION_ID,
        issuanceMode: 'end_user_haip',
      },
      audit: {
        id: `account-revoke:${credentialId}`,
        eventType: 'credential.revoked.user',
        actorType: 'user',
        actorId: accountSession.userId,
        reasonCode: ACCOUNT_WALLET_CREDENTIAL_REVOKED_REASON,
        payload: {},
      },
    });
  } catch (error) {
    log.error('Failed to revoke a wallet credential', { action: 'revoke' }, error as Error);
    return c.json(
      { error: 'temporarily_unavailable', error_description: 'The credential was not revoked' },
      503
    );
  }

  switch (outcome.outcome) {
    case 'not_found':
      return notFound();
    case 'not_allowed':
      // Pending (mid-issuance) or deferred: not something the holder revokes through this API.
      return c.json(
        { error: 'credential_not_revocable', error_description: 'The credential is not revocable' },
        409
      );
    case 'conflict':
      return c.json(
        { error: 'conflict', error_description: 'The credential changed; try again' },
        409
      );
    case 'unchanged':
      // Already revoked (by the user, an administrator or the worker): nothing was written.
      return c.json({ status: 'revoked' });
    case 'changed':
      // Audited by the status transition itself (`credential.revoked.user`, actor = the user), in
      // the same atomic unit; no Account Activity entry: that list needs UI labels (no UI in 1C).
      return c.json({ status: 'revoked' });
  }
}
