import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getAccountId } from '../core/cloudflare.js';
import { createDefaultConfig } from '../core/config.js';
import { LogArchiveApi } from '../core/log-archive.js';
import { createApiRoutes, generateSessionToken } from '../web/api.js';

const ACCOUNT = 'a'.repeat(32);
const MINTED = 'MINTED_BOOTSTRAP_TOKEN_SENTINEL_0123456789';

const mocks = vi.hoisted(() => ({
  ensure: vi.fn(),
  available: vi.fn(),
  issue: vi.fn(),
  profileAccount: vi.fn(),
  stagedEvidence: vi.fn(),
}));
vi.mock('../core/log-archive-secrets.js', async (original) => ({
  ...(await original<typeof import('../core/log-archive-secrets.js')>()),
  loadStagedLogArchiveEvidence: mocks.stagedEvidence,
}));
vi.mock('../core/log-archive-token-issuance.js', async (original) => ({
  ...(await original<typeof import('../core/log-archive-token-issuance.js')>()),
  ensureLogArchiveTokens: mocks.ensure,
}));
vi.mock('@authrim/ar-lib-logging/iceberg/capabilities', async (original) => ({
  ...(await original<typeof import('@authrim/ar-lib-logging/iceberg/capabilities')>()),
  LOG_ARCHIVE_IMPLEMENTED_MODES: ['scheduled', 'pipeline'],
}));
vi.mock('../core/cf-bootstrap-token.js', () => ({
  cfBootstrapAvailable: mocks.available,
  issueCfBootstrapToken: mocks.issue,
}));
vi.mock('../core/cf-session.js', async (original) => ({
  ...(await original<typeof import('../core/cf-session.js')>()),
  cfProfileTokenAccount: mocks.profileAccount,
}));
vi.mock('../core/cloudflare.js', async (original) => ({
  ...(await original<typeof import('../core/cloudflare.js')>()),
  getAccountId: vi.fn(async () => ACCOUNT),
  // The custom-domain check must not reach Cloudflare from a test.
  callCloudflareApi: async () => ({ kind: 'no_token' as const }),
  isWranglerInstalled: vi.fn(async () => true),
  checkAuth: vi.fn(async () => ({ isLoggedIn: false })),
  getSetupCapabilityDiagnostics: vi.fn(async () => ({})),
  deriveSetupCapabilityEstimate: vi.fn(() => ({})),
  deriveSetupCapabilityStatuses: vi.fn(() => ({})),
}));

const cwd = process.cwd();
let root: string;
let session: string;
function post(body: unknown, origin: string | null = 'http://localhost') {
  return {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Session-Token': session,
      ...(origin ? { Origin: origin } : {}),
    },
    body: JSON.stringify(body),
  };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'web-cf-bootstrap-'));
  process.chdir(root);
  session = generateSessionToken();
  await mkdir(join(root, '.authrim/demo'), { recursive: true });
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ name: 'authrim', version: '0.4.2' })
  );
  const config = createDefaultConfig('demo');
  config.cloudflare = { accountId: ACCOUNT };
  await writeFile(join(root, '.authrim/demo/config.json'), JSON.stringify(config));
  vi.mocked(getAccountId).mockReset().mockResolvedValue(ACCOUNT);
  mocks.ensure.mockReset().mockResolvedValue({ readTokenId: 'read-id', writeTokenId: 'write-id' });
  mocks.available.mockReset().mockReturnValue(true);
  mocks.issue.mockReset().mockResolvedValue(MINTED);
  mocks.profileAccount.mockReset().mockReturnValue(null);
  mocks.stagedEvidence.mockReset().mockResolvedValue(null);
  vi.spyOn(LogArchiveApi.prototype, 'verifyCatalogCredentials').mockResolvedValue();
});
afterEach(async () => {
  process.chdir(cwd);
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe('/log-archive/issue-tokens with bootstrapSource cf', () => {
  const url = 'http://localhost/log-archive/issue-tokens';

  it('mints the token and hands it to the same issuance a pasted token reaches', async () => {
    const response = await createApiRoutes().request(
      url,
      post({ environment: 'demo', mode: 'scheduled', bootstrapSource: 'cf' })
    );
    expect(response.status).toBe(200);
    const text = JSON.stringify(await response.json());
    expect(text).not.toContain(MINTED);
    expect(mocks.available).toHaveBeenCalledWith(ACCOUNT);
    expect(mocks.issue).toHaveBeenCalledWith({
      accountId: ACCOUNT,
      environment: 'demo',
      purpose: 'log-archive',
    });
    expect(mocks.ensure).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: ACCOUNT,
        environment: 'demo',
        mode: 'scheduled',
        bootstrapToken: MINTED,
      })
    );
    expect(mocks.ensure.mock.calls[0]![0]).not.toHaveProperty('bootstrapSource');
  });

  it('rejects bootstrapSource together with a pasted token', async () => {
    const response = await createApiRoutes().request(
      url,
      post({
        environment: 'demo',
        mode: 'scheduled',
        bootstrapSource: 'cf',
        bootstrapToken: 'SENTINEL_PASTED_TOKEN_VALUE_123',
      })
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'log_archive_request_invalid' });
    expect(mocks.issue).not.toHaveBeenCalled();
    expect(mocks.ensure).not.toHaveBeenCalled();
  });

  it('requires one of the token or bootstrapSource', async () => {
    const response = await createApiRoutes().request(
      url,
      post({ environment: 'demo', mode: 'scheduled' })
    );
    expect(response.status).toBe(400);
    expect(mocks.ensure).not.toHaveBeenCalled();
  });

  it('answers 409 when the cf session cannot issue for the account', async () => {
    mocks.available.mockReturnValue(false);
    const response = await createApiRoutes().request(
      url,
      post({ environment: 'demo', mode: 'scheduled', bootstrapSource: 'cf' })
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      success: false,
      error: 'log_archive_cf_bootstrap_unavailable',
    });
    expect(mocks.issue).not.toHaveBeenCalled();
    expect(mocks.ensure).not.toHaveBeenCalled();
  });

  it('issues nothing when staged tokens from an earlier round exist', async () => {
    mocks.stagedEvidence.mockResolvedValue({ bootstrapRevoked: true });
    const response = await createApiRoutes().request(
      url,
      post({ environment: 'demo', mode: 'scheduled', bootstrapSource: 'cf' })
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      success: false,
      error: 'log_archive_staged_credentials_exist',
    });
    expect(mocks.issue).not.toHaveBeenCalled();
    expect(mocks.ensure).not.toHaveBeenCalled();
  });

  it('answers 502 without token text or raw error text when issuing fails', async () => {
    mocks.issue.mockRejectedValue(new Error(`boom ${MINTED}`));
    const response = await createApiRoutes().request(
      url,
      post({ environment: 'demo', mode: 'scheduled', bootstrapSource: 'cf' })
    );
    expect(response.status).toBe(502);
    const text = JSON.stringify(await response.json());
    expect(text).toContain('log_archive_cf_bootstrap_issue_failed');
    expect(text).not.toContain(MINTED);
    expect(text).not.toContain('boom');
    expect(mocks.ensure).not.toHaveBeenCalled();
  });
});

describe('/control/automatic-provisioning/complete with bootstrapSource cf', () => {
  const url = 'http://localhost/control/automatic-provisioning/complete';

  it('rejects bootstrapSource together with a pasted token', async () => {
    const response = await createApiRoutes().request(
      url,
      post({
        env: 'demo',
        bootstrapSource: 'cf',
        bootstrapToken: 'SENTINEL_PASTED_TOKEN_VALUE_123',
      })
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      success: false,
      error: 'Invalid bootstrap token input',
    });
    expect(mocks.issue).not.toHaveBeenCalled();
  });

  it('keeps the same-loopback origin check', async () => {
    const response = await createApiRoutes().request(
      url,
      post({ env: 'demo', bootstrapSource: 'cf' }, null)
    );
    expect(response.status).toBe(403);
    expect(mocks.issue).not.toHaveBeenCalled();
  });
});

describe('/deploy with bootstrapSource cf', () => {
  const url = 'http://localhost/deploy';

  it('rejects bootstrapSource together with a pasted token or ownership', async () => {
    for (const extra of [
      { bootstrapToken: 'SENTINEL_PASTED_TOKEN_VALUE_123' },
      { tokenOwnership: 'account' },
    ]) {
      const response = await createApiRoutes().request(
        url,
        post({ env: 'demo', dryRun: true, bootstrapSource: 'cf', ...extra })
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        success: false,
        error: 'Invalid bootstrap token input',
      });
    }
    expect(mocks.issue).not.toHaveBeenCalled();
  });

  it('keeps the same-loopback origin check', async () => {
    const response = await createApiRoutes().request(
      url,
      post({ env: 'demo', dryRun: true, bootstrapSource: 'cf' }, null)
    );
    expect(response.status).toBe(403);
    expect(mocks.issue).not.toHaveBeenCalled();
  });
});

describe('/prerequisites', () => {
  it('exposes whether setup can issue the bootstrap token through cf', async () => {
    const app = createApiRoutes();
    mocks.profileAccount.mockReturnValue(null);
    expect(await (await app.request('http://localhost/prerequisites')).json()).toMatchObject({
      cfBootstrapAvailable: false,
      // The suite runs with AUTHRIM_CLOUDFLARE_CLI=wrangler; the page shows this as the reason.
      cfBootstrapUnavailableReason: 'wrangler_selected',
      nodeVersion: process.versions.node,
      // What the environment check shows as the sign-in method.
      cloudflareCli: 'wrangler',
    });
    mocks.profileAccount.mockReturnValue(ACCOUNT);
    expect(await (await app.request('http://localhost/prerequisites')).json()).toMatchObject({
      cfBootstrapAvailable: true,
      cfBootstrapUnavailableReason: null,
    });
  });
});
