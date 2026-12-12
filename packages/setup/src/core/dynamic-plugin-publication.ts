import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { executeD1Command, putR2Object, queryD1Rows } from './cloudflare.js';
import type { AggregatedExternalCapabilitySource } from './external-capabilities.js';

const SAFE_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/u;
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const MAX_BUNDLE_BYTES = 2 * 1024 * 1024;

function sqlText(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export interface DynamicPluginPublicationResult {
  published: Array<{
    pluginId: string;
    versionDigest: string;
    codeSha256: string;
    codeObjectKey: string;
    capabilityManifestDigest: string;
  }>;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function calculateDynamicPluginVersionDigest(input: {
  codeSha256: string;
  capabilityManifestDigest: string;
  policy: unknown;
}): string {
  if (!SHA256_HEX.test(input.codeSha256) || !SHA256_HEX.test(input.capabilityManifestDigest)) {
    throw new Error('dynamic_plugin_version_digest_input_invalid');
  }
  return digest(
    new TextEncoder().encode(
      canonicalJson({
        schemaVersion: 1,
        codeSha256: input.codeSha256,
        capabilityManifestDigest: input.capabilityManifestDigest,
        policy: input.policy,
      })
    )
  );
}

function buildHookPoliciesJson(source: AggregatedExternalCapabilitySource, now: number): string {
  const capabilities = [...(source.pluginPolicy?.capabilities ?? [])].sort((left, right) =>
    left.name.localeCompare(right.name)
  );
  return JSON.stringify(
    capabilities.map((capability) => {
      const asynchronous = capability.execution === 'async';
      return {
        capability: capability.name,
        timeout_ms: capability.timeoutMs,
        failure_policy: capability.failurePolicy,
        max_attempts: asynchronous ? 8 : 1,
        async_retry_budget_seconds: asynchronous ? 86_400 : 60,
        circuit_breaker_threshold: 5,
        circuit_breaker_cooldown_seconds: 60,
        updated_at: now,
      };
    })
  );
}

function buildEgressAllowedHostsJson(
  source: AggregatedExternalCapabilitySource,
  now: number
): string {
  const entries = [...(source.pluginPolicy?.egressAllowedHosts ?? [])].sort((left, right) =>
    JSON.stringify(left).localeCompare(JSON.stringify(right))
  );
  return JSON.stringify(
    entries.map((entry, index) => ({
      rule_id: `manifest-${String(index).padStart(3, '0')}`,
      match_kind: entry.kind,
      host_pattern: entry.kind === 'exact' ? entry.host : entry.suffix,
      created_at: now,
    }))
  );
}

function buildCredentialSlotsJson(
  source: AggregatedExternalCapabilitySource,
  now: number
): string {
  const credentials = [...(source.pluginPolicy?.credentials ?? [])].sort((left, right) =>
    left.configKey.localeCompare(right.configKey)
  );
  return JSON.stringify(
    credentials.map((credential) => ({
      config_key: credential.configKey,
      required: credential.required ? 1 : 0,
      destination_host: credential.destinationHost,
      injection_kind: credential.injectionKind,
      injection_name: credential.injectionName,
      updated_at: now,
    }))
  );
}

function parseArrayCount(raw: string | null | undefined): number {
  if (typeof raw !== 'string') return -1;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.length : -1;
  } catch {
    return -1;
  }
}

export async function publishDynamicPluginWorkerBundles(input: {
  baseDir: string;
  enabled: boolean;
  sources: readonly AggregatedExternalCapabilitySource[];
  bucketName?: string;
  pluginRunnerDatabaseId?: string;
  now?: number;
  upload?: typeof putR2Object;
  execute?: typeof executeD1Command;
  query?: typeof queryD1Rows;
  verifyBucketOwnership?: () => Promise<void>;
  onProgress?: (message: string) => void;
}): Promise<DynamicPluginPublicationResult> {
  const dynamicSources = input.sources.filter(
    (source) =>
      source.sourceKind === 'plugin_manifest' && source.pluginPolicy?.backend === 'dynamic_worker'
  );
  if (dynamicSources.length === 0) return { published: [] };
  if (!input.enabled) throw new Error('dynamic_plugin_worker_capability_disabled');
  if (!input.bucketName?.trim()) throw new Error('dynamic_plugin_worker_bundle_bucket_missing');
  if (!input.pluginRunnerDatabaseId?.trim()) {
    throw new Error('dynamic_plugin_worker_database_id_missing');
  }
  const now = input.now ?? Math.floor(Date.now() / 1_000);
  if (!Number.isSafeInteger(now) || now < 1)
    throw new Error('dynamic_plugin_publication_time_invalid');
  const root = await realpath(resolve(input.baseDir));
  const upload = input.upload ?? putR2Object;
  const execute = input.execute ?? executeD1Command;
  const query = input.query ?? queryD1Rows;
  const published: DynamicPluginPublicationResult['published'] = [];

  for (const source of dynamicSources) {
    const artifact = source.pluginPolicy?.workerArtifact;
    if (!artifact || !SAFE_ID.test(source.sourceId) || !SHA256_HEX.test(artifact.codeSha256)) {
      throw new Error('dynamic_plugin_worker_artifact_invalid');
    }
    const expectedObjectKey = `plugins/${source.sourceId}/${artifact.codeSha256}.json`;
    if (artifact.codeObjectKey !== expectedObjectKey) {
      throw new Error('dynamic_plugin_worker_artifact_invalid');
    }
    const path = await realpath(resolve(root, artifact.sourceBundlePath));
    const relativePath = relative(root, path);
    if (relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
      throw new Error('dynamic_plugin_worker_bundle_outside_project');
    }
    const bytes = await readFile(path);
    if (
      bytes.byteLength < 1 ||
      bytes.byteLength > MAX_BUNDLE_BYTES ||
      bytes.byteLength !== artifact.size ||
      digest(bytes) !== artifact.codeSha256
    ) {
      throw new Error('dynamic_plugin_worker_bundle_changed_after_discovery');
    }
    input.onProgress?.(`Publishing Dynamic Worker bundle ${source.sourceId}`);
    await input.verifyBucketOwnership?.();
    await upload({
      bucketName: input.bucketName,
      objectKey: artifact.codeObjectKey,
      bytes,
      contentType: 'application/json',
    });
    // The DB row makes this object executable. Re-check after the write so a replacement bucket
    // cannot be activated in the interval between object upload and catalog mutation.
    await input.verifyBucketOwnership?.();
    const approvedPolicy = source.pluginPolicy;
    if (!approvedPolicy) throw new Error('dynamic_plugin_worker_policy_missing');
    const policy = {
      backend: approvedPolicy.backend,
      resourceScope: approvedPolicy.resourceScope,
      visibility: approvedPolicy.visibility,
      capabilities: approvedPolicy.capabilities,
      credentials: approvedPolicy.credentials,
      egressAllowedHosts: approvedPolicy.egressAllowedHosts,
      hostInterfaces: approvedPolicy.hostInterfaces,
      resources: approvedPolicy.resources,
    };
    const policyJson = canonicalJson(policy);
    const versionDigest = calculateDynamicPluginVersionDigest({
      codeSha256: artifact.codeSha256,
      capabilityManifestDigest: source.capabilityManifestDigest,
      policy,
    });
    const hookPoliciesJson = buildHookPoliciesJson(source, now);
    const egressAllowedHostsJson = buildEgressAllowedHostsJson(source, now);
    const credentialSlotsJson = buildCredentialSlotsJson(source, now);
    await execute(
      input.pluginRunnerDatabaseId,
      `INSERT INTO plugin_releases (
         plugin_id, version_digest, code_sha256, code_object_key, source_manifest_hash,
         capability_manifest_digest, policy_json, state,
         hook_policies_json, egress_allowed_hosts_json, credential_slots_json,
         published_at, updated_at
       ) VALUES (
         ${sqlText(source.sourceId)}, ${sqlText(versionDigest)}, ${sqlText(artifact.codeSha256)},
         ${sqlText(artifact.codeObjectKey)}, ${sqlText(source.sourceManifestHash)},
         ${sqlText(source.capabilityManifestDigest)}, ${sqlText(policyJson)},
         'published', '[]', '[]', '[]', ${now}, ${now}
       ) ON CONFLICT(plugin_id, version_digest) DO NOTHING;
       UPDATE plugin_releases
          SET manifest_state = NULL, manifest_updated_at = NULL
        WHERE plugin_id = ${sqlText(source.sourceId)}
          AND version_digest <> ${sqlText(versionDigest)}
          AND manifest_state IS NOT NULL;
       UPDATE plugin_releases
          SET state = 'published', manifest_state = 'staging',
              manifest_updated_at = ${now}, updated_at = ${now}
        WHERE plugin_id = ${sqlText(source.sourceId)}
          AND version_digest = ${sqlText(versionDigest)}
          AND code_sha256 = ${sqlText(artifact.codeSha256)}
          AND code_object_key = ${sqlText(artifact.codeObjectKey)}
          AND source_manifest_hash = ${sqlText(source.sourceManifestHash)}
          AND capability_manifest_digest = ${sqlText(source.capabilityManifestDigest)}
          AND policy_json = ${sqlText(policyJson)};
       UPDATE plugin_releases
          SET hook_policies_json = ${sqlText(hookPoliciesJson)},
              egress_allowed_hosts_json = ${sqlText(egressAllowedHostsJson)},
              credential_slots_json = ${sqlText(credentialSlotsJson)},
              updated_at = ${now}
        WHERE plugin_id = ${sqlText(source.sourceId)}
          AND version_digest = ${sqlText(versionDigest)}
          AND manifest_state = 'staging';
       UPDATE plugin_releases
          SET manifest_state = 'active', manifest_updated_at = ${now}, updated_at = ${now}
        WHERE plugin_id = ${sqlText(source.sourceId)}
          AND version_digest = ${sqlText(versionDigest)}
          AND manifest_state = 'staging';`
    );
    const rows = await query<{
      plugin_id: string;
      version_digest: string;
      code_sha256: string;
      code_object_key: string;
      state: string;
      source_manifest_hash: string;
      capability_manifest_digest: string;
      policy_json: string;
      hook_policies_json: string;
      egress_allowed_hosts_json: string;
      credential_slots_json: string;
      manifest_state: string | null;
    }>(
      input.pluginRunnerDatabaseId,
      `SELECT release.plugin_id, release.version_digest, release.code_sha256,
              release.code_object_key, release.state, release.source_manifest_hash,
              release.capability_manifest_digest, release.policy_json,
              release.hook_policies_json, release.egress_allowed_hosts_json,
              release.credential_slots_json, release.manifest_state
         FROM plugin_releases release
        WHERE release.plugin_id = ${sqlText(source.sourceId)}
          AND release.version_digest = ${sqlText(versionDigest)}`
    );
    if (
      rows.length !== 1 ||
      rows[0]?.plugin_id !== source.sourceId ||
      rows[0]?.version_digest !== versionDigest ||
      rows[0]?.code_sha256 !== artifact.codeSha256 ||
      rows[0]?.code_object_key !== artifact.codeObjectKey ||
      rows[0]?.state !== 'published' ||
      rows[0]?.source_manifest_hash !== source.sourceManifestHash ||
      rows[0]?.capability_manifest_digest !== source.capabilityManifestDigest ||
      rows[0]?.policy_json !== policyJson ||
      rows[0]?.manifest_state !== 'active' ||
      parseArrayCount(rows[0]?.hook_policies_json) !== policy.capabilities.length ||
      parseArrayCount(rows[0]?.egress_allowed_hosts_json) !== policy.egressAllowedHosts.length ||
      parseArrayCount(rows[0]?.credential_slots_json) !== policy.credentials.length
    ) {
      throw new Error('dynamic_plugin_worker_publication_reflection_invalid');
    }
    published.push({
      pluginId: source.sourceId,
      versionDigest,
      codeSha256: artifact.codeSha256,
      codeObjectKey: artifact.codeObjectKey,
      capabilityManifestDigest: source.capabilityManifestDigest,
    });
  }
  return { published };
}
