/**
 * One-time Cloudflare tokens issued through the cf profile (`AUTHRIM_CLOUDFLARE_CLI=cf`).
 *
 * Without cf, the Control and log-archive bootstraps ask the operator to create a token from a
 * Dashboard template and paste it. With setup's cf session in use, setup mints that token itself:
 * account-owned, only `Account API Tokens Write` on the account, under the same deterministic name
 * the template uses. The existing bootstrap flows then run unchanged: they verify the token, issue
 * the scoped child tokens, delete stale bootstraps by that name, and finally revoke the token.
 *
 * - Only while setup's own session is in use. With an operator-set `CLOUDFLARE_API_TOKEN` (or
 *   without cf) these helpers report unavailable and callers keep the manual path.
 * - Token values are read from cf's JSON stdout only and never logged or put on argv.
 */
import {
  buildCloudflareBootstrapTokenName,
  detectCloudflareTokenOwnership,
} from './cloudflare-control-token-bootstrap.js';
import {
  cfProfileTokenAccount,
  deleteSessionToken,
  mintTokenManagementToken,
  type CfSessionToken,
} from './cf-session.js';

/**
 * Lifetime of an issued bootstrap token. Revoked by the flow when it finishes; this bounds a
 * token left by a run that failed before then (the next bootstrap deletes it by name).
 */
export const CF_BOOTSTRAP_TOKEN_TTL_MS = 2 * 60 * 60 * 1000;

/** Lifetime of a temporary token-management token (deleted right after use). */
export const CF_TOKEN_MANAGEMENT_TTL_MS = 60 * 60 * 1000;

/** Waits before re-verifying a new token: Cloudflare may take a moment to accept it. */
const ACTIVATION_DELAYS_MS = [500, 1_000, 2_000, 4_000] as const;

export class CfBootstrapTokenError extends Error {
  readonly code:
    | 'cf_bootstrap_unavailable'
    | 'cf_bootstrap_account_mismatch'
    | 'cf_bootstrap_token_inactive';

  constructor(code: CfBootstrapTokenError['code'], message: string) {
    super(message);
    this.name = 'CfBootstrapTokenError';
    this.code = code;
  }
}

export interface CfBootstrapDependencies {
  profileAccount: () => string | null;
  mint: (accountId: string, options: { name?: string; ttlMs: number }) => Promise<CfSessionToken>;
  remove: (id: string, accountId: string) => Promise<void>;
  isActive: (accountId: string, token: string) => Promise<boolean>;
  wait: (delayMs: number) => Promise<void>;
}

const defaultDependencies: CfBootstrapDependencies = {
  profileAccount: () => cfProfileTokenAccount(),
  mint: (accountId, options) => mintTokenManagementToken(accountId, options),
  remove: (id, accountId) => deleteSessionToken(id, accountId),
  isActive: async (accountId, token) =>
    (await detectCloudflareTokenOwnership({ accountId, token })) === 'account',
  wait: (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)),
};

/** True when setup can issue one-time tokens for `accountId` itself (cf session in use). */
export function cfBootstrapAvailable(
  accountId: string,
  deps: Pick<CfBootstrapDependencies, 'profileAccount'> = defaultDependencies
): boolean {
  return deps.profileAccount() === accountId;
}

function requireProfileAccount(accountId: string, deps: CfBootstrapDependencies): void {
  const profileAccount = deps.profileAccount();
  if (profileAccount === null) {
    throw new CfBootstrapTokenError(
      'cf_bootstrap_unavailable',
      'Setup can issue the one-time token only while its cf session is in use.'
    );
  }
  if (profileAccount !== accountId) {
    throw new CfBootstrapTokenError(
      'cf_bootstrap_account_mismatch',
      'The cf session is for a different Cloudflare account than this environment.'
    );
  }
}

async function mintActive(
  accountId: string,
  options: { name?: string; ttlMs: number },
  deps: CfBootstrapDependencies
): Promise<CfSessionToken> {
  const token = await deps.mint(accountId, options);
  for (let attempt = 0; ; attempt++) {
    if (await deps.isActive(accountId, token.value).catch(() => false)) return token;
    const delay = ACTIVATION_DELAYS_MS[attempt];
    if (delay === undefined) break;
    await deps.wait(delay);
  }
  await deps.remove(token.id, accountId).catch(() => undefined);
  throw new CfBootstrapTokenError(
    'cf_bootstrap_token_inactive',
    'Cloudflare did not accept the new one-time token.'
  );
}

/**
 * Issues the one-time bootstrap token for the Control (`control`) or log-archive flow and returns
 * its value. The flow that receives it revokes it when done.
 */
export async function issueCfBootstrapToken(
  input: { accountId: string; environment: string; purpose: 'control' | 'log-archive' },
  deps: CfBootstrapDependencies = defaultDependencies
): Promise<string> {
  requireProfileAccount(input.accountId, deps);
  const token = await mintActive(
    input.accountId,
    {
      name: buildCloudflareBootstrapTokenName({
        accountId: input.accountId,
        environment: input.environment,
        purpose: input.purpose,
      }),
      ttlMs: CF_BOOTSTRAP_TOKEN_TTL_MS,
    },
    deps
  );
  return token.value;
}

/**
 * Mints a temporary token that can manage account API tokens; `dispose` deletes it. Named like a
 * session token, so one left by a run that died is removed by the next run's clean-up.
 */
export async function mintCfTokenManagementCredential(
  accountId: string,
  deps: CfBootstrapDependencies = defaultDependencies
): Promise<{ token: string; dispose: () => Promise<void> }> {
  requireProfileAccount(accountId, deps);
  const minted = await mintActive(accountId, { ttlMs: CF_TOKEN_MANAGEMENT_TTL_MS }, deps);
  return {
    token: minted.value,
    dispose: () => deps.remove(minted.id, accountId).catch(() => undefined),
  };
}
