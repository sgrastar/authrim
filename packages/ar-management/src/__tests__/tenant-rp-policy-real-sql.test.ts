import { afterEach, describe, expect, it } from 'vitest';
import {
  buildContractKey,
  CLIENT_PROFILE_PRESETS,
  generateVersion,
  type Env,
} from '@authrim/ar-lib-core';
import { DatabaseSettingsCanonicalStore } from '@authrim/ar-lib-core/services/settings-canonical-store';
import { captureRpPolicy, installRpPolicy } from '../tenant-service-flow-rp-settings';
import { openAdminDatabase } from './helpers/admin-authority-fixture';
import { sqliteAdapterFor } from './helpers/core-schema-sqlite';
import type { SQLiteDatabase } from './test-sqlite';
const opened: SQLiteDatabase[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});
function kv() {
  const data = new Map<string, string>();
  return {
    data,
    binding: {
      get: async (key: string) => data.get(key) ?? null,
      put: async (key: string, value: string) => {
        data.set(key, value);
      },
      list: async ({ prefix }: { prefix: string }) => ({
        keys: [...data.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
      }),
    } as unknown as KVNamespace,
  };
}
describe('RP policy copy against the real canonical settings store', () => {
  it('copies canonical security policy over stale KV, replaces callback settings, and excludes all source key material', async () => {
    const db = openAdminDatabase();
    opened.push(db);
    const admin = sqliteAdapterFor(db);
    const cache = kv(),
      config = kv();
    const env = {
      SETTINGS: cache.binding,
      AUTHRIM_CONFIG: config.binding,
      AUTHRIM_ENVIRONMENT_NAME: 'test',
    } as Env;
    const data = {
      'security.dpop_required': 'always',
      'security.require_jarm': true,
      'security.trusted_redirect_origins': '["https://source.example"]',
      unknown_private_key: 'do-not-copy',
    };
    await new DatabaseSettingsCanonicalStore(admin).replace(
      'security',
      { type: 'client', tenantId: 'source', id: 'old-rp' },
      { data, version: generateVersion(data) }
    );
    cache.data.set(
      'settings:client:source:old-rp:security',
      JSON.stringify({ 'security.dpop_required': 'never' })
    );
    cache.data.set(
      'settings:client:source:old-rp:directory-connector-secret:x',
      '{"secret":"never-copy-this"}'
    );
    const defaults = structuredClone(
      CLIENT_PROFILE_PRESETS.find((preset) => preset.id === 'spa-public')!.defaults
    );
    const contract = {
      ...defaults,
      clientId: 'old-rp',
      version: 9,
      tenantContractVersion: 7,
      preset: 'spa-public',
      encryption: {
        ...defaults.encryption,
        jwksUri: 'https://source.example/jwks',
        jwks: { keys: [{ kty: 'RSA', d: 'never-copy-private-material' }] },
      },
      redirect: {
        ...defaults.redirect,
        allowedRedirectUris: ['https://source.example/callback'],
        allowedRedirectPatterns: ['https://source.example/*'],
      },
    };
    config.data.set(buildContractKey(env, 'client', 'source', 'old-rp'), JSON.stringify(contract));
    const snapshot = await captureRpPolicy(
      env,
      admin,
      'source',
      'old-rp',
      {
        client_id: 'new-rp',
        client_name: 'New RP',
        application_type: 'spa',
        redirect_uris: ['https://target.example/callback'],
      },
      new Set()
    );
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain('do-not-copy');
    expect(serialized).not.toContain('never-copy');
    expect(serialized).not.toContain('https://source.example');
    await installRpPolicy(env, admin, 'target', 'new-rp', snapshot, (value) => value);
    const saved = await new DatabaseSettingsCanonicalStore(admin).load('security', {
      type: 'client',
      tenantId: 'target',
      id: 'new-rp',
    });
    expect(saved?.data).toMatchObject({
      'security.dpop_required': 'always',
      'security.require_jarm': true,
    });
    const target = JSON.parse(
      config.data.get(buildContractKey(env, 'client', 'target', 'new-rp'))!
    ) as {
      clientId: string;
      tenantContractVersion: number;
      redirect: { allowedRedirectUris: string[] };
      encryption: Record<string, unknown>;
    };
    expect(target.clientId).toBe('new-rp');
    expect(target.tenantContractVersion).toBe(1);
    expect(target.redirect.allowedRedirectUris).toEqual(['https://target.example/callback']);
    expect(target.encryption.jwks).toBeUndefined();
    expect(target.encryption.jwksUri).toBeUndefined();
  });
});
