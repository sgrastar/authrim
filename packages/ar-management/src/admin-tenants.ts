/**
 * Admin Tenants API Endpoints
 *
 * CRUD management for tenants:
 * - GET    /api/admin/tenants          - List all tenants
 * - POST   /api/admin/tenants          - Create tenant
 * - GET    /api/admin/tenants/:id      - Get tenant
 * - PATCH  /api/admin/tenants/:id      - Update tenant (name, description, lifecycle_state)
 * - DELETE /api/admin/tenants/:id      - Delete tenant (primary tenant not allowed)
 * - POST   /api/admin/tenants/:id/set-default - Set as default tenant
 *
 * @packageDocumentation
 */

import {
  TenantServiceFlowsSchema,
  installTenantFlows,
  snapshotTenantFlowSelection,
  type TenantFlowSnapshot,
  type TenantServiceFlows,
} from './tenant-service-flow-presets';
import { samlDrAll } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import type { Context } from 'hono';
import type { D1Database } from '@cloudflare/workers-types';
import type { Env } from '@authrim/ar-lib-core';
import {
  seedDefaultConsentStatements,
  createD1Adapter,
  type DatabaseAdapter,
  createErrorResponse,
  AR_ERROR_CODES,
  getDefaultTenantId,
  getLogger,
  getPrimaryTenantId,
  getTenantIdFromContext,
  isReservedPlatformTenantId,
  // Contract provisioning
  TENANT_POLICY_PRESETS,
  type TenantContract,
  buildContractKey,
  buildIssuerUrl,
  requireAdminDatabaseAdapter,
  TenantDatabaseRegistryRepository,
  buildTenantRuntimeRegistryGenerationKey,
  buildTenantRuntimeRegistrySnapshotKey,
  publishTenantRuntimeRegistrySnapshot,
  usesNakedDomainIssuer,
  ADMIN_PERMISSIONS,
  hasAdminPermission,
  putTenantExistsCache,
  deleteTenantExistsCache,
  resolveTenantDatabaseSourceFromRegistry,
  ensureDatabaseAdapter,
  type ControlTenantDefaultRouteAllocation,
  type ControlTenantShardCapacityTarget,
  type ControlTenantRuntimeRouteObservation,
  seedBuiltinProfileClaimSchemas,
  generateVersion,
  requireDedicatedAdminDatabaseAdapter,
  runTenantBackupCoveredEffect,
  isDatabaseSource,
  readTenantDatabaseAppliedSchemaVersion,
} from '@authrim/ar-lib-core';
import { DatabaseSettingsCanonicalStore } from '@authrim/ar-lib-core/services/settings-canonical-store';
import { isDirectoryAdapter } from './directory-adapter';
import { requireAdminStepUp } from './admin-step-up-gate';
import {
  activeTenantDeleteJobGuard,
  tenantLastWriteOlderThanLease,
  TENANT_DELETION_CANCELLED_ERROR,
} from './tenant-deletion-job-predicate';
import { resolveTenantDeletionChainOperationId } from './tenant-deletion-chain';
import {
  failedTenantDeletionNeedsCancel,
  readTenantDeleteJobs,
  tenantDeleteJobCancelStage,
} from './tenant-deletion-reactivation-guard';
import { cancelTenantDeletion } from './tenant-deletion-cancel';
import { getAdminActorAuditMetadata } from './admin-shared';
import { createOpaqueTenantKey } from './logging-tenant-key';
import { ensureTenantLoginUiClient } from './tenant-login-ui-client';
import { materializeDisabledTenantEmailProviderOrder } from './notification-provider-projection';
import {
  activateTenantAliasDirectory,
  disableTenantAliasDirectory,
  prepareTenantAliasDirectory,
  ensureActiveTenantDiscoveryAliasDirectory,
  resolveTenantDiscoveryAliasDirectoryInput,
} from './tenant-alias-directory';
import {
  TenantProvisioningOperationRepository,
  type TenantProvisioningOperationView,
} from './tenant-provisioning-operation';
import {
  decodeTenantProvisioningRoute,
  runTenantProvisioningSaga,
  type TenantProvisioningSagaDependencies,
} from './tenant-provisioning-orchestrator';
import { createControlRuntimeRegistrySigner } from './control-runtime-registry-signer';
import { resolveTenantRuntimePlacementSnapshot } from './tenant-runtime-placement';
import { ensureTenantProvisioningRegionShardConfig } from './tenant-region-shard-policy';
import {
  cleanupTenantCloneKvArtifacts,
  prepareTenantCloneForProvisioning,
} from './admin-tenant-clone';

/**
 * Synchronize the tenant existence positive cache with lifecycle changes.
 * Only active tenants get a positive cache entry; every other state deletes it.
 */
async function syncTenantExistsCache(
  kv: KVNamespace | undefined,
  tenantId: string,
  lifecycleState: TenantLifecycleState
): Promise<void> {
  if (lifecycleState === 'active') {
    await putTenantExistsCache(kv, tenantId);
    return;
  }
  await deleteTenantExistsCache(kv, tenantId);
}
import { z } from './zod';
import {
  createSingleTenantMutationError,
  ensureSupportedTenantId,
  getSingleTenantId,
  isSingleTenantMode,
} from './single-tenant-guard';
import {
  getAdminAuth,
  getTenantInventoryScope,
  hasPlatformTenantManagementAuthority,
  requirePlatformTenantManagementAuthority,
  requireTenantProvisioningAuthority,
  requireTenantReadAuthority,
} from './admin-tenant-access';
import { recordAdminOperationAudit } from './admin-operation-audit';
import { recordAdminOperationAuditFromEnv } from './admin-operation-audit';
import {
  adminDirectoryAuditCoCommitEnabled,
  runAdminDirectoryAuditedWrite,
} from './admin-directory-audited-mutation';

// =============================================================================
// Constants
// =============================================================================

/**
 * Tables to delete when removing a tenant.
 * Order matters: child tables first, then parent tables.
 * Exported for reuse in the async delete Cron job.
 */
export const TENANT_TABLES_TO_DELETE = [
  // Ephemeral & transaction tables (children first)
  'ciba_requests',
  'device_codes',
  'external_idp_auth_states',
  'external_idp_data_deletion_requests',
  'flow_interactions',
  'password_reset_tokens',
  'sessions',
  'user_token_families',
  'vc_interaction_sessions',
  // Operational & audit tables
  'idempotency_records',
  'core_audit_events',
  'core_event_outbox',
  'config_change_history',
  'notification_delivery_intents',
  'security_findings',
  // Access management & support operations
  'access_review_items',
  'access_reviews',
  'support_operation_actions',
  'support_operation_cohorts',
  // Directory migration & connectors
  'directory_migration_user_states',
  'directory_migration_campaigns',
  'directory_connectors',
  // API keys & launchers
  'check_api_keys',
  'application_launchers',
  // Auth flows & screens
  'flow_assignments',
  'flow_versions',
  'flows',
  'screens',
  'oidc_scopes',
  // Consents
  'user_consent_records',
  'protocol_release_consents',
  'consent_statement_versions',
  'consent_statements',
  // Credentials (VC)
  'issued_credentials',
  'credential_issuance_settings',
  'credential_configurations',
  'status_lists',
  'trusted_issuers',
  // Identity & accounts (children before parents)
  'plugin_account_metadata',
  'contact_points',
  'identity_bindings',
  'subject_account_links',
  'subject_verifications',
  'identity_onboarding_operations',
  'external_lifecycle_signals',
  'guest_accounts',
  'legal_holds',
  'passkeys',
  'totp_credentials',
  'device_secrets',
  'device_installations',
  'identity_accounts',
  'identity_subjects',
  'external_identity_providers',
  // Clients & origins
  'web_origin_registry',
  'oauth_clients',
  // Policies & relationships
  'policy_rules',
  'check_resources',
  'relation_definitions',
  'relationship_closure',
  'relationships',
  'resource_permissions',
  'role_assignment_rules',
  // Dynamic groups & groups (memberships and group grants before the groups they name)
  'dynamic_group_evaluations',
  'dynamic_group_rules',
  'group_memberships',
  'group_role_assignments',
  'groups',
  // Roles
  'role_assignments',
  'roles',
  // Custom claims & token claim rules
  'custom_claim_schemas',
  'token_claim_rules',
  // Tenant domains & invitations
  'tenant_domains',
  'tenant_invitation_redemptions',
  'tenant_invitations',
  // Webhooks
  'webhook_deliveries',
  'webhook_configs',
] as const;

// =============================================================================
// Types
// =============================================================================

interface TenantRow {
  id: string;
  tenant_code: string;
  name: string;
  description: string | null;
  isolation_policy: 'shared_pool' | 'tenant_exclusive';
  lifecycle_state: TenantLifecycleState;
  is_default: number;
  created_at: number;
  updated_at: number;
}

type TenantLifecycleState =
  | 'provisioning'
  | 'active'
  | 'suspended'
  | 'frozen'
  | 'migration_read_only'
  | 'deleting'
  | 'deleted'
  | 'restore_pending'
  | 'restore_validating';

const TENANT_LIFECYCLE_STATES = [
  'provisioning',
  'active',
  'suspended',
  'frozen',
  'migration_read_only',
  'deleting',
  'deleted',
  'restore_pending',
  'restore_validating',
] as const satisfies readonly TenantLifecycleState[];

const TENANT_OPERATOR_MUTABLE_LIFECYCLE_STATES = [
  'active',
  'suspended',
  'frozen',
  'migration_read_only',
] as const satisfies readonly TenantLifecycleState[];

function isRuntimeActiveLifecycleState(state: TenantLifecycleState): boolean {
  return state === 'active';
}

function isOperatorMutableLifecycleState(state: TenantLifecycleState): boolean {
  return (TENANT_OPERATOR_MUTABLE_LIFECYCLE_STATES as readonly TenantLifecycleState[]).includes(
    state
  );
}

export interface TenantControlPlaneProvisioningInput {
  id: string;
  tenantCode: string;
  name: string;
  description: string | null;
  isolationPolicy: 'shared_pool' | 'tenant_exclusive';
  operationKind?: 'create' | 'clone';
  sourceTenantId?: string | null;
  preparationPayload?: Record<string, unknown> | null;
  serviceFlows?: TenantServiceFlows;
}

// =============================================================================
// Helpers
// =============================================================================

function getDefaultTenantGuard(isDefault: boolean): string | null {
  return isDefault ? 'default' : null;
}

function createAdapter(c: Context<{ Bindings: Env }>): DatabaseAdapter {
  // Tenant inventory routes intentionally run without a request-scoped tenant
  // metadata context. The deployment Core binding is the platform directory
  // that contains the tenant inventory and provisioning drafts. A runtime without D1 passes its
  // own adapter for that directory as the same binding.
  const source: unknown = c.env.DB;
  return isDirectoryAdapter(source) ? source : createD1Adapter(c.env.DB, 'tenant-inventory');
}

/** A tenant-scoped inventory read binds its ids in groups this size (D1 binds at most 100). */
const TENANT_INVENTORY_SCOPE_CHUNK = 90;

/** Code point order, which is what SQLite's default (BINARY) ordering of UTF-8 text gives. */
function compareByCodePoint(left: string, right: string): number {
  const a = Array.from(left);
  const b = Array.from(right);
  const shared = Math.min(a.length, b.length);
  for (let index = 0; index < shared; index += 1) {
    const difference = a[index].codePointAt(0)! - b[index].codePointAt(0)!;
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

/**
 * The inventory rows of the given tenants, default tenant first and then by name. The ids are
 * bound as plain parameters, a group at a time, so the read is the same SQL on every database.
 */
async function listScopedTenantRows(
  adapter: DatabaseAdapter,
  tenantIds: readonly string[]
): Promise<TenantRow[]> {
  const ids = [...new Set(tenantIds)];
  const rows: TenantRow[] = [];
  for (let offset = 0; offset < ids.length; offset += TENANT_INVENTORY_SCOPE_CHUNK) {
    const chunk = ids.slice(offset, offset + TENANT_INVENTORY_SCOPE_CHUNK);
    rows.push(
      ...(await adapter.query<TenantRow>(
        `${TENANT_INVENTORY_SELECT} WHERE id IN (${chunk.map(() => '?').join(', ')})`,
        chunk
      ))
    );
  }
  return rows.sort(
    (left, right) =>
      Number(right.is_default) - Number(left.is_default) ||
      compareByCodePoint(left.name, right.name)
  );
}

const TENANT_INVENTORY_SELECT =
  'SELECT id, tenant_code, name, description, isolation_policy, lifecycle_state, is_default, created_at, updated_at FROM tenants';

/**
 * DB_ADMIN, where tenant lifecycle validation jobs are kept: the scheduled admin job run claims
 * them there. (The tenant inventory database has no `admin_jobs` table.)
 */
function createLifecycleJobsAdapter(c: Context<{ Bindings: Env }>): DatabaseAdapter {
  return requireDedicatedAdminDatabaseAdapter(c.env, 'tenant-lifecycle-jobs');
}

/**
 * DB_ADMIN, where tenant deletion jobs (`tenants/delete`) are kept with every other admin job.
 * The tenant inventory is another database, so no transaction spans a tenant and its deletion
 * jobs. RULE: a command reads the tenant, then its deletion jobs, then writes the tenant only at
 * the version (`tenants.updated_at`) it read; a command that reactivates reads the jobs once
 * more after its write and undoes it when a deletion is active. A deletion is accepted by moving
 * the tenant first (to `deleting`, at a new version), its job second, and the job acts only on a
 * tenant it finds `deleting` at that version. So whichever way a deletion and a reactivation
 * interleave, either the reactivation is refused or undone, or the job does nothing.
 */
function createTenantDeletionJobsAdapter(c: Context<{ Bindings: Env }>): DatabaseAdapter {
  return requireDedicatedAdminDatabaseAdapter(c.env, 'tenant-deletion-jobs');
}

async function hasActiveTenantDeleteJob(
  jobsAdapter: Pick<DatabaseAdapter, 'queryOne'>,
  targetTenantId: string
): Promise<boolean> {
  const guard = activeTenantDeleteJobGuard(targetTenantId);
  return (
    (await jobsAdapter.queryOne(`SELECT 1 AS found WHERE EXISTS (${guard.sql})`, guard.params)) !==
    null
  );
}

interface TenantLifecycleJobRow {
  id: string;
  status: string;
  progress: string | null;
  result: string | null;
  config: string | null;
  error_code: string | null;
  error_message: string | null;
  created_by: string;
  attempt_count: number | null;
  max_attempts: number | null;
  next_run_at: number | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

const TENANT_LIFECYCLE_JOB_COLUMNS = `id, status, progress, result, config, error_code, error_message,
            created_by, attempt_count, max_attempts, next_run_at, created_at, updated_at, completed_at`;

function formatTenant(row: TenantRow) {
  return {
    id: row.id,
    tenant_code: row.tenant_code,
    name: row.name,
    description: row.description,
    isolation_policy: row.isolation_policy,
    lifecycle_state: row.lifecycle_state,
    // D1 stores the flag as 0/1 and the times as numbers; PostgreSQL returns a boolean, and its
    // driver returns BIGINT as a decimal string.
    is_default: Number(row.is_default) === 1,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

/**
 * The caller recorded as the actor of a tenant operation: the Admin user's id, or the machine
 * principal's id (`actorId`, as the other Admin handlers record it); the actor type goes in the
 * audit metadata (`getAdminActorAuditMetadata`).
 */
function getAdminActorId(c: Context<{ Bindings: Env }>): string {
  const adminAuth = getAdminAuth(c);
  return adminAuth?.actorId ?? adminAuth?.userId ?? 'unknown';
}

function adminActorAuditMetadata(c: Context<{ Bindings: Env }>): Record<string, unknown> {
  return getAdminActorAuditMetadata(getAdminAuth(c));
}

function requiredPathParam(c: Context<{ Bindings: Env }>, name: string): string {
  const value = c.req.param(name);
  if (!value) throw new Error(`tenant_path_parameter_missing:${name}`);
  return value;
}

// =============================================================================
// Validation Schemas
// =============================================================================

// DNS label format: starts and ends with alphanumeric, hyphens allowed in the middle
const TENANT_ID_REGEX = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

const CreateTenantSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(63)
    .regex(
      TENANT_ID_REGEX,
      'id must start and end with a lowercase letter or digit (hyphens allowed in between)'
    )
    .refine((id) => !isReservedPlatformTenantId(id), 'id is reserved'),
  name: z.string().min(1).max(200),
  tenant_code: z
    .string()
    .min(1)
    .max(63)
    .regex(
      TENANT_ID_REGEX,
      'tenant_code must start and end with a lowercase letter or digit (hyphens allowed in between)'
    )
    .refine((code) => !isReservedPlatformTenantId(code), 'tenant_code is reserved')
    .optional(),
  description: z.string().max(500).optional(),
  isolation_policy: z.enum(['shared_pool', 'tenant_exclusive']).optional(),
  service_flows: TenantServiceFlowsSchema.default({ mode: 'none' }),
});

const DEFAULT_SUPPORTED_ISOLATION_POLICIES = ['tenant_exclusive', 'shared_pool'] as const;

function supportedTenantIsolationPolicies(
  env: Env
): readonly ('tenant_exclusive' | 'shared_pool')[] {
  const configured = env.TENANT_RUNTIME_PROVISIONER?.supportedIsolationPolicies;
  return configured && configured.length > 0 ? configured : DEFAULT_SUPPORTED_ISOLATION_POLICIES;
}

function tryOriginHostname(origin: string | undefined): string | null {
  if (!origin) return null;
  try {
    return new URL(origin).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isConflictingTenantHost(env: Env, tenantId: string): boolean {
  if (!env.BASE_DOMAIN?.trim()) return false;
  let candidateHost: string;
  try {
    candidateHost = new URL(buildIssuerUrl(env, tenantId)).hostname.toLowerCase();
  } catch {
    return false;
  }
  const primaryId = getPrimaryTenantId(env);
  const reserved = [
    tryOriginHostname(env.ISSUER_URL),
    tryOriginHostname(env.UI_URL),
    tryOriginHostname(env.ADMIN_UI_URL),
    tryOriginHostname(env.TENANT_INFO_ISSUER?.issuerOriginOf(primaryId)),
    tryOriginHostname(env.TENANT_INFO_ISSUER?.loginOriginOf?.(primaryId)),
  ];
  return reserved.some((host) => host !== null && host === candidateHost);
}

/** A DNS name is at most 253 characters; a tenant whose host is longer could never be served. */
const MAX_HOSTNAME_LENGTH = 253;

function isTenantHostTooLong(env: Env, tenantId: string): boolean {
  if (!env.BASE_DOMAIN?.trim()) return false;
  try {
    return new URL(buildIssuerUrl(env, tenantId)).hostname.length > MAX_HOSTNAME_LENGTH;
  } catch {
    return false;
  }
}

const UpdateTenantSchema = z
  .object({
    name: z.string().min(1).max(200).optional(),
    tenant_code: z
      .string()
      .min(1)
      .max(63)
      .regex(
        TENANT_ID_REGEX,
        'tenant_code must start and end with a lowercase letter or digit (hyphens allowed in between)'
      )
      .refine((code) => !isReservedPlatformTenantId(code), 'tenant_code is reserved')
      .optional(),
    description: z.string().max(500).nullable().optional(),
  })
  .strict();

const TenantLifecycleCommandSchema = z.object({
  expected_state: z.enum(TENANT_LIFECYCLE_STATES),
  expected_updated_at: z.number().int().nonnegative(),
  reason: z.string().trim().min(3).max(1000),
  break_glass: z.boolean().optional().default(false),
});

type TenantLifecycleCommand = 'suspend' | 'resume' | 'freeze' | 'unfreeze' | 'restore-validate';

const TENANT_LIFECYCLE_TRANSITIONS: Record<
  TenantLifecycleCommand,
  readonly { from: TenantLifecycleState; to: TenantLifecycleState; async: boolean }[]
> = {
  suspend: [{ from: 'active', to: 'suspended', async: false }],
  resume: [{ from: 'suspended', to: 'active', async: true }],
  freeze: [
    { from: 'active', to: 'frozen', async: false },
    { from: 'migration_read_only', to: 'frozen', async: false },
  ],
  unfreeze: [{ from: 'frozen', to: 'active', async: true }],
  'restore-validate': [
    { from: 'restore_pending', to: 'restore_validating', async: true },
    { from: 'restore_validating', to: 'restore_validating', async: true },
  ],
};

export function validateTenantLifecycleTransition(
  command: TenantLifecycleCommand,
  currentState: TenantLifecycleState,
  breakGlass = false
): { targetState: TenantLifecycleState; async: boolean } {
  const transition = TENANT_LIFECYCLE_TRANSITIONS[command].find(
    (candidate) => candidate.from === currentState
  );
  if (transition) return { targetState: transition.to, async: transition.async };
  if (breakGlass && !['deleted', 'deleting', 'provisioning'].includes(currentState)) {
    const fallbackTarget: TenantLifecycleState =
      command === 'suspend'
        ? 'suspended'
        : command === 'freeze'
          ? 'frozen'
          : command === 'restore-validate'
            ? 'restore_validating'
            : 'active';
    return {
      targetState: fallbackTarget,
      async: ['resume', 'unfreeze', 'restore-validate'].includes(command),
    };
  }
  throw new Error(`Invalid lifecycle transition: ${currentState} -> ${command}`);
}

// =============================================================================
// Tenant Provisioning Helpers
// =============================================================================

/**
 * Build default allowed origins for a new tenant.
 * Includes tenant subdomain, naked domain (if primary), and UI URLs.
 */
function buildDefaultAllowedOrigins(tenantId: string, env: Env): string {
  const origins: string[] = [];
  if (env.BASE_DOMAIN) {
    origins.push(`https://${tenantId}.${env.BASE_DOMAIN}`);
    // Naked domain only for the primary tenant
    if (usesNakedDomainIssuer(env, tenantId)) {
      origins.push(`https://${env.BASE_DOMAIN}`);
    }
  }
  if (env.UI_URL) origins.push(env.UI_URL);
  if (env.ADMIN_UI_URL) origins.push(env.ADMIN_UI_URL);
  return origins.join(',');
}

/**
 * Build default TenantContract using the b2c-standard preset.
 */
function buildDefaultTenantContract(tenantId: string): TenantContract {
  const preset = TENANT_POLICY_PRESETS.find((p) => p.id === 'b2c-standard');
  if (!preset) throw new Error('tenant_default_policy_preset_missing');
  const now = new Date().toISOString();

  return {
    ...preset.defaults,
    tenantId,
    version: 1,
    preset: 'b2c-standard',
    profile: 'human',
    metadata: {
      createdAt: now,
      updatedAt: now,
      createdBy: 'system',
      status: 'active',
    },
  } as TenantContract;
}

/**
 * Seed default per-tenant settings into KV.
 * Writes to AUTHRIM_CONFIG (tenant settings) and SETTINGS (UI settings).
 */
async function seedTenantDefaultSettings(env: Env, tenantId: string) {
  const allowedOrigins = buildDefaultAllowedOrigins(tenantId, env);
  const allowedIdentifiers = (() => {
    try {
      const issuerUrl = buildIssuerUrl(env, tenantId);
      const host = new URL(issuerUrl).hostname;
      return `${issuerUrl},did:web:${host}`;
    } catch {
      return '';
    }
  })();
  const allowedDomain = (() => {
    try {
      return new URL(buildIssuerUrl(env, tenantId)).hostname;
    } catch {
      return '';
    }
  })();

  const tenantSettings = {
    'tenant.allowed_origins': allowedOrigins,
    'tenant.allowed_domains': allowedDomain,
    'tenant.allowed_identifiers': allowedIdentifiers,
  };
  const emailSettings = { strategy: 'priority_failover', providerOrder: [] };
  const canonicalStore = new DatabaseSettingsCanonicalStore(
    requireDedicatedAdminDatabaseAdapter(env, 'tenant-settings-seed')
  );
  const seedCanonical = async (category: string, data: Record<string, unknown>) => {
    const scope = { type: 'tenant', id: tenantId } as const;
    const version = generateVersion(data);
    await canonicalStore.replace(category, scope, { data, version });
    if (!env.SETTINGS) return;
    await env.SETTINGS.put(`settings:tenant:${tenantId}:${category}`, JSON.stringify(data));
    await canonicalStore.markProjected(category, scope, version);
  };

  await samlDrAll([
    env.AUTHRIM_CONFIG?.put(`settings:tenant:${tenantId}:tenant`, JSON.stringify(tenantSettings)),
    env.AUTHRIM_CONFIG?.put(
      `settings:tenant:${tenantId}:email-settings`,
      JSON.stringify(emailSettings)
    ),
    !env.TENANT_RUNTIME_PROVISIONER
      ? materializeDisabledTenantEmailProviderOrder(env, tenantId)
      : Promise.resolve(null),
    seedCanonical('tenant', tenantSettings),
    seedCanonical('email-settings', emailSettings),
    seedCanonical('login-ui', { 'login-ui.brand_name': tenantId }),
    seedCanonical('tenant-discovery-ui', {}),
    seedCanonical('authentication-methods', {}),
    seedCanonical('directory-connectors', {
      enabled: false,
      default_connector_id: 'campus',
      auto_provision: false,
      connectors: [],
    }),
    seedCanonical('login-entry', {}),
  ]);
}

/**
 * Initialize KeyManager DO for a tenant (idempotent).
 * Creates signing keys only if none exist yet.
 */
async function initTenantKeyManager(
  keyManagerBinding: Env['KEY_MANAGER'],
  tenantId: string
): Promise<void> {
  // All tenants (including 'default') use ${tenantId}-v3 as the DO name
  const km = keyManagerBinding.get(keyManagerBinding.idFromName(`${tenantId}-v3`));
  const status = await km.getStatusRpc();
  if (!status.activeKeyId) {
    // No keys yet — generate the initial key
    await km.rotateKeysRpc();
  }
  // If activeKeyId exists (idempotent: same tenant ID re-provisioned), reuse existing keys
}

async function cleanupTenantProvisioningArtifacts(
  c: Context<{ Bindings: Env }>,
  adapter: DatabaseAdapter,
  tenantId: string,
  strict = false
): Promise<void> {
  const deploymentTarget =
    (c.env as Env & { AUTHRIM_DEPLOYMENT_TARGET?: string }).AUTHRIM_DEPLOYMENT_TARGET ?? 'default';
  const results = await Promise.allSettled([
    adapter.execute('DELETE FROM tenant_database_registry WHERE tenant_id = ?', [tenantId]),
    adapter.execute(
      `UPDATE tenant_runtime_registry_snapshots
          SET status = 'invalid'
        WHERE tenant_id = ?
          AND status = 'active'`,
      [tenantId]
    ),
    c.env.TENANT_RUNTIME_REGISTRY?.delete(
      buildTenantRuntimeRegistrySnapshotKey(tenantId, deploymentTarget)
    ),
    c.env.TENANT_RUNTIME_REGISTRY?.delete(
      buildTenantRuntimeRegistryGenerationKey(tenantId, deploymentTarget)
    ),
  ]);
  if (strict && results.some((result) => result.status === 'rejected')) {
    throw new Error('tenant_provisioning_registry_cleanup_failed');
  }
}

function tenantDefaultAdapter(
  env: Env,
  route: ControlTenantDefaultRouteAllocation,
  label: string
): DatabaseAdapter {
  const value = (env as unknown as Record<string, unknown>)[route.target.bindingRef];
  if (!value || typeof value !== 'object') {
    throw new Error('tenant_provisioning_default_binding_unavailable');
  }
  const candidate = value as Partial<DatabaseAdapter & D1Database>;
  if (typeof candidate.prepare === 'function') {
    return createD1Adapter(value as D1Database, label);
  }
  if (
    typeof candidate.query === 'function' &&
    typeof candidate.execute === 'function' &&
    typeof candidate.batch === 'function' &&
    typeof candidate.getType === 'function'
  ) {
    return value as DatabaseAdapter;
  }
  throw new Error('tenant_provisioning_default_binding_unavailable');
}

function aliasInput(
  operation: TenantProvisioningOperationView,
  route: ControlTenantDefaultRouteAllocation
) {
  return {
    tenantId: operation.tenantId,
    tenantCode: operation.tenantCode,
    tenantSlug: operation.tenantId,
    routeProjection: {
      schemaVersion: 1,
      tenantRouteGeneration: route.target.routeGeneration,
      residencyPolicyId: operation.residencyPolicyId,
      target: {
        dataRole: 'tenant_core/default' as const,
        residencyPartition: operation.residencyPartition,
        shardId: route.target.shardId,
        bindingRef: route.target.bindingRef,
        requiredBindingRouteGeneration: route.target.routeGeneration,
      },
    },
  };
}

export async function resolveActiveTenantRuntimeRouteObservation(
  env: Env,
  tenantId: string
): Promise<ControlTenantRuntimeRouteObservation> {
  const requestCache = new Map();
  const entries = await Promise.all([
    resolveTenantDatabaseSourceFromRegistry(env, {
      tenantId,
      role: 'tenant_core',
      shardGroup: 'default',
      shardIndex: 0,
      requestCache,
    }),
    resolveTenantDatabaseSourceFromRegistry(env, {
      tenantId,
      role: 'tenant_core',
      shardGroup: 'users',
      shardIndex: 0,
      requestCache,
    }),
    resolveTenantDatabaseSourceFromRegistry(env, {
      tenantId,
      role: 'tenant_pii',
      shardGroup: 'default',
      shardIndex: 0,
      requestCache,
    }),
  ]);
  const registry = new TenantDatabaseRegistryRepository(
    requireAdminDatabaseAdapter(env, 'tenant-runtime-route-observation')
  );
  const registryRows = await Promise.all(
    entries.map((entry) =>
      registry.getRegistryRow({
        tenant_id: tenantId,
        role: entry.role,
        generation: entry.generation,
        shard_group: entry.shardGroup,
        shard_index: entry.shardIndex,
      })
    )
  );
  const runtimeGeneration = entries[0]?.runtimeGeneration;
  if (
    !Number.isSafeInteger(runtimeGeneration) ||
    Number(runtimeGeneration) < 1 ||
    entries.some((entry) => entry.runtimeGeneration !== runtimeGeneration)
  ) {
    throw new Error('tenant_runtime_registry_route_observation_generation_invalid');
  }
  const targets = entries.map((entry, index) => {
    const registryRow = registryRows[index];
    if (
      !registryRow ||
      registryRow.status !== 'active' ||
      registryRow.binding_ref !== entry.bindingRef ||
      registryRow.generation !== entry.generation
    ) {
      throw new Error('tenant_runtime_registry_route_observation_registry_mismatch');
    }
    let metadata: unknown;
    try {
      metadata = JSON.parse(registryRow.metadata_json ?? 'null') as unknown;
    } catch {
      throw new Error('tenant_runtime_registry_route_observation_metadata_invalid');
    }
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
      throw new Error('tenant_runtime_registry_route_observation_metadata_invalid');
    }
    const record = metadata as Record<string, unknown>;
    const dataRole = ['tenant_core/default', 'tenant_core/users', 'tenant_pii'][
      index
    ] as ControlTenantRuntimeRouteObservation['targets'][number]['dataRole'];
    if (
      record.control_data_role !== dataRole ||
      typeof record.control_shard_id !== 'string' ||
      !record.control_shard_id ||
      !entry.bindingRef
    ) {
      throw new Error('tenant_runtime_registry_route_observation_metadata_invalid');
    }
    return {
      dataRole,
      shardId: record.control_shard_id,
      bindingRef: entry.bindingRef,
      generation: entry.generation,
    };
  });
  return {
    runtimeGeneration: Number(runtimeGeneration),
    registryPublicationGeneration: Number(runtimeGeneration),
    tenantLifecycleState: 'active',
    routeStatus: 'active',
    targets,
  };
}

async function publishProvisionedTenantRegistry(
  env: Env,
  adminAdapter: DatabaseAdapter,
  operation: TenantProvisioningOperationView,
  route: ControlTenantDefaultRouteAllocation
): Promise<void> {
  if (!env.CONTROL?.getTenantProvisioningRouteTargets) {
    throw new Error('tenant_provisioning_control_unavailable');
  }
  const targets = await env.CONTROL.getTenantProvisioningRouteTargets({
    tenantId: operation.tenantId,
    residencyPolicyId: operation.residencyPolicyId,
    residencyPartition: operation.residencyPartition,
  });
  const expectedRoles = new Set<ControlTenantShardCapacityTarget['dataRole']>([
    'tenant_core/default',
    'tenant_core/users',
    'tenant_pii',
  ]);
  if (
    !Array.isArray(targets) ||
    targets.length !== 3 ||
    targets.some((target) => {
      if (!target || typeof target !== 'object' || !expectedRoles.delete(target.dataRole)) {
        return true;
      }
      return (
        target.residencyPolicyId !== operation.residencyPolicyId ||
        target.residencyPartition !== operation.residencyPartition ||
        target.allocationScope !== operation.isolationPolicy ||
        (operation.isolationPolicy === 'tenant_exclusive' &&
          target.ownerTenantId !== operation.tenantId) ||
        (operation.isolationPolicy === 'shared_pool' && target.ownerTenantId !== null)
      );
    }) ||
    expectedRoles.size !== 0
  ) {
    throw new Error('tenant_provisioning_runtime_routes_invalid');
  }
  const defaultTarget = targets.find((target) => target.dataRole === 'tenant_core/default');
  if (
    !defaultTarget ||
    defaultTarget.shardId !== route.target.shardId ||
    defaultTarget.bindingRef !== route.target.bindingRef ||
    defaultTarget.databaseId !== route.target.databaseId ||
    defaultTarget.databaseName !== route.target.databaseName ||
    defaultTarget.routeGeneration !== route.target.routeGeneration
  ) {
    throw new Error('tenant_provisioning_default_route_mismatch');
  }

  const repository = new TenantDatabaseRegistryRepository(adminAdapter);
  const placement = await resolveTenantRuntimePlacementSnapshot(env, operation.tenantId);
  if (placement.isolationPolicy !== operation.isolationPolicy) {
    throw new Error('tenant_provisioning_runtime_placement_mismatch');
  }
  // The registry must carry the schema version the database is actually migrated to; a stale
  // version makes the deep health check mark the store degraded.
  const appliedSchemaVersions = new Map<string, { provider: 'd1' | 'postgres'; version: number }>();
  for (const bindingRef of new Set(targets.map((target) => target.bindingRef))) {
    const source = (env as unknown as Record<string, unknown>)[bindingRef];
    if (!isDatabaseSource(source)) {
      throw new Error('tenant_provisioning_schema_version_unavailable');
    }
    let provider: 'd1' | 'postgres' = 'd1';
    let version: number;
    try {
      if (env.TENANT_RUNTIME_PROVISIONER?.readAppliedSchemaVersion) {
        const applied = await env.TENANT_RUNTIME_PROVISIONER.readAppliedSchemaVersion({
          bindingRef,
          source,
        });
        provider = applied.provider;
        version = applied.schemaVersion;
      } else {
        version = await readTenantDatabaseAppliedSchemaVersion(source);
      }
    } catch {
      throw new Error('tenant_provisioning_schema_version_unavailable');
    }
    if (!Number.isSafeInteger(version) || version < 1) {
      throw new Error('tenant_provisioning_schema_version_unavailable');
    }
    appliedSchemaVersions.set(bindingRef, { provider, version });
  }
  const appliedSchemaVersion = (
    bindingRef: string
  ): { provider: 'd1' | 'postgres'; version: number } => {
    const entry = appliedSchemaVersions.get(bindingRef);
    if (entry === undefined) throw new Error('tenant_provisioning_schema_version_unavailable');
    return entry;
  };
  for (const target of targets) {
    const role = target.dataRole === 'tenant_pii' ? 'tenant_pii' : 'tenant_core';
    const shardGroup = target.dataRole === 'tenant_core/users' ? 'users' : 'default';
    const applied = appliedSchemaVersion(target.bindingRef);
    await repository.upsertRegistryRow({
      tenant_id: operation.tenantId,
      role,
      generation: target.routeGeneration,
      provider: applied.provider,
      database_id: target.databaseId,
      database_name: target.databaseName,
      binding_ref: target.bindingRef,
      schema_version: applied.version,
      status: 'active',
      shard_group: shardGroup,
      shard_index: 0,
      shard_count: 1,
      shard_key_strategy: 'none',
      worker_shard: 'primary',
      actor_id: operation.createdBy,
      region_hint: null,
      jurisdiction: null,
      metadata_json: JSON.stringify({
        control_allocation_id:
          target.dataRole === 'tenant_core/default' ? route.allocationId : null,
        control_shard_id: target.shardId,
        control_assignment_generation: target.assignmentGeneration,
        control_data_role: target.dataRole,
        control_residency_policy_id: operation.residencyPolicyId,
        control_residency_partition: target.residencyPartition,
        control_allocation_scope: target.allocationScope,
        control_owner_tenant_id: target.ownerTenantId,
        control_placement_policy_generation: placement.policyGeneration,
      }),
    });
    await repository.setActivePointer({
      tenant_id: operation.tenantId,
      role,
      shard_group: shardGroup,
      generation: target.routeGeneration,
      runtime_generation: target.routeGeneration,
      status: 'active',
      updated_by: operation.createdBy,
    });
  }
  await ensureTenantProvisioningRegionShardConfig(env, {
    tenantId: operation.tenantId,
    residencyPolicyId: operation.residencyPolicyId,
    residencyPartition: operation.residencyPartition,
  });
  const published = await publishTenantRuntimeRegistrySnapshot({
    tenantId: operation.tenantId,
    placement,
    repository,
    snapshotStore: env.TENANT_RUNTIME_REGISTRY,
    deploymentTarget: (env as Env & { AUTHRIM_DEPLOYMENT_TARGET?: string })
      .AUTHRIM_DEPLOYMENT_TARGET,
    actorId: operation.createdBy,
    externalSigner: await createControlRuntimeRegistrySigner(env),
  });
  if (
    published.snapshot.runtimeGeneration !== route.target.routeGeneration ||
    published.snapshot.stores.length !== 3 ||
    targets.some((target) => {
      const expectedRole = target.dataRole === 'tenant_pii' ? 'tenant_pii' : 'tenant_core';
      const expectedGroup = target.dataRole === 'tenant_core/users' ? 'users' : 'default';
      return !published.snapshot.stores.some(
        (store) =>
          store.role === expectedRole &&
          store.shardGroup === expectedGroup &&
          store.bindingRef === target.bindingRef &&
          store.databaseId === target.databaseId
      );
    })
  ) {
    throw new Error('tenant_provisioning_registry_generation_mismatch');
  }
  await prepareTenantAliasDirectory(env, aliasInput(operation, route));
}

export async function activateProvisionedTenantLifecycle(input: {
  platformAdapter: DatabaseAdapter;
  tenantAdapter: DatabaseAdapter;
  tenantId: string;
  now: number;
  /** Internal DR mutation-fence deadline; evaluated again by each actual database statement. */
  admissionDeadlineMs?: number;
}): Promise<void> {
  const deadline = input.admissionDeadlineMs;
  if (deadline !== undefined && (!Number.isSafeInteger(deadline) || deadline < 1))
    throw new Error('tenant_provisioning_lifecycle_commit_failed');
  const timed = (database: DatabaseAdapter) => {
    if (deadline === undefined) return { sql: '', params: [] as unknown[] };
    const type = database.getType();
    if (!['d1', 'postgres'].includes(type))
      throw new Error('tenant_provisioning_lifecycle_commit_failed');
    const clock =
      type === 'postgres'
        ? 'GREATEST(?,CAST(FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000) AS BIGINT))'
        : "MAX(?,CAST(ROUND((julianday('now')-2440587.5)*86400000) AS INTEGER))";
    return { sql: ` AND ? > ${clock}`, params: [deadline, input.now * 1000] };
  };
  const platformGuard = timed(input.platformAdapter),
    tenantGuard = timed(input.tenantAdapter);
  await input.platformAdapter.execute(
    "UPDATE tenants SET lifecycle_state = 'active', updated_at = ? WHERE id = ? AND lifecycle_state = 'provisioning'" +
      platformGuard.sql,
    [input.now, input.tenantId, ...platformGuard.params]
  );
  // Runtime destination validation reads this row, so it is the final activation commit.
  await input.tenantAdapter.execute(
    "UPDATE tenants SET lifecycle_state = 'active', updated_at = ? WHERE id = ? AND lifecycle_state = 'provisioning'" +
      tenantGuard.sql,
    [input.now, input.tenantId, ...tenantGuard.params]
  );
  const [tenantRow, platformRow] = await Promise.all([
    input.tenantAdapter.queryOne<{ lifecycle_state: string }>(
      'SELECT lifecycle_state FROM tenants WHERE id = ?' + tenantGuard.sql,
      [input.tenantId, ...tenantGuard.params],
      { consistencyClass: 'primary_required' }
    ),
    input.platformAdapter.queryOne<{ lifecycle_state: string }>(
      'SELECT lifecycle_state FROM tenants WHERE id = ?' + platformGuard.sql,
      [input.tenantId, ...platformGuard.params],
      { consistencyClass: 'primary_required' }
    ),
  ]);
  if (tenantRow?.lifecycle_state !== 'active' || platformRow?.lifecycle_state !== 'active') {
    throw new Error('tenant_provisioning_lifecycle_commit_failed');
  }
}

function tenantProvisioningDependencies(
  env: Env,
  platformAdapter: DatabaseAdapter,
  adminAdapter: DatabaseAdapter,
  shouldYield?: () => boolean
): TenantProvisioningSagaDependencies {
  return {
    async validatePlatformDraft(operation) {
      const draft = await platformAdapter.queryOne<{
        id: string;
        tenant_code: string;
        name: string;
        description: string | null;
        lifecycle_state: string;
      }>(
        `SELECT id, tenant_code, name, description, lifecycle_state
           FROM tenants WHERE id = ?`,
        [operation.tenantId]
      );
      if (!draft) {
        const codeOwner = await platformAdapter.queryOne<{ id: string }>(
          'SELECT id FROM tenants WHERE tenant_code = ?',
          [operation.tenantCode]
        );
        if (codeOwner && codeOwner.id !== operation.tenantId) {
          throw new Error('tenant_provisioning_platform_draft_conflict');
        }
        throw new Error('tenant_provisioning_platform_draft_missing');
      }
      if (
        draft.tenant_code !== operation.tenantCode ||
        draft.name !== operation.tenantName ||
        draft.description !== operation.tenantDescription ||
        draft.lifecycle_state !== 'provisioning'
      ) {
        throw new Error('tenant_provisioning_platform_draft_conflict');
      }
    },
    async seedTenant(operation, route) {
      const nowMs = Date.now();
      const now = Math.floor(nowMs / 1000);
      const tenantAdapter = tenantDefaultAdapter(
        env,
        route,
        `tenant-provisioning:${operation.tenantId}`
      );
      let completed = operation.seedSubstep ?? 0;
      const checkSeedYield = () => {
        if (shouldYield?.() === true) {
          const error = new Error('tenant_provisioning_yield_for_deadline') as Error & {
            seedSubstep?: number;
          };
          error.seedSubstep = completed;
          throw error;
        }
      };
      checkSeedYield();
      if (completed < 1) {
        await upsertTenantRow(tenantAdapter, {
          id: operation.tenantId,
          tenantCode: operation.tenantCode,
          name: operation.tenantName,
          description: operation.tenantDescription,
          isolationPolicy: operation.isolationPolicy,
          lifecycleState: 'provisioning',
          nowTs: now,
        });
        await env.TENANT_RUNTIME_PROVISIONER?.tenantRowCreated?.({
          tenantId: operation.tenantId,
          adminAdapter,
        });
        completed = 1;
        checkSeedYield();
      }
      if (completed < 2) {
        await seedBuiltinProfileClaimSchemas({
          db: tenantAdapter,
          tenantId: operation.tenantId,
          now,
        });
        completed = 2;
        checkSeedYield();
      }
      if (completed < 3) {
        await env.AUTHRIM_CONFIG?.put(
          buildContractKey(env, 'tenant', operation.tenantId),
          JSON.stringify(buildDefaultTenantContract(operation.tenantId))
        );
        await seedTenantDefaultSettings(env, operation.tenantId);
        completed = 3;
        checkSeedYield();
      }
      if (completed < 4) {
        if (!env.TENANT_RUNTIME_PROVISIONER) {
          await initTenantKeyManager(env.KEY_MANAGER, operation.tenantId);
        }
        completed = 4;
        checkSeedYield();
      }
      if (completed < 5) {
        const { ensureDefaultScreensIn } = await import('./admin-screens');
        await ensureDefaultScreensIn(tenantAdapter, operation.tenantId);
        completed = 5;
        checkSeedYield();
      }
      const selection = operation.serviceFlows?.selection;
      let hasSelectedLoginFlow = false;
      let snapshot: TenantFlowSnapshot | undefined;
      if (selection) {
        snapshot = operation.serviceFlows?.snapshot as TenantFlowSnapshot | undefined;
        if (!snapshot) throw new Error('tenant_provisioning_service_flow_snapshot_missing');
        hasSelectedLoginFlow = snapshot.flows.some(
          (entry) =>
            entry.default &&
            entry.row.client_id == null &&
            (typeof entry.row.kind === 'string' ? entry.row.kind : 'login') === 'login'
        );
      }
      if (completed < 6) {
        if (selection && snapshot) {
          await installTenantFlows(
            tenantAdapter,
            adminAdapter,
            operation.tenantId,
            snapshot,
            operation.createdBy,
            now,
            env
          );
        } else {
          // Resume operations accepted before explicit service-flow selection was introduced.
          const { seedDefaultRegistrationFlow } = await import('./admin-flows');
          await seedDefaultRegistrationFlow(tenantAdapter, operation.tenantId, now);
        }
        completed = 6;
        checkSeedYield();
      }
      if (completed < 7) {
        // Its terms of service and privacy policy, published, for its flows to ask.
        await seedDefaultConsentStatements(tenantAdapter, operation.tenantId);
        completed = 7;
        checkSeedYield();
      }
      const RUNTIME_SEED_BASE = 7;
      if (env.TENANT_RUNTIME_PROVISIONER) {
        await env.TENANT_RUNTIME_PROVISIONER.seedTenantRuntime({
          tenantId: operation.tenantId,
          coreAdapter: tenantAdapter,
          adminAdapter,
          hasSelectedLoginFlow,
          nowMs,
          resumeFromSubstep: Math.max(0, completed - RUNTIME_SEED_BASE),
          substepBase: RUNTIME_SEED_BASE,
          ...(shouldYield ? { shouldYield } : {}),
        });
      } else if (completed < 8) {
        // The client the Login UI signs people in with, so the tenant's own sign-in page works.
        await ensureTenantLoginUiClient(env, tenantAdapter, operation.tenantId);
      }
    },
    publishRegistry(operation, route) {
      return publishProvisionedTenantRegistry(env, adminAdapter, operation, route);
    },
    async smokeTenant(operation, route) {
      const resolved = await resolveTenantDatabaseSourceFromRegistry(env, {
        tenantId: operation.tenantId,
        role: 'tenant_core',
        shardGroup: 'default',
        shardIndex: 0,
      });
      const expected = aliasInput(operation, route).routeProjection;
      if (
        resolved.bindingRef !== expected.target.bindingRef ||
        resolved.runtimeGeneration !== expected.tenantRouteGeneration
      ) {
        throw new Error('tenant_provisioning_registry_readback_mismatch');
      }
      const tenant = await ensureDatabaseAdapter(
        resolved.source,
        `tenant-provisioning-smoke:${operation.tenantId}`
      ).queryOne<{ id: string; lifecycle_state: string }>(
        'SELECT id, lifecycle_state FROM tenants WHERE id = ?',
        [operation.tenantId]
      );
      if (tenant?.id !== operation.tenantId || tenant.lifecycle_state !== 'provisioning') {
        throw new Error('tenant_provisioning_tenant_readback_failed');
      }
      await env.SETTINGS?.get(`settings:tenant:${operation.tenantId}:login-entry`);
      await env.SETTINGS?.get(`settings:tenant:${operation.tenantId}:login-ui`);
    },
    async prepareTenant(operation, route) {
      return operation.operationKind === 'clone'
        ? prepareTenantCloneForProvisioning(env, operation, route)
        : null;
    },
    activateLookup(operation, route) {
      return activateTenantAliasDirectory(env, aliasInput(operation, route));
    },
    async activateTenant(operation, route) {
      const nowMs = Date.now();
      const now = Math.floor(nowMs / 1000);
      const tenantAdapter = tenantDefaultAdapter(
        env,
        route,
        `tenant-provisioning:${operation.tenantId}`
      );
      if (env.TENANT_RUNTIME_PROVISIONER?.activateTenantRuntime) {
        await env.TENANT_RUNTIME_PROVISIONER.activateTenantRuntime({
          tenantId: operation.tenantId,
          coreAdapter: tenantAdapter,
          adminAdapter,
          nowMs,
        });
      }
      await activateProvisionedTenantLifecycle({
        platformAdapter,
        tenantAdapter,
        tenantId: operation.tenantId,
        now,
      });
      const copied = operation.serviceFlows?.snapshot as TenantFlowSnapshot | undefined;
      for (const client of copied?.rps?.clients ?? []) {
        const alias = await resolveTenantDiscoveryAliasDirectoryInput(env, {
          tenantId: operation.tenantId,
          aliasKind: 'client_id',
          aliasValue: client.clientId,
        });
        await ensureActiveTenantDiscoveryAliasDirectory(env, alias);
      }
      await syncTenantExistsCache(env.AUTHRIM_CONFIG, operation.tenantId, 'active');
      if (operation.operationKind === 'clone') {
        await recordAdminOperationAuditFromEnv(env, {
          tenantId: operation.tenantId,
          actorId: operation.createdBy,
          action: 'tenant.cloned',
          resourceType: 'tenant',
          resourceId: operation.tenantId,
          metadata: {
            operation_id: operation.operationId,
            source_tenant_id: operation.sourceTenantId,
            ...(operation.preparationResult ?? {}),
          },
          severity: 'info',
        });
      }
      return resolveActiveTenantRuntimeRouteObservation(env, operation.tenantId);
    },
  };
}

/**
 * The bound of a provisioning step a request starts: where the host waits for background work
 * inside the request's own time limit, the step yields at that moment (between sub-steps, after
 * saving its position) and the scheduled task carries on.
 */
function requestProvisioningBound(env: Env): { deadlineMs?: number } {
  const deadlineMs = env.REQUEST_BACKGROUND_DEADLINE_MS;
  return typeof deadlineMs === 'number' && Number.isFinite(deadlineMs) ? { deadlineMs } : {};
}

export async function processNextTenantProvisioning(
  env: Env,
  options: { deadlineMs?: number; nowMs?: () => number } = {}
): Promise<boolean> {
  const clock = options.nowMs ?? Date.now;
  const { deadlineMs } = options;
  const shouldYield = deadlineMs !== undefined ? () => clock() >= deadlineMs : undefined;
  if (shouldYield?.() === true) return false;
  const environmentId = env.AUTHRIM_ENVIRONMENT_NAME;
  if (!environmentId) throw new Error('tenant_provisioning_environment_missing');
  const adminAdapter = requireAdminDatabaseAdapter(env, 'tenant-provisioning-saga');
  const platformAdapter = ensureDatabaseAdapter(env.DB, 'tenant-provisioning-platform');
  const repository = new TenantProvisioningOperationRepository(adminAdapter);
  const lease = await repository.claimNext(
    environmentId,
    `management:${crypto.randomUUID()}`,
    Math.floor(clock() / 1000)
  );
  if (!lease) return false;
  await runTenantProvisioningSaga({
    env,
    repository,
    lease,
    dependencies: tenantProvisioningDependencies(env, platformAdapter, adminAdapter, shouldYield),
    now: () => Math.floor(clock() / 1000),
    ...(shouldYield ? { shouldYield } : {}),
  });
  return true;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function formatTenantProvisioningOperation(operation: TenantProvisioningOperationView) {
  return {
    operation_id: operation.operationId,
    tenant_id: operation.tenantId,
    operation_kind: operation.operationKind,
    source_tenant_id: operation.sourceTenantId,
    isolation_policy: operation.isolationPolicy,
    status: operation.status,
    current_step: operation.currentStep,
    attempt_count: operation.attemptCount,
    next_attempt_at: operation.nextAttemptAt,
    last_error_code: operation.lastErrorCode,
    created_at: operation.createdAt,
    updated_at: operation.updatedAt,
    completed_at: operation.completedAt,
    preparation_result: operation.preparationResult,
    capacity_operation_ids: operation.capacityOperationIds,
    steps: operation.steps.map((step) => ({
      step_key: step.stepKey,
      status: step.status,
      attempt_count: step.attemptCount,
      next_attempt_at: step.nextAttemptAt,
      last_error_code: step.lastErrorCode,
      observed_resource_id: step.observedResourceId,
      started_at: step.startedAt,
      completed_at: step.completedAt,
      updated_at: step.updatedAt,
    })),
  };
}

async function formatTenantProvisioningStatus(
  env: Env,
  operation: TenantProvisioningOperationView
) {
  const base = formatTenantProvisioningOperation(operation);
  const control = env.CONTROL;
  if (!control?.getProvisioningOperation) {
    return { ...base, capacity_operations: [] };
  }
  const entries = await Promise.all(
    Object.entries(operation.capacityOperationIds).map(async ([dataRole, operationId]) => {
      try {
        const detail = await control.getProvisioningOperation!(operationId);
        if (!detail) return null;
        return {
          data_role: dataRole,
          operation_id: detail.operationId,
          status: detail.status,
          attempt_count: detail.attemptCount,
          next_attempt_at: detail.nextAttemptAt,
          last_error_code: detail.lastErrorCode,
          updated_at: detail.updatedAt,
          steps: detail.steps.map((step) => ({
            step_key: step.stepKey,
            status: step.status,
            attempt_count: step.attemptCount,
            next_attempt_at: step.nextAttemptAt,
            last_error_code: step.lastErrorCode,
            observed_resource_id: step.observedResourceId,
            progress_current: step.progressCurrent,
            progress_total: step.progressTotal,
            started_at: step.startedAt,
            completed_at: step.completedAt,
            updated_at: step.updatedAt,
          })),
        };
      } catch {
        return null;
      }
    })
  );
  return { ...base, capacity_operations: entries.filter((entry) => entry !== null) };
}

export async function beginTenantProvisioning(
  c: Context<{ Bindings: Env }>,
  input: TenantControlPlaneProvisioningInput
): Promise<{ tenant: TenantRow; operation: TenantProvisioningOperationView } | Response> {
  const environmentId = c.env.AUTHRIM_ENVIRONMENT_NAME;
  if (!environmentId) throw new Error('tenant_provisioning_environment_missing');
  const platformAdapter = createAdapter(c);
  const adminAdapter = requireAdminDatabaseAdapter(c.env, 'tenant-provisioning-create');
  const repository = new TenantProvisioningOperationRepository(adminAdapter);
  const requestHash = await sha256Hex(
    JSON.stringify({
      tenantId: input.id,
      tenantCode: input.tenantCode,
      name: input.name,
      description: input.description,
      operationKind: input.operationKind ?? 'create',
      sourceTenantId: input.sourceTenantId ?? null,
      preparationPayload: input.preparationPayload ?? null,
      ...(input.serviceFlows?.mode === 'copy' ? { serviceFlows: input.serviceFlows } : {}),
      residencyPolicyId: c.env.DEFAULT_RESIDENCY_PROFILE_ID ?? 'builtin:residency:default',
      residencyPartition: 'default',
      isolationPolicy: input.isolationPolicy,
    })
  );
  const existingOperation = await repository.getByTenant(input.id, environmentId);
  if (existingOperation) {
    if (existingOperation.requestHash !== requestHash) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: {
          field: 'id',
          reason: 'Tenant provisioning request conflicts with existing operation',
        },
      });
    }
    let tenant = await platformAdapter.queryOne<TenantRow>(
      'SELECT id, tenant_code, name, description, isolation_policy, lifecycle_state, is_default, created_at, updated_at FROM tenants WHERE id = ?',
      [input.id]
    );
    if (!tenant) {
      await insertTenantDraftIfAbsent(platformAdapter, {
        id: existingOperation.tenantId,
        tenantCode: existingOperation.tenantCode,
        name: existingOperation.tenantName,
        description: existingOperation.tenantDescription,
        isolationPolicy: existingOperation.isolationPolicy,
        lifecycleState: existingOperation.status === 'succeeded' ? 'active' : 'provisioning',
        nowTs: Math.floor(Date.now() / 1000),
      });
      tenant = await platformAdapter.queryOne<TenantRow>(
        'SELECT id, tenant_code, name, description, isolation_policy, lifecycle_state, is_default, created_at, updated_at FROM tenants WHERE id = ?',
        [input.id]
      );
    }
    if (!tenant) throw new Error('tenant_provisioning_draft_missing');
    // No comparison of the mutable `tenant_code` here: the operation is keyed by tenant id and
    // environment and its request hash matched, so the row with this id belongs to it, and an
    // administrator may since have changed the code (a replay must still return the tenant).
    if (
      existingOperation.status === 'queued' ||
      existingOperation.status === 'running' ||
      existingOperation.status === 'waiting_retry'
    ) {
      c.executionCtx?.waitUntil(
        runTenantBackupCoveredEffect(c.env, { tenantId: input.id }, () =>
          processNextTenantProvisioning(c.env, requestProvisioningBound(c.env))
        )
      );
    }
    return { tenant, operation: existingOperation };
  }
  // Every way of starting a new tenant (create, copy) passes here; an operation already accepted
  // is answered above as before.
  if (isTenantHostTooLong(c.env, input.id)) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
      variables: {
        field: 'id',
        reason: 'id makes the tenant hostname longer than 253 characters',
      },
    });
  }

  const existingTenant = await platformAdapter.queryOne<{ id: string }>(
    'SELECT id FROM tenants WHERE id = ?',
    [input.id]
  );
  if (existingTenant) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
      variables: { field: 'id', reason: 'Tenant ID already exists' },
    });
  }
  const existingCode = await platformAdapter.queryOne<{ id: string }>(
    'SELECT id FROM tenants WHERE tenant_code = ?',
    [input.tenantCode]
  );
  if (existingCode) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
      variables: { field: 'tenant_code', reason: 'Tenant code already exists' },
    });
  }

  const now = Math.floor(Date.now() / 1000);
  const operationKind = input.operationKind ?? 'create';
  const operationId = `tenant_${operationKind}_${(await sha256Hex(`${environmentId}\0${input.id}`)).slice(0, 32)}`;
  const idempotencyKey = c.req.header('Idempotency-Key')?.trim() || operationId;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(idempotencyKey)) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
      variables: { field: 'Idempotency-Key', reason: 'Invalid idempotency key' },
    });
  }

  let serviceFlows: Record<string, unknown> | null = null;
  if (input.serviceFlows) {
    const selection = TenantServiceFlowsSchema.parse(input.serviceFlows);
    try {
      serviceFlows = { selection, snapshot: await snapshotTenantFlowSelection(c.env, selection) };
    } catch (error) {
      return c.json(
        {
          error: 'invalid_request',
          error_description:
            error instanceof Error ? error.message : 'Service flows could not be copied',
        },
        400
      );
    }
  }
  let operation: TenantProvisioningOperationView;
  try {
    operation = await repository.create({
      operationId,
      environmentId,
      tenantId: input.id,
      tenantCode: input.tenantCode,
      tenantName: input.name,
      tenantDescription: input.description,
      operationKind,
      sourceTenantId: input.sourceTenantId ?? null,
      preparationPayload: input.preparationPayload ?? null,
      serviceFlows,
      residencyPolicyId: c.env.DEFAULT_RESIDENCY_PROFILE_ID ?? 'builtin:residency:default',
      residencyPartition: 'default',
      isolationPolicy: input.isolationPolicy,
      requestHash,
      idempotencyKey,
      createdBy: getAdminActorId(c),
      now,
    });
  } catch (error) {
    const concurrent = await repository.getByTenant(input.id, environmentId);
    if (!concurrent) throw error;
    if (concurrent.requestHash !== requestHash) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: {
          field: 'id',
          reason: 'Tenant provisioning request conflicts with existing operation',
        },
      });
    }
    operation = concurrent;
  }
  await insertTenantDraftIfAbsent(platformAdapter, {
    id: operation.tenantId,
    tenantCode: operation.tenantCode,
    name: operation.tenantName,
    description: operation.tenantDescription,
    isolationPolicy: operation.isolationPolicy,
    lifecycleState: operation.status === 'succeeded' ? 'active' : 'provisioning',
    nowTs: now,
  });
  const tenant = await platformAdapter.queryOne<TenantRow>(
    'SELECT id, tenant_code, name, description, isolation_policy, lifecycle_state, is_default, created_at, updated_at FROM tenants WHERE id = ?',
    [input.id]
  );
  if (!tenant) throw new Error('tenant_provisioning_draft_missing');
  if (tenant.tenant_code !== operation.tenantCode) {
    return tenantDraftConflict(c);
  }
  c.executionCtx?.waitUntil(
    runTenantBackupCoveredEffect(c.env, { tenantId: input.id }, () =>
      processNextTenantProvisioning(c.env, requestProvisioningBound(c.env))
    )
  );
  return { tenant, operation };
}

async function upsertTenantRow(
  adapter: DatabaseAdapter,
  input: {
    id: string;
    tenantCode: string;
    name: string;
    description: string | null;
    isolationPolicy: 'shared_pool' | 'tenant_exclusive';
    lifecycleState: TenantLifecycleState;
    nowTs: number;
  }
): Promise<void> {
  const tenantKey = createOpaqueTenantKey();
  await adapter.execute(
    `INSERT INTO tenants (
       id, tenant_code, tenant_key, name, description, isolation_policy, lifecycle_state, is_default,
       default_tenant_guard, created_at, updated_at
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       tenant_code = excluded.tenant_code,
       name = excluded.name,
       description = excluded.description,
       lifecycle_state = excluded.lifecycle_state,
       updated_at = excluded.updated_at`,
    [
      input.id,
      input.tenantCode,
      tenantKey,
      input.name,
      input.description,
      input.isolationPolicy,
      input.lifecycleState,
      getDefaultTenantGuard(false),
      input.nowTs,
      input.nowTs,
    ]
  );
}

/**
 * Inserts the draft tenant row when there is none, and never touches an existing one: a row that
 * already exists belongs to the saga (it may have become `active`, or the default, since this
 * request read the operation), so its lifecycle is left alone. The caller then reads the row and
 * checks it is this request's (`tenant_code`), see `tenantDraftConflict`, where a row of this id
 * was written by someone else between the existence check and this insert.
 */
function tenantDraftConflict(c: Context<{ Bindings: Env }>): Promise<Response> {
  return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
    variables: {
      field: 'id',
      reason: 'Tenant provisioning request conflicts with existing operation',
    },
  });
}

async function insertTenantDraftIfAbsent(
  adapter: DatabaseAdapter,
  input: {
    id: string;
    tenantCode: string;
    name: string;
    description: string | null;
    isolationPolicy: 'shared_pool' | 'tenant_exclusive';
    lifecycleState: TenantLifecycleState;
    nowTs: number;
  }
): Promise<void> {
  await adapter.execute(
    `INSERT INTO tenants (
       id, tenant_code, tenant_key, name, description, isolation_policy, lifecycle_state, is_default,
       default_tenant_guard, created_at, updated_at
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
    [
      input.id,
      input.tenantCode,
      createOpaqueTenantKey(),
      input.name,
      input.description,
      input.isolationPolicy,
      input.lifecycleState,
      getDefaultTenantGuard(false),
      input.nowTs,
      input.nowTs,
    ]
  );
}

async function deleteKvPrefix(kv: KVNamespace | undefined, prefix: string): Promise<void> {
  if (!kv) return;
  let cursor: string | undefined;
  const keys: string[] = [];
  do {
    const page = await kv.list({ prefix, cursor, limit: 1000 });
    keys.push(...page.keys.map((key) => key.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  for (let offset = 0; offset < keys.length; offset += 25) {
    await samlDrAll(keys.slice(offset, offset + 25).map((key) => kv.delete(key)));
  }
}

// =============================================================================
// Handlers
// =============================================================================

/**
 * GET /api/admin/tenants
 * List all tenants
 */
export async function adminTenantsListHandler(c: Context<{ Bindings: Env }>) {
  try {
    const adminAuth = getAdminAuth(c);
    const hasPlatformAuthority = hasPlatformTenantManagementAuthority(
      adminAuth,
      ADMIN_PERMISSIONS.SETTINGS_READ
    );
    const scopedTenantIds = hasPlatformAuthority ? [] : getTenantInventoryScope(adminAuth);

    if (!hasPlatformAuthority && scopedTenantIds.length === 0) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INSUFFICIENT_PERMISSIONS, {
        variables: {
          required_scope: 'tenant',
          reason: 'No tenant inventory scope is available for this administrator',
        },
      });
    }

    const adapter = createAdapter(c);
    const singleTenantMode = isSingleTenantMode(c.env);
    let rows: TenantRow[];
    if (singleTenantMode) {
      rows = await adapter.query<TenantRow>(
        `${TENANT_INVENTORY_SELECT} WHERE id = ? ORDER BY is_default DESC, name ASC`,
        [getSingleTenantId(c.env)]
      );
    } else if (!hasPlatformAuthority) {
      rows = await listScopedTenantRows(adapter, scopedTenantIds);
    } else {
      rows = await adapter.query<TenantRow>(
        `${TENANT_INVENTORY_SELECT} ORDER BY is_default DESC, name ASC`,
        []
      );
    }
    const customSupportedPolicies = c.env.TENANT_RUNTIME_PROVISIONER?.supportedIsolationPolicies;
    return c.json({
      tenants: rows.map(formatTenant),
      total: rows.length,
      single_tenant_mode: singleTenantMode,
      single_tenant_reason: singleTenantMode
        ? 'API custom domain is not configured. This deployment runs in single-tenant mode.'
        : null,
      ...(customSupportedPolicies && customSupportedPolicies.length > 0
        ? { supported_isolation_policies: [...customSupportedPolicies] }
        : {}),
    });
  } catch (error) {
    const log = getLogger(c).module('ADMIN-TENANTS');
    log.error('Failed to list tenants', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * POST /api/admin/tenants
 * Create a new tenant
 */
export async function adminTenantCreateHandler(c: Context<{ Bindings: Env }>) {
  const platformError = await requireTenantProvisioningAuthority(
    c,
    ADMIN_PERMISSIONS.TENANT_PROVISION
  );
  if (platformError) {
    return platformError;
  }

  if (isSingleTenantMode(c.env)) {
    return createSingleTenantMutationError(c, 'tenant');
  }

  try {
    const body = await c.req.json<unknown>();
    const parseResult = CreateTenantSchema.safeParse(body);

    if (!parseResult.success) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: {
          field: 'body',
          reason: parseResult.error.issues.map((i) => i.message).join(', '),
        },
      });
    }

    const { id, name, description } = parseResult.data;
    const supportedPolicies = supportedTenantIsolationPolicies(c.env);
    const isolation_policy = parseResult.data.isolation_policy ?? supportedPolicies[0];
    if (!supportedPolicies.includes(isolation_policy)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: {
          field: 'isolation_policy',
          reason: `isolation_policy '${isolation_policy}' is not supported on this deployment`,
        },
      });
    }
    if (isConflictingTenantHost(c.env, id)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: {
          field: 'id',
          reason: 'id conflicts with a reserved deployment hostname',
        },
      });
    }
    const tenantCode = parseResult.data.tenant_code || id;
    const started = await beginTenantProvisioning(c, {
      id,
      tenantCode,
      name,
      description: description ?? null,
      isolationPolicy: isolation_policy,
      serviceFlows: parseResult.data.service_flows,
    });
    if (started instanceof Response) return started;
    await recordAdminOperationAudit(c, {
      action: 'tenant.provisioning_requested',
      resourceType: 'tenant',
      resourceId: id,
      metadata: {
        operation_id: started.operation.operationId,
        tenant_code: tenantCode,
        isolation_policy,
        ...adminActorAuditMetadata(c),
      },
    });
    return c.json(
      {
        ...formatTenant(started.tenant),
        provisioning: {
          mode: 'control-plane',
          ...formatTenantProvisioningOperation(started.operation),
        },
      },
      202
    );
  } catch (error) {
    const log = getLogger(c).module('ADMIN-TENANTS');
    log.error('Failed to create tenant', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/** GET /api/admin/tenants/:id/provisioning */
export async function adminTenantProvisioningStatusHandler(c: Context<{ Bindings: Env }>) {
  const platformError = await requireTenantProvisioningAuthority(
    c,
    ADMIN_PERMISSIONS.TENANT_PROVISION
  );
  if (platformError) return platformError;
  const tenantId = requiredPathParam(c, 'id');
  const environmentId = c.env.AUTHRIM_ENVIRONMENT_NAME;
  if (!environmentId) throw new Error('tenant_provisioning_environment_missing');
  const repository = new TenantProvisioningOperationRepository(
    requireAdminDatabaseAdapter(c.env, 'tenant-provisioning-status')
  );
  const operation = await repository.getByTenant(tenantId, environmentId);
  if (!operation) {
    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND, {
      variables: { resource: 'tenant_provisioning_operation', id: tenantId },
    });
  }
  if (['queued', 'waiting_retry', 'running'].includes(operation.status)) {
    c.executionCtx?.waitUntil(
      runTenantBackupCoveredEffect(c.env, { tenantId }, () =>
        processNextTenantProvisioning(c.env, requestProvisioningBound(c.env))
      )
    );
  }
  return c.json(await formatTenantProvisioningStatus(c.env, operation));
}

/**
 * GET /api/admin/tenants/:id
 * Get a single tenant (id, code, name, description, isolation policy, lifecycle state).
 * Also open to a global machine token holding `admin:tenants:provision`.
 */
export async function adminTenantGetHandler(c: Context<{ Bindings: Env }>) {
  const platformError = await requireTenantReadAuthority(c);
  if (platformError) {
    return platformError;
  }

  const id = requiredPathParam(c, 'id');
  const blocked = await ensureSupportedTenantId(c, id);
  if (blocked) {
    return blocked;
  }

  try {
    const adapter = createAdapter(c);
    const tenant = await adapter.queryOne<TenantRow>(
      'SELECT id, tenant_code, name, description, isolation_policy, lifecycle_state, is_default, created_at, updated_at FROM tenants WHERE id = ?',
      [id]
    );

    if (!tenant) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND, {
        variables: { resource: 'tenant' },
      });
    }

    return c.json(formatTenant(tenant));
  } catch (error) {
    const log = getLogger(c).module('ADMIN-TENANTS');
    log.error('Failed to get tenant', { id }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * PATCH /api/admin/tenants/:id
 * Update tenant (name, description, lifecycle_state)
 * Note: id and is_default cannot be changed via this endpoint
 */
export async function adminTenantUpdateHandler(c: Context<{ Bindings: Env }>) {
  const platformError = await requirePlatformTenantManagementAuthority(c);
  if (platformError) {
    return platformError;
  }

  const id = requiredPathParam(c, 'id');
  const blocked = await ensureSupportedTenantId(c, id);
  if (blocked) {
    return blocked;
  }

  try {
    const body = await c.req.json<unknown>();
    const parseResult = UpdateTenantSchema.safeParse(body);

    if (!parseResult.success) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: {
          field: 'body',
          reason: parseResult.error.issues.map((i) => i.message).join(', '),
        },
      });
    }

    const updates = parseResult.data;
    const adapter = createAdapter(c);

    // Check tenant exists
    const existing = await adapter.queryOne<TenantRow>(
      'SELECT id, tenant_code, name, description, isolation_policy, lifecycle_state, is_default, created_at, updated_at FROM tenants WHERE id = ?',
      [id]
    );

    if (!existing) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND, {
        variables: { resource: 'tenant' },
      });
    }

    // Build update fields
    const fields: string[] = [];
    const values: unknown[] = [];

    if (updates.name !== undefined) {
      fields.push('name = ?');
      values.push(updates.name);
    }
    if (updates.tenant_code !== undefined) {
      const collision = await adapter.queryOne<{ id: string }>(
        'SELECT id FROM tenants WHERE tenant_code = ? AND id != ?',
        [updates.tenant_code, id]
      );

      if (collision) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
          variables: { field: 'tenant_code', reason: 'Tenant code already exists' },
        });
      }

      fields.push('tenant_code = ?');
      values.push(updates.tenant_code);
    }
    if ('description' in updates) {
      fields.push('description = ?');
      values.push(updates.description ?? null);
    }
    if (fields.length === 0) {
      return c.json(formatTenant(existing));
    }

    // The tenant's version only moves forward (the lifecycle and deletion commands compare it).
    const nowTs = Math.max(Math.floor(Date.now() / 1000), Number(existing.updated_at ?? 0) + 1);
    fields.push('updated_at = ?');
    values.push(nowTs);
    values.push(id);
    // Only at the version read: a command that wrote the tenant since (a deletion accepted, a
    // lifecycle move) is not followed by a write carrying an older version.
    values.push(existing.updated_at);
    const updateSql = `UPDATE tenants SET ${fields.join(', ')} WHERE id = ? AND updated_at = ?`;
    let updateApplied = false;

    const directoryAudit = adminDirectoryAuditCoCommitEnabled(c.env);
    if (directoryAudit) {
      // The update and its audit marker in one Core batch, between the intent and the outcome
      // recorded in the Admin database (admin-directory-audited-mutation.ts).
      await runAdminDirectoryAuditedWrite(c, {
        action: 'tenant.updated',
        resourceId: id,
        core: adapter,
        intentMetadata: { changes: updates },
        change: async (marker) => {
          // The marker first, selected from the row at the version read: a request that lost
          // the version to another one (which may have written this same new version) leaves
          // no marker either.
          const { statement } = marker({
            table: 'tenants',
            where: 'id = ? AND updated_at = ?',
            params: [id, existing.updated_at],
          });
          // Where another connection can commit between the two statements (PostgreSQL), an
          // update that does not apply takes its marker back with it.
          const results = await adapter
            .batch([statement, { sql: updateSql, params: values, expectedRowsAffected: 1 }])
            .catch((error: unknown) => {
              if (
                error instanceof Error &&
                error.message === 'database_batch_rows_affected_mismatch'
              ) {
                return null;
              }
              throw error;
            });
          updateApplied = results?.[1]?.rowsAffected === 1;
          return {
            value: undefined,
            applied: updateApplied && results?.[0]?.rowsAffected === 1,
            metadata: { changes: updates },
          };
        },
      });
    } else {
      updateApplied = (await adapter.execute(updateSql, values)).rowsAffected === 1;
    }
    if (!updateApplied) {
      return c.json(
        {
          error: 'tenant_state_changed',
          error_description: 'The tenant changed while it was being updated; read it again',
        },
        409
      );
    }

    const updated = await adapter.queryOne<TenantRow>(
      'SELECT id, tenant_code, name, description, isolation_policy, lifecycle_state, is_default, created_at, updated_at FROM tenants WHERE id = ?',
      [id]
    );

    if (!directoryAudit)
      await recordAdminOperationAudit(c, {
        action: 'tenant.updated',
        resourceType: 'tenant',
        resourceId: id,
        metadata: {
          changes: updates,
        },
      });

    if (!updated) throw new Error('tenant_update_reflection_failed');
    return c.json(formatTenant(updated));
  } catch (error) {
    const log = getLogger(c).module('ADMIN-TENANTS');
    log.error('Failed to update tenant', { id }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

async function executeTenantLifecycleCommand(
  c: Context<{ Bindings: Env }>,
  command: TenantLifecycleCommand
): Promise<Response> {
  const platformError = await requirePlatformTenantManagementAuthority(c);
  if (platformError) return platformError;

  const id = requiredPathParam(c, 'id');
  const blocked = await ensureSupportedTenantId(c, id);
  if (blocked) return blocked;

  const idempotencyKey = c.req.header('Idempotency-Key')?.trim();
  if (!idempotencyKey || idempotencyKey.length > 200) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: 'A valid Idempotency-Key header is required',
      },
      400
    );
  }

  const parsed = TenantLifecycleCommandSchema.safeParse(await c.req.json<unknown>());
  if (!parsed.success) {
    return c.json(
      {
        error: 'invalid_request',
        error_description: parsed.error.issues.map((issue) => issue.message).join(', '),
      },
      400
    );
  }

  const adminAuth = getAdminAuth(c);
  if (
    parsed.data.break_glass &&
    !hasAdminPermission(
      adminAuth?.permissions ?? [],
      ADMIN_PERMISSIONS.TENANT_LIFECYCLE_BREAK_GLASS
    )
  ) {
    return c.json(
      {
        error: 'insufficient_permissions',
        error_description: 'Break-glass tenant lifecycle permission is required',
      },
      403
    );
  }

  const adapter = createAdapter(c);
  const jobsAdapter = createLifecycleJobsAdapter(c);
  const existingJob = await jobsAdapter.queryOne<TenantLifecycleJobRow>(
    `SELECT ${TENANT_LIFECYCLE_JOB_COLUMNS} FROM admin_jobs
      WHERE tenant_id = ? AND job_type = 'tenants/lifecycle-validation'
        AND idempotency_key = ?
      ORDER BY created_at DESC LIMIT 1`,
    [id, idempotencyKey]
  );
  if (existingJob) {
    const existingConfig = existingJob.config
      ? (JSON.parse(existingJob.config) as Record<string, unknown>)
      : {};
    const samePayload =
      existingConfig.command === command &&
      existingConfig.source_state === parsed.data.expected_state &&
      existingConfig.expected_updated_at === parsed.data.expected_updated_at &&
      existingConfig.reason === parsed.data.reason &&
      existingConfig.break_glass === parsed.data.break_glass;
    if (!samePayload) {
      return c.json(
        {
          error: 'idempotency_conflict',
          error_description: 'Idempotency-Key was already used with a different request payload',
        },
        409
      );
    }
    return c.json(
      {
        job_id: existingJob.id,
        status: existingJob.status,
        idempotent_replay: true,
        progress: existingJob.progress ? (JSON.parse(existingJob.progress) as unknown) : null,
      },
      existingJob.status === 'completed' ? 200 : 202
    );
  }

  const tenant = await adapter.queryOne<TenantRow>(
    'SELECT id, tenant_code, name, description, isolation_policy, lifecycle_state, is_default, created_at, updated_at FROM tenants WHERE id = ?',
    [id]
  );
  if (!tenant) {
    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND, {
      variables: { resource: 'tenant' },
    });
  }
  if (
    tenant.lifecycle_state !== parsed.data.expected_state ||
    tenant.updated_at !== parsed.data.expected_updated_at
  ) {
    return c.json(
      {
        error: 'lifecycle_conflict',
        error_description: 'Tenant lifecycle state or version changed',
        current_state: tenant.lifecycle_state,
        current_updated_at: tenant.updated_at,
      },
      409
    );
  }
  if (tenant.is_default === 1 && command !== 'resume' && command !== 'unfreeze') {
    return c.json(
      { error: 'invalid_request', error_description: 'Cannot deactivate the default tenant' },
      400
    );
  }

  // The deployment default tenant is the home of every cross-tenant admin (admin credential
  // design D9) and its id is a deployment setting, so it is protected whichever tenant carries
  // the movable is_default label.
  if (tenant.id === getDefaultTenantId(c.env) && (command === 'suspend' || command === 'freeze')) {
    return c.json(
      {
        error: 'default_tenant_protected',
        error_description: 'The deployment default tenant cannot be suspended or frozen',
      },
      409
    );
  }

  let transition: { targetState: TenantLifecycleState; async: boolean };
  try {
    transition = validateTenantLifecycleTransition(
      command,
      tenant.lifecycle_state,
      parsed.data.break_glass
    );
  } catch (error) {
    return c.json(
      { error: 'invalid_lifecycle_transition', error_description: (error as Error).message },
      409
    );
  }

  const wallClockSeconds = Math.floor(Date.now() / 1000);
  // `nowTs` is the tenant's version (it can run ahead of the clock); `accepted_at` is the pure wall
  // clock, comparable with the acceptance time of a deletion job.
  const nowTs = Math.max(wallClockSeconds, tenant.updated_at + 1);
  const jobId = crypto.randomUUID();
  const validationKind = command === 'restore-validate' ? 'restore' : command;
  const config = {
    command,
    validation_kind: validationKind,
    source_state: tenant.lifecycle_state,
    target_state: transition.targetState,
    reason: parsed.data.reason,
    break_glass: parsed.data.break_glass,
    idempotency_key: idempotencyKey,
    expected_updated_at: parsed.data.expected_updated_at,
    accepted_at: wallClockSeconds,
    actor_id: adminAuth?.actorId ?? adminAuth?.userId ?? null,
  };
  const nextState =
    command === 'restore-validate'
      ? 'restore_validating'
      : transition.async
        ? tenant.lifecycle_state
        : transition.targetState;
  const status = transition.async ? 'pending' : 'completed';
  const progress = transition.async
    ? { stage: 'queued', checks: [] }
    : { stage: 'completed', checks: [], transitioned_to: nextState };

  // The tenant moves first, then its job is kept in DB_ADMIN (another database: no transaction
  // spans both). A job not kept moves the tenant back, so the same request can be sent again;
  // the validation never runs for a move that did not happen, as its job is kept only after it.
  // The commands that bring a tenant back (or toward service) refuse, in the statement itself,
  // while the tenant has an active deletion job: that job is working it out of service.
  const reactivates =
    command === 'resume' || command === 'unfreeze' || command === 'restore-validate';
  if (reactivates) {
    // A tenant left suspended by a failed deletion whose route is still quarantined or disabled
    // is brought back by cancelling that deletion (it reactivates the route; resume would not).
    // The jobs and the route are in different databases, so this is a code check; a route that
    // cannot be read refuses.
    let needsCancel: boolean;
    try {
      needsCancel = await failedTenantDeletionNeedsCancel(
        createTenantDeletionJobsAdapter(c),
        requireDedicatedAdminDatabaseAdapter(c.env, 'tenant-deletion-chain'),
        id
      );
    } catch (error) {
      getLogger(c)
        .module('ADMIN-TENANTS')
        .error('Tenant route state unreadable for a reactivation', { id, command }, error as Error);
      return c.json(
        {
          error: 'tenant_route_state_unavailable',
          error_description: 'The tenant route state could not be read; nothing was changed',
        },
        503
      );
    }
    if (needsCancel) {
      return c.json(
        {
          error: 'tenant_deletion_failed_use_cancel',
          error_description:
            'The last deletion of this tenant failed and left its route out of service; cancel it with POST /api/admin/tenants/{id}/deletion/cancel before reactivating the tenant',
        },
        409
      );
    }
  }
  // Read after the tenant row above and before the write below, which applies only at the
  // version read: a deletion accepted since has moved that version (see
  // `createTenantDeletionJobsAdapter`).
  if (reactivates && (await hasActiveTenantDeleteJob(createTenantDeletionJobsAdapter(c), id))) {
    return c.json(
      {
        error: 'tenant_deletion_in_progress',
        error_description:
          'The tenant has a deletion in progress; wait for it to finish or fail before reactivating it',
      },
      409
    );
  }
  const update = await adapter.execute(
    'UPDATE tenants SET lifecycle_state = ?, updated_at = ? WHERE id = ? AND lifecycle_state = ? AND updated_at = ?',
    [nextState, nowTs, id, tenant.lifecycle_state, tenant.updated_at]
  );
  if (update.rowsAffected === 0) {
    return c.json(
      { error: 'lifecycle_conflict', error_description: 'Tenant lifecycle changed concurrently' },
      409
    );
  }
  // Read once more after the write: a deletion whose job was kept between the read above and
  // this write (its tenant move hidden by another writer of the row) is seen here, and the move
  // is undone. A job kept after this read finds the tenant moved and does not act.
  // By state, not by version: while a deletion is active the tenant is not left in the state
  // this command moved it to, whoever wrote the row since.
  const undoMove = () =>
    adapter.execute(
      `UPDATE tenants SET lifecycle_state = ?,
              updated_at = CASE WHEN updated_at >= ? THEN updated_at + 1 ELSE ? END
        WHERE id = ? AND lifecycle_state = ?
          AND is_default = 0 AND default_tenant_guard IS NULL`,
      [tenant.lifecycle_state, nowTs + 1, nowTs + 1, id, nextState]
    );
  let deletionActiveAfter = false;
  let cancelNeededAfter = false;
  if (reactivates) {
    try {
      deletionActiveAfter = await hasActiveTenantDeleteJob(createTenantDeletionJobsAdapter(c), id);
      // A cancel that marked its jobs between the check above and the write is seen here too.
      cancelNeededAfter =
        !deletionActiveAfter &&
        (await failedTenantDeletionNeedsCancel(
          createTenantDeletionJobsAdapter(c),
          requireDedicatedAdminDatabaseAdapter(c.env, 'tenant-deletion-chain'),
          id
        ));
    } catch (error) {
      // Not readable: the move does not stand either.
      await undoMove();
      throw error;
    }
  }
  if (cancelNeededAfter) {
    await undoMove();
    return c.json(
      {
        error: 'tenant_deletion_failed_use_cancel',
        error_description:
          'The last deletion of this tenant failed and left its route out of service; cancel it with POST /api/admin/tenants/{id}/deletion/cancel before reactivating the tenant',
      },
      409
    );
  }
  if (deletionActiveAfter) {
    await undoMove();
    return c.json(
      {
        error: 'tenant_deletion_in_progress',
        error_description:
          'The tenant has a deletion in progress; wait for it to finish or fail before reactivating it',
      },
      409
    );
  }
  try {
    await jobsAdapter.execute(
      `INSERT INTO admin_jobs (
        id, tenant_id, idempotency_key, job_type, status, progress, config, created_by,
        created_at, updated_at, estimated_completion, attempt_count, max_attempts
      ) VALUES (?, ?, ?, 'tenants/lifecycle-validation', ?, ?, ?, ?, ?, ?, ?, 0, 3)`,
      [
        jobId,
        id,
        idempotencyKey,
        status,
        JSON.stringify(progress),
        JSON.stringify(config),
        adminAuth?.actorId ?? adminAuth?.userId ?? 'unknown',
        nowTs,
        nowTs,
        transition.async ? nowTs + 300 : nowTs,
      ]
    );
  } catch (error) {
    // Unless the tenant moved again meanwhile.
    const movedBack = await adapter
      .execute(
        'UPDATE tenants SET lifecycle_state = ?, updated_at = ? WHERE id = ? AND lifecycle_state = ? AND updated_at = ?',
        [tenant.lifecycle_state, tenant.updated_at, id, nextState, nowTs]
      )
      .then(
        (result) => result.rowsAffected > 0,
        () => false
      );
    if (!movedBack) {
      // Not moved back: the tenant stays as this command moved it, with no job (never more open
      // than it was: only a validation job activates a tenant), or another command moved it
      // since, or its state could not be read. Recorded as observed: a restore validation is
      // requested again from restore_validating, any other command again from the state shown.
      const current = await adapter
        .queryOne<{
          lifecycle_state: TenantLifecycleState;
          updated_at: number;
        }>('SELECT lifecycle_state, updated_at FROM tenants WHERE id = ?', [id])
        .catch(() => null);
      const moveStands = current?.lifecycle_state === nextState && current.updated_at === nowTs;
      getLogger(c)
        .module('ADMIN-TENANTS')
        .error(
          'Tenant lifecycle job not kept, and the tenant not moved back',
          {
            tenantId: id,
            command,
            sourceState: tenant.lifecycle_state,
            nextState,
            observedState: current?.lifecycle_state ?? null,
          },
          error as Error
        );
      // The cache follows only a state this command is known to have left; otherwise it is
      // dropped, so the next request reads the tenant inventory.
      await (
        moveStands
          ? syncTenantExistsCache(c.env.AUTHRIM_CONFIG, id, nextState)
          : deleteTenantExistsCache(c.env.AUTHRIM_CONFIG, id)
      ).catch(() => undefined);
      await recordAdminOperationAudit(c, {
        action: `tenant.lifecycle.${command}`,
        resourceType: 'tenant',
        resourceId: id,
        metadata: {
          job_id: null,
          job_kept: false,
          move_stands: moveStands,
          source_state: tenant.lifecycle_state,
          target_state: nextState,
          observed_state: current?.lifecycle_state ?? null,
          reason: parsed.data.reason,
          break_glass: parsed.data.break_glass,
          idempotency_key: idempotencyKey,
        },
      }).catch(() => undefined);
    }
    throw error;
  }

  await syncTenantExistsCache(c.env.AUTHRIM_CONFIG, id, nextState);
  await recordAdminOperationAudit(c, {
    action: `tenant.lifecycle.${command}`,
    resourceType: 'tenant',
    resourceId: id,
    metadata: {
      job_id: jobId,
      source_state: tenant.lifecycle_state,
      target_state: nextState,
      reason: parsed.data.reason,
      break_glass: parsed.data.break_glass,
      idempotency_key: idempotencyKey,
    },
  });

  return c.json(
    {
      job_id: jobId,
      status,
      tenant_id: id,
      lifecycle_state: nextState,
      validation_required: transition.async,
    },
    transition.async ? 202 : 200
  );
}

export const adminTenantSuspendHandler = (c: Context<{ Bindings: Env }>) =>
  executeTenantLifecycleCommand(c, 'suspend');
export const adminTenantResumeHandler = (c: Context<{ Bindings: Env }>) =>
  executeTenantLifecycleCommand(c, 'resume');
export const adminTenantFreezeHandler = (c: Context<{ Bindings: Env }>) =>
  executeTenantLifecycleCommand(c, 'freeze');
export const adminTenantUnfreezeHandler = (c: Context<{ Bindings: Env }>) =>
  executeTenantLifecycleCommand(c, 'unfreeze');
export const adminTenantRestoreValidateHandler = (c: Context<{ Bindings: Env }>) =>
  executeTenantLifecycleCommand(c, 'restore-validate');

export async function adminTenantLifecycleJobsHandler(c: Context<{ Bindings: Env }>) {
  const platformError = await requirePlatformTenantManagementAuthority(c);
  if (platformError) return platformError;
  const id = requiredPathParam(c, 'id');
  const blocked = await ensureSupportedTenantId(c, id);
  if (blocked) return blocked;

  const jobs = await createLifecycleJobsAdapter(c).query<TenantLifecycleJobRow>(
    `SELECT ${TENANT_LIFECYCLE_JOB_COLUMNS}
       FROM admin_jobs
      WHERE tenant_id = ? AND job_type = 'tenants/lifecycle-validation'
      ORDER BY created_at DESC, id ASC LIMIT 20`,
    [id]
  );
  return c.json({
    jobs: jobs.map(({ created_by: _createdBy, error_code: _errorCode, ...job }) => ({
      ...job,
      progress: job.progress ? (JSON.parse(job.progress) as unknown) : null,
      result: job.result ? (JSON.parse(job.result) as unknown) : null,
      config: job.config ? (JSON.parse(job.config) as unknown) : null,
    })),
  });
}

export async function adminTenantLifecycleJobRetryHandler(c: Context<{ Bindings: Env }>) {
  const platformError = await requirePlatformTenantManagementAuthority(c);
  if (platformError) return platformError;
  const id = requiredPathParam(c, 'id');
  const jobId = requiredPathParam(c, 'jobId');
  const blocked = await ensureSupportedTenantId(c, id);
  if (blocked) return blocked;

  const jobsAdapter = createLifecycleJobsAdapter(c);
  const job = await jobsAdapter.queryOne<TenantLifecycleJobRow>(
    `SELECT ${TENANT_LIFECYCLE_JOB_COLUMNS} FROM admin_jobs
      WHERE id = ? AND tenant_id = ? AND job_type = 'tenants/lifecycle-validation'`,
    [jobId, id]
  );
  if (!job) {
    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND, {
      variables: { resource: 'tenant lifecycle job' },
    });
  }
  if (!['failed', 'partial_failure'].includes(job.status)) {
    return c.json(
      {
        error: 'invalid_job_state',
        error_description: 'Only failed lifecycle jobs can be retried',
      },
      409
    );
  }

  const nowTs = Math.floor(Date.now() / 1000);
  const retryProgress = JSON.stringify({ stage: 'retry_queued', checks: [] });
  await jobsAdapter.execute(
    `UPDATE admin_jobs
        SET status = 'pending', progress = ?, result = NULL, error_code = NULL,
            error_message = NULL, attempt_count = 0, next_run_at = ?,
            dead_lettered_at = NULL, completed_at = NULL, updated_at = ?
      WHERE id = ? AND tenant_id = ? AND status IN ('failed', 'partial_failure')`,
    [retryProgress, nowTs, nowTs, jobId, id]
  );
  await recordAdminOperationAudit(c, {
    action: 'tenant.lifecycle.validation_retry_requested',
    resourceType: 'tenant',
    resourceId: id,
    metadata: {
      job_id: jobId,
      prior_status: job.status,
      config: job.config ? JSON.parse(job.config) : null,
    },
  });
  const config = job.config
    ? (JSON.parse(job.config) as { source_state?: TenantLifecycleState })
    : {};
  return c.json(
    {
      job_id: jobId,
      status: 'pending',
      tenant_id: id,
      lifecycle_state: config.source_state ?? 'frozen',
      validation_required: true,
    },
    202
  );
}

/**
 * POST /api/admin/tenants/:id/provisioning/retry
 * Retry a blocked Control Plane tenant provisioning operation.
 */
export async function adminTenantProvisioningRetryHandler(c: Context<{ Bindings: Env }>) {
  const platformError = await requireTenantProvisioningAuthority(
    c,
    ADMIN_PERMISSIONS.TENANT_PROVISION
  );
  if (platformError) {
    return platformError;
  }

  const id = requiredPathParam(c, 'id');
  const blocked = await ensureSupportedTenantId(c, id);
  if (blocked) {
    return blocked;
  }

  try {
    const environmentId = c.env.AUTHRIM_ENVIRONMENT_NAME;
    if (!environmentId) throw new Error('tenant_provisioning_environment_missing');
    const controlRepository = new TenantProvisioningOperationRepository(
      requireAdminDatabaseAdapter(c.env, 'tenant-provisioning-retry')
    );
    const controlOperation = await controlRepository.getByTenant(id, environmentId);
    if (controlOperation) {
      if (controlOperation.status !== 'blocked') {
        return c.json(
          {
            error: 'tenant_provisioning_not_blocked',
            message: 'Tenant provisioning is not waiting for an administrator retry.',
            provisioning: formatTenantProvisioningOperation(controlOperation),
          },
          409
        );
      }
      const retried = await controlRepository.retryBlocked(
        controlOperation.operationId,
        environmentId,
        Math.floor(Date.now() / 1000)
      );
      if (!retried) throw new Error('tenant_provisioning_retry_conflict');
      c.executionCtx?.waitUntil(
        runTenantBackupCoveredEffect(c.env, { tenantId: id }, () =>
          processNextTenantProvisioning(c.env, requestProvisioningBound(c.env))
        )
      );
      await recordAdminOperationAudit(c, {
        action: 'tenant.provisioning_retry.requested',
        resourceType: 'tenant',
        resourceId: id,
        metadata: {
          operation_id: retried.operationId,
          ...adminActorAuditMetadata(c),
        },
      });
      return c.json(formatTenantProvisioningOperation(retried), 202);
    }

    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND, {
      variables: {
        resource: 'tenant_provisioning_operation',
        id,
      },
    });
  } catch (error) {
    const log = getLogger(c).module('ADMIN-TENANTS');
    log.error('Failed to retry tenant provisioning', { id }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * POST /api/admin/tenants/:id/provisioning/cleanup
 * Remove a failed tenant draft and release any uncommitted Control allocation.
 */
export async function adminTenantProvisioningCleanupHandler(c: Context<{ Bindings: Env }>) {
  const platformError = await requireTenantProvisioningAuthority(
    c,
    ADMIN_PERMISSIONS.TENANT_PROVISION
  );
  if (platformError) {
    return platformError;
  }

  const id = requiredPathParam(c, 'id');
  const blocked = await ensureSupportedTenantId(c, id);
  if (blocked) {
    return blocked;
  }

  try {
    const environmentId = c.env.AUTHRIM_ENVIRONMENT_NAME;
    if (!environmentId) throw new Error('tenant_provisioning_environment_missing');
    const adminAdapter = requireAdminDatabaseAdapter(c.env, 'tenant-provisioning-cleanup');
    const controlRepository = new TenantProvisioningOperationRepository(adminAdapter);
    let controlOperation = await controlRepository.getByTenant(id, environmentId);
    if (controlOperation) {
      if (controlOperation.status === 'succeeded' || controlOperation.status === 'running') {
        return c.json(
          {
            error: 'tenant_provisioning_cleanup_conflict',
            message: 'Running or completed tenant provisioning cannot be cleaned up.',
            provisioning: formatTenantProvisioningOperation(controlOperation),
          },
          409
        );
      }
      if (
        controlOperation.currentStep === 'lookup_activate' ||
        controlOperation.currentStep === 'tenant_active'
      ) {
        return c.json(
          {
            error: 'tenant_provisioning_cleanup_conflict',
            message:
              'Lookup activation may already be externally visible. Retry provisioning to complete activation.',
            provisioning: formatTenantProvisioningOperation(controlOperation),
          },
          409
        );
      }
      if (controlOperation.status !== 'canceled') {
        // One conditional statement: still pre-activation at the step read above, and not held
        // by a worker. When it does not apply (a worker moved the operation, or activation began
        // since the read), nothing below runs: every destructive step relies on this cancel.
        const canceled = await controlRepository.cancel(
          controlOperation.operationId,
          environmentId,
          Math.floor(Date.now() / 1000),
          controlOperation.currentStep
        );
        if (!canceled) {
          const current = await controlRepository.getByTenant(id, environmentId);
          return c.json(
            {
              error: 'tenant_provisioning_cleanup_conflict',
              message:
                'Tenant provisioning changed while cleanup was starting; nothing was removed. Retry provisioning or check its status.',
              ...(current ? { provisioning: formatTenantProvisioningOperation(current) } : {}),
            },
            409
          );
        }
        controlOperation = canceled;
      }

      const route = decodeTenantProvisioningRoute(
        controlOperation.defaultRouteAllocation,
        controlOperation
      );
      const registryWasPublished = controlOperation.steps.some(
        (step) => step.stepKey === 'registry_publish' && step.status === 'succeeded'
      );
      if (route && registryWasPublished) {
        try {
          await disableTenantAliasDirectory(c.env, aliasInput(controlOperation, route));
        } catch (error) {
          if (!(error instanceof Error) || error.message !== 'tenant_alias_lifecycle_terminal') {
            throw error;
          }
        }
      }
      await cleanupTenantProvisioningArtifacts(c, adminAdapter, id, true);
      if (
        controlOperation.operationKind === 'clone' ||
        (controlOperation.serviceFlows?.snapshot as TenantFlowSnapshot | undefined)?.rps
      ) {
        await cleanupTenantCloneKvArtifacts(c.env, id);
      }
      if (route) {
        const tenantAdapter = tenantDefaultAdapter(
          c.env,
          route,
          `tenant-provisioning-cleanup:${id}`
        );
        // The Login UI client the seed step made (its web origins go with it); the tenant row
        // still says provisioning, so only a draft's own client is removed.
        await tenantAdapter.execute(
          `DELETE FROM oauth_clients
            WHERE tenant_id = ?
              AND EXISTS (SELECT 1 FROM tenants WHERE id = ? AND lifecycle_state = 'provisioning')`,
          [id, id]
        );
        await tenantAdapter.execute(
          "DELETE FROM tenants WHERE id = ? AND lifecycle_state = 'provisioning'",
          [id]
        );
      }
      const adapter = createAdapter(c);
      await adapter.execute(
        "UPDATE tenants SET lifecycle_state = 'deleted', updated_at = ? WHERE id = ? AND lifecycle_state = 'provisioning'",
        [Math.floor(Date.now() / 1000), id]
      );
      await samlDrAll([
        c.env.AUTHRIM_CONFIG?.delete(buildContractKey(c.env, 'tenant', id)),
        c.env.AUTHRIM_CONFIG?.delete(`settings:tenant:${id}:tenant`),
        c.env.AUTHRIM_CONFIG?.delete(`settings:tenant:${id}:email-settings`),
        deleteTenantExistsCache(c.env.AUTHRIM_CONFIG, id),
        deleteKvPrefix(c.env.SETTINGS, `settings:tenant:${id}:`),
      ]);
      if (route?.state === 'reserved') {
        if (!c.env.CONTROL?.releaseTenantDefaultRoute) {
          throw new Error('tenant_provisioning_control_unavailable');
        }
        await c.env.CONTROL.releaseTenantDefaultRoute({ allocationId: route.allocationId });
      }
      await recordAdminOperationAudit(c, {
        action: 'tenant.provisioning_cleanup.succeeded',
        resourceType: 'tenant',
        resourceId: id,
        metadata: {
          operation_id: controlOperation.operationId,
          ...adminActorAuditMetadata(c),
        },
      });
      return c.json({
        status: 'cleaned',
        tenant_id: id,
        operation_id: controlOperation.operationId,
      });
    }

    return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND, {
      variables: {
        resource: 'tenant_provisioning_operation',
        id,
      },
    });
  } catch (error) {
    const log = getLogger(c).module('ADMIN-TENANTS');
    log.error('Failed to cleanup tenant provisioning draft', { id }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * DELETE /api/admin/tenants/:id
 * Schedule a tenant deletion as an async job.
 * The tenant is immediately deactivated; all data is deleted by the Cron job.
 * Returns 202 Accepted with the job ID.
 * The primary tenant cannot be deleted.
 */
export async function adminTenantDeleteHandler(c: Context<{ Bindings: Env }>) {
  const platformError = await requireTenantProvisioningAuthority(
    c,
    ADMIN_PERMISSIONS.TENANT_DELETE
  );
  if (platformError) {
    return platformError;
  }

  const id = requiredPathParam(c, 'id');
  const blocked = await ensureSupportedTenantId(c, id);
  if (blocked) {
    return blocked;
  }

  const protectedTenantId = getPrimaryTenantId(c.env);
  if (id === protectedTenantId) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
      variables: { field: 'id', reason: 'Cannot delete the primary tenant' },
    });
  }

  if (id === getDefaultTenantId(c.env)) {
    return c.json(
      {
        error: 'default_tenant_protected',
        error_description: 'The deployment default tenant cannot be deleted',
      },
      409
    );
  }

  try {
    const adapter = createAdapter(c);
    const jobsAdapter = createTenantDeletionJobsAdapter(c);

    const existing = await adapter.queryOne<{
      id: string;
      is_default: number;
      lifecycle_state: TenantLifecycleState;
      updated_at: number;
    }>('SELECT id, is_default, lifecycle_state, updated_at FROM tenants WHERE id = ?', [id]);

    if (!existing) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND, {
        variables: { resource: 'tenant' },
      });
    }

    if (id === protectedTenantId) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'id', reason: 'Cannot delete the primary tenant' },
      });
    }

    if (existing.is_default === 1) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'id', reason: 'Cannot delete the default tenant' },
      });
    }

    // Wall-clock seconds: the job's acceptance time (`created_at`), and the clock of the
    // active-job window. The tenant's version (`updated_at`) may run ahead of it.
    const nowTs = Math.floor(Date.now() / 1000);
    // A tenant left `deleting` with no active deletion job: its deletion was accepted (the tenant
    // moved) but the job was not kept (the tenant and its jobs are in two databases), or its job
    // was abandoned by a worker that died. The same request queues the job again.
    const hasActiveJob = await hasActiveTenantDeleteJob(jobsAdapter, id);
    // Only once the tenant's last write is older than a request can live: inside that time it
    // may be a deletion between its two writes, whose job (kept with the version it wrote) a
    // requeue's own version move would leave without effect.
    const requeue =
      existing.lifecycle_state === 'deleting' &&
      !hasActiveJob &&
      tenantLastWriteOlderThanLease(existing.updated_at, nowTs);
    if (!requeue && !isOperatorMutableLifecycleState(existing.lifecycle_state)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: {
          field: 'lifecycle_state',
          reason: 'Lifecycle state requires a dedicated operation',
        },
      });
    }

    const stateChanged = () =>
      c.json(
        {
          error: 'tenant_state_changed',
          error_description:
            'The tenant became the default, changed state, or already has a deletion queued; deletion was not started',
        },
        409 as const
      );
    // A deletion job that is still working the tenant (which it leaves `suspended` between its
    // steps): nothing is written, so that job keeps the tenant it is working on.
    if (hasActiveJob) return stateChanged();
    // A requeue while a cancel is in progress would keep no job (the statement below refuses)
    // and, having moved the tenant's version, would stop a concurrent request from moving the
    // tenant back: refused before any write. The cancel is completed by repeating it.
    if (
      requeue &&
      (await readTenantDeleteJobs(jobsAdapter, id)).some(
        (job) => tenantDeleteJobCancelStage(job) === 'cancelling'
      )
    ) {
      return stateChanged();
    }

    // Every check has passed; the receipt is spent here, right before the tenant is deactivated.
    const stepUpRefused = await requireAdminStepUp(c as never, {
      operation: 'tenant.delete',
      targetTenantId: id,
      targetIds: [id],
    });
    if (stepUpRefused) return stepUpRefused;

    // The job records who asked for the deletion (an Admin user or a machine principal).
    const createdBy = getAdminActorId(c);

    const jobId = crypto.randomUUID();
    // Estimate completion: max 1 hour (next hourly cron tick)
    const estimatedCompletion = nowTs + 3600;

    // Server-decided only: continues a failed deletion's route state, Control state and backup.
    let chainOperationId: string | null = null;
    try {
      chainOperationId = await resolveTenantDeletionChainOperationId(
        jobsAdapter,
        requireDedicatedAdminDatabaseAdapter(c.env, 'tenant-deletion-chain'),
        id
      );
    } catch {
      chainOperationId = null;
    }

    // Two writes in two databases, in this order (no transaction spans them):
    //  1. the tenant moves to `deleting`, only at the version read above and only while it is
    //     still not the default. This is where requests for one tenant are serialised: a
    //     `set-default`, a lifecycle command, a cancel or another deletion that wrote the tenant
    //     since the read wins, and nothing is changed here;
    //  2. the job is kept in DB_ADMIN, in ONE statement that decides against the other deletion
    //     jobs of the tenant (same database): none active, none being cancelled, and the adopted
    //     chain still owned by a failed job that is not cancel-marked.
    // The job is never kept for a tenant that did not move. A tenant that moved and whose job
    // was not kept is moved back; if that cannot be done (or this request dies in between) the
    // tenant stays `deleting` with no job, and the same request queues it again (`requeue`).
    // The job carries the version written in 1 (`tenant_version`) and acts only on a tenant it
    // finds `deleting` at that version: a job kept after the tenant was moved again (moved back,
    // requeued under another job, put back in service) fails without touching anything.
    const tenantVersion = Math.max(nowTs, existing.updated_at + 1);
    const started = await adapter.execute(
      `UPDATE tenants SET lifecycle_state = 'deleting', updated_at = ?
        WHERE id = ? AND is_default = 0 AND default_tenant_guard IS NULL
          AND lifecycle_state = ? AND updated_at = ?`,
      [tenantVersion, id, existing.lifecycle_state, existing.updated_at]
    );
    if (started.rowsAffected !== 1) return stateChanged();
    // The tenant has moved: no positive cache entry stands from here on, whatever becomes of
    // the job (a tenant moved back is read again from the inventory).
    await deleteTenantExistsCache(c.env.AUTHRIM_CONFIG, id).catch(() => undefined);

    /** Moves the tenant back to where this request found it, unless it was written since. */
    const moveTenantBack = async (): Promise<void> => {
      if (requeue) return;
      await adapter.execute(
        `UPDATE tenants SET lifecycle_state = ?, updated_at = ?
          WHERE id = ? AND lifecycle_state = 'deleting' AND updated_at = ?`,
        [existing.lifecycle_state, tenantVersion + 1, id, tenantVersion]
      );
    };

    const activeJob = activeTenantDeleteJobGuard(id);
    // The adoption was read above. Re-verified in the statement that keeps the job: a cancel that
    // marked the owning job meanwhile makes it not apply. And a cancel in progress (job marked
    // `cancelling`, route not yet confirmed active) refuses a new deletion outright: the cancel
    // is completed by repeating it. Both serialise with the cancel's marks in DB_ADMIN.
    const adoptionGuardSql = chainOperationId
      ? `AND EXISTS (SELECT 1 FROM admin_jobs
                      WHERE job_type = 'tenants/delete' AND status = 'failed'
                        AND (error_message IS NULL OR error_message <> ?)
                        AND tenant_key = ? AND control_operation_id = ?)`
      : '';
    const adoptionGuardParams = chainOperationId
      ? [TENANT_DELETION_CANCELLED_ERROR, id, chainOperationId]
      : [];
    const cancellingJobSql = `SELECT 1 FROM admin_jobs
                      WHERE job_type = 'tenants/delete' AND error_message = ?
                        AND tenant_key = ?
                        AND (current_step IS NULL OR current_step <> 'cancelled')`;
    const cancellingJobParams = [TENANT_DELETION_CANCELLED_ERROR, id];
    let queued: boolean;
    try {
      const inserted = await jobsAdapter.execute(
        `INSERT INTO admin_jobs (
           id, tenant_id, job_type, status, progress, config,
           created_by, created_at, updated_at, estimated_completion,
           tenant_key, control_operation_id
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE NOT EXISTS (${activeJob.sql})
            ${adoptionGuardSql}
            AND NOT EXISTS (${cancellingJobSql})`,
        [
          jobId,
          getTenantIdFromContext(c),
          'tenants/delete',
          'pending',
          JSON.stringify({ stage: 'queued' }),
          JSON.stringify({
            tenant_id: id,
            ...(chainOperationId ? { operation_id: chainOperationId } : {}),
            marker_aware: true,
            tenant_version: tenantVersion,
          }),
          createdBy,
          nowTs,
          nowTs,
          estimatedCompletion,
          // The target tenant and the deletion operation, as columns (what the guards match).
          id,
          chainOperationId ?? jobId,
          ...activeJob.params,
          ...adoptionGuardParams,
          ...cancellingJobParams,
        ]
      );
      queued = inserted.rowsAffected === 1;
    } catch (error) {
      // The statement may have been applied all the same. Only a job read as absent moves the
      // tenant back; one that cannot be read leaves the tenant `deleting` (never back in service
      // with a deletion job that may exist).
      const kept = await jobsAdapter.queryOne<{ id: string }>(
        "SELECT id FROM admin_jobs WHERE id = ? AND job_type = 'tenants/delete'",
        [jobId]
      );
      if (!kept) {
        await moveTenantBack();
        throw error;
      }
      queued = true;
    }
    if (!queued) {
      // Refused because another deletion job is active: the tenant is that job's, and is left
      // as it is. Otherwise (a cancel in progress, an adoption lost) it is moved back.
      if (!(await hasActiveTenantDeleteJob(jobsAdapter, id))) await moveTenantBack();
      return stateChanged();
    }

    // Invalidate cache so subsequent requests to this tenant return 404 immediately.
    await syncTenantExistsCache(c.env.AUTHRIM_CONFIG, id, 'deleting');

    await recordAdminOperationAudit(c, {
      action: 'tenant.delete_queued',
      resourceType: 'tenant',
      resourceId: id,
      metadata: {
        tenant_id: id,
        job_id: jobId,
        ...adminActorAuditMetadata(c),
      },
    });

    return c.json(
      {
        job_id: jobId,
        status: 'pending',
        estimated_completion: estimatedCompletion,
      },
      202
    );
  } catch (error) {
    const log = getLogger(c).module('ADMIN-TENANTS');
    log.error('Failed to queue tenant deletion', { id }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * POST /api/admin/tenants/:id/deletion/cancel
 * Cancel a failed deletion that has not passed its point of no return (see tenant-deletion-cancel).
 */
export const adminTenantDeletionCancelHandler = (c: Context<{ Bindings: Env }>) =>
  cancelTenantDeletion(c);

/**
 * POST /api/admin/tenants/:id/set-default
 * Set a tenant as the default tenant (atomically, using D1 batch)
 */
export async function adminTenantSetDefaultHandler(c: Context<{ Bindings: Env }>) {
  const platformError = await requirePlatformTenantManagementAuthority(c);
  if (platformError) {
    return platformError;
  }

  const id = requiredPathParam(c, 'id');
  const blocked = await ensureSupportedTenantId(c, id);
  if (blocked) {
    return blocked;
  }

  if (isSingleTenantMode(c.env)) {
    return createSingleTenantMutationError(c, 'id');
  }

  try {
    const adapter = createAdapter(c);

    const existing = await adapter.queryOne<{
      id: string;
      lifecycle_state: TenantLifecycleState;
      updated_at: number;
    }>('SELECT id, lifecycle_state, updated_at FROM tenants WHERE id = ?', [id]);

    if (!existing) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND, {
        variables: { resource: 'tenant' },
      });
    }

    if (!isRuntimeActiveLifecycleState(existing.lifecycle_state)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'id', reason: 'Cannot set a non-active tenant as default' },
      });
    }

    const wallClockSeconds = Math.floor(Date.now() / 1000);
    const nowTs = Math.max(wallClockSeconds, existing.updated_at + 1);

    // Never while the tenant has an active deletion job: that job must not find it the default.
    // The jobs are in DB_ADMIN, so this is read here, after the tenant row and before the write,
    // which applies only at the version read (see `createTenantDeletionJobsAdapter`).
    if (await hasActiveTenantDeleteJob(createTenantDeletionJobsAdapter(c), id)) {
      return c.json(
        {
          error: 'tenant_deletion_in_progress',
          error_description: 'The tenant has a deletion in progress; it cannot become the default',
        },
        409
      );
    }

    // One all-or-nothing batch whose statements both depend on the target still being active at
    // the version read, so a deletion (or lifecycle change) that ran since the read above wins:
    // nothing changes and the old default stays. A deletion that starts after this batch sees
    // `is_default = 1` and refuses.
    const setDefaultStatements = [
      {
        // The old default's own version moves forward (`nowTs` is derived from the target's).
        sql: `UPDATE tenants SET is_default = 0, default_tenant_guard = NULL,
                     updated_at = CASE WHEN updated_at >= ? THEN updated_at + 1 ELSE ? END
               WHERE is_default = 1 AND id <> ?
                 AND EXISTS (SELECT 1 FROM tenants
                              WHERE id = ? AND lifecycle_state = 'active' AND updated_at = ?)`,
        params: [nowTs, nowTs, id, id, existing.updated_at],
      },
      {
        sql: `UPDATE tenants SET is_default = 1, default_tenant_guard = ?, updated_at = ?
               WHERE id = ? AND lifecycle_state = 'active' AND updated_at = ?`,
        params: [getDefaultTenantGuard(true), nowTs, id, existing.updated_at],
        // Where statements of a batch are not isolated from other connections (PostgreSQL),
        // the first one is rolled back when this one does not apply.
        expectedRowsAffected: 1,
      },
    ];
    const applied = await adapter.batch(setDefaultStatements).then(
      () => true,
      (error: unknown) => {
        if (error instanceof Error && error.message === 'database_batch_rows_affected_mismatch') {
          return false;
        }
        throw error;
      }
    );
    if (!applied) {
      return c.json(
        {
          error: 'tenant_state_changed',
          error_description: 'The tenant is no longer active; the default tenant was not changed',
        },
        409
      );
    }

    const updated = await adapter.queryOne<TenantRow>(
      'SELECT id, tenant_code, name, description, isolation_policy, lifecycle_state, is_default, created_at, updated_at FROM tenants WHERE id = ?',
      [id]
    );

    await recordAdminOperationAudit(c, {
      action: 'tenant.set_default',
      resourceType: 'tenant',
      resourceId: id,
      metadata: { tenant_id: id },
    });

    if (!updated) throw new Error('tenant_default_reflection_failed');
    return c.json(formatTenant(updated));
  } catch (error) {
    const log = getLogger(c).module('ADMIN-TENANTS');
    log.error('Failed to set default tenant', { id }, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}
