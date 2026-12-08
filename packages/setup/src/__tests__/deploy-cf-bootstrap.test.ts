import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  available: true,
  issue: vi.fn(async () => 'cf-issued-bootstrap-secret'),
  password: vi.fn(async () => 'pasted-bootstrap-token-value'),
  open: vi.fn(async () => true),
}));

vi.mock('../core/cf-bootstrap-token.js', () => ({
  cfBootstrapAvailable: () => mocks.available,
  issueCfBootstrapToken: mocks.issue,
}));

vi.mock('@inquirer/prompts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@inquirer/prompts')>()),
  password: mocks.password,
}));

vi.mock('../core/open-external-url.js', () => ({ openExternalHttpsUrl: mocks.open }));

const { acquireControlBootstrapToken } = await import('../cli/commands/deploy.js');

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const base = { accountId: ACCOUNT, environment: 'prod' };

afterEach(() => {
  mocks.available = true;
  mocks.issue.mockClear();
  mocks.password.mockClear();
  mocks.open.mockClear();
  vi.restoreAllMocks();
});

describe('acquireControlBootstrapToken', () => {
  it('issues an account-owned bootstrap through cf without prompting', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await expect(acquireControlBootstrapToken({ ...base, ownership: 'account' })).resolves.toBe(
      'cf-issued-bootstrap-secret'
    );
    expect(mocks.issue).toHaveBeenCalledWith({ ...base, purpose: 'control' });
    expect(mocks.password).not.toHaveBeenCalled();
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it('falls back to the Dashboard template when cf cannot issue it', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    mocks.issue.mockRejectedValueOnce(new Error('cf_bootstrap_token_inactive'));
    await expect(acquireControlBootstrapToken({ ...base, ownership: 'account' })).resolves.toBe(
      'pasted-bootstrap-token-value'
    );
    expect(mocks.password).toHaveBeenCalledTimes(1);
    expect(mocks.open).toHaveBeenCalledTimes(1);
    expect(log.mock.calls.flat().join('\n')).not.toContain('cf-issued-bootstrap-secret');
  });

  it('prompts as before without the cf session or for a user-owned bootstrap', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    mocks.available = false;
    await acquireControlBootstrapToken({ ...base, ownership: 'account' });
    mocks.available = true;
    await acquireControlBootstrapToken({ ...base, ownership: 'user' });
    expect(mocks.issue).not.toHaveBeenCalled();
    expect(mocks.password).toHaveBeenCalledTimes(2);
  });
});
