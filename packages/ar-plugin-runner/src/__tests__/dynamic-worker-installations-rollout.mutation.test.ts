import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { D1DynamicPluginInstallationStore } from '../dynamic-worker-installations';
import {
  rows,
  seedArtifact,
  seedConfig,
  seedInstallation,
  seedPlugin,
  VERSION_1,
  VERSION_2,
} from './helpers/dynamic-plugin-seed';
import { createD1, openRunnerDatabase, type D1Options } from './helpers/sqlite-d1';

const NOW = 1_000;
let database: DatabaseSync;
function store(options: D1Options = {}) {
  const d1 = createD1(database, options);
  return { store: new D1DynamicPluginInstallationStore(d1.db, 'test', () => NOW), calls: d1.calls };
}
const target = { tenantId: 'tenant-a', pluginId: 'plugin-a' };
const ok = { success: true, results: [], meta: { changes: 1 } };

async function enabledTenant(tenantId: string, version = VERSION_1): Promise<string> {
  const id = await seedInstallation(database, { tenantId, state: 'enabled' });
  seedArtifact(database, id, version);
  return id;
}

beforeEach(() => {
  database = openRunnerDatabase();
  seedPlugin(database);
});

describe('rollout', () => {
  const run = (input: unknown, options: D1Options = {}) => store(options).store.rollout(input);
  const enable = { ...target, enabled: true };
  const pinRows = () =>
    rows<Record<string, unknown>>(
      database,
      "SELECT installation_id, state, pinned_version_digest, pinned_activated_at, updated_at FROM plugin_installations WHERE record_kind = 'installation'"
    );

  it('validates its input like configure and refuses a disable', async () => {
    await expect(run({ ...target, enabled: 'yes' })).rejects.toThrow(
      /^plugin_dynamic_installation_input_invalid$/u
    );
    await expect(run({ ...target, enabled: false })).rejects.toThrow(
      /^plugin_dynamic_rollout_input_invalid$/u
    );
  });

  it('moves an enabled installation to the new release, updating its pin', async () => {
    const id = await enabledTenant('tenant-a');
    seedPlugin(database, { version: VERSION_2 });
    await expect(run(enable)).resolves.toEqual({
      installationId: id,
      tenantId: 'tenant-a',
      pluginId: 'plugin-a',
      state: 'enabled',
      configVersion: 1,
      pinnedVersionDigest: VERSION_2,
    });
    expect(pinRows()).toEqual([
      {
        installation_id: id,
        state: 'enabled',
        pinned_version_digest: VERSION_2,
        pinned_activated_at: NOW,
        updated_at: NOW,
      },
    ]);
  });

  it('commits the pin update in one single-statement batch with ordered binds', async () => {
    const id = await enabledTenant('tenant-a');
    seedPlugin(database, { version: VERSION_2 });
    const { store: s, calls } = store();
    await s.rollout(enable);
    const batch = calls.filter((c) => c.kind === 'batch');
    expect(batch).toHaveLength(1);
    expect(batch[0]?.values).toEqual([
      VERSION_2,
      NOW,
      NOW,
      id,
      'tenant-a',
      'plugin-a',
      'enabled',
      VERSION_1,
      'plugin-a',
      VERSION_2,
    ]);
  });

  it('re-activates a previous release when the manifest returns to it', async () => {
    await enabledTenant('tenant-a');
    seedPlugin(database, { version: VERSION_2 });
    await run(enable);
    database.exec(
      `UPDATE plugin_releases
          SET manifest_state = NULL, manifest_updated_at = NULL
        WHERE plugin_id = 'plugin-a' AND manifest_state IS NOT NULL;
       UPDATE plugin_releases
          SET manifest_state = 'active', manifest_updated_at = 2
        WHERE plugin_id = 'plugin-a' AND version_digest = '${VERSION_1}';`
    );
    await expect(run(enable)).resolves.toMatchObject({ pinnedVersionDigest: VERSION_1 });
    expect(pinRows()).toMatchObject([
      { pinned_version_digest: VERSION_1, pinned_activated_at: NOW },
    ]);
  });

  it('is a no-op that reports the pin when the installation is already current', async () => {
    await enabledTenant('tenant-a');
    const { store: s, calls } = store();
    await expect(s.rollout(enable)).resolves.toMatchObject({ pinnedVersionDigest: VERSION_1 });
    expect(calls.filter((c) => c.kind === 'batch')).toEqual([]);
  });

  it.each([
    ['no installation', async () => undefined],
    [
      'a blocked installation',
      async () => {
        await enabledTenant('tenant-a');
        database.exec(
          "UPDATE plugin_installations SET state = 'blocked' WHERE record_kind = 'installation'"
        );
      },
    ],
    [
      'another script name',
      async () => {
        await enabledTenant('tenant-a');
        database.exec(
          "UPDATE plugin_installations SET script_name = 'other' WHERE record_kind = 'installation'"
        );
      },
    ],
    [
      'an installation without a pin',
      async () => void (await seedInstallation(database, { state: 'enabled' })),
    ],
  ])('is unavailable with %s', async (_label, arrange) => {
    await arrange();
    seedPlugin(database, { version: VERSION_2 });
    await expect(run(enable)).rejects.toThrow(/^plugin_dynamic_rollout_unavailable$/u);
  });

  it.each([
    [
      'a staging manifest',
      "UPDATE plugin_releases SET manifest_state = 'staging', manifest_updated_at = 99 WHERE manifest_state IS NOT NULL",
    ],
    [
      'a revoked manifest',
      "UPDATE plugin_releases SET manifest_state = 'revoked', manifest_updated_at = 99 WHERE manifest_state IS NOT NULL",
    ],
    [
      'a revoked release',
      "UPDATE plugin_releases SET state = 'revoked' WHERE version_digest = '" + VERSION_2 + "'",
    ],
  ])('is unavailable with %s', async (_label, sql) => {
    await enabledTenant('tenant-a');
    seedPlugin(database, { version: VERSION_2 });
    database.exec(sql);
    await expect(run(enable)).rejects.toThrow(/^plugin_dynamic_rollout_unavailable$/u);
  });

  it('is unavailable when the plugin has no manifest', async () => {
    await enabledTenant('tenant-a');
    database.exec('UPDATE plugin_releases SET manifest_state = NULL, manifest_updated_at = NULL');
    await expect(run(enable)).rejects.toThrow(/^plugin_dynamic_rollout_unavailable$/u);
  });

  describe('credential compatibility of the target release', () => {
    const publishV2 = () =>
      seedPlugin(database, {
        version: VERSION_2,
        slots: [
          { configKey: 'apiKey', required: true },
          {
            configKey: 'opt',
            required: false,
            destinationHost: 'opt.example.com',
            injectionKind: 'header',
            injectionName: 'X-Opt',
          },
        ],
      });
    const tenant = async () => {
      const id = await enabledTenant('tenant-a');
      publishV2();
      return id;
    };
    const CREDENTIALS = /^plugin_dynamic_rollout_credentials_required$/u;
    it('requires the required credential to be configured', async () => {
      await tenant();
      await expect(run(enable)).rejects.toThrow(CREDENTIALS);
      expect(pinRows()).toMatchObject([{ pinned_version_digest: VERSION_1 }]);
    });
    it.each([
      ['another host', { host: 'evil.example.com' }],
      ['another kind', { kind: 'header' as const, name: 'X-Key' }],
      ['another name', { kind: 'header' as const, name: 'Authorization-2' }],
    ])('rejects a configured credential with %s', async (_label, options) => {
      const id = await tenant();
      seedConfig(database, id, 'apiKey', options);
      await expect(run(enable)).rejects.toThrow(CREDENTIALS);
    });
    it('rejects an optional credential configured against another destination', async () => {
      const id = await tenant();
      seedConfig(database, id, 'apiKey');
      seedConfig(database, id, 'opt', { kind: 'header', name: 'X-Opt', host: 'wrong.example.com' });
      await expect(run(enable)).rejects.toThrow(CREDENTIALS);
    });
    it('ignores credentials stored at an older config version', async () => {
      const id = await tenant();
      database.exec(
        "UPDATE plugin_installations SET config_version = 2 WHERE record_kind = 'installation'"
      );
      seedConfig(database, id, 'apiKey', { version: 1 });
      await expect(run(enable)).rejects.toThrow(CREDENTIALS);
    });
    it('accepts matching credentials, comparing the injection name case-insensitively', async () => {
      const id = await tenant();
      seedConfig(database, id, 'apiKey', { name: 'AUTHORIZATION' });
      seedConfig(database, id, 'opt', { kind: 'header', name: 'x-opt', host: 'opt.example.com' });
      await expect(run(enable)).resolves.toMatchObject({ pinnedVersionDigest: VERSION_2 });
    });
    it('fails closed when stored encrypted-config rows are empty and succeeds when required slots match', async () => {
      await tenant();
      await expect(
        run(enable, {
          intercept: (call) =>
            call.kind === 'all' && call.sql.includes('FROM plugin_encrypted_configs')
              ? { value: { success: true, results: [], meta: {} } }
              : undefined,
        })
      ).rejects.toThrow(CREDENTIALS);

      await expect(
        run(enable, {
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
        })
      ).resolves.toMatchObject({ pinnedVersionDigest: VERSION_2 });
    });
  });

  describe('lost or partial batches', () => {
    const arrange = async () => {
      const id = await enabledTenant('tenant-a');
      seedPlugin(database, { version: VERSION_2 });
      return id;
    };
    it('adopts a batch whose response was lost after it committed', async () => {
      await arrange();
      await expect(
        run(enable, {
          afterBatch: () => {
            throw new Error('response_lost');
          },
        })
      ).resolves.toMatchObject({ pinnedVersionDigest: VERSION_2 });
    });
    it.each([
      ['an empty batch', []],
      ['a long batch', [ok, ok]],
      ['a failed statement', [{ ...ok, success: false }]],
      ['an unchanged row', [{ ...ok, meta: { changes: 0 } }]],
    ])('reports %s when the pin did not move', async (_label, results) => {
      await arrange();
      await expect(
        run(enable, {
          intercept: (call) => (call.kind === 'batch' ? { value: results } : undefined),
        })
      ).rejects.toThrow(/^plugin_dynamic_installation_batch_failed$/u);
    });
    it('surfaces the storage error when the pin did not move', async () => {
      await arrange();
      await expect(
        run(enable, {
          intercept: (call) => {
            if (call.kind === 'batch') throw new Error('d1_overloaded');
            return undefined;
          },
        })
      ).rejects.toThrow(/^d1_overloaded$/u);
    });
    it('reports a generic rollout failure for a non-Error throw when the pin did not move', async () => {
      await arrange();
      await expect(
        run(enable, {
          intercept: (call) => {
            if (call.kind === 'batch') throw 'opaque' as unknown as Error;
            return undefined;
          },
        })
      ).rejects.toThrow(/^plugin_dynamic_rollout_batch_failed$/u);
    });
    it('rejects a reflection that does not show the target release', async () => {
      await arrange();
      await expect(
        run(enable, {
          intercept: (call) => (call.kind === 'batch' ? { value: [ok] } : undefined),
        })
      ).rejects.toThrow(/^plugin_dynamic_rollout_reflection_invalid$/u);
    });
  });
});

describe('rollout keeps the tenant choice', () => {
  const enable = { tenantId: 'tenant-a', pluginId: 'plugin-a', enabled: true };
  it('moves the pin of a tenant-disabled installation without enabling it', async () => {
    const id = await seedInstallation(database, { state: 'disabled' });
    seedArtifact(database, id, VERSION_1);
    seedPlugin(database, { version: VERSION_2 });
    await expect(store().store.rollout(enable)).resolves.toEqual({
      installationId: id,
      tenantId: 'tenant-a',
      pluginId: 'plugin-a',
      state: 'disabled',
      configVersion: 1,
      pinnedVersionDigest: VERSION_2,
    });
    expect(
      rows(
        database,
        "SELECT state, updated_at FROM plugin_installations WHERE record_kind = 'installation'"
      )
    ).toEqual([{ state: 'disabled', updated_at: NOW }]);
  });
  it('reports a disabled installation that is already current as disabled', async () => {
    const id = await seedInstallation(database, { state: 'disabled' });
    seedArtifact(database, id, VERSION_1);
    await expect(store().store.rollout(enable)).resolves.toMatchObject({
      state: 'disabled',
      pinnedVersionDigest: VERSION_1,
    });
  });
  it('keeps an enabled installation enabled', async () => {
    await enabledTenant('tenant-a');
    seedPlugin(database, { version: VERSION_2 });
    await expect(store().store.rollout(enable)).resolves.toMatchObject({ state: 'enabled' });
  });
});

describe('rollout racing a disable', () => {
  const enable = { tenantId: 'tenant-a', pluginId: 'plugin-a', enabled: true };
  it('keeps the old pin when the tenant disables the installation after it was read', async () => {
    const id = await enabledTenant('tenant-a');
    seedPlugin(database, { version: VERSION_2 });
    await expect(
      store({
        intercept: (call) => {
          if (call.kind === 'batch') {
            database.exec(
              "UPDATE plugin_installations SET state = 'disabled' WHERE record_kind = 'installation'"
            );
          }
          return undefined;
        },
      }).store.rollout(enable)
    ).rejects.toThrow(/^plugin_dynamic_installation_batch_failed$/u);
    expect(
      rows(
        database,
        "SELECT installation_id, state, pinned_version_digest, pinned_activated_at FROM plugin_installations WHERE record_kind = 'installation'"
      )
    ).toEqual([
      {
        installation_id: id,
        state: 'disabled',
        pinned_version_digest: VERSION_1,
        pinned_activated_at: 1,
      },
    ]);
  });
  it('keeps the old pin when a disabled installation is enabled after it was read', async () => {
    const id = await seedInstallation(database, { state: 'disabled' });
    seedArtifact(database, id, VERSION_1);
    seedPlugin(database, { version: VERSION_2 });
    await expect(
      store({
        intercept: (call) => {
          if (call.kind === 'batch') {
            database.exec(
              "UPDATE plugin_installations SET state = 'enabled' WHERE record_kind = 'installation'"
            );
          }
          return undefined;
        },
      }).store.rollout(enable)
    ).rejects.toThrow();
    expect(
      rows<{ pinned_version_digest: string }>(
        database,
        "SELECT pinned_version_digest FROM plugin_installations WHERE record_kind = 'installation'"
      )
    ).toEqual([{ pinned_version_digest: VERSION_1 }]);
  });
});
