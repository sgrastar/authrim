// The fresh admin Env's SETTINGS binding over a SQLite stand-in for the Admin database, migrated
// from its current stream, with the real canonical store, settings manager and runtime readers.
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AUTHENTICATION_METHODS_CACHE_GLOBAL_REVISION_KEY,
  buildAuthenticationMethodsTenantCacheRevisionKey,
  bumpAuthenticationMethodsCacheRevision,
  readAuthenticationMethodsCacheRevision,
} from '@authrim/ar-lib-core/utils/authentication-methods-cache';
import { resolvePlatformSettingsWithSources } from '@authrim/ar-lib-core/services/effective-settings';
import { DatabaseSettingsCanonicalStore } from '@authrim/ar-lib-core/services/settings-canonical-store';
import { ALL_CATEGORY_META } from '@authrim/ar-lib-core/types/settings/catalog';
import {
  createSettingsManager,
  generateVersion,
} from '@authrim/ar-lib-core/utils/settings-manager';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
import { createAwsAdminSettingsStore } from './admin-settings-store';

const REPO_ROOT = resolve(__dirname, '../../../..');
const KEY = 'settings:platform:environment-banner';
const PLATFORM = { type: 'platform' } as const;
const TEXT = 'environment_banner.text';

function adminDatabase() {
  const db = openSqlite();
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/admin/d1/'))) db.exec(sql);
  return { db, adapter: sqliteAdapter(db) };
}

function manager(adapter: ReturnType<typeof sqliteAdapter>) {
  const settings = createSettingsManager({
    env: {},
    kv: createAwsAdminSettingsStore(adapter) as unknown as KVNamespace,
    canonicalStore: new DatabaseSettingsCanonicalStore(adapter),
    cacheTTL: 0,
    strictReads: true,
  });
  for (const meta of Object.values(ALL_CATEGORY_META)) settings.registerCategory(meta);
  return settings;
}

async function save(adapter: ReturnType<typeof sqliteAdapter>, text: string) {
  const settings = manager(adapter);
  const { version } = await settings.getAll('environment-banner', PLATFORM);
  return settings.patch(
    'environment-banner',
    PLATFORM,
    { ifMatch: version, set: { [TEXT]: text } },
    'admin-1'
  );
}

describe('the fresh admin Env SETTINGS binding', () => {
  it('reads every key that is not a settings document as absent, whatever is asked', async () => {
    const { adapter } = adminDatabase();
    const settings = createAwsAdminSettingsStore(adapter);
    for (const key of [
      'authentication-methods:cache-revision:global',
      'settings:platform:no-such-category',
      `${KEY}:extra`,
      'settings:platform:environment banner',
      'settings:tenant:default',
    ]) {
      expect(await settings.get(key)).toBeNull();
      expect(await settings.get(key, 'json')).toBeNull();
    }
    expect(await settings.get(KEY)).toBeNull();
    expect(settings.runtimeCacheTtlMs).toBe(0);
  });

  it('answers the canonical document of each scope as text or JSON', async () => {
    const { adapter } = adminDatabase();
    const store = new DatabaseSettingsCanonicalStore(adapter);
    const data = { [TEXT]: 'Staging' };
    await store.create('environment-banner', PLATFORM, { data, version: generateVersion(data) });
    const oauth = { 'oauth.access_token_expiry': 300 };
    const client = { type: 'client', tenantId: 'default', id: 'app' } as const;
    await store.create('oauth', client, { data: oauth, version: generateVersion(oauth) });
    const settings = createAwsAdminSettingsStore(adapter);
    expect(await settings.get(KEY)).toBe(JSON.stringify(data));
    expect(await settings.get(KEY, { type: 'json' })).toEqual(data);
    expect(await settings.get('settings:client:default:app:oauth', 'json')).toEqual(oauth);
    expect(await settings.get('settings:tenant:default:oauth')).toBeNull();

    const emailSettings = { strategy: 'priority_failover', providerOrder: [] };
    await store.create(
      'email-settings',
      { type: 'tenant', id: 'acme' },
      {
        data: emailSettings,
        version: generateVersion(emailSettings),
      }
    );
    await expect(
      settings.put('settings:tenant:acme:email-settings', JSON.stringify(emailSettings))
    ).resolves.toBeUndefined();
    expect(await settings.get('settings:tenant:acme:email-settings', 'json')).toEqual(
      emailSettings
    );
  });

  it('throws for a document that cannot be read, never reads it as absent', async () => {
    const { db, adapter } = adminDatabase();
    const data = { [TEXT]: 'Staging' };
    await new DatabaseSettingsCanonicalStore(adapter).create('environment-banner', PLATFORM, {
      data,
      version: generateVersion(data),
    });
    db.prepare(
      'UPDATE settings_documents SET document_json = \'{"environment_banner.text":"Other"}\''
    ).run();
    await expect(createAwsAdminSettingsStore(adapter).get(KEY)).rejects.toThrow();
  });

  it('acknowledges only the projection of the document already saved, and writes nothing', async () => {
    const { db, adapter } = adminDatabase();
    const data = { [TEXT]: 'Staging' };
    await new DatabaseSettingsCanonicalStore(adapter).create('environment-banner', PLATFORM, {
      data,
      version: generateVersion(data),
    });
    const before = db.prepare('SELECT * FROM settings_documents').all();
    const settings = createAwsAdminSettingsStore(adapter);
    await expect(settings.put(KEY, JSON.stringify(data))).resolves.toBeUndefined();
    for (const [key, value] of [
      [KEY, JSON.stringify({ [TEXT]: 'Other' })],
      [KEY, '[]'],
      [KEY, 'not json'],
      ['settings:platform:oauth', JSON.stringify({})],
      ['authentication-methods:cache-revision:global', 'r1'],
      ['settings:platform:no-such-category', JSON.stringify(data)],
    ] as const)
      await expect(settings.put(key, value)).rejects.toThrow('aws_admin_settings_write_refused');
    await expect(settings.delete(KEY)).rejects.toThrow('aws_admin_settings_write_refused');
    await expect(settings.list()).rejects.toThrow('aws_admin_settings_write_refused');
    expect(db.prepare('SELECT * FROM settings_documents').all()).toEqual(before);
  });

  it('acknowledges an authentication methods cache revision and keeps nothing', async () => {
    const { adapter } = adminDatabase();
    const settings = createAwsAdminSettingsStore(adapter);
    const env = { SETTINGS: settings as unknown as KVNamespace };
    for (const tenantId of [null, 'default']) {
      await expect(bumpAuthenticationMethodsCacheRevision(env, tenantId)).resolves.toEqual(
        expect.any(String)
      );
    }
    expect(await settings.get(AUTHENTICATION_METHODS_CACHE_GLOBAL_REVISION_KEY)).toBeNull();
    expect(
      await settings.get(buildAuthenticationMethodsTenantCacheRevisionKey('default'))
    ).toBeNull();
    expect(await readAuthenticationMethodsCacheRevision(env, 'default')).toBe('0.0');
    for (const key of [
      `${AUTHENTICATION_METHODS_CACHE_GLOBAL_REVISION_KEY}:extra`,
      buildAuthenticationMethodsTenantCacheRevisionKey(''),
      buildAuthenticationMethodsTenantCacheRevisionKey('default:extra'),
      'cache:authentication-methods:v2:revision:global',
    ]) {
      await expect(settings.put(key, 'r1')).rejects.toThrow('aws_admin_settings_write_refused');
    }
  });

  it("lists one client's documents from the canonical rows, and nothing wider", async () => {
    const { adapter } = adminDatabase();
    const settings = manager(adapter);
    const scope = { type: 'client', tenantId: 'acme', id: 'app-1' } as const;
    const other = { type: 'client', tenantId: 'acme', id: 'app-2' } as const;
    for (const target of [scope, other]) {
      const { version } = await settings.getAll('client', target);
      await settings.patch(
        'client',
        target,
        { ifMatch: version, set: { 'client.sso_enabled': false } },
        'admin-1'
      );
    }
    const store = createAwsAdminSettingsStore(adapter);
    const page = await store.list({ prefix: 'settings:client:acme:app-1:' });
    expect(page).toEqual({
      keys: [{ name: 'settings:client:acme:app-1:client' }],
      list_complete: true,
      cacheStatus: null,
    });
    await expect(store.get(page.keys[0]?.name ?? '')).resolves.toEqual(expect.any(String));
    await expect(store.list({ prefix: 'settings:client:acme:app-3:' })).resolves.toMatchObject({
      keys: [],
    });
    for (const prefix of [
      undefined,
      '',
      'settings:',
      'settings:client:',
      'settings:client:acme:',
      'settings:client:acme:app-1',
      'settings:client:acme:app-1:cl',
      'settings:tenant:acme:',
      'settings:platform:',
    ])
      await expect(store.list(prefix === undefined ? undefined : { prefix })).rejects.toThrow(
        'aws_admin_settings_write_refused'
      );
    await expect(
      store.list({ prefix: 'settings:client:acme:app-1:', cursor: 'x' })
    ).rejects.toThrow('aws_admin_settings_write_refused');
  });

  it('ends a save applied, and the next runtime read on any instance sees it', async () => {
    const { db, adapter } = adminDatabase();
    // Two instances: each its own binding (and so its own runtime settings manager).
    const first = { SETTINGS: createAwsAdminSettingsStore(adapter) as unknown as KVNamespace };
    const second = { SETTINGS: createAwsAdminSettingsStore(adapter) as unknown as KVNamespace };
    const read = async (env: { SETTINGS: KVNamespace }) =>
      (await resolvePlatformSettingsWithSources(env, 'environment-banner')).values[TEXT];
    expect(await read(first)).toBe('');
    expect(await read(second)).toBe('');

    const result = await save(adapter, 'Staging');
    expect(result.applied).toEqual([TEXT]);
    expect(result).not.toHaveProperty('projection');
    expect(
      db
        .prepare(
          "SELECT projection_state, projected_at IS NOT NULL AS projected FROM settings_documents WHERE scope_kind='platform' AND category_or_key='environment-banner'"
        )
        .get()
    ).toEqual({ projection_state: 'applied', projected: 1 });
    expect(await read(first)).toBe('Staging');
    expect(await read(second)).toBe('Staging');

    await save(adapter, 'Production');
    expect(await read(first)).toBe('Production');
    expect(await read(second)).toBe('Production');
  });
});
