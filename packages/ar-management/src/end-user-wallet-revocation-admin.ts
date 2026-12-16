/**
 * Admin API for revoking end-user identity credentials by wallet type (Phase 1A, A5a):
 * - GET  /api/admin/credential-issuance/end-user/wallets          : wallet clients holding live
 *   end-user credentials, with counts (the console's picker)
 * - POST /api/admin/credential-issuance/end-user/revoke-by-wallet : revoke them all
 *
 * The POST is accepted, not performed: behind an L2 admin step-up bound to the tenant and the
 * wallet client id, it writes the audit row and a `wallet.revoke` outbox event in one atomic unit,
 * and the end-user credential revocation worker does the revoking. The event carries the base
 * time (server time at acceptance): credentials created after it are never touched.
 */
import type { Context } from 'hono';
import type { AdminAuthContext, Env } from '@authrim/ar-lib-core';
import {
  IssuedCredentialRepository,
  ensureDatabaseAdapter,
  getLogger,
  getTenantIdFromContext,
  isValidWalletClientId,
  requestWalletRevocation,
  resolveTenantMetadataContext,
  type DatabaseAdapter,
} from '@authrim/ar-lib-core';
import { requireAdminStepUp } from './admin-step-up-gate';
import { END_USER_REVIEW_STATUSES } from './end-user-credential-review';

type HandlerContext = Context<{ Bindings: Env }>;

const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };
export const END_USER_WALLET_LIST_LIMIT = 200;

async function metadataAdapter(c: HandlerContext, tenantId: string): Promise<DatabaseAdapter> {
  const metadata = await resolveTenantMetadataContext(c.env, tenantId);
  return ensureDatabaseAdapter(metadata.coreDb, 'end-user-wallet-revocation-admin');
}

function invalid(c: HandlerContext, description: string) {
  return c.json({ error: 'invalid_request', error_description: description }, 400);
}

export async function adminEndUserWalletsListHandler(c: HandlerContext) {
  const log = getLogger(c).module('CREDENTIAL_ISSUANCE');
  const tenantId = getTenantIdFromContext(c);
  try {
    const adapter = await metadataAdapter(c, tenantId);
    const asOfMs = Date.now();
    const wallets = await new IssuedCredentialRepository(adapter).countEndUserCredentialsByWallet(
      tenantId,
      END_USER_REVIEW_STATUSES,
      END_USER_WALLET_LIST_LIMIT,
      asOfMs
    );
    return c.json(
      {
        as_of: new Date(asOfMs).toISOString(),
        wallets: wallets.map((w) => ({
          client_id: w.clientId,
          credential_count: w.credentialCount,
        })),
      },
      200,
      NO_STORE
    );
  } catch (error) {
    log.error('Failed to list end-user credential wallets', { action: 'list' }, error as Error);
    return c.json(
      { error: 'service_unavailable', error_description: 'The wallets are unreadable' },
      503,
      NO_STORE
    );
  }
}

const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/u;
/** A base time may be at most this far ahead of the server clock (clock skew). */
export const BASE_TIME_FUTURE_SKEW_MS = 5_000;
/** A base time older than this was not read recently enough to confirm. */
export const BASE_TIME_MAX_AGE_MS = 15 * 60 * 1000;

export async function adminEndUserRevokeByWalletHandler(c: HandlerContext) {
  const log = getLogger(c).module('CREDENTIAL_ISSUANCE');
  const tenantId = getTenantIdFromContext(c);
  const auth = (
    c as unknown as Context<{ Bindings: Env; Variables: { adminAuth?: AdminAuthContext } }>
  ).get('adminAuth');
  if (!auth?.userId) return c.json({ error: 'unauthorized' }, 401);

  let body: Record<string, unknown>;
  try {
    body = await c.req.json<Record<string, unknown>>();
  } catch {
    return invalid(c, 'Invalid JSON');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return invalid(c, 'A JSON object is required');
  }
  const clientId = body.client_id;
  if (!isValidWalletClientId(clientId)) {
    return invalid(c, 'client_id must be a wallet client id of 1 to 256 characters');
  }
  const submittedBaseTime = body.base_time;
  const parsedBaseTimeMs =
    typeof submittedBaseTime === 'string' && ISO_DATE_TIME.test(submittedBaseTime)
      ? Date.parse(submittedBaseTime)
      : Number.NaN;
  if (Number.isNaN(parsedBaseTimeMs)) {
    return invalid(c, 'base_time must be an ISO 8601 date-time (the as_of of the wallets list)');
  }
  const nowMs = Date.now();
  if (parsedBaseTimeMs > nowMs + BASE_TIME_FUTURE_SKEW_MS) {
    return invalid(c, 'base_time must not be in the future');
  }
  if (parsedBaseTimeMs < nowMs - BASE_TIME_MAX_AGE_MS) {
    return invalid(c, 'base_time has expired; reload the wallets and try again');
  }
  // Normalised so the step-up binds one spelling of the time.
  const baseTimeMs = parsedBaseTimeMs;
  const baseTime = new Date(baseTimeMs).toISOString();

  let adapter: DatabaseAdapter;
  let credentialCount: number;
  try {
    adapter = await metadataAdapter(c, tenantId);
    credentialCount = await new IssuedCredentialRepository(adapter).countEndUserCredentialsOfWallet(
      tenantId,
      clientId,
      END_USER_REVIEW_STATUSES,
      baseTimeMs
    );
  } catch (error) {
    log.error(
      'Failed to read the wallet credentials',
      { action: 'revoke_by_wallet' },
      error as Error
    );
    return c.json(
      { error: 'service_unavailable', error_description: 'The credentials are unreadable' },
      503,
      NO_STORE
    );
  }

  // The receipt is spent here, after every check that can still refuse the request.
  const refused = await requireAdminStepUp(c as never, {
    operation: 'end_user_credentials.revoke_by_wallet',
    targetTenantId: tenantId,
    targetIds: [clientId],
    params: { client_id: clientId, base_time: baseTime },
  });
  if (refused) return refused;

  const operationId = crypto.randomUUID();
  try {
    await requestWalletRevocation(adapter, {
      tenantId,
      clientId,
      actorId: auth.userId,
      operationId,
      baseTimeMs,
    });
  } catch (error) {
    log.error(
      'Failed to accept the wallet revocation',
      { action: 'revoke_by_wallet' },
      error as Error
    );
    return c.json(
      { error: 'server_error', error_description: 'The revocation was not accepted' },
      500
    );
  }
  return c.json(
    {
      operation_id: operationId,
      client_id: clientId,
      base_time: baseTime,
      credential_count: credentialCount,
    },
    202,
    NO_STORE
  );
}
