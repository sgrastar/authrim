/**
 * The rows environment maintenance writes to prepare a new environment's tenant runtime, each
 * committed in one atomic batch with its audit record, and only when it changes something:
 *
 * - settings documents of the tenant, through the Settings API's own manager and canonical store
 *   (so a document reads exactly as one saved from the console), each save co-committed with the
 *   admin audit record the Settings API writes for it;
 * - the login client and its approved origin in the Core database, with a `core_audit_events` row
 *   each (category `tenant`), and the tenant-default login Flow (tenant-bootstrap-login-flow.ts);
 * - the region shard document and the preparation phase in the Admin database's coordination rows
 *   (services/tenant-runtime-bootstrap.ts), each with an admin audit record.
 *
 * Nothing already stored is ever changed: a setting the tenant's document holds, an existing login
 * client or origin row and a stored region shard document are left as they are (the readiness
 * check then decides whether they are usable). Only what is absent is written.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseAdapter, PreparedStatement } from '@authrim/ar-lib-core/db/adapter';
import { AdminAuditLogRepository } from '@authrim/ar-lib-core';
import { deriveControlRegionShardAllowedRegions } from '@authrim/ar-lib-core/services/control-plane/control-plane-contracts';
import type { LogIcebergRuntimeEnv } from '@authrim/ar-lib-core/services/log-iceberg-runtime';
import { DatabaseSettingsCanonicalStore } from '@authrim/ar-lib-core/services/settings-canonical-store';
import {
  commitTenantRuntimeBootstrapWrites,
  readTenantRuntimeConfigKv,
  tenantRuntimeConfigKvWriteStatement,
} from '@authrim/ar-lib-core/services/tenant-runtime-bootstrap';
import { ALL_CATEGORY_META } from '@authrim/ar-lib-core/types/settings/catalog';
import {
  buildPolicyConstrainedRegionShardConfig,
  buildRegionShardConfigKvKey,
  type RegionShardConfigV2,
} from '@authrim/ar-lib-core/utils/region-sharding';
import { sanitizeObject } from '@authrim/ar-lib-core/utils/security';
import {
  ConflictError,
  createSettingsManager,
  generateVersion,
  type SettingsAuditEvent,
} from '@authrim/ar-lib-core/utils/settings-manager';
import { createAwsAdminSettingsStore } from '../admin/admin-settings-store';
import { canonicalRestoreJson } from '../import/restore-evidence';

/** The login client the tenant's login UI uses (the AWS runtime's fixed id). */
export const TENANT_LOGIN_CLIENT_ID = 'login-ui';
/** The same name and description the Cloudflare setup registers its Login UI client with. */
const LOGIN_CLIENT_NAME = 'Login UI';
const LOGIN_CLIENT_DESCRIPTION =
  'System-managed public OAuth client used by the built-in Authrim Login UI.';
/** Who the records name: the maintenance job (never an administrator). */
export const ACTOR_ID = 'system:aws-maintenance';
const ACTOR_METADATA = {
  admin_actor_type: 'system',
  admin_actor_id: ACTOR_ID,
  admin_auth_method: 'maintenance',
} as const;

/** A refusal with a stable code the maintenance handler may report. */
export class TenantBootstrapError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'TenantBootstrapError';
  }
}

/**
 * The settings the tenant runtime needs (each one a key its readiness check reads): passkey only
 * for sign-in and re-authentication, every other method off, no external provider, no human
 * verification, no `prompt=create`, no FAPI and no required PAR. Anything else (the Login Flow
 * flags, the login UI's place and lite mode) already reads as the runtime needs it when unset.
 */
export const TENANT_RUNTIME_SETTINGS: Readonly<Record<string, Readonly<Record<string, unknown>>>> =
  {
    'authentication-methods': {
      'authentication-methods.passkey.enabled': true,
      'authentication-methods.passkey.login_enabled': true,
      'authentication-methods.passkey.reauth_enabled': true,
      'authentication-methods.email_otp.enabled': false,
      'authentication-methods.email_otp.login_enabled': false,
      'authentication-methods.email_otp.reauth_enabled': false,
      'authentication-methods.totp.enabled': false,
      'authentication-methods.totp.login_enabled': false,
      'authentication-methods.totp.reauth_enabled': false,
      'authentication-methods.directory_password.enabled': false,
      'authentication-methods.guest.login_enabled': false,
      'authentication-methods.external_provider_usage': '[]',
      'authentication-methods.human_verification.login_enabled': false,
      'authentication-methods.human_verification.reauth_enabled': false,
    },
    oauth: { 'oauth.prompt_create_enabled': false },
    security: { 'security.fapi_enabled': false, 'security.par_required': false },
  };

export interface TenantBootstrapWriteContext {
  tenantId: string;
  /** The Admin database's owner connection. */
  adminOwner: DatabaseAdapter;
  /** The Core database's owner connection. */
  coreOwner: DatabaseAdapter;
  /** The admin audit log store's environment (admin/admin-audit-store.ts). */
  adminAuditLogEnv: LogIcebergRuntimeEnv;
  now(this: void): number;
  /** Record ids; a random UUID by default. */
  id?(this: void): string;
}

function nextId(context: TenantBootstrapWriteContext): string {
  return (context.id ?? randomUUID)();
}

/** The statements of one admin audit record, as the Admin API prepares them for its own batch. */
export async function adminAuditStatements(
  context: TenantBootstrapWriteContext,
  record: {
    action: string;
    resourceType: string;
    resourceId: string;
    metadata: Record<string, unknown>;
    severity?: 'info' | 'warn';
  }
): Promise<PreparedStatement[]> {
  const prepared = await new AdminAuditLogRepository(
    context.adminOwner,
    context.adminAuditLogEnv
  ).prepareAuditLog({
    id: nextId(context),
    tenant_id: context.tenantId,
    admin_user_id: 'system',
    action: record.action,
    resource_type: record.resourceType,
    resource_id: record.resourceId,
    result: 'success',
    severity: record.severity ?? 'info',
    ip_address: 'internal',
    user_agent: 'internal',
    metadata: { ...record.metadata, ...ACTOR_METADATA },
    inline_metadata: { ...ACTOR_METADATA },
    created_at: context.now(),
  });
  return prepared.statements;
}

/**
 * Add each setting of TENANT_RUNTIME_SETTINGS the tenant's document does not hold yet (all of them
 * when there is no document). Returns the categories saved. A key the manager refuses fails the
 * whole step (`aws_tenant_bootstrap_settings_refused`); the documents saved before it stay.
 */
export async function writeTenantRuntimeSettings(
  context: TenantBootstrapWriteContext
): Promise<string[]> {
  const scope = { type: 'tenant', id: context.tenantId } as const;
  const canonical = new DatabaseSettingsCanonicalStore(context.adminOwner, context.now);
  const manager = createSettingsManager({
    env: {},
    kv: createAwsAdminSettingsStore(context.adminOwner) as unknown as KVNamespace,
    canonicalStore: canonical,
    cacheTTL: 0,
    // The record the Settings API writes for a change, committed in the save's own batch.
    coCommitAudit: (event: SettingsAuditEvent) =>
      adminAuditStatements(context, {
        action: `settings.${event.event}`,
        resourceType: 'settings',
        resourceId: `${event.scope}:${event.scopeId}:${event.category}`,
        metadata: {
          scope: event.scope,
          scope_id: event.scopeId,
          category: event.category,
          actor: event.actor,
          diff: sanitizeObject(event.diff),
        },
      }),
  });
  for (const meta of Object.values(ALL_CATEGORY_META)) manager.registerCategory(meta);
  const saved: string[] = [];
  for (const [category, wanted] of Object.entries(TENANT_RUNTIME_SETTINGS)) {
    if (await saveMissingSettings(manager, canonical, category, scope, wanted))
      saved.push(category);
  }
  return saved;
}

/** How many times a document saved by someone else meanwhile is read again before refusing. */
const SETTINGS_SAVE_ATTEMPTS = 3;

/**
 * Save the keys of `wanted` the stored document does not hold, conditional on the version of the
 * same read the missing keys were taken from: a document saved by an administrator in between
 * refuses the save, and the document is read again (the keys it now holds are kept). Returns
 * whether anything was saved; refused (`aws_tenant_bootstrap_conflict`) when the document keeps
 * changing.
 */
async function saveMissingSettings(
  manager: ReturnType<typeof createSettingsManager>,
  canonical: DatabaseSettingsCanonicalStore,
  category: string,
  scope: { type: 'tenant'; id: string },
  wanted: Readonly<Record<string, unknown>>
): Promise<boolean> {
  for (let attempt = 0; attempt < SETTINGS_SAVE_ATTEMPTS; attempt += 1) {
    const stored = await canonical.load(category, scope);
    const set = Object.fromEntries(
      Object.entries(wanted).filter(([key]) => !stored || !Object.hasOwn(stored.data, key))
    );
    if (Object.keys(set).length === 0) return false;
    // No document reads as an empty one, as the Settings API reads it (admin-settings-store.ts).
    const version = stored ? stored.version : generateVersion({});
    let result;
    try {
      result = await manager.patch(category, scope, { ifMatch: version, set }, ACTOR_ID);
    } catch (error) {
      if (error instanceof ConflictError) continue;
      throw error;
    }
    if (
      Object.keys(result.rejected).length > 0 ||
      result.applied.length !== Object.keys(set).length
    )
      throw new TenantBootstrapError('aws_tenant_bootstrap_settings_refused');
    return true;
  }
  throw new TenantBootstrapError('aws_tenant_bootstrap_conflict');
}

/** A `core_audit_events` row (category `tenant`) naming the maintenance job, for a Core batch. */
export function coreAuditStatement(
  context: TenantBootstrapWriteContext,
  input: { eventType: string; resourceType: string; resourceId: string; details: object }
): PreparedStatement {
  const now = context.now();
  return {
    sql: `INSERT INTO core_audit_events (
            id, tenant_id, event_category, event_type, result, severity,
            actor_type, actor_id, resource_type, resource_id, payload_json, event_at, created_at
          ) VALUES (?, ?, 'tenant', ?, 'success', 'info', 'maintenance', ?, ?, ?, ?, ?, ?)`,
    params: [
      nextId(context),
      context.tenantId,
      input.eventType,
      ACTOR_ID,
      input.resourceType,
      input.resourceId,
      JSON.stringify({ tenantId: context.tenantId, ...input.details }),
      now,
      now,
    ],
    expectedRowsAffected: 1,
  };
}

/**
 * The login client (TENANT_LOGIN_CLIENT_ID: a public web client with PKCE, enabled, no secret,
 * channels `direct` and `browser`, no redirect URI) and its approved origin (`loginUiOrigin`,
 * handoff allowed, active), each written only when absent, in one batch with an audit row each.
 */
export async function writeTenantLoginClient(
  context: TenantBootstrapWriteContext,
  loginUiOrigin: string
): Promise<{ loginClient: boolean; approvedOrigin: boolean }> {
  const { tenantId, coreOwner } = context;
  const client = await coreOwner.queryOne<{ client_id: string }>(
    'SELECT client_id FROM oauth_clients WHERE tenant_id = ? AND client_id = ?',
    [tenantId, TENANT_LOGIN_CLIENT_ID],
    { consistencyClass: 'primary_required' }
  );
  const origin = await coreOwner.queryOne<{ id: string }>(
    'SELECT id FROM web_origin_registry WHERE tenant_id = ? AND client_id = ? AND origin = ?',
    [tenantId, TENANT_LOGIN_CLIENT_ID, loginUiOrigin],
    { consistencyClass: 'primary_required' }
  );
  const statements: PreparedStatement[] = [];
  const now = context.now();
  if (!client) {
    statements.push(
      {
        sql: `INSERT INTO oauth_clients (
                client_id, tenant_id, client_name, description, redirect_uris, grant_types,
                response_types, scope, token_endpoint_auth_method, is_trusted, skip_consent,
                require_pkce, application_type, browser_public_client_mode,
                browser_refresh_token_policy, allowed_channels, enabled, client_secret_hash,
                created_at, updated_at
              ) VALUES (?, ?, ?, ?, '[]', '["authorization_code"]', '["code"]',
                'openid profile email', 'none', 1, 1, 1, 'web', 'cookie_fallback', 'disabled',
                '["direct","browser"]', 1, NULL, ?, ?)`,
        params: [
          TENANT_LOGIN_CLIENT_ID,
          tenantId,
          LOGIN_CLIENT_NAME,
          LOGIN_CLIENT_DESCRIPTION,
          now,
          now,
        ],
        expectedRowsAffected: 1,
      },
      coreAuditStatement(context, {
        eventType: 'tenant_runtime.login_client.created',
        resourceType: 'oauth_client',
        resourceId: TENANT_LOGIN_CLIENT_ID,
        details: { clientId: TENANT_LOGIN_CLIENT_ID },
      })
    );
  }
  if (!origin) {
    statements.push(
      {
        sql: `INSERT INTO web_origin_registry (
                id, tenant_id, client_id, origin, cors_allowed, handoff_allowed, iframe_allowed,
                is_active, created_at, updated_at
              ) VALUES (?, ?, ?, ?, 1, 1, 0, 1, ?, ?)`,
        params: [nextId(context), tenantId, TENANT_LOGIN_CLIENT_ID, loginUiOrigin, now, now],
        expectedRowsAffected: 1,
      },
      coreAuditStatement(context, {
        eventType: 'tenant_runtime.approved_origin.created',
        resourceType: 'web_origin',
        resourceId: TENANT_LOGIN_CLIENT_ID,
        details: { clientId: TENANT_LOGIN_CLIENT_ID, origin: loginUiOrigin },
      })
    );
  }
  if (statements.length > 0) await coreOwner.batch(statements, { retry: false });
  return { loginClient: !client, approvedOrigin: !origin };
}

/**
 * The region shard document a new tenant gets when none is given: the one Cloudflare's setup
 * writes for its first tenant from the Control database's built-in placement (residency policy
 * `builtin:residency:default`, partition `default`, generation 1, no jurisdiction and no location
 * hint, so every region is allowed), dated `now`.
 */
export function defaultTenantRegionShardDocument(now: number): RegionShardConfigV2 {
  const config = buildPolicyConstrainedRegionShardConfig({
    residency: {
      version: 1,
      residencyPolicyId: 'builtin:residency:default',
      residencyPartition: 'default',
      policyGeneration: 1,
      allowedRegions: deriveControlRegionShardAllowedRegions({
        jurisdiction: null,
        locationHint: null,
      }),
      jurisdiction: null,
    },
    now,
    updatedBy: 'setup:control-residency-policy',
  });
  // As stored: without the members JSON leaves out.
  return JSON.parse(JSON.stringify(config)) as RegionShardConfigV2;
}

/**
 * The tenant's region shard document: written (with its admin audit record) only when none is
 * stored, `explicit` or else the default. A stored document is kept; given another one
 * explicitly, the step refuses (`aws_tenant_region_shard_immutable`).
 */
export async function writeTenantRegionShard(
  context: TenantBootstrapWriteContext,
  explicit: RegionShardConfigV2 | undefined
): Promise<boolean> {
  const key = buildRegionShardConfigKvKey(context.tenantId);
  const stored = await readTenantRuntimeConfigKv(context.adminOwner, context.tenantId, key);
  if (stored) {
    if (explicit && canonicalRestoreJson(stored.value) !== canonicalRestoreJson(explicit))
      throw new TenantBootstrapError('aws_tenant_region_shard_immutable');
    return false;
  }
  const document = explicit ?? defaultTenantRegionShardDocument(context.now());
  await commitTenantRuntimeBootstrapWrites(context.adminOwner, {
    writes: [
      tenantRuntimeConfigKvWriteStatement({
        tenantId: context.tenantId,
        key,
        value: document as unknown as Record<string, unknown>,
        now: context.now(),
        expectedVersion: null,
      }),
    ],
    companions: await adminAuditStatements(context, {
      action: 'tenant_runtime.region_shard.created',
      resourceType: 'tenant_runtime',
      resourceId: context.tenantId,
      metadata: {
        tenant_id: context.tenantId,
        residency_policy_id: document.residency?.residencyPolicyId ?? null,
        residency_partition: document.residency?.residencyPartition ?? null,
        source: explicit ? 'input' : 'default',
      },
    }),
  });
  return true;
}
