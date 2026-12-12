import { describe, expect, it, vi } from 'vitest';
import {
  CF_BOOTSTRAP_TOKEN_TTL_MS,
  CF_CLEANUP_TICKET_TTL_MS,
  CF_TOKEN_SETTLE_DELAY_MS,
  cfBootstrapAvailable,
  issueCfBootstrapToken,
  mintCfCleanupTicket,
  type CfBootstrapDependencies,
} from '../core/cf-bootstrap-token.js';

const ACCOUNT = '0123456789abcdef0123456789abcdef';

function deps(overrides: Partial<CfBootstrapDependencies> = {}) {
  const waits: number[] = [];
  let minted = 0;
  const value: CfBootstrapDependencies & { waits: number[] } = {
    waits,
    profileAccount: () => ACCOUNT,
    mint: vi.fn(async (accountId: string, options: { name?: string; ttlMs: number }) => {
      minted++;
      return {
        id: `token-${minted}`,
        value: `secret-${minted}`,
        accountId,
        expiresAt: options.ttlMs,
      };
    }),
    remove: vi.fn(async () => undefined),
    isActive: vi.fn(async () => true),
    wait: async (delayMs) => {
      waits.push(delayMs);
    },
    ...overrides,
  };
  return value;
}

describe('cfBootstrapAvailable', () => {
  it('is true only for the account of setup’s own cf session', () => {
    expect(cfBootstrapAvailable(ACCOUNT, { profileAccount: () => ACCOUNT })).toBe(true);
    expect(cfBootstrapAvailable(ACCOUNT, { profileAccount: () => null })).toBe(false);
    expect(cfBootstrapAvailable(ACCOUNT, { profileAccount: () => 'f'.repeat(32) })).toBe(false);
  });
});

describe('issueCfBootstrapToken', () => {
  it('mints under the template name with a bounded lifetime and returns the value', async () => {
    const d = deps();
    await expect(
      issueCfBootstrapToken({ accountId: ACCOUNT, environment: 'prod', purpose: 'control' }, d)
    ).resolves.toBe('secret-1');
    expect(d.mint).toHaveBeenCalledWith(ACCOUNT, {
      name: 'authrim-prod-01234567-bootstrap',
      ttlMs: CF_BOOTSTRAP_TOKEN_TTL_MS,
    });
    expect(d.remove).not.toHaveBeenCalled();

    await issueCfBootstrapToken(
      { accountId: ACCOUNT, environment: 'prod', purpose: 'log-archive' },
      d
    );
    expect(d.mint).toHaveBeenLastCalledWith(ACCOUNT, {
      name: 'authrim-prod-01234567-log-archive-bootstrap',
      ttlMs: CF_BOOTSTRAP_TOKEN_TTL_MS,
    });
  });

  it('refuses without the cf session or for another account, minting nothing', async () => {
    const none = deps({ profileAccount: () => null });
    await expect(
      issueCfBootstrapToken({ accountId: ACCOUNT, environment: 'prod', purpose: 'control' }, none)
    ).rejects.toMatchObject({ code: 'cf_bootstrap_unavailable' });
    const other = deps({ profileAccount: () => 'f'.repeat(32) });
    await expect(
      issueCfBootstrapToken({ accountId: ACCOUNT, environment: 'prod', purpose: 'control' }, other)
    ).rejects.toMatchObject({ code: 'cf_bootstrap_account_mismatch' });
    expect(none.mint).not.toHaveBeenCalled();
    expect(other.mint).not.toHaveBeenCalled();
  });

  it('waits for Cloudflare to accept the new token', async () => {
    const isActive = vi
      .fn<CfBootstrapDependencies['isActive']>()
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValue(true);
    const d = deps({ isActive });
    await expect(
      issueCfBootstrapToken({ accountId: ACCOUNT, environment: 'prod', purpose: 'control' }, d)
    ).resolves.toBe('secret-1');
    expect(d.waits).toEqual([500, 1_000, CF_TOKEN_SETTLE_DELAY_MS]);
    expect(isActive).toHaveBeenCalledWith(ACCOUNT, 'secret-1');
    expect(isActive).toHaveBeenCalledTimes(4);
  });

  it('lets an accepted token settle and verifies it again before handing it over', async () => {
    const d = deps();
    await issueCfBootstrapToken({ accountId: ACCOUNT, environment: 'prod', purpose: 'control' }, d);
    expect(d.waits).toEqual([CF_TOKEN_SETTLE_DELAY_MS]);
    expect(d.isActive).toHaveBeenCalledTimes(2);

    // Accepted once, refused after the settle wait: keeps waiting instead of handing it over.
    const isActive = vi
      .fn<CfBootstrapDependencies['isActive']>()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    const flaky = deps({ isActive });
    await expect(
      issueCfBootstrapToken({ accountId: ACCOUNT, environment: 'prod', purpose: 'control' }, flaky)
    ).resolves.toBe('secret-1');
    expect(flaky.waits).toEqual([CF_TOKEN_SETTLE_DELAY_MS, 500, CF_TOKEN_SETTLE_DELAY_MS]);
  });

  it('deletes a token Cloudflare never accepts, without leaking its value', async () => {
    const d = deps({ isActive: vi.fn(async () => false) });
    const error = await issueCfBootstrapToken(
      { accountId: ACCOUNT, environment: 'prod', purpose: 'control' },
      d
    ).catch((caught: unknown) => caught as Error & { code: string });
    expect(error.code).toBe('cf_bootstrap_token_inactive');
    expect(error.message).not.toContain('secret-1');
    expect(d.waits).toEqual([500, 1_000, 2_000, 4_000]);
    expect(d.remove).toHaveBeenCalledWith('token-1', ACCOUNT);
  });
});

describe('mintCfCleanupTicket', () => {
  it('mints a session-named short-lived token and deletes it on dispose', async () => {
    const d = deps();
    const credential = await mintCfCleanupTicket(ACCOUNT, d);
    expect(credential.token).toBe('secret-1');
    expect(d.mint).toHaveBeenCalledWith(ACCOUNT, { ttlMs: CF_CLEANUP_TICKET_TTL_MS });
    expect(d.remove).not.toHaveBeenCalled();
    await credential.dispose();
    expect(d.remove).toHaveBeenCalledWith('token-1', ACCOUNT);
  });

  it('dispose never throws (the token expires on its own)', async () => {
    const d = deps({ remove: vi.fn(async () => Promise.reject(new Error('gone'))) });
    const credential = await mintCfCleanupTicket(ACCOUNT, d);
    await expect(credential.dispose()).resolves.toBeUndefined();
  });
});
