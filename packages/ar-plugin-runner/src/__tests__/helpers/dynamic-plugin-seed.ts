import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { derivePluginInstallationId } from '@authrim/ar-lib-core';

export const digest = (char: string): string => char.repeat(64);
export const VERSION_1 = digest('1');
export const VERSION_2 = digest('2');

export const basePolicy = (overrides: Record<string, unknown> = {}) => ({
  backend: 'dynamic_worker',
  resourceScope: 'tenant',
  visibility: 'tenant',
  capabilities: [{ name: 'flow.evaluate' }],
  credentials: [],
  egressAllowedHosts: [],
  hostInterfaces: [],
  resources: [],
  ...overrides,
});

export interface SlotSeed {
  configKey: string;
  required: boolean;
  destinationHost?: string;
  injectionKind?: 'header' | 'bearer';
  injectionName?: string;
}

export interface PluginSeed {
  pluginId?: string;
  version?: string;
  policy?: unknown;
  slots?: SlotSeed[];
  releaseState?: 'published' | 'revoked';
  manifestState?: 'staging' | 'active' | 'revoked';
  manifest?: boolean;
  capabilityDigest?: string;
  updatedAt?: number;
}

/** Inserts a release, optionally makes it the plugin's manifest, and its credential slots. */
export function seedPlugin(database: DatabaseSync, seed: PluginSeed = {}): void {
  const pluginId = seed.pluginId ?? 'plugin-a';
  const version = seed.version ?? VERSION_1;
  let rule = 0;
  const seenHosts = new Set<string>();
  const egressRules: Array<{
    rule_id: string;
    match_kind: 'exact';
    host_pattern: string;
    created_at: number;
  }> = [];
  const credentialSlots: Array<{
    config_key: string;
    required: 0 | 1;
    destination_host: string;
    injection_kind: 'header' | 'bearer';
    injection_name: string;
    updated_at: number;
  }> = [];
  for (const slot of seed.slots ?? []) {
    const host = slot.destinationHost ?? 'api.example.com';
    if (!seenHosts.has(host)) {
      seenHosts.add(host);
      egressRules.push({
        rule_id: `manifest-${String(rule++).padStart(3, '0')}`,
        match_kind: 'exact',
        host_pattern: host,
        created_at: 1,
      });
    }
    const kind = slot.injectionKind ?? 'bearer';
    credentialSlots.push({
      config_key: slot.configKey,
      required: slot.required ? 1 : 0,
      destination_host: host,
      injection_kind: kind,
      injection_name: slot.injectionName ?? (kind === 'header' ? 'X-Key' : 'Authorization'),
      updated_at: 1,
    });
  }
  credentialSlots.sort((left, right) => left.config_key.localeCompare(right.config_key));
  if (seed.manifest !== false) {
    database
      .prepare(
        `UPDATE plugin_releases
            SET manifest_state = NULL, manifest_updated_at = NULL
          WHERE plugin_id = ? AND manifest_state IS NOT NULL`
      )
      .run(pluginId);
  }
  database
    .prepare(
      `INSERT INTO plugin_releases (
         plugin_id, version_digest, code_sha256, code_object_key, source_manifest_hash,
         capability_manifest_digest, policy_json, state,
         hook_policies_json, egress_allowed_hosts_json, credential_slots_json,
         manifest_state, manifest_updated_at, published_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, 1, 1)`
    )
    .run(
      pluginId,
      version,
      digest('b'),
      `plugins/${pluginId}/${version}.json`,
      digest('c'),
      seed.capabilityDigest ?? digest('d'),
      typeof seed.policy === 'string' ? seed.policy : JSON.stringify(seed.policy ?? basePolicy()),
      seed.releaseState ?? 'published',
      JSON.stringify(egressRules),
      JSON.stringify(credentialSlots),
      seed.manifest === false ? null : (seed.manifestState ?? 'active'),
      seed.manifest === false ? null : (seed.updatedAt ?? 7)
    );
}

export interface InstallationSeed {
  tenantId?: string;
  pluginId?: string;
  installationId?: string;
  state?: 'enabled' | 'disabled' | 'blocked';
  backendKind?: 'dynamic_worker' | 'in_process';
  scriptName?: string | null;
  configVersion?: number;
  pending?: string | null;
  environmentId?: string;
}

export async function installationIdFor(
  tenantId: string,
  pluginId = 'plugin-a',
  environmentId = 'test'
): Promise<string> {
  return derivePluginInstallationId({
    environmentId,
    tenantId,
    pluginId,
    purpose: 'dynamic-plugin',
  });
}

export async function seedInstallation(
  database: DatabaseSync,
  seed: InstallationSeed = {}
): Promise<string> {
  const tenantId = seed.tenantId ?? 'tenant-a';
  const pluginId = seed.pluginId ?? 'plugin-a';
  const installationId =
    seed.installationId ?? (await installationIdFor(tenantId, pluginId, seed.environmentId));
  const backendKind = seed.backendKind ?? 'dynamic_worker';
  database
    .prepare(
      `INSERT INTO plugin_installations (
         installation_id, record_kind, tenant_id, plugin_id, backend_kind, script_name, state,
         config_version, pending_activation_request_id, created_at, updated_at
       ) VALUES (?, 'installation', ?, ?, ?, ?, ?, ?, ?, 1, 1)`
    )
    .run(
      installationId,
      tenantId,
      pluginId,
      backendKind,
      seed.scriptName === undefined
        ? backendKind === 'in_process'
          ? null
          : pluginId
        : seed.scriptName,
      seed.state ?? 'disabled',
      seed.configVersion ?? 1,
      seed.pending ?? null
    );
  return installationId;
}

export function seedArtifact(
  database: DatabaseSync,
  installationId: string,
  version: string,
  state: 'active' | 'retired' | 'pending' = 'active',
  _pluginId = 'plugin-a'
): string {
  const artifactId = artifactIdFor(installationId, version);
  if (state === 'active') {
    database
      .prepare(
        `UPDATE plugin_installations
            SET pinned_version_digest = ?, pinned_activated_at = 1, updated_at = 1
          WHERE installation_id = ? AND record_kind = 'installation'`
      )
      .run(version, installationId);
  } else {
    database
      .prepare(
        `UPDATE plugin_installations
            SET pinned_version_digest = NULL, pinned_activated_at = NULL, updated_at = 1
          WHERE installation_id = ? AND record_kind = 'installation' AND pinned_version_digest = ?`
      )
      .run(installationId, version);
  }
  return artifactId;
}

export function artifactIdFor(installationId: string, version: string): string {
  return `plugin-artifact-v1-${createHash('sha256')
    .update(JSON.stringify([installationId, version]))
    .digest('hex')}`;
}

export function seedConfig(
  database: DatabaseSync,
  installationId: string,
  key: string,
  options: {
    version?: number;
    host?: string;
    kind?: 'header' | 'bearer';
    name?: string;
    nonce?: string;
    tenantId?: string;
  } = {}
): void {
  const kind = options.kind ?? 'bearer';
  const installationRow = database
    .prepare(`SELECT tenant_id FROM plugin_installations WHERE installation_id = ?`)
    .get(installationId) as { tenant_id?: string } | undefined;
  const tenantId = options.tenantId ?? installationRow?.tenant_id ?? 'tenant-a';
  database
    .prepare(
      `INSERT INTO plugin_encrypted_configs (
         installation_id, record_kind, config_key, config_version, tenant_id,
         injection_kind, injection_name, destination_host, encryption_key_id,
         encrypted_value, nonce_fingerprint, reencrypt_state, created_at, updated_at
       ) VALUES (?, 'credential', ?, ?, ?, ?, ?, ?, 'k1', 'enc:v1:x', ?, 'current', 1, 1)`
    )
    .run(
      installationId,
      key,
      options.version ?? 1,
      tenantId,
      kind,
      options.name ?? (kind === 'bearer' ? 'authorization' : 'X-Key'),
      options.host ?? 'api.example.com',
      options.nonce ??
        createHash('sha256')
          .update(`${installationId}/${key}/${options.version ?? 1}`)
          .digest('hex')
    );
}

export function rows<T>(
  database: DatabaseSync,
  sql: string,
  ...values: Array<string | number | null>
): T[] {
  return database.prepare(sql).all(...values) as T[];
}
