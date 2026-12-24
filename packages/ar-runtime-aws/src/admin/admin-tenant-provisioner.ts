import { randomUUID } from 'node:crypto';
import {
  FLOW_RUNTIME_CONTRACT_SCHEMA_VERSION,
  buildRegionShardConfigKvKey,
  type DatabaseAdapter,
  type TenantRuntimeProvisionerPort,
} from '@authrim/ar-lib-core';
import type { LogIcebergRuntimeEnv } from '@authrim/ar-lib-core/services/log-iceberg-runtime';
import {
  commitTenantRuntimeBootstrapWrites,
  readTenantRuntimeBootstrapPhase,
  readTenantRuntimeConfigKv,
  tenantRuntimeBootstrapPhaseWriteStatement,
  tenantRuntimeConfigKvWriteStatement,
} from '@authrim/ar-lib-core/services/tenant-runtime-bootstrap';
import type { KeyStateDataKeyPort } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import { initializeSigningKeys } from '../keys/signing-key-seed';
import { initializeTenantSecrets } from '../keys/tenant-secrets';
import { AWS_RUNTIME_STAGE } from '../stage';
import { passkeyLoginFlowDefinition } from '../tenant/passkey-login-flow-definition';
import {
  ACTOR_ID,
  adminAuditStatements,
  coreAuditStatement,
  writeTenantLoginClient,
  writeTenantRuntimeSettings,
  type TenantBootstrapWriteContext,
} from '../tenant/tenant-seed-writes';

const TENANT_ID = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const REGION_SHARD_KEY_PREFIX = 'region_shard_config:';
const RUNTIME_REGISTRY_KV_SCOPE = 'default';
const RUNTIME_REGISTRY_KV_PREFIX = 'aws_runtime_registry_kv:';

export interface AwsTenantProvisioningRuntimeInput {
  /** Base issuer host (no scheme), e.g. `id.example.com`; tenant `<id>` is `https://<id>.<issuerHost>`. */
  issuerHost: string;
  tokenFamilyId: string;
  dataKeys: KeyStateDataKeyPort;
  adminAuditLogEnv: LogIcebergRuntimeEnv;
  /** Lowercased hostnames already owned by the deployment (issuer, login UI, admin console). */
  reservedHosts?: ReadonlySet<string>;
  /**
   * Makes every settings save that was judged before now, and has not committed yet, lose
   * (moveAwsSignInSettingsFence): called when a tenant's row exists and before it becomes active.
   */
  moveSettingsFence(this: void, admin: DatabaseAdapter): Promise<void>;
  now?: () => number;
}

export function tenantSubdomainOriginOf(
  issuerOrigin: string,
  tenantId: string
): string | undefined {
  if (!TENANT_ID.test(tenantId)) return undefined;
  const issuerUrl = new URL(issuerOrigin);
  if (tenantId === 'default') return issuerUrl.origin;
  return `https://${tenantId}.${issuerUrl.host}`;
}

async function ensureTenantPasskeyLoginFlow(context: TenantBootstrapWriteContext): Promise<void> {
  const { tenantId, coreOwner } = context;
  const existingAssignment = await coreOwner.queryOne<{ id: string }>(
    `SELECT id FROM flow_assignments
      WHERE tenant_id = ? AND target_type = 'tenant' AND target_id IS NULL AND flow_kind = 'login'`,
    [tenantId],
    { consistencyClass: 'primary_required' }
  );
  if (existingAssignment) return;

  const flowId = `flow-passkey-login:${tenantId}`;
  const versionId = `flow-version-passkey-login-v1:${tenantId}`;
  const assignmentId = `flow-assignment-passkey-login:${tenantId}`;
  const baseDefinition = passkeyLoginFlowDefinition();
  const runtime = { ...baseDefinition.runtime, flow_id: flowId };
  const editorJson = JSON.stringify(baseDefinition.editor);
  const runtimeJson = JSON.stringify(runtime);
  const nowSeconds = Math.floor(context.now() / 1000);

  await coreOwner.batch([
    {
      sql: `INSERT INTO flows (
              id, tenant_id, client_id, profile_id, name, description, graph_definition,
              compiled_plan, version, is_active, is_builtin, created_by, created_at,
              updated_by, updated_at, slug, display_name, kind, status, draft_editor_json,
              draft_runtime_base_json, published_version_id, deleted_at, template_id
            ) VALUES (?, ?, NULL, 'human-basic', 'Passkey Login', NULL, ?, ?, '1.0.0', 1, 0, ?, ?, ?, ?, 'passkey-login',
              'Passkey Login', 'login', 'published', ?, ?, ?, NULL, NULL)
            ON CONFLICT(id) DO NOTHING`,
      params: [
        flowId,
        tenantId,
        editorJson,
        runtimeJson,
        ACTOR_ID,
        nowSeconds,
        ACTOR_ID,
        nowSeconds,
        editorJson,
        runtimeJson,
        versionId,
      ],
    },
    {
      sql: `INSERT INTO flow_versions (
              id, tenant_id, flow_id, version_number, schema_version, runtime_snapshot_json,
              editor_snapshot_json, validation_result_json, published_by, published_at,
              created_at
            ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO NOTHING`,
      params: [
        versionId,
        tenantId,
        flowId,
        FLOW_RUNTIME_CONTRACT_SCHEMA_VERSION,
        runtimeJson,
        editorJson,
        JSON.stringify(baseDefinition.validation),
        ACTOR_ID,
        nowSeconds,
        nowSeconds,
      ],
    },
    {
      sql: `INSERT INTO flow_assignments (
              id, tenant_id, target_type, target_id, flow_kind, flow_id, enabled,
              created_at, updated_at
            ) VALUES (?, ?, 'tenant', NULL, 'login', ?, 1, ?, ?)
            ON CONFLICT(id) DO NOTHING`,
      params: [assignmentId, tenantId, flowId, nowSeconds, nowSeconds],
    },
    coreAuditStatement(context, {
      eventType: 'tenant_runtime.login_flow.assigned',
      resourceType: 'flow',
      resourceId: flowId,
      details: {
        flowId,
        flowVersionId: versionId,
        previousFlowId: null,
      },
    }),
  ]);
}

export function createAwsTenantRuntimeProvisioner(
  input: AwsTenantProvisioningRuntimeInput
): TenantRuntimeProvisionerPort {
  const clock = input.now ?? (() => Date.now());
  const normalizedIssuerHost = input.issuerHost.toLowerCase();
  function assertTenantOrigin(tenantId: string): string {
    if (!TENANT_ID.test(tenantId) || tenantId === 'default') {
      throw new Error('aws_tenant_provisioner_tenant_invalid');
    }
    const candidateHost = `${tenantId}.${normalizedIssuerHost}`;
    // A DNS name is at most 253 characters: a longer host could be enabled but never served.
    if (candidateHost.length > 253) {
      throw new Error('aws_tenant_provisioner_tenant_invalid');
    }
    if (
      candidateHost === normalizedIssuerHost ||
      input.reservedHosts?.has(candidateHost) === true
    ) {
      throw new Error('tenant_provisioning_reserved_host_conflict');
    }
    return `https://${tenantId}.${input.issuerHost}`;
  }
  return {
    supportedIsolationPolicies: Object.freeze(['shared_pool'] as const),
    async readAppliedSchemaVersion() {
      return { provider: 'postgres', schemaVersion: 1 };
    },
    async tenantRowCreated({ adminAdapter }) {
      await input.moveSettingsFence(adminAdapter);
    },
    async seedTenantRuntime(params) {
      const tenantOrigin = assertTenantOrigin(params.tenantId);
      const nowMs = params.nowMs ?? clock();
      const context: TenantBootstrapWriteContext = {
        tenantId: params.tenantId,
        adminOwner: params.adminAdapter,
        coreOwner: params.coreAdapter,
        adminAuditLogEnv: {
          ...input.adminAuditLogEnv,
          DB: params.coreAdapter,
          DB_ADMIN: params.adminAdapter,
        },
        now: () => nowMs,
        id: () => randomUUID(),
      };

      let runtimeStep = params.resumeFromSubstep ?? 0;
      const substepBase = params.substepBase ?? 0;
      const checkYield = () => {
        if (params.shouldYield?.() === true) {
          const error = new Error('tenant_provisioning_yield_for_deadline') as Error & {
            seedSubstep?: number;
          };
          error.seedSubstep = substepBase + runtimeStep;
          throw error;
        }
      };
      checkYield();
      if (runtimeStep < 1) {
        await initializeSigningKeys({
          adapter: params.coreAdapter,
          dataKeys: input.dataKeys,
          tenantId: params.tenantId,
          now: nowMs,
        });
        runtimeStep = 1;
        checkYield();
      }
      if (runtimeStep < 2) {
        await initializeTenantSecrets({
          adapter: params.coreAdapter,
          dataKeys: input.dataKeys,
          tenantId: params.tenantId,
          now: nowMs,
        });
        runtimeStep = 2;
        checkYield();
      }
      if (runtimeStep < 3) {
        await writeTenantRuntimeSettings(context);
        runtimeStep = 3;
        checkYield();
      }
      if (runtimeStep < 4) {
        if (!params.hasSelectedLoginFlow) {
          await ensureTenantPasskeyLoginFlow(context);
        }
        runtimeStep = 4;
        checkYield();
      }
      if (runtimeStep < 5) {
        await writeTenantLoginClient(context, tenantOrigin);
      }
    },
    async activateTenantRuntime(params) {
      const tenantOrigin = assertTenantOrigin(params.tenantId);
      const nowMs = params.nowMs ?? clock();
      const deployment = {
        issuerOrigin: tenantOrigin,
        loginUiOrigin: tenantOrigin,
        tokenFamilyId: input.tokenFamilyId,
      };
      // Before the row becomes active, and on every try: a save judged while the tenant's settings
      // were still being written must not commit once it is served.
      await input.moveSettingsFence(params.adminAdapter);
      const existing = await readTenantRuntimeBootstrapPhase(params.adminAdapter, params.tenantId);
      if (existing?.phase === 'enabled') return;
      const context: TenantBootstrapWriteContext = {
        tenantId: params.tenantId,
        adminOwner: params.adminAdapter,
        coreOwner: params.coreAdapter,
        adminAuditLogEnv: {
          ...input.adminAuditLogEnv,
          DB: params.coreAdapter,
          DB_ADMIN: params.adminAdapter,
        },
        now: () => nowMs,
        id: () => randomUUID(),
      };
      await commitTenantRuntimeBootstrapWrites(params.adminAdapter, {
        writes: [
          tenantRuntimeBootstrapPhaseWriteStatement({
            tenantId: params.tenantId,
            phase: 'enabled',
            value: {
              formatVersion: 1,
              surfaceStage: AWS_RUNTIME_STAGE,
              preparedAt: nowMs,
              enabledAt: nowMs,
              deployment,
            },
            now: nowMs,
            expectedVersion: existing?.version ?? null,
          }),
        ],
        companions: await adminAuditStatements(context, {
          action: 'tenant_runtime.phase.enabled',
          resourceType: 'tenant_runtime',
          resourceId: params.tenantId,
          metadata: {
            tenant_id: params.tenantId,
            previous_phase: existing?.phase ?? null,
            phase: 'enabled',
          },
          severity: 'warn',
        }),
      });
    },
  };
}

/**
 * KV backing `TENANT_RUNTIME_REGISTRY` during Admin API tenant provisioning: persists snapshots and
 * generation markers in `admin_coordination_state` when `adminDb` is provided so cross-instance
 * retries and smoke readbacks work across Lambda cold starts without Cloudflare KV.
 */
export function createInMemoryRuntimeRegistryKv(
  adminDb?: DatabaseAdapter,
  now: () => number = () => Date.now()
): KVNamespace {
  const entries = new Map<string, string>();
  const storageKey = (key: string) => `${RUNTIME_REGISTRY_KV_PREFIX}${key}`;
  async function readValue(key: string, options?: unknown): Promise<unknown> {
    let raw: string | null = null;
    if (adminDb) {
      const stored = await readTenantRuntimeConfigKv(
        adminDb,
        RUNTIME_REGISTRY_KV_SCOPE,
        storageKey(key)
      );
      if (stored?.value) {
        if (stored.value.deleted === true) {
          raw = null;
        } else if (typeof stored.value.raw === 'string') {
          raw = stored.value.raw;
        }
      }
    }
    if (raw === null && !adminDb) {
      raw = entries.get(key) ?? null;
    }
    if (raw === null) return null;
    const type =
      typeof options === 'string'
        ? options
        : options && typeof options === 'object' && 'type' in options
          ? (options as { type?: string }).type
          : 'text';
    return type === 'json' ? (JSON.parse(raw) as unknown) : raw;
  }
  return {
    async get(key: string, options?: unknown) {
      return readValue(key, options);
    },
    async put(key: string, value: string) {
      const serialized = String(value);
      if (adminDb) {
        const existing = await readTenantRuntimeConfigKv(
          adminDb,
          RUNTIME_REGISTRY_KV_SCOPE,
          storageKey(key)
        );
        const stmt = tenantRuntimeConfigKvWriteStatement({
          tenantId: RUNTIME_REGISTRY_KV_SCOPE,
          key: storageKey(key),
          value: { raw: serialized },
          now: now(),
          expectedVersion: existing?.version ?? null,
        });
        await adminDb.batch([stmt], { retry: false });
        return;
      }
      if (!entries.has(key) && entries.size >= 256) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      entries.set(key, serialized);
    },
    async delete(key: string) {
      entries.delete(key);
      if (adminDb) {
        const existing = await readTenantRuntimeConfigKv(
          adminDb,
          RUNTIME_REGISTRY_KV_SCOPE,
          storageKey(key)
        );
        if (!existing) return;
        const stmt = tenantRuntimeConfigKvWriteStatement({
          tenantId: RUNTIME_REGISTRY_KV_SCOPE,
          key: storageKey(key),
          value: { deleted: true },
          now: now(),
          expectedVersion: existing.version,
        });
        await adminDb.batch([stmt], { retry: false });
      }
    },
    async list(options?: { prefix?: string; limit?: number }) {
      const prefix = options?.prefix ?? '';
      const limit = options?.limit ?? 1000;
      const keys = [...entries.keys()]
        .filter((name) => name.startsWith(prefix))
        .slice(0, limit)
        .map((name) => ({ name }));
      return { keys, list_complete: true, cacheStatus: null };
    },
    async getWithMetadata(key: string, options?: unknown) {
      return { value: await readValue(key, options), metadata: null, cacheStatus: null };
    },
  } as unknown as KVNamespace;
}

/**
 * `AUTHRIM_CONFIG` store for `m6_tenants`: persists per-tenant `region_shard_config:<tenantId>`
 * rows to `admin_coordination_state` (so serving tenant runtimes read them through
 * `settingsReaderDb`) and keeps bounded in-memory entries for transient provisioning markers.
 */
export function createAwsAdminTenantConfigStore(
  adminDb: DatabaseAdapter,
  now: () => number = () => Date.now()
): KVNamespace {
  const memory = new Map<string, string>();
  function parseRegionShardTenant(key: string): string | null {
    if (!key.startsWith(REGION_SHARD_KEY_PREFIX)) return null;
    const tenantId = key.slice(REGION_SHARD_KEY_PREFIX.length);
    return TENANT_ID.test(tenantId) && buildRegionShardConfigKvKey(tenantId) === key
      ? tenantId
      : null;
  }
  async function readTenantConfigValue(key: string, options?: unknown): Promise<unknown> {
    const tenantId = parseRegionShardTenant(key);
    let raw: string | null = null;
    if (tenantId) {
      const stored = await readTenantRuntimeConfigKv(adminDb, tenantId, key);
      raw = stored ? JSON.stringify(stored.value) : null;
    } else {
      raw = memory.get(key) ?? null;
    }
    if (raw === null) return null;
    const type =
      typeof options === 'string'
        ? options
        : options && typeof options === 'object' && 'type' in options
          ? (options as { type?: string }).type
          : 'text';
    return type === 'json' ? (JSON.parse(raw) as unknown) : raw;
  }
  return {
    async get(key: string, options?: unknown) {
      return readTenantConfigValue(key, options);
    },
    async put(key: string, value: string) {
      const tenantId = parseRegionShardTenant(key);
      if (tenantId) {
        const parsed = JSON.parse(String(value)) as Record<string, unknown>;
        const existing = await readTenantRuntimeConfigKv(adminDb, tenantId, key);
        const stmt = tenantRuntimeConfigKvWriteStatement({
          tenantId,
          key,
          value: parsed,
          now: now(),
          expectedVersion: existing?.version ?? null,
        });
        await adminDb.batch([stmt], { retry: false });
        return;
      }
      if (!memory.has(key) && memory.size >= 256) {
        const oldest = memory.keys().next().value;
        if (oldest !== undefined) memory.delete(oldest);
      }
      memory.set(key, String(value));
    },
    async delete(key: string) {
      memory.delete(key);
    },
    async list(options?: { prefix?: string; limit?: number }) {
      const prefix = options?.prefix ?? '';
      const limit = options?.limit ?? 1000;
      const keys = [...memory.keys()]
        .filter((name) => name.startsWith(prefix))
        .slice(0, limit)
        .map((name) => ({ name }));
      return { keys, list_complete: true, cacheStatus: null };
    },
    async getWithMetadata(key: string, options?: unknown) {
      return {
        value: await readTenantConfigValue(key, options),
        metadata: null,
        cacheStatus: null,
      };
    },
  } as unknown as KVNamespace;
}
