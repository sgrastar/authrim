import type { D1Database, D1DatabaseSession, D1Result } from '@cloudflare/workers-types';
import { deriveEncryptionKey, encryptValue } from '@authrim/ar-lib-plugin';
import {
  type PluginEncryptionKeyring,
  validatePluginEncryptionKeyring,
} from './encryption-keyring';
import { isApprovedCredentialInjectionHeader } from './egress-headers';
import {
  parseCredentialSlots,
  parseEgressRules,
  parseJsonObject,
  type StoredConfigMutation,
} from './schema-json';

const MAX_CREDENTIALS = 16;
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;
const SAFE_CONFIG_KEY = /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/u;
const SAFE_HEADER = /^[A-Za-z0-9-]{1,64}$/u;
const SAFE_FIELD = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u;
const SAFE_HOST =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

export interface PluginCredentialInput {
  configKey: string;
  destinationHost: string;
  injectionKind: 'header' | 'bearer' | 'json_field' | 'form_field';
  injectionName: string;
  value: string;
}

export interface ReplacePluginCredentialsInput {
  operationId: string;
  tenantId: string;
  installationId: string;
  expectedConfigVersion: number;
  credentials: PluginCredentialInput[];
}

export interface ReplacePluginCredentialsResult {
  operationId: string;
  installationId: string;
  configVersion: number;
  credentialCount: number;
}

interface InstallationRow {
  plugin_id: string;
  state: string;
  config_version: number | string;
  backend_kind: string;
  pinned_version_digest: string | null;
  installation_egress_json: string | null;
  plugin_egress_json: string | null;
}

interface MutationRow {
  installation_id: string;
  tenant_id: string | null;
  config_version: number | string;
  last_mutation_json: string | null;
}

interface DynamicReleasePolicyRow {
  version_digest: string;
  egress_allowed_hosts_json: string;
  credential_slots_json: string;
}

function primary(db: D1Database): D1DatabaseSession {
  if (typeof db.withSession !== 'function') {
    throw new Error('plugin_config_d1_session_required');
  }
  return db.withSession('first-primary');
}

function integer(value: number | string, code: string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(code);
  return parsed;
}

function validate(input: unknown): asserts input is ReplacePluginCredentialsInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('plugin_config_input_invalid');
  }
  const value = input as Partial<ReplacePluginCredentialsInput>;
  if (
    Object.keys(input).sort().join(',') !==
      'credentials,expectedConfigVersion,installationId,operationId,tenantId' ||
    typeof value.operationId !== 'string' ||
    !SAFE_ID.test(value.operationId) ||
    typeof value.tenantId !== 'string' ||
    !SAFE_ID.test(value.tenantId) ||
    typeof value.installationId !== 'string' ||
    !SAFE_ID.test(value.installationId) ||
    !Number.isSafeInteger(value.expectedConfigVersion) ||
    (value.expectedConfigVersion as number) < 1 ||
    !Array.isArray(value.credentials) ||
    value.credentials.length > MAX_CREDENTIALS
  ) {
    throw new Error('plugin_config_input_invalid');
  }
  const keys = new Set<string>();
  const injectionTargets = new Set<string>();
  for (const credential of value.credentials) {
    const injectionTarget =
      credential &&
      typeof credential.destinationHost === 'string' &&
      typeof credential.injectionName === 'string'
        ? `${credential.destinationHost}:${credential.injectionName.toLowerCase()}`
        : '';
    if (
      !credential ||
      Object.keys(credential).sort().join(',') !==
        'configKey,destinationHost,injectionKind,injectionName,value' ||
      !SAFE_CONFIG_KEY.test(credential.configKey) ||
      !SAFE_HOST.test(credential.destinationHost) ||
      credential.destinationHost !== credential.destinationHost.toLowerCase() ||
      !['header', 'bearer', 'json_field', 'form_field'].includes(credential.injectionKind) ||
      !SAFE_FIELD.test(credential.injectionName) ||
      ((credential.injectionKind === 'header' || credential.injectionKind === 'bearer') &&
        (!SAFE_HEADER.test(credential.injectionName) ||
          !isApprovedCredentialInjectionHeader(
            credential.injectionKind,
            credential.injectionName
          ))) ||
      typeof credential.value !== 'string' ||
      credential.value.length < 1 ||
      credential.value.length > 8_192 ||
      keys.has(credential.configKey) ||
      injectionTargets.has(injectionTarget)
    ) {
      throw new Error('plugin_config_input_invalid');
    }
    keys.add(credential.configKey);
    injectionTargets.add(injectionTarget);
  }
}

function aad(input: {
  tenantId: string;
  pluginId: string;
  configKey: string;
  configVersion: number;
}): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify([input.tenantId, input.pluginId, input.configKey, input.configVersion])
  );
}

async function hmacHex(secret: string, value: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const digest = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function assertBatch(results: D1Result<unknown>[], expected: number): void {
  if (
    results.length !== expected ||
    results.some(
      (result) =>
        result.success !== true || result.error !== undefined || (result.meta.changes ?? 0) !== 1
    )
  ) {
    throw new Error('plugin_config_batch_failed');
  }
}

export class D1PluginConfigStore {
  private readonly keyring: PluginEncryptionKeyring;
  private readonly fingerprintSecret: string;

  constructor(
    private readonly db: D1Database,
    encryption: string | PluginEncryptionKeyring,
    fingerprintSecret: string,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000)
  ) {
    this.keyring = validatePluginEncryptionKeyring(
      typeof encryption === 'string' ? { active: { id: 'v1', secret: encryption } } : encryption
    );
    if (fingerprintSecret.length < 32) throw new Error('plugin_config_hmac_key_invalid');
    this.fingerprintSecret = fingerprintSecret;
  }

  async replaceCredentials(input: unknown): Promise<ReplacePluginCredentialsResult> {
    validate(input);
    const session = primary(this.db);
    const canonical = JSON.stringify({
      operationId: input.operationId,
      tenantId: input.tenantId,
      installationId: input.installationId,
      expectedConfigVersion: input.expectedConfigVersion,
      credentials: [...input.credentials]
        .sort((left, right) => left.configKey.localeCompare(right.configKey))
        .map((credential) => ({
          configKey: credential.configKey,
          destinationHost: credential.destinationHost,
          injectionKind: credential.injectionKind,
          injectionName: credential.injectionName,
          value: credential.value,
        })),
    });
    const existing = await session
      .prepare(
        `SELECT installation_id, tenant_id, config_version, last_mutation_json
           FROM plugin_encrypted_configs
          WHERE record_kind = 'mutation' AND operation_id = ?`
      )
      .bind(input.operationId)
      .first<MutationRow>();
    if (existing) {
      const mutation = parseJsonObject<Record<string, unknown>>(
        existing.last_mutation_json,
        'plugin_config_idempotency_conflict'
      ) as unknown as StoredConfigMutation;
      if (mutation.fingerprint_key_id !== 'mutation-v1') {
        throw new Error('plugin_config_idempotency_conflict');
      }
      const retryFingerprint = await hmacHex(this.fingerprintSecret, canonical);
      if (
        existing.installation_id !== input.installationId ||
        existing.tenant_id !== input.tenantId ||
        mutation.request_fingerprint !== retryFingerprint ||
        mutation.state !== 'applied'
      ) {
        throw new Error('plugin_config_idempotency_conflict');
      }
      return {
        operationId: input.operationId,
        installationId: input.installationId,
        configVersion: integer(existing.config_version, 'plugin_config_version_invalid'),
        credentialCount: input.credentials.length,
      };
    }

    const requestFingerprint = await hmacHex(this.fingerprintSecret, canonical);

    const installation = await session
      .prepare(
        `SELECT installation.plugin_id, installation.state, installation.config_version,
                installation.backend_kind, installation.pinned_version_digest,
                installation.egress_allowed_hosts_json AS installation_egress_json,
                plugin_policy.egress_allowed_hosts_json AS plugin_egress_json
           FROM plugin_installations installation
           LEFT JOIN plugin_installations plugin_policy
             ON plugin_policy.installation_id = 'plugin-policy:' || installation.plugin_id
            AND plugin_policy.record_kind = 'plugin_policy'
          WHERE installation.installation_id = ? AND installation.tenant_id = ?
            AND installation.record_kind = 'installation'
            AND installation.state IN ('disabled', 'enabled')`
      )
      .bind(input.installationId, input.tenantId)
      .first<InstallationRow>();
    if (
      !installation ||
      !SAFE_ID.test(installation.plugin_id) ||
      (installation.backend_kind !== 'dynamic_worker' && installation.backend_kind !== 'in_process')
    ) {
      throw new Error('plugin_config_installation_unavailable');
    }
    const currentVersion = integer(installation.config_version, 'plugin_config_version_invalid');
    if (currentVersion !== input.expectedConfigVersion) {
      throw new Error('plugin_config_version_conflict');
    }
    const targetVersion = currentVersion + 1;
    if (!Number.isSafeInteger(targetVersion)) throw new Error('plugin_config_version_invalid');

    const dynamicRelease =
      installation.backend_kind === 'dynamic_worker'
        ? await session
            .prepare(
              `SELECT release.version_digest,
                      release.egress_allowed_hosts_json,
                      release.credential_slots_json
                 FROM plugin_installations installation
                 JOIN plugin_releases manifest
                   ON manifest.plugin_id = installation.plugin_id
                  AND manifest.manifest_state = 'active'
                 JOIN plugin_releases release
                   ON release.plugin_id = installation.plugin_id
                  AND release.version_digest = CASE
                    WHEN installation.state = 'enabled' THEN installation.pinned_version_digest
                    ELSE manifest.version_digest
                  END
                  AND release.state = 'published'
                WHERE installation.installation_id = ?
                  AND installation.tenant_id = ?
                  AND installation.record_kind = 'installation'`
            )
            .bind(input.installationId, input.tenantId)
            .first<DynamicReleasePolicyRow>()
        : null;
    if (installation.backend_kind === 'dynamic_worker' && !dynamicRelease) {
      throw new Error('plugin_config_installation_unavailable');
    }
    const egressRules =
      installation.backend_kind === 'dynamic_worker'
        ? parseEgressRules(
            dynamicRelease?.egress_allowed_hosts_json,
            'plugin_config_host_policy_invalid'
          )
        : (() => {
            const fromPolicy = parseEgressRules(
              installation.plugin_egress_json,
              'plugin_config_host_policy_invalid'
            );
            return fromPolicy.length > 0
              ? fromPolicy
              : parseEgressRules(
                  installation.installation_egress_json,
                  'plugin_config_host_policy_invalid'
                );
          })();
    const exactHosts = egressRules
      .filter((rule) => rule.match_kind === 'exact')
      .map((rule) => rule.host_pattern);
    if (exactHosts.length > 100) throw new Error('plugin_config_host_policy_invalid');
    const approved = new Set(exactHosts);
    if (input.credentials.some((credential) => !approved.has(credential.destinationHost))) {
      throw new Error('plugin_config_host_not_approved');
    }
    if (installation.backend_kind === 'dynamic_worker') {
      const slots = parseCredentialSlots(
        dynamicRelease?.credential_slots_json,
        'plugin_config_credential_policy_invalid'
      );
      if (slots.length > MAX_CREDENTIALS) {
        throw new Error('plugin_config_credential_policy_invalid');
      }
      const byKey = new Map(slots.map((slot) => [slot.config_key, slot]));
      for (const credential of input.credentials) {
        const slot = byKey.get(credential.configKey);
        if (
          !slot ||
          slot.destination_host !== credential.destinationHost ||
          slot.injection_kind !== credential.injectionKind ||
          slot.injection_name.toLowerCase() !== credential.injectionName.toLowerCase()
        ) {
          throw new Error('plugin_config_credential_slot_mismatch');
        }
      }
      const provided = new Set(input.credentials.map((credential) => credential.configKey));
      if (slots.some((slot) => Number(slot.required) === 1 && !provided.has(slot.config_key))) {
        throw new Error('plugin_config_required_credential_missing');
      }
    }

    const key = await deriveEncryptionKey(this.keyring.active.secret);
    const encrypted = await Promise.all(
      input.credentials.map(async (credential) => {
        const encryptedValue = await encryptValue(
          credential.value,
          key,
          aad({
            tenantId: input.tenantId,
            pluginId: installation.plugin_id,
            configKey: credential.configKey,
            configVersion: targetVersion,
          })
        );
        const parts = encryptedValue.split(':');
        if (parts.length !== 4 || !parts[2]) throw new Error('plugin_config_envelope_invalid');
        return {
          ...credential,
          encryptedValue,
          nonceFingerprint: await hmacHex(
            this.keyring.active.secret,
            `${this.keyring.active.id}:${parts[2]}`
          ),
        };
      })
    );
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 1) throw new Error('plugin_config_now_invalid');
    const applyingJson = JSON.stringify({
      request_fingerprint: requestFingerprint,
      fingerprint_key_id: 'mutation-v1',
      state: 'applying',
      applied_at: null,
    } satisfies StoredConfigMutation);
    const appliedJson = JSON.stringify({
      request_fingerprint: requestFingerprint,
      fingerprint_key_id: 'mutation-v1',
      state: 'applied',
      applied_at: now,
    } satisfies StoredConfigMutation);
    const statements = [
      session
        .prepare(
          `INSERT INTO plugin_encrypted_configs (
             installation_id, config_key, config_version, record_kind, tenant_id,
             operation_id, reencrypt_state, last_mutation_json, created_at, updated_at
           ) VALUES (?, '__mutation__', ?, 'mutation', ?, ?, 'not_applicable', ?, ?, ?)`
        )
        .bind(
          input.installationId,
          targetVersion,
          input.tenantId,
          input.operationId,
          applyingJson,
          now,
          now
        ),
      ...encrypted.map((credential) =>
        session
          .prepare(
            `INSERT INTO plugin_encrypted_configs (
               installation_id, config_key, config_version, record_kind, tenant_id,
               injection_kind, injection_name, destination_host, encryption_key_id,
               encrypted_value, nonce_fingerprint, reencrypt_state, created_at, updated_at
             ) VALUES (?, ?, ?, 'credential', ?, ?, ?, ?, ?, ?, ?, 'current', ?, ?)`
          )
          .bind(
            input.installationId,
            credential.configKey,
            targetVersion,
            input.tenantId,
            credential.injectionKind,
            credential.injectionName,
            credential.destinationHost,
            this.keyring.active.id,
            credential.encryptedValue,
            credential.nonceFingerprint,
            now,
            now
          )
      ),
      session
        .prepare(
          `UPDATE plugin_installations SET config_version = ?, updated_at = ?
            WHERE installation_id = ? AND record_kind = 'installation'
              AND tenant_id = ? AND config_version = ?`
        )
        .bind(targetVersion, now, input.installationId, input.tenantId, currentVersion),
      session
        .prepare(
          `UPDATE plugin_encrypted_configs
              SET last_mutation_json = ?, updated_at = ?
            WHERE installation_id = ? AND config_key = '__mutation__'
              AND config_version = ? AND record_kind = 'mutation'
              AND operation_id = ? AND last_mutation_json = ?`
        )
        .bind(
          appliedJson,
          now,
          input.installationId,
          targetVersion,
          input.operationId,
          applyingJson
        ),
    ];
    assertBatch(await session.batch(statements), statements.length);
    return {
      operationId: input.operationId,
      installationId: input.installationId,
      configVersion: targetVersion,
      credentialCount: input.credentials.length,
    };
  }
}
