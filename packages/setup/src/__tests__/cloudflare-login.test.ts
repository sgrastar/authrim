import { describe, expect, it } from 'vitest';
import { CF_VERSION } from '../core/cf-cli.js';
import { cloudflareLoginCommand } from '../core/cloudflare-login.js';
import { createTranslator, loadTranslations } from '../i18n/index.js';

describe('cloudflareLoginCommand', () => {
  it('is wrangler login in Wrangler mode', () => {
    expect(cloudflareLoginCommand({ AUTHRIM_CLOUDFLARE_CLI: 'wrangler' })).toBe('wrangler login');
  });

  it('is the cf profile sign-in in cf mode', () => {
    // Runnable from any shell: the pinned cf, fetched by npx, not a cf the user may lack on PATH.
    expect(cloudflareLoginCommand({ AUTHRIM_CLOUDFLARE_CLI: 'cf' })).toBe(
      `npx cf@${CF_VERSION} auth create authrim-setup`
    );
    expect(
      cloudflareLoginCommand({ AUTHRIM_CLOUDFLARE_CLI: 'cf', AUTHRIM_CF_PROFILE: 'ops' })
    ).toBe(`npx cf@${CF_VERSION} auth create ops`);
  });

  it('fills the command into the diagnostic text', async () => {
    await loadTranslations('en');
    const t = createTranslator('en');
    const key = 'domain.diagnostic.not_logged_in.next';
    expect(
      t(key, { command: cloudflareLoginCommand({ AUTHRIM_CLOUDFLARE_CLI: 'wrangler' }) })
    ).toContain('`wrangler login`');
    expect(t(key, { command: cloudflareLoginCommand({ AUTHRIM_CLOUDFLARE_CLI: 'cf' }) })).toContain(
      `\`npx cf@${CF_VERSION} auth create authrim-setup\``
    );
  });
});
