import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ensureCfSession = vi.fn();

vi.mock('../core/cf-session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/cf-session.js')>()),
  ensureCfSession: (...args: unknown[]) => ensureCfSession(...args),
}));

const { checkAuth, getCloudflareApiToken } = await import('../core/cloudflare.js');
const { isServedWithoutCloudflareSession } = await import('../web/server.js');

const saved = { ...process.env };

beforeEach(() => {
  ensureCfSession.mockReset();
  process.env.AUTHRIM_CLOUDFLARE_CLI = 'cf';
  delete process.env.CLOUDFLARE_API_TOKEN;
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
});

afterEach(() => {
  process.env = { ...saved };
});

describe('cf mode sign-in gate', () => {
  it('reports not signed in instead of falling back to a Wrangler login', async () => {
    ensureCfSession.mockRejectedValue(new Error('Not signed in'));
    await expect(getCloudflareApiToken()).resolves.toBeNull();
    await expect(checkAuth()).resolves.toEqual({ isLoggedIn: false });
  });

  it('uses the session token once the session is up (and refreshes it on each call)', async () => {
    ensureCfSession.mockImplementation(async () => {
      process.env.CLOUDFLARE_API_TOKEN = 'session-token';
      return { id: 't', value: 'session-token', accountId: 'a', expiresAt: 0 };
    });
    await expect(getCloudflareApiToken()).resolves.toEqual({
      token: 'session-token',
      source: 'env',
    });
    await getCloudflareApiToken();
    expect(ensureCfSession).toHaveBeenCalledTimes(2);
  });

  it('leaves Wrangler mode alone', async () => {
    process.env.AUTHRIM_CLOUDFLARE_CLI = 'wrangler';
    process.env.CLOUDFLARE_API_TOKEN = 'operator-token';
    await expect(getCloudflareApiToken()).resolves.toEqual({
      token: 'operator-token',
      source: 'env',
    });
    expect(ensureCfSession).not.toHaveBeenCalled();
  });
});

describe('Web API without a cf session', () => {
  it('serves only local reads', () => {
    expect(isServedWithoutCloudflareSession('GET', '/api/prerequisites')).toBe(true);
    expect(isServedWithoutCloudflareSession('GET', '/api/state')).toBe(true);
    expect(isServedWithoutCloudflareSession('POST', '/api/config')).toBe(false);
    expect(isServedWithoutCloudflareSession('POST', '/api/deploy')).toBe(false);
    expect(isServedWithoutCloudflareSession('GET', '/api/environments')).toBe(false);
  });
});
