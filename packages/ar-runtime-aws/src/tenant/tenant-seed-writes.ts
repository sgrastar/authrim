/**
 * Runtime-safe tenant settings, login client, and audit write helpers shared between offline
 * environment preparation and online multi-tenant creation.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseAdapter, PreparedStatement } from '@authrim/ar-lib-core/db/adapter';
import { AdminAuditLogRepository } from '@authrim/ar-lib-core';
import type { LogIcebergRuntimeEnv } from '@authrim/ar-lib-core/services/log-iceberg-runtime';
import { DatabaseSettingsCanonicalStore } from '@authrim/ar-lib-core/services/settings-canonical-store';
import { ALL_CATEGORY_META } from '@authrim/ar-lib-core/types/settings/catalog';
import { sanitizeObject } from '@authrim/ar-lib-core/utils/security';
import {
  ConflictError,
  createSettingsManager,
  generateVersion,
  type SettingsAuditEvent,
} from '@authrim/ar-lib-core/utils/settings-manager';
import { createAwsAdminSettingsStore } from '../admin/admin-settings-store';

/** The login client the tenant's login UI uses (the AWS runtime's fixed id). */
export const TENANT_LOGIN_CLIENT_ID = 'login-ui';
const LOGIN_CLIENT_NAME = 'Login UI';
const LOGIN_CLIENT_DESCRIPTION =
  'System-managed public OAuth client used by the built-in Authrim Login UI.';
export const ACTOR_ID = 'system:aws-maintenance';
const ACTOR_METADATA = {
  admin_actor_type: 'system',
  admin_actor_id: ACTOR_ID,
  admin_auth_method: 'maintenance',
} as const;

export class TenantBootstrapError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'TenantBootstrapError';
  }
}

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
  adminOwner: DatabaseAdapter;
  coreOwner: DatabaseAdapter;
  adminAuditLogEnv: LogIcebergRuntimeEnv;
  now(this: void): number;
  id?(this: void): string;
}

function nextId(context: TenantBootstrapWriteContext): string {
  return (context.id ?? randomUUID)();
}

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

const SETTINGS_SAVE_ATTEMPTS = 3;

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
