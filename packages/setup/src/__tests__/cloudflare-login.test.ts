import { describe, expect, it } from 'vitest';
import { cloudflareLoginCommand } from '../core/cloudflare-login.js';
import { createTranslator, loadTranslations } from '../i18n/index.js';

describe('cloudflareLoginCommand', () => {
  it('is wrangler login by default', () => {
    expect(cloudflareLoginCommand({})).toBe('wrangler login');
    expect(cloudflareLoginCommand({ AUTHRIM_CLOUDFLARE_CLI: 'wrangler' })).toBe('wrangler login');
  });

  it('is the cf profile sign-in in cf mode', () => {
    expect(cloudflareLoginCommand({ AUTHRIM_CLOUDFLARE_CLI: 'cf' })).toBe(
      'cf auth create authrim-setup'
    );
  });

  it('fills the command into the diagnostic text', async () => {
    await loadTranslations('en');
    const t = createTranslator('en');
    const key = 'domain.diagnostic.not_logged_in.next';
    expect(t(key, { command: cloudflareLoginCommand({}) })).toContain('`wrangler login`');
    expect(t(key, { command: cloudflareLoginCommand({ AUTHRIM_CLOUDFLARE_CLI: 'cf' }) })).toContain(
      '`cf auth create authrim-setup`'
    );
  });
});
