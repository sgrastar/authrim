import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultConfig } from '../core/config.js';
import { generateAllSecrets, saveKeysToDirectory } from '../core/keys.js';
import { getEnvironmentPaths } from '../core/paths.js';
import { createApiRoutes, generateSessionToken, parseEnvironmentConfigForEnv } from '../web/api.js';

const sendingDomain = vi.hoisted(() => ({
  inspect: vi.fn(),
  ensure: vi.fn(),
  limits: vi.fn(),
  accountId: vi.fn(),
}));

// The never-fail wrappers stay real and run over the mocked Cloudflare calls, so a throwing
// mock exercises the same path a throwing call would.
vi.mock('../core/email-sending-domain.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../core/email-sending-domain.js')>();
  return {
    ...original,
    inspectEmailSendingDomain: sendingDomain.inspect,
    ensureEmailSendingDomain: sendingDomain.ensure,
    inspectEmailSendingDomainSafely: (fromAddress: string) =>
      original.inspectEmailSendingDomainSafely(fromAddress, sendingDomain.inspect),
    ensureEmailSendingDomainSafely: (fromAddress: string) =>
      original.ensureEmailSendingDomainSafely(fromAddress, sendingDomain.ensure),
    ensureEmailSendingDomainForDeploy: (
      input: Parameters<typeof original.ensureEmailSendingDomainForDeploy>[0]
    ) => original.ensureEmailSendingDomainForDeploy(input, sendingDomain.ensure),
    readEmailSendingLimits: sendingDomain.limits,
  };
});

vi.mock('../core/cloudflare.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/cloudflare.js')>()),
  getAccountId: sendingDomain.accountId,
}));

const readyState = { domain: 'example.com', status: 'ready' as const };

const originalCwd = process.cwd();
let tempDir: string | null = null;

describe('setup web email API', () => {
  beforeEach(async () => {
    sendingDomain.inspect.mockReset().mockResolvedValue(readyState);
    sendingDomain.ensure.mockReset().mockResolvedValue({ ...readyState, action: 'existing' });
    sendingDomain.limits.mockReset().mockResolvedValue(null);
    sendingDomain.accountId.mockReset().mockResolvedValue(null);
    tempDir = await realpath(await mkdtemp(join(tmpdir(), 'authrim-web-email-api-')));
    process.chdir(tempDir);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it('persists Cloudflare Email Service provider state into the environment config', async () => {
    const env = 'prod';
    const envDir = join(tempDir!, '.authrim', env);
    await mkdir(envDir, { recursive: true });
    const initialConfig = createDefaultConfig(env);
    initialConfig.features.email.verificationProtocolOriginTrial = {
      tokens: { 'https://login.example.com': 'A'.repeat(64) },
    };
    await writeFile(join(envDir, 'config.json'), JSON.stringify(initialConfig, null, 2));

    const token = generateSessionToken();
    const app = createApiRoutes();
    const response = await app.request('/email/configure', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Session-Token': token,
      },
      body: JSON.stringify({
        env,
        provider: 'cloudflare',
        fromAddress: 'no-reply@example.com',
        fromName: 'Authrim',
      }),
    });

    expect(response.status).toBe(200);

    const config = JSON.parse(await readFile(join(envDir, 'config.json'), 'utf-8')) as {
      features: {
        email: {
          provider: string;
          configured: boolean;
          fromAddress: string;
          fromName: string;
          verificationProtocolOriginTrial: {
            tokens: Record<string, string>;
          };
        };
      };
    };
    expect(config.features.email).toMatchObject({
      provider: 'cloudflare',
      configured: true,
      fromAddress: 'no-reply@example.com',
      fromName: 'Authrim',
    });
    expect(config.features.email.verificationProtocolOriginTrial.tokens).toEqual({
      'https://login.example.com': 'A'.repeat(64),
    });
    await expect(
      readFile(join(tempDir!, '.authrim-keys', env, 'email_from.txt'), 'utf-8')
    ).rejects.toMatchObject({ code: 'ENOENT' });
    const pending = JSON.parse(
      await readFile(getEnvironmentPaths({ baseDir: tempDir!, env }).pendingEmailSecrets, 'utf-8')
    ) as { provider: string; fromAddress: string };
    expect(pending).toMatchObject({
      provider: 'cloudflare',
      fromAddress: 'no-reply@example.com',
    });
  });

  it('writes email secrets directly to a complete external bundle pinned by config', async () => {
    const env = 'prod';
    const envDir = join(tempDir!, '.authrim', env);
    const pinnedBase = join(tempDir!, 'original-setup-directory');
    const pinnedKeysDir = join(pinnedBase, '.authrim-keys', env);
    await mkdir(envDir, { recursive: true });
    const initialConfig = createDefaultConfig(env);
    initialConfig.keys = {
      ...initialConfig.keys,
      storageType: 'external',
      secretsPath: `${pinnedKeysDir}/`,
    };
    await writeFile(join(envDir, 'config.json'), JSON.stringify(initialConfig, null, 2));
    await saveKeysToDirectory(generateAllSecrets('pinned-email-key'), {
      targetDir: pinnedKeysDir,
    });

    const token = generateSessionToken();
    const response = await createApiRoutes().request('/email/configure', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Session-Token': token,
      },
      body: JSON.stringify({
        env,
        provider: 'cloudflare',
        fromAddress: 'pinned@example.com',
      }),
    });

    expect(response.status).toBe(200);
    await expect(readFile(join(pinnedKeysDir, 'email_from.txt'), 'utf-8')).resolves.toBe(
      'pinned@example.com'
    );
    await expect(
      readFile(join(tempDir!, '.authrim-keys', env, 'email_from.txt'), 'utf-8')
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('promotes staged email secrets after atomic key generation', async () => {
    const env = 'fresh';
    const envDir = join(tempDir!, '.authrim', env);
    await mkdir(envDir, { recursive: true });
    await writeFile(join(envDir, 'config.json'), JSON.stringify(createDefaultConfig(env), null, 2));
    const token = generateSessionToken();
    const app = createApiRoutes();

    const configureResponse = await app.request('/email/configure', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': token },
      body: JSON.stringify({
        env,
        provider: 'resend',
        apiKey: 're_fresh_secret',
        fromAddress: 'fresh@example.com',
      }),
    });
    expect(configureResponse.status).toBe(200);

    const keyResponse = await app.request('/keys/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': token },
      body: JSON.stringify({ env, keyId: 'fresh-email-key' }),
    });
    expect(keyResponse.status).toBe(200);
    await expect(keyResponse.json()).resolves.toMatchObject({ success: true });

    const keysDir = join(tempDir!, '.authrim-keys', env);
    await expect(readFile(join(keysDir, 'email_from.txt'), 'utf-8')).resolves.toBe(
      'fresh@example.com'
    );
    await expect(readFile(join(keysDir, 'resend_api_key.txt'), 'utf-8')).resolves.toBe(
      're_fresh_secret'
    );
    await expect(
      readFile(getEnvironmentPaths({ baseDir: tempDir!, env }).pendingEmailSecrets, 'utf-8')
    ).rejects.toMatchObject({ code: 'ENOENT' });
    const committedConfig = JSON.parse(
      await readFile(getEnvironmentPaths({ baseDir: tempDir!, env }).config, 'utf-8')
    ) as { keys: { keyId?: string; publicKeyJwk?: unknown; secretsPath: string } };
    expect(committedConfig.keys.keyId).toBe('fresh-email-key');
    expect(committedConfig.keys.publicKeyJwk).toBeTruthy();
    expect(committedConfig.keys.secretsPath).toBe(`${keysDir}/`);
  });

  it('rejects direct key generation without a config and leaves no key artifact', async () => {
    const env = 'missing-key-config';
    const response = await createApiRoutes().request('/keys/generate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Session-Token': generateSessionToken(),
      },
      body: JSON.stringify({ env, keyId: 'must-not-exist' }),
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      success: false,
      errorCode: 'environment_config_required',
    });
    await expect(
      readFile(join(tempDir!, '.authrim-keys', env, 'metadata.json'), 'utf-8')
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      readFile(getEnvironmentPaths({ baseDir: tempDir!, env }).config, 'utf-8')
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('leaves no secret artifact when configuring an unknown environment', async () => {
    const env = 'missing-email-env';
    const response = await createApiRoutes().request('/email/configure', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Session-Token': generateSessionToken(),
      },
      body: JSON.stringify({
        env,
        provider: 'resend',
        apiKey: 're_must_not_be_written',
        fromAddress: 'missing@example.com',
      }),
    });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ success: false });
    await expect(
      readFile(getEnvironmentPaths({ baseDir: tempDir!, env }).pendingEmailSecrets, 'utf-8')
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      readFile(join(tempDir!, '.authrim-keys', env, 'email_from.txt'), 'utf-8')
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('orders email transactions as stage, config commit, then promotion', async () => {
    const source = await readFile(new URL('../web/api.ts', import.meta.url), 'utf-8');
    const configureRoute = source.slice(
      source.indexOf("api.post('/email/configure'"),
      source.indexOf("api.post('/service-site/configure'")
    );
    const configureStage = configureRoute.indexOf('await stagePendingEmailSecrets({');
    const configureCommit = configureRoute.indexOf('await saveEnvironmentConfig(');
    const configurePromotion = configureRoute.indexOf('await promotePendingEmailSecrets({');
    expect(configureStage).toBeGreaterThanOrEqual(0);
    expect(configureCommit).toBeGreaterThan(configureStage);
    expect(configurePromotion).toBeGreaterThan(configureCommit);

    const enableRoute = source.slice(
      source.indexOf("api.post('/env/email/cloudflare/enable'"),
      source.indexOf("api.post('/", source.indexOf("api.post('/env/email/cloudflare/enable'") + 1)
    );
    const enableStage = enableRoute.indexOf('await stagePendingEmailSecrets({');
    const enableCommit = enableRoute.indexOf('await saveEnvironmentConfig(');
    const enablePromotion = enableRoute.indexOf('await promotePendingEmailSecrets({');
    expect(enableStage).toBeGreaterThanOrEqual(0);
    expect(enableCommit).toBeGreaterThan(enableStage);
    expect(enablePromotion).toBeGreaterThan(enableCommit);
  });

  it('includes the read-only sending-domain result when configuring Cloudflare email', async () => {
    const env = 'prod';
    const envDir = join(tempDir!, '.authrim', env);
    await mkdir(envDir, { recursive: true });
    await writeFile(join(envDir, 'config.json'), JSON.stringify(createDefaultConfig(env), null, 2));

    const response = await createApiRoutes().request('/email/configure', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': generateSessionToken() },
      body: JSON.stringify({ env, provider: 'cloudflare', fromAddress: 'no-reply@example.com' }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      sendingDomain: readyState,
      sendingDomainMessage: { level: 'ok', key: 'emailSendingDomain.ready' },
    });
    expect(sendingDomain.inspect).toHaveBeenCalledWith('no-reply@example.com');
    expect(sendingDomain.ensure).not.toHaveBeenCalled();
  });

  it('does not inspect a sending domain for other providers', async () => {
    const env = 'prod';
    const envDir = join(tempDir!, '.authrim', env);
    await mkdir(envDir, { recursive: true });
    await writeFile(join(envDir, 'config.json'), JSON.stringify(createDefaultConfig(env), null, 2));

    const response = await createApiRoutes().request('/email/configure', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': generateSessionToken() },
      body: JSON.stringify({
        env,
        provider: 'resend',
        apiKey: 're_key',
        fromAddress: 'no-reply@example.com',
      }),
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.sendingDomain).toBeUndefined();
    expect(sendingDomain.inspect).not.toHaveBeenCalled();
  });

  it('still saves the configuration when the sending-domain check throws', async () => {
    sendingDomain.inspect.mockRejectedValue(new Error('cloudflare down'));
    const env = 'prod';
    const envDir = join(tempDir!, '.authrim', env);
    await mkdir(envDir, { recursive: true });
    await writeFile(join(envDir, 'config.json'), JSON.stringify(createDefaultConfig(env), null, 2));

    const response = await createApiRoutes().request('/email/configure', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': generateSessionToken() },
      body: JSON.stringify({ env, provider: 'cloudflare', fromAddress: 'no-reply@example.com' }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      sendingDomain: { status: 'unavailable' },
      sendingDomainMessage: { level: 'warning' },
    });
  });

  describe('POST /email/cloudflare/domain-status', () => {
    const post = (body: unknown, token: string | null = generateSessionToken()) =>
      createApiRoutes().request('/email/cloudflare/domain-status', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'X-Session-Token': token } : {}),
        },
        body: JSON.stringify(body),
      });

    it('returns the state, the limits and the message without creating anything', async () => {
      sendingDomain.accountId.mockResolvedValue('acct-1');
      sendingDomain.limits.mockResolvedValue({
        quota: { value: 1000, unit: 'day' },
        recipientMode: 'verified_only',
      });

      const response = await post({ fromAddress: 'no-reply@example.com' });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        success: true,
        sendingDomain: readyState,
        limits: { quota: { value: 1000, unit: 'day' }, recipientMode: 'verified_only' },
        message: {
          level: 'ok',
          key: 'emailSendingDomain.ready',
          params: { domain: 'example.com' },
        },
      });
      expect(sendingDomain.limits).toHaveBeenCalledWith('acct-1');
      expect(sendingDomain.ensure).not.toHaveBeenCalled();
    });

    it('returns null limits without an account id and survives a throwing check', async () => {
      sendingDomain.inspect.mockRejectedValue(new Error('boom'));

      const response = await post({ fromAddress: 'no-reply@example.com' });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        success: true,
        limits: null,
        sendingDomain: { status: 'unavailable' },
        message: { level: 'warning' },
      });
      expect(sendingDomain.limits).not.toHaveBeenCalled();
    });

    it('rejects an invalid address and a missing session token', async () => {
      expect((await post({ fromAddress: 'not-an-address' })).status).toBe(400);
      expect((await post({ fromAddress: 'no-reply@example.com' }, null)).status).toBe(401);
      expect(sendingDomain.inspect).not.toHaveBeenCalled();
    });
  });

  it('registers the sending domain before building in the Cloudflare enable route', async () => {
    const source = await readFile(new URL('../web/api.ts', import.meta.url), 'utf-8');
    const start = source.indexOf("api.post('/env/email/cloudflare/enable'");
    const route = source.slice(start, source.indexOf("api.post('/", start + 1));
    const ensure = route.indexOf('ensureEmailSendingDomainSafely(');
    expect(ensure).toBeGreaterThanOrEqual(0);
    expect(ensure).toBeLessThan(route.indexOf("addProgress('Building packages...')"));
    expect(route).toContain('sendingDomain: sendingDomainResult');
    expect(route).toContain('emailSendingDomainMessage(sendingDomainResult)');
  });

  // That the step cannot fail a deployment, and when it is skipped, is tested by execution in
  // email-sending-domain.test.ts; this only pins where the routes call it.
  it('calls the deploy sending-domain step ahead of the Worker deployment', async () => {
    const source = await readFile(new URL('../web/api.ts', import.meta.url), 'utf-8');
    const deployStart = source.indexOf("api.post('/deploy'");
    const deploy = source.slice(deployStart, source.indexOf("api.post('/", deployStart + 1));
    const step = deploy.indexOf('ensureSendingDomainForDeploy(');
    expect(step).toBeGreaterThanOrEqual(0);
    expect(step).toBeLessThan(deploy.indexOf('deployAll(workerDeployOptions'));
    expect(source).toContain("['ar-plugin-runner', 'ar-auth', 'ar-management']");
    // A later update must reach it as well: that is how a domain that could not be registered
    // at first (missing permission, provider changed) gets registered.
    const updateStart = source.indexOf("api.post('/update/workers'");
    const update = source.slice(updateStart, source.indexOf("api.post('/", updateStart + 1));
    const updateStep = update.indexOf('ensureSendingDomainForDeploy(');
    expect(updateStep).toBeGreaterThanOrEqual(0);
    expect(updateStep).toBeLessThan(update.indexOf('deployAll(workerDeployOptions'));
    expect(deploy).toContain('resume: Boolean(resumeSummary)');
    expect(deploy).toMatch(/ensureSendingDomainForDeploy\(\s*\{[^}]*dryRun: Boolean\(dryRun\)/u);
  });

  it('rejects path-like environment names before setup actions run', async () => {
    const token = generateSessionToken();
    const app = createApiRoutes();
    const response = await app.request('/deploy', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Session-Token': token,
      },
      body: JSON.stringify({
        env: '../prod',
        dryRun: true,
        skipBuild: true,
      }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      success: false,
      error: 'Invalid environment name',
    });
  });

  it('rejects a config file from a different environment', () => {
    const prodConfig = createDefaultConfig('prod');

    expect(() => parseEnvironmentConfigForEnv(prodConfig, 'staging')).toThrow(
      'Config environment mismatch'
    );
  });
});
