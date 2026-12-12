import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { D1DynamicPluginInstallationStore } from '../dynamic-worker-installations';
import {
  artifactIdFor,
  digest,
  installationIdFor,
  rows,
  seedArtifact,
  seedConfig,
  seedInstallation,
  seedPlugin,
  VERSION_1,
  VERSION_2,
} from './helpers/dynamic-plugin-seed';
import { createD1, openRunnerDatabase, throwOpaque, type D1Options } from './helpers/sqlite-d1';

const NOW = 1_000;
let database: DatabaseSync;

function store(options: D1Options = {}, now: () => number = () => NOW) {
  const d1 = createD1(database, options);
  return { store: new D1DynamicPluginInstallationStore(d1.db, 'test', now), calls: d1.calls };
}
const target = { tenantId: 'tenant-a', pluginId: 'plugin-a' };
const installation = () =>
  rows<Record<string, unknown>>(
    database,
    "SELECT * FROM plugin_installations WHERE record_kind = 'installation'"
  );

beforeEach(() => {
  database = openRunnerDatabase();
  seedPlugin(database);
});

describe('configure enabled', () => {
  const enable = (extra: Record<string, unknown> = {}) => ({ ...target, enabled: true, ...extra });

  it('creates an enabled installation pinned to the active release', async () => {
    const installationId = await installationIdFor('tenant-a');
    await expect(store().store.configure(enable())).resolves.toEqual({
      installationId,
      tenantId: 'tenant-a',
      pluginId: 'plugin-a',
      state: 'enabled',
      configVersion: 1,
      pinnedVersionDigest: VERSION_1,
    });
    expect(installation()).toMatchObject([
      {
        installation_id: installationId,
        plugin_id: 'plugin-a',
        state: 'enabled',
        config_version: 1,
        pending_activation_request_id: null,
        pinned_version_digest: VERSION_1,
        pinned_activated_at: NOW,
        platform_concurrency_cap: 4,
        platform_rate_per_minute: 60,
        created_at: NOW,
        updated_at: NOW,
      },
    ]);
  });

  it('commits the installation and pin in one single-statement batch', async () => {
    const { store: s, calls } = store();
    await s.configure(enable());
    const batch = calls.filter((c) => c.kind === 'batch');
    expect(batch).toHaveLength(1);
    expect(batch[0]?.values).toEqual([
      await installationIdFor('tenant-a'),
      'tenant-a',
      'plugin-a',
      'plugin-a',
      VERSION_1,
      NOW,
      NOW,
      NOW,
      'plugin-a',
      VERSION_1,
      null,
      null,
    ]);
  });

  it('re-enables a disabled installation on its pinned release without advancing the pin', async () => {
    const installationId = await seedInstallation(database, { state: 'disabled' });
    seedArtifact(database, installationId, VERSION_1);
    seedPlugin(database, { version: VERSION_2 });
    const { store: s, calls } = store({}, () => 2_000);
    await expect(s.configure(enable())).resolves.toMatchObject({
      state: 'enabled',
      pinnedVersionDigest: VERSION_1,
    });
    expect(calls.find((c) => c.kind === 'batch')?.values).toHaveLength(12);
    expect(installation()).toMatchObject([
      {
        state: 'enabled',
        pinned_version_digest: VERSION_1,
        pinned_activated_at: 1,
        created_at: 1,
        updated_at: 2_000,
      },
    ]);
  });

  it('activates a staged request and clears its fence', async () => {
    await seedInstallation(database, { pending: 'activation-1' });
    await expect(
      store().store.configure(enable({ activationRequestId: 'activation-1' }))
    ).resolves.toMatchObject({ state: 'enabled', pinnedVersionDigest: VERSION_1 });
    expect(installation()).toMatchObject([
      { state: 'enabled', pending_activation_request_id: null, pinned_version_digest: VERSION_1 },
    ]);
  });

  it.each([
    ['a request with nothing staged', {}, enable({ activationRequestId: 'activation-1' })],
    [
      'a different staged request',
      { pending: 'activation-2' },
      enable({ activationRequestId: 'activation-1' }),
    ],
    ['a missing request while one is staged', { pending: 'activation-2' }, enable()],
    [
      'a request on an unfenced installation',
      { state: 'disabled' as const },
      enable({ activationRequestId: 'x' }),
    ],
  ])('refuses %s', async (_label, seed, input) => {
    if (Object.keys(seed).length > 0) await seedInstallation(database, seed);
    await expect(store().store.configure(input)).rejects.toThrow(
      /^plugin_dynamic_activation_request_mismatch$/u
    );
    expect(installation().every((row) => row.pinned_version_digest === null)).toBe(true);
  });

  it.each([
    [
      'no manifest',
      () =>
        database.exec(
          'UPDATE plugin_releases SET manifest_state = NULL, manifest_updated_at = NULL'
        ),
    ],
    [
      'staging manifest',
      () =>
        database.exec(
          "UPDATE plugin_releases SET manifest_state = 'staging', manifest_updated_at = 99 WHERE manifest_state IS NOT NULL"
        ),
    ],
    ['revoked release', () => database.exec("UPDATE plugin_releases SET state = 'revoked'")],
  ])('refuses with %s', async (_label, mutate) => {
    mutate();
    await expect(store().store.configure(enable())).rejects.toThrow(
      /^plugin_dynamic_installation_version_unavailable$/u
    );
  });

  it('refuses when the pinned release was revoked while the manifest is still published', async () => {
    const installationId = await seedInstallation(database, { state: 'disabled' });
    seedArtifact(database, installationId, VERSION_1);
    seedPlugin(database, { version: VERSION_2 });
    database.exec(
      `UPDATE plugin_releases SET state = 'revoked' WHERE version_digest = '${VERSION_1}'`
    );
    await expect(store().store.configure(enable())).rejects.toThrow(
      /^plugin_dynamic_installation_pinned_version_revoked$/u
    );
  });

  describe('required credentials', () => {
    beforeEach(() => {
      database = openRunnerDatabase();
      seedPlugin(database, { slots: [{ configKey: 'apiKey', required: true }] });
    });
    it('refuses a new installation when the release needs a credential', async () => {
      await expect(store().store.configure(enable())).rejects.toThrow(
        /^plugin_dynamic_installation_credentials_missing$/u
      );
      expect(installation()).toEqual([]);
    });
    it('refuses an existing installation without the matching stored credential', async () => {
      await seedInstallation(database, { state: 'disabled' });
      await expect(store().store.configure(enable())).rejects.toThrow(
        /^plugin_dynamic_installation_credentials_missing$/u
      );
    });
    it.each([
      ['other host', { host: 'evil.example.com' }],
      ['other kind', { kind: 'header' as const, name: 'X-Key' }],
      ['other key', { key: 'otherKey' }],
      ['other version', { version: 2 }],
    ])('refuses a stored credential with %s', async (_label, options) => {
      const id = await seedInstallation(database, { state: 'disabled', configVersion: 1 });
      const { key, ...rest } = options as { key?: string };
      seedConfig(database, id, key ?? 'apiKey', rest);
      if ('version' in rest) {
        database.exec(
          "UPDATE plugin_installations SET config_version = 1 WHERE record_kind = 'installation'"
        );
      }
      await expect(store().store.configure(enable())).rejects.toThrow(
        /^plugin_dynamic_installation_credentials_missing$/u
      );
    });
    it('accepts a matching credential at the current config version, comparing names case-insensitively', async () => {
      const id = await seedInstallation(database, { state: 'disabled', configVersion: 2 });
      seedConfig(database, id, 'apiKey', { version: 2, name: 'AUTHORIZATION' });
      await expect(store().store.configure(enable())).resolves.toMatchObject({
        state: 'enabled',
        configVersion: 2,
      });
    });
    it('checks credentials against the pinned release, not the newest manifest', async () => {
      const id = await seedInstallation(database, { state: 'disabled' });
      seedArtifact(database, id, VERSION_1);
      seedPlugin(database, {
        version: VERSION_2,
        slots: [
          { configKey: 'apiKey', required: true },
          { configKey: 'extra', required: true, destinationHost: 'other.example.com' },
        ],
      });
      seedConfig(database, id, 'apiKey');
      await expect(store().store.configure(enable())).resolves.toMatchObject({
        pinnedVersionDigest: VERSION_1,
      });
    });
    it('ignores optional slots', async () => {
      database = openRunnerDatabase();
      seedPlugin(database, { slots: [{ configKey: 'apiKey', required: false }] });
      await expect(store().store.configure(enable())).resolves.toMatchObject({ state: 'enabled' });
    });
    it('fails closed on invalid or oversized credential slots JSON', async () => {
      const seventeenSlots = JSON.stringify(
        Array.from({ length: 17 }, (_, i) => ({
          config_key: `k${i}`,
          required: 1,
          destination_host: `h${i}.example.com`,
          injection_kind: 'bearer',
          injection_name: 'Authorization',
        }))
      );
      for (const slotsJson of [seventeenSlots, '{bad', '{}', '[{"config_key":"a","required":2}]']) {
        const intercepting = store({
          rewrite: (call, value) =>
            call.kind === 'first' && call.sql.includes('credential_slots_json') && value
              ? { ...(value as Record<string, unknown>), credential_slots_json: slotsJson }
              : value,
        });
        await expect(intercepting.store.configure(enable())).rejects.toThrow(
          /^plugin_dynamic_installation_credential_policy_invalid$/u
        );
      }
    });
    it('accepts sixteen credential slots and still enforces required ones', async () => {
      const sixteenSlots = JSON.stringify(
        Array.from({ length: 16 }, (_, i) => ({
          config_key: `k${i}`,
          required: 1,
          destination_host: `h${i}.example.com`,
          injection_kind: 'bearer',
          injection_name: 'Authorization',
        }))
      );
      const { store: s } = store({
        rewrite: (call, value) =>
          call.kind === 'first' && call.sql.includes('credential_slots_json') && value
            ? { ...(value as Record<string, unknown>), credential_slots_json: sixteenSlots }
            : value,
      });
      await expect(s.configure(enable())).rejects.toThrow(
        /^plugin_dynamic_installation_credentials_missing$/u
      );
    });
    it('treats an empty encrypted-configs result as missing and a matching row as complete', async () => {
      await seedInstallation(database, { state: 'disabled' });
      const none = store({
        intercept: (call) =>
          call.kind === 'all' && call.sql.includes('FROM plugin_encrypted_configs')
            ? { value: { success: true, results: [], meta: {} } }
            : undefined,
      });
      await expect(none.store.configure(enable())).rejects.toThrow(
        /^plugin_dynamic_installation_credentials_missing$/u
      );
      const present = store({
        intercept: (call) =>
          call.kind === 'all' && call.sql.includes('FROM plugin_encrypted_configs')
            ? {
                value: {
                  success: true,
                  results: [
                    {
                      config_key: 'apiKey',
                      destination_host: 'api.example.com',
                      injection_kind: 'bearer',
                      injection_name: 'Authorization',
                    },
                  ],
                  meta: {},
                },
              }
            : undefined,
      });
      await expect(present.store.configure(enable())).resolves.toMatchObject({ state: 'enabled' });
    });
  });

  describe('lost or partial batches', () => {
    const ok = { success: true, results: [], meta: { changes: 1 } };
    it('adopts a batch that committed although the response was lost', async () => {
      const { store: s } = store({
        afterBatch: () => {
          throw new Error('response_lost');
        },
      });
      await expect(s.configure(enable())).resolves.toMatchObject({ state: 'enabled' });
      expect(installation()).toMatchObject([
        { state: 'enabled', pinned_version_digest: VERSION_1 },
      ]);
    });
    it.each([
      ['an empty batch', []],
      ['a long batch', [ok, ok]],
      ['a failed statement', [{ ...ok, success: false }]],
      ['a statement error', [{ ...ok, error: 'boom' }]],
      ['no change', [{ ...ok, meta: { changes: 0 } }]],
      ['two changes', [{ ...ok, meta: { changes: 2 } }]],
      ['no meta changes', [{ ...ok, meta: {} }]],
    ])('reports %s when nothing is reflected', async (_label, results) => {
      const { store: s } = store({
        intercept: (call) => (call.kind === 'batch' ? { value: results } : undefined),
      });
      await expect(s.configure(enable())).rejects.toThrow(
        /^plugin_dynamic_installation_batch_failed$/u
      );
    });
    it('surfaces the storage error of a failed batch when nothing is reflected', async () => {
      const { store: s } = store({
        intercept: (call) => {
          if (call.kind === 'batch') throw new Error('d1_overloaded');
          return undefined;
        },
      });
      await expect(s.configure(enable())).rejects.toThrow(/^d1_overloaded$/u);
    });
    it('reports a generic batch failure for a non-Error throw when nothing is reflected', async () => {
      const { store: s } = store({
        intercept: (call) => {
          if (call.kind === 'batch') throwOpaque('opaque');
          return undefined;
        },
      });
      await expect(s.configure(enable())).rejects.toThrow(
        /^plugin_dynamic_installation_batch_failed$/u
      );
    });
    it('adopts rows that are already reflected even when the batch reports a partial result', async () => {
      const id = await seedInstallation(database, { state: 'enabled' });
      seedArtifact(database, id, VERSION_1);
      const { store: s } = store({
        intercept: (call) => (call.kind === 'batch' ? { value: [] } : undefined),
      });
      await expect(s.configure(enable())).resolves.toMatchObject({
        state: 'enabled',
        pinnedVersionDigest: VERSION_1,
      });
    });
    it.each([
      ['a still-fenced installation', { state: 'enabled' as const, pending: 'x' }, true],
      ['a disabled installation', { state: 'disabled' as const }, true],
      ['an enabled installation with no pin', { state: 'enabled' as const }, false],
    ])('rejects a reflection with %s', async (_label, seed, withArtifact) => {
      const id = await seedInstallation(database, seed);
      if (withArtifact) seedArtifact(database, id, VERSION_1);
      const { store: s } = store({
        intercept: (call) => (call.kind === 'batch' ? { value: [ok] } : undefined),
      });
      await expect(
        s.configure(enable('pending' in seed ? { activationRequestId: 'x' } : {}))
      ).rejects.toThrow(/^plugin_dynamic_installation_reflection_invalid$/u);
    });
    it('rejects a reflection whose pinned release was revoked meanwhile', async () => {
      const id = await seedInstallation(database, { state: 'enabled' });
      seedArtifact(database, id, VERSION_1);
      const { store: s } = store({
        intercept: (call) => {
          if (call.kind !== 'batch') return undefined;
          database.exec("UPDATE plugin_releases SET state = 'revoked'");
          return { value: [ok] };
        },
      });
      await expect(s.configure(enable())).rejects.toThrow(
        /^plugin_dynamic_installation_reflection_invalid$/u
      );
    });
  });

  it('derives distinct artifact identities per installation and release', async () => {
    expect(artifactIdFor('a', digest('1'))).not.toBe(artifactIdFor('b', digest('1')));
    expect(artifactIdFor('a', digest('1'))).not.toBe(artifactIdFor('a', digest('2')));
  });
});
