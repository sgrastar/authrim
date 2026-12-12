/**
 * Token Refresh Service
 * Handles proactive refresh of expiring access tokens for linked identities
 *
 * This service runs as part of the scheduled handler to ensure
 * access tokens remain valid for background operations.
 */

import type { Env } from '@authrim/ar-lib-core';
import {
  type DatabaseAdapter,
  type DatabaseSource,
  type AdminAuthContext,
  createLogger,
  ensureAdminDatabaseAdapter,
  ensureDatabaseAdapter,
  getDefaultTenantId,
  listEnvironmentTenantDefaultStores,
  storeImmediateChunkedSensitiveDetailJson,
} from '@authrim/ar-lib-core';
import type { LinkedIdentity } from '../types';
import { getProvider } from './provider-store';
import { updateLinkedIdentity, decryptLinkedIdentityTokens } from './linked-identity-store';
import { OIDCRPClient } from '../clients/oidc-client';
import { decrypt, getEncryptionKeyOrUndefined } from '../utils/crypto';

const log = createLogger().module('TOKEN-REFRESH');

/**
 * Token refresh configuration
 * Configurable via KV: external_idp_token_refresh
 */
export interface TokenRefreshConfig {
  /** Refresh tokens that expire within this many seconds (default: 5 minutes) */
  refreshThresholdSeconds: number;
  /** Maximum number of tokens to refresh per run (default: 100) */
  batchSize: number;
  /** Maximum number of tenants to refresh per scheduled run (default: 25) */
  scheduledTenantBatchSize: number;
  /** Maximum tenant PII shards scanned per tenant step (default: 4, maximum: 32) */
  piiShardPageSize: number;
  /** Whether proactive scheduled token refresh is enabled (default: false) */
  enabled: boolean;
}

const DEFAULT_TOKEN_REFRESH_CONFIG: TokenRefreshConfig = {
  refreshThresholdSeconds: 3600, // 1 hour
  batchSize: 100,
  scheduledTenantBatchSize: 100,
  piiShardPageSize: 4,
  enabled: false,
};

const MAX_TOKEN_REFRESH_BATCH_SIZE = 1000;
const MAX_SCHEDULED_TENANT_BATCH_SIZE = 100;
const MAX_TOKEN_REFRESH_PII_SHARD_PAGE_SIZE = 32;
const TOKEN_REFRESH_CONFIG_KEY = 'external_idp_token_refresh';
const TOKEN_REFRESH_TENANT_CURSOR_KEY = 'external_idp_token_refresh:tenant_cursor';
const TOKEN_REFRESH_PII_SHARD_CURSOR_PREFIX = 'external_idp_token_refresh:pii_shard_cursor:';
const SAFE_SHARD_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const SAFE_BINDING_REF = /^[A-Z][A-Z0-9_]{0,127}$/u;

interface ExpiringIdentityCandidate {
  identity: LinkedIdentity;
  piiSource: DatabaseSource;
}

interface PiiSourcePage {
  cursorKey: string;
  entries: Array<{ shardId: string; source: DatabaseSource }>;
  wrapped: boolean;
}

export interface ScheduledTokenRefreshResult {
  runId: string | null;
  selectedTenants: string[];
  processedTenants: number;
  failedTenants: number;
  tokensRefreshed: number;
  cursorBefore: string | null;
  cursor: string | null;
  tenantResults: TokenRefreshTenantResult[];
}

export interface ManualTokenRefreshResult {
  runId: string | null;
  tenantId: string;
  tokensRefreshed: number;
  status: 'completed' | 'failed';
}

export interface TokenRefreshTenantResult {
  tenantId: string;
  status: 'completed' | 'failed' | 'skipped';
  tokensRefreshed: number;
  errorMessage?: string;
  startedAt: number;
  completedAt: number;
}

export interface TokenRefreshRunSummary {
  id: string;
  trigger_type: 'scheduled' | 'manual_tenant';
  status: 'running' | 'completed' | 'partial_failure' | 'failed';
  requested_tenant_id: string | null;
  actor_type: string | null;
  actor_id: string | null;
  selected_tenants_count: number;
  processed_tenants: number;
  failed_tenants: number;
  tokens_refreshed: number;
  cursor_before: string | null;
  cursor_after: string | null;
  detail_object_catalog_id: string | null;
  error_message: string | null;
  started_at: number;
  completed_at: number | null;
}

interface TokenRefreshRunStartInput {
  triggerType: 'scheduled' | 'manual_tenant';
  requestedTenantId?: string | null;
  actor?: Pick<AdminAuthContext, 'actorType' | 'actorId' | 'authMethod'> | null;
  config: TokenRefreshConfig;
  cursorBefore?: string | null;
}

interface TokenRefreshRunFinishInput {
  runId: string;
  triggerType: 'scheduled' | 'manual_tenant';
  requestedTenantId?: string | null;
  actor?: Pick<AdminAuthContext, 'actorType' | 'actorId' | 'authMethod'> | null;
  config: TokenRefreshConfig;
  selectedTenants: string[];
  tenantResults: TokenRefreshTenantResult[];
  tokensRefreshed: number;
  cursorBefore?: string | null;
  cursorAfter?: string | null;
  errorMessage?: string | null;
}

/**
 * Refresh tokens that are about to expire
 *
 * @returns Number of tokens successfully refreshed
 */
export async function refreshExpiringTokens(env: Env): Promise<number> {
  return refreshExpiringTokensForTenant(env, getDefaultTenantId(env));
}

/**
 * Refresh tokens that are about to expire for a single tenant.
 *
 * Multi-tenant deployments should call this per tenant from an explicit
 * scheduler/orchestrator. This keeps tenant-specific user-store and PII
 * runtime source resolution intact.
 *
 * @returns Number of tokens successfully refreshed
 */
export async function refreshExpiringTokensForTenant(env: Env, tenantId: string): Promise<number> {
  const config = await getTokenRefreshConfig(env);
  return refreshExpiringTokensForTenantWithConfig(env, tenantId, config);
}

export async function refreshExpiringTokensForTenantManual(
  env: Env,
  tenantId: string,
  actor?: Pick<AdminAuthContext, 'actorType' | 'actorId' | 'authMethod'> | null
): Promise<ManualTokenRefreshResult> {
  const config = await getTokenRefreshConfig(env);
  const runId = await startTokenRefreshRun(env, {
    triggerType: 'manual_tenant',
    requestedTenantId: tenantId,
    actor,
    config,
  });
  const startedAt = Date.now();

  try {
    const tokensRefreshed = await refreshExpiringTokensForTenantWithConfig(env, tenantId, {
      ...config,
      enabled: true,
    });
    const completedAt = Date.now();
    const tenantResults: TokenRefreshTenantResult[] = [
      {
        tenantId,
        status: 'completed',
        tokensRefreshed,
        startedAt,
        completedAt,
      },
    ];
    if (runId) {
      await finishTokenRefreshRun(env, {
        runId,
        triggerType: 'manual_tenant',
        requestedTenantId: tenantId,
        actor,
        config,
        selectedTenants: [tenantId],
        tenantResults,
        tokensRefreshed,
      });
    }
    return { runId, tenantId, tokensRefreshed, status: 'completed' };
  } catch (error) {
    const completedAt = Date.now();
    const errorMessage = sanitizeErrorMessage(error);
    const tenantResults: TokenRefreshTenantResult[] = [
      {
        tenantId,
        status: 'failed',
        tokensRefreshed: 0,
        errorMessage,
        startedAt,
        completedAt,
      },
    ];
    if (runId) {
      await finishTokenRefreshRun(env, {
        runId,
        triggerType: 'manual_tenant',
        requestedTenantId: tenantId,
        actor,
        config,
        selectedTenants: [tenantId],
        tenantResults,
        tokensRefreshed: 0,
        errorMessage,
      });
    }
    throw error;
  }
}

async function refreshExpiringTokensForTenantWithConfig(
  env: Env,
  tenantId: string,
  config: TokenRefreshConfig
): Promise<number> {
  if (!config.enabled) {
    return 0;
  }

  const encryptionKey = getEncryptionKeyOrUndefined(env);
  if (!encryptionKey) {
    log.warn('Token refresh skipped: RP_TOKEN_ENCRYPTION_KEY not configured');
    return 0;
  }

  const now = Date.now();
  const threshold = now + config.refreshThresholdSeconds * 1000;

  // Find linked identities with tokens expiring soon
  const expiringIdentities = await findExpiringTokens(
    env,
    tenantId,
    threshold,
    config.batchSize,
    config.piiShardPageSize
  );

  let refreshedCount = 0;

  for (const candidate of expiringIdentities) {
    try {
      const success = await refreshIdentityToken(
        env,
        candidate.identity,
        encryptionKey,
        candidate.piiSource
      );
      if (success) {
        refreshedCount++;
      }
    } catch (error) {
      // PII Protection: Don't log full error object (may contain token info)
      log.error('Failed to refresh token for identity', {
        errorName: error instanceof Error ? error.name : 'Unknown error',
      });
      // Continue with other tokens
    }
  }

  return refreshedCount;
}

/**
 * Refresh expiring tokens for a bounded batch of active tenants.
 *
 * The scheduled worker stores a tenant ID cursor in SETTINGS and advances it
 * after each run. This avoids scanning every tenant on every cron tick.
 */
export async function refreshExpiringTokensForScheduledTenants(
  env: Env
): Promise<ScheduledTokenRefreshResult> {
  const config = await getTokenRefreshConfig(env);
  if (!config.enabled) {
    return {
      runId: null,
      selectedTenants: [],
      processedTenants: 0,
      failedTenants: 0,
      tokensRefreshed: 0,
      cursorBefore: null,
      cursor: null,
      tenantResults: [],
    };
  }

  // A missing cursor starts from the first tenant; a cursor that cannot be read ends the run as
  // failed with the stored cursor kept (starting over would rewind the progress, and the next
  // write would overwrite the cursor).
  const cursorRead = await readTokenRefreshCursor(env);
  const cursorBefore = cursorRead.ok ? cursorRead.cursor : null;
  const runId = await startTokenRefreshRun(env, {
    triggerType: 'scheduled',
    config,
    cursorBefore,
  });
  if (!cursorRead.ok) {
    log.error('Scheduled token refresh skipped: the tenant cursor could not be read', {
      errorName: cursorRead.error instanceof Error ? cursorRead.error.name : 'UnknownError',
    });
    if (runId) {
      await finishTokenRefreshRun(env, {
        runId,
        triggerType: 'scheduled',
        config,
        selectedTenants: [],
        tenantResults: [],
        tokensRefreshed: 0,
        cursorBefore: null,
        cursorAfter: null,
        errorMessage: 'token_refresh_cursor_unavailable',
      });
    }
    return {
      runId,
      selectedTenants: [],
      processedTenants: 0,
      failedTenants: 0,
      tokensRefreshed: 0,
      cursorBefore: null,
      cursor: null,
      tenantResults: [],
    };
  }
  const tenantIds = await listNextTokenRefreshTenantIds(
    env,
    cursorBefore,
    config.scheduledTenantBatchSize
  );
  let tokensRefreshed = 0;
  let processedTenants = 0;
  let failedTenants = 0;
  const tenantResults: TokenRefreshTenantResult[] = [];

  for (const tenantId of tenantIds) {
    const startedAt = Date.now();
    try {
      const tenantTokensRefreshed = await refreshExpiringTokensForTenantWithConfig(
        env,
        tenantId,
        config
      );
      tokensRefreshed += tenantTokensRefreshed;
      processedTenants += 1;
      tenantResults.push({
        tenantId,
        status: 'completed',
        tokensRefreshed: tenantTokensRefreshed,
        startedAt,
        completedAt: Date.now(),
      });
    } catch (error) {
      failedTenants += 1;
      tenantResults.push({
        tenantId,
        status: 'failed',
        tokensRefreshed: 0,
        errorMessage: sanitizeErrorMessage(error),
        startedAt,
        completedAt: Date.now(),
      });
      log.error('Scheduled token refresh failed for tenant', { tenantId }, error as Error);
    }
  }

  const cursor = tenantIds.at(-1) ?? null;
  if (cursor && env.SETTINGS) {
    await env.SETTINGS.put(TOKEN_REFRESH_TENANT_CURSOR_KEY, cursor);
  }

  if (runId) {
    await finishTokenRefreshRun(env, {
      runId,
      triggerType: 'scheduled',
      config,
      selectedTenants: tenantIds,
      tenantResults,
      tokensRefreshed,
      cursorBefore,
      cursorAfter: cursor,
    });
  }

  return {
    runId,
    selectedTenants: tenantIds,
    processedTenants,
    failedTenants,
    tokensRefreshed,
    cursorBefore,
    cursor,
    tenantResults,
  };
}

/** The cursor is the one read (failure-tolerantly) before the run was recorded: one read, one value. */
async function listNextTokenRefreshTenantIds(
  env: Env,
  cursor: string | null,
  batchSize: number
): Promise<string[]> {
  const page = await listEnvironmentTenantDefaultStores(env, {
    limit: batchSize,
    afterTenantId: cursor ?? undefined,
  });
  if (page.length > 0 || !cursor) return page.map((entry) => entry.tenantId);
  return (
    await listEnvironmentTenantDefaultStores(env, {
      limit: batchSize,
    })
  ).map((entry) => entry.tenantId);
}

/**
 * Find linked identities with tokens expiring before threshold
 */
async function findExpiringTokens(
  env: Env,
  tenantId: string,
  threshold: number,
  limit: number,
  piiShardPageSize: number
): Promise<ExpiringIdentityCandidate[]> {
  const piiSourcePage = await listPiiSources(env, tenantId, piiShardPageSize);
  const piiSources = piiSourcePage.entries;
  const candidates: ExpiringIdentityCandidate[] = [];
  let lastProcessedShardId: string | null = null;

  for (const pii of piiSources) {
    const remaining = limit - candidates.length;
    if (remaining <= 0) break;
    const adapter: DatabaseAdapter = ensureDatabaseAdapter(pii.source, 'bridge-token-refresh');
    const result = await adapter.query<DbLinkedIdentity>(
      `SELECT * FROM linked_identities
       WHERE tenant_id = ?
         AND provisioning_state = 'active'
         AND token_expires_at IS NOT NULL
         AND token_expires_at < ?
         AND token_expires_at > ?
         AND refresh_token_encrypted IS NOT NULL
       ORDER BY token_expires_at ASC
       LIMIT ?`,
      [tenantId, threshold, Date.now(), remaining]
    );
    candidates.push(
      ...result.map((row) => ({ identity: mapDbToLinkedIdentity(row), piiSource: pii.source }))
    );
    lastProcessedShardId = pii.shardId;
  }

  if (lastProcessedShardId) {
    const scannedWholePage = lastProcessedShardId === piiSourcePage.entries.at(-1)?.shardId;
    if (scannedWholePage && piiSourcePage.wrapped) {
      await env.SETTINGS?.delete(piiSourcePage.cursorKey);
    } else {
      await env.SETTINGS?.put(piiSourcePage.cursorKey, lastProcessedShardId);
    }
  }

  candidates.sort(
    (left, right) =>
      (left.identity.tokenExpiresAt ?? Number.MAX_SAFE_INTEGER) -
        (right.identity.tokenExpiresAt ?? Number.MAX_SAFE_INTEGER) ||
      left.identity.id.localeCompare(right.identity.id)
  );
  return candidates.slice(0, limit);
}

async function listPiiSources(
  env: Env,
  tenantId: string,
  pageSize: number
): Promise<PiiSourcePage> {
  if (!env.SETTINGS || !env.EXTERNAL_IDP_ACCOUNT_PROVISIONER) {
    throw new Error('external_idp_token_refresh_shard_inventory_unavailable');
  }
  const cursorKey = `${TOKEN_REFRESH_PII_SHARD_CURSOR_PREFIX}${tenantId}`;
  const afterShardId = await env.SETTINGS.get(cursorKey);
  let shards = await env.EXTERNAL_IDP_ACCOUNT_PROVISIONER.listExternalIdpPiiSourceShards({
    schemaVersion: 1,
    afterShardId,
    limit: pageSize,
  });
  if (!Array.isArray(shards) || shards.length > pageSize) {
    throw new Error('external_idp_token_refresh_shard_inventory_invalid');
  }
  let wrapped = shards.length < pageSize;
  if (shards.length === 0 && afterShardId !== null) {
    shards = await env.EXTERNAL_IDP_ACCOUNT_PROVISIONER.listExternalIdpPiiSourceShards({
      schemaVersion: 1,
      afterShardId: null,
      limit: pageSize,
    });
    if (!Array.isArray(shards) || shards.length > pageSize) {
      throw new Error('external_idp_token_refresh_shard_inventory_invalid');
    }
    wrapped = shards.length < pageSize;
  }
  if (shards.length === 0) throw new Error('external_idp_token_refresh_shard_inventory_empty');

  const seen = new Set<string>();
  const entries = shards.map((shard) => {
    const raw = shard as unknown as Record<string, unknown>;
    if (
      !raw ||
      typeof raw !== 'object' ||
      Array.isArray(raw) ||
      Object.keys(raw).length !== 4 ||
      !SAFE_SHARD_ID.test(shard.shardId) ||
      seen.has(shard.shardId) ||
      !SAFE_BINDING_REF.test(shard.bindingRef) ||
      !SAFE_SHARD_ID.test(shard.residencyPartition) ||
      !Number.isSafeInteger(shard.routeGeneration) ||
      shard.routeGeneration < 1
    ) {
      throw new Error('external_idp_token_refresh_shard_inventory_invalid');
    }
    seen.add(shard.shardId);
    const source = (env as unknown as Record<string, unknown>)[shard.bindingRef];
    ensureDatabaseAdapter(source as DatabaseSource, 'bridge-token-refresh-shard-binding');
    return { shardId: shard.shardId, source: source as DatabaseSource };
  });
  return { cursorKey, entries, wrapped };
}

/**
 * Refresh token for a single linked identity
 */
export async function refreshIdentityToken(
  env: Env,
  identity: LinkedIdentity,
  encryptionKey: string,
  piiSource: DatabaseSource
): Promise<boolean> {
  // Get provider configuration
  const provider = await getProvider(env, identity.tenantId, identity.providerId);
  if (!provider) {
    // PII Protection: Don't log identity.id (technical identifier)
    log.warn('Provider not found for token refresh');
    return false;
  }

  // Decrypt refresh token
  const { refreshToken } = await decryptLinkedIdentityTokens(env, identity);
  if (!refreshToken) {
    // PII Protection: Don't log identity.id
    log.warn('No refresh token available for identity');
    return false;
  }

  // Decrypt client secret
  const clientSecret = await decrypt(provider.clientSecretEncrypted, encryptionKey);

  // Create OIDC client
  // Note: We don't need a callback URI for token refresh
  const client = OIDCRPClient.fromProvider(provider, '', clientSecret);

  // Refresh the token
  const tokens = await client.refreshTokens(refreshToken);

  // Update the linked identity with new tokens, only while it still holds the refresh token read
  // above: tokens erased meanwhile (a PII deletion) or replaced (a sign-in) are not put back.
  const saved = await updateLinkedIdentity(
    env,
    identity.tenantId,
    identity.id,
    {
      tokens,
      ...(identity.refreshTokenEncrypted
        ? { expectedRefreshTokenEncrypted: identity.refreshTokenEncrypted }
        : {}),
    },
    piiSource
  );
  if (!saved) {
    log.warn('Refreshed external IdP token not saved: the link changed meanwhile');
    return false;
  }

  // PII Protection: Don't log identity.id
  log.info('Successfully refreshed external IdP token');
  return true;
}

/**
 * Get token refresh configuration from KV or use defaults
 */
export async function getTokenRefreshConfig(env: Env): Promise<TokenRefreshConfig> {
  try {
    const stored = await env.SETTINGS?.get(TOKEN_REFRESH_CONFIG_KEY);
    if (stored) {
      return normalizeTokenRefreshConfig(JSON.parse(stored) as Partial<TokenRefreshConfig>);
    }
  } catch {
    // Use defaults if KV fails
  }
  return DEFAULT_TOKEN_REFRESH_CONFIG;
}

export async function setTokenRefreshConfig(
  env: Env,
  config: Partial<TokenRefreshConfig>
): Promise<TokenRefreshConfig> {
  const normalized = normalizeTokenRefreshConfig(config);
  if (!env.SETTINGS) {
    throw new Error('SETTINGS is not configured');
  }
  await env.SETTINGS.put(TOKEN_REFRESH_CONFIG_KEY, JSON.stringify(normalized));
  return normalized;
}

interface RawTokenRefreshRunQueryRow {
  id: string;
  trigger_type?: TokenRefreshRunSummary['trigger_type'];
  status?: TokenRefreshRunSummary['status'];
  run_status?: TokenRefreshRunSummary['status'];
  requested_tenant_id: string | null;
  actor_type?: string | null;
  actor_id?: string | null;
  selected_tenants_count?: number;
  processed_tenants?: number;
  failed_tenants?: number;
  tokens_refreshed?: number;
  cursor_before?: string | null;
  cursor_after?: string | null;
  cursor_json?: string | null;
  run_result_json?: string | null;
  detail_object_catalog_id: string | null;
  error_message?: string | null;
  run_error_message?: string | null;
  started_at: number;
  completed_at: number | null;
  tenant_run_tenant_id?: string | null;
  tenant_status?: 'completed' | 'failed' | null;
  tenant_result_json?: string | null;
  tenant_error_message?: string | null;
}

interface StoredTokenRefreshCursorMeta {
  actorType?: string | null;
  actorId?: string | null;
  cursorBefore?: string | null;
  cursorAfter?: string | null;
}

interface StoredTokenRefreshResultMeta {
  selectedTenantsCount?: number;
  processedTenants?: number;
  failedTenants?: number;
  tokensRefreshed?: number;
}

function parseJsonObject<T extends object>(raw: string | null | undefined): Partial<T> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Partial<T>)
      : {};
  } catch {
    return {};
  }
}

function mapTokenRefreshRunRow(
  row: RawTokenRefreshRunQueryRow,
  tenantId: string,
  view: 'tenant' | 'platform'
): TokenRefreshRunSummary {
  if (row.run_status === undefined) {
    return row as unknown as TokenRefreshRunSummary;
  }
  const cursorMeta = parseJsonObject<StoredTokenRefreshCursorMeta>(row.cursor_json);
  const runResult = parseJsonObject<StoredTokenRefreshResultMeta>(row.run_result_json);
  const tenantResult = parseJsonObject<{ tokensRefreshed?: number }>(row.tenant_result_json);

  const triggerType = row.trigger_type ?? 'scheduled';
  const actorType = cursorMeta.actorType ?? null;
  const actorId = cursorMeta.actorId ?? null;
  const selectedTenantsCount = runResult.selectedTenantsCount ?? 0;
  const processedTenants = runResult.processedTenants ?? 0;
  const failedTenants = runResult.failedTenants ?? 0;
  const tokensRefreshed = runResult.tokensRefreshed ?? 0;

  if (view === 'platform') {
    return {
      id: row.id,
      trigger_type: triggerType,
      status: row.run_status,
      requested_tenant_id: row.requested_tenant_id,
      actor_type: actorType,
      actor_id: actorId,
      selected_tenants_count: selectedTenantsCount,
      processed_tenants: processedTenants,
      failed_tenants: failedTenants,
      tokens_refreshed: tokensRefreshed,
      cursor_before: cursorMeta.cursorBefore ?? null,
      cursor_after: cursorMeta.cursorAfter ?? null,
      detail_object_catalog_id: row.detail_object_catalog_id ?? null,
      error_message: row.run_error_message ?? null,
      started_at: row.started_at,
      completed_at: row.completed_at,
    };
  }

  const isOwnManualRun = row.requested_tenant_id === tenantId;
  return {
    id: row.id,
    trigger_type: triggerType,
    status: isOwnManualRun
      ? row.run_status
      : row.tenant_status === 'failed'
        ? 'failed'
        : 'completed',
    requested_tenant_id: row.requested_tenant_id,
    actor_type: actorType,
    actor_id: actorId,
    selected_tenants_count: isOwnManualRun ? selectedTenantsCount : 1,
    processed_tenants: isOwnManualRun
      ? processedTenants
      : row.tenant_status === 'completed'
        ? 1
        : 0,
    failed_tenants: isOwnManualRun ? failedTenants : row.tenant_status === 'failed' ? 1 : 0,
    tokens_refreshed: isOwnManualRun ? tokensRefreshed : (tenantResult.tokensRefreshed ?? 0),
    cursor_before: null,
    cursor_after: null,
    detail_object_catalog_id: null,
    error_message: isOwnManualRun
      ? (row.run_error_message ?? null)
      : (row.tenant_error_message ?? null),
    started_at: row.started_at,
    completed_at: row.completed_at,
  };
}

/**
 * The runs that concern `tenantId`. A run is one pass over several tenants, so what a tenant sees
 * of it is its own part: with `view: 'tenant'` the cursors (they name other tenants), the
 * detail catalog and the totals of the whole pass are left out, and the counts are the tenant's.
 * The shared configuration the run recorded (`config`) is never returned.
 */
export async function listTokenRefreshRuns(
  env: Env,
  tenantId: string,
  limit: number = 50,
  view: 'tenant' | 'platform' = 'tenant'
): Promise<TokenRefreshRunSummary[]> {
  const adapter = ensureAdminDatabaseAdapter(env, 'bridge-token-refresh-runs');
  if (!adapter) {
    return [];
  }
  const safeLimit = Math.min(Math.max(Math.floor(limit), 1), 100);
  try {
    const rows = await adapter.query<RawTokenRefreshRunQueryRow>(
      `SELECT
         r.id,
         r.current_step AS trigger_type,
         r.status AS run_status,
         r.tenant_key AS requested_tenant_id,
         r.cursor_json,
         r.result AS run_result_json,
         r.object_catalog_id AS detail_object_catalog_id,
         r.error_message AS run_error_message,
         r.started_at,
         r.completed_at,
         t.tenant_id AS tenant_run_tenant_id,
         t.status AS tenant_status,
         t.result AS tenant_result_json,
         t.error_message AS tenant_error_message
       FROM admin_jobs r
       LEFT JOIN admin_jobs t
         ON t.control_operation_id = r.id
        AND t.job_type = 'external_token_refresh_tenant_run'
        AND t.tenant_id = ?
       WHERE r.job_type = 'external_token_refresh_run'
         AND (r.tenant_key = ? OR t.tenant_id IS NOT NULL)
       ORDER BY r.started_at DESC
       LIMIT ?`,
      [tenantId, tenantId, safeLimit]
    );
    return rows.map((row) => mapTokenRefreshRunRow(row, tenantId, view));
  } catch (error) {
    log.warn('Token refresh run history unavailable', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return [];
  }
}

export function normalizeTokenRefreshConfig(
  config: Partial<TokenRefreshConfig>
): TokenRefreshConfig {
  return {
    enabled:
      typeof config.enabled === 'boolean' ? config.enabled : DEFAULT_TOKEN_REFRESH_CONFIG.enabled,
    refreshThresholdSeconds: normalizePositiveInteger(
      config.refreshThresholdSeconds,
      DEFAULT_TOKEN_REFRESH_CONFIG.refreshThresholdSeconds
    ),
    batchSize: normalizePositiveInteger(
      config.batchSize,
      DEFAULT_TOKEN_REFRESH_CONFIG.batchSize,
      MAX_TOKEN_REFRESH_BATCH_SIZE
    ),
    scheduledTenantBatchSize: normalizePositiveInteger(
      config.scheduledTenantBatchSize,
      DEFAULT_TOKEN_REFRESH_CONFIG.scheduledTenantBatchSize,
      MAX_SCHEDULED_TENANT_BATCH_SIZE
    ),
    piiShardPageSize: normalizePositiveInteger(
      config.piiShardPageSize,
      DEFAULT_TOKEN_REFRESH_CONFIG.piiShardPageSize,
      MAX_TOKEN_REFRESH_PII_SHARD_PAGE_SIZE
    ),
  };
}

function normalizePositiveInteger(value: unknown, fallback: number, max?: number): number {
  const normalized =
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
  return typeof max === 'number' ? Math.min(normalized, max) : normalized;
}

async function readTokenRefreshCursor(
  env: Env
): Promise<{ ok: true; cursor: string | null } | { ok: false; error: unknown }> {
  try {
    return { ok: true, cursor: (await env.SETTINGS?.get(TOKEN_REFRESH_TENANT_CURSOR_KEY)) ?? null };
  } catch (error) {
    return { ok: false, error };
  }
}

async function startTokenRefreshRun(
  env: Env,
  input: TokenRefreshRunStartInput
): Promise<string | null> {
  const adapter = ensureAdminDatabaseAdapter(env, 'bridge-token-refresh-runs');
  if (!adapter) {
    return null;
  }

  const runId = `etr_${crypto.randomUUID().replace(/-/g, '')}`;
  const now = Date.now();
  const actorType =
    input.actor?.actorType ??
    (input.actor?.authMethod === 'machine_access_token' ? 'machine' : null);
  const actorId = input.actor?.actorId ?? null;
  const requestedTenantId = input.requestedTenantId ?? null;
  const cursorJson = JSON.stringify({
    actorType,
    actorId,
    cursorBefore: input.cursorBefore ?? null,
    cursorAfter: null,
  });

  try {
    await adapter.execute(
      `INSERT INTO admin_jobs (
        id, tenant_id, tenant_key, job_type, status, current_step,
        config, cursor_json, created_by, created_at, updated_at, started_at
      ) VALUES (?, ?, ?, 'external_token_refresh_run', 'running', ?, ?, ?, ?, ?, ?, ?)`,
      [
        runId,
        requestedTenantId ?? 'platform',
        requestedTenantId,
        input.triggerType,
        JSON.stringify(input.config),
        cursorJson,
        actorId ?? actorType ?? 'system',
        now,
        now,
        now,
      ]
    );
    return runId;
  } catch (error) {
    log.warn('Token refresh run storage unavailable', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return null;
  }
}

async function finishTokenRefreshRun(env: Env, input: TokenRefreshRunFinishInput): Promise<void> {
  const adapter = ensureAdminDatabaseAdapter(env, 'bridge-token-refresh-runs');
  if (!adapter) {
    return;
  }

  const completedAt = Date.now();
  const status =
    input.errorMessage ||
    (input.tenantResults.length > 0 &&
      input.tenantResults.every((result) => result.status === 'failed'))
      ? 'failed'
      : input.tenantResults.some((result) => result.status === 'failed')
        ? 'partial_failure'
        : 'completed';
  const actorType =
    input.actor?.actorType ??
    (input.actor?.authMethod === 'machine_access_token' ? 'machine' : null);
  const actorId = input.actor?.actorId ?? null;

  try {
    for (const result of input.tenantResults) {
      const tenantRunId = `${input.runId}:${result.tenantId}`;
      await adapter.execute(
        `INSERT INTO admin_jobs (
          id, tenant_id, job_type, status, scope_key, control_operation_id,
          result, error_message, created_by, created_at, updated_at, started_at, completed_at
        ) VALUES (?, ?, 'external_token_refresh_tenant_run', ?, ?, ?, ?, ?, 'system', ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET
          status = excluded.status,
          result = excluded.result,
          error_message = excluded.error_message,
          started_at = excluded.started_at,
          completed_at = excluded.completed_at,
          updated_at = excluded.updated_at`,
        [
          tenantRunId,
          result.tenantId,
          result.status,
          tenantRunId,
          input.runId,
          JSON.stringify({ tokensRefreshed: result.tokensRefreshed }),
          result.errorMessage ?? null,
          result.startedAt,
          result.completedAt,
          result.startedAt,
          result.completedAt,
        ]
      );
    }

    const detailObjectCatalogId = await writeTokenRefreshDetailArtifact(env, adapter, input);
    const selectedTenantsCount = input.selectedTenants.length;
    const processedTenants = input.tenantResults.filter(
      (result) => result.status === 'completed'
    ).length;
    const failedTenants = input.tenantResults.filter((result) => result.status === 'failed').length;

    await adapter.execute(
      `UPDATE admin_jobs
       SET status = ?,
           result = ?,
           cursor_json = ?,
           object_catalog_id = ?,
           error_message = ?,
           completed_at = ?,
           updated_at = ?
       WHERE id = ?
         AND job_type = 'external_token_refresh_run'`,
      [
        status,
        JSON.stringify({
          selectedTenantsCount,
          processedTenants,
          failedTenants,
          tokensRefreshed: input.tokensRefreshed,
        }),
        JSON.stringify({
          actorType,
          actorId,
          cursorBefore: input.cursorBefore ?? null,
          cursorAfter: input.cursorAfter ?? null,
        }),
        detailObjectCatalogId,
        input.errorMessage ?? null,
        completedAt,
        completedAt,
        input.runId,
      ]
    );
  } catch (error) {
    log.warn('Failed to persist token refresh run summary', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
  }
}

async function writeTokenRefreshDetailArtifact(
  env: Env,
  adapter: DatabaseAdapter,
  input: TokenRefreshRunFinishInput
): Promise<string | null> {
  if (!env.SENSITIVE_DETAILS || !env.OBJECT_ENCRYPTION_ROOT_KEY) {
    log.warn(
      'Token refresh detail artifact unavailable: encrypted object storage is not configured'
    );
    return null;
  }

  try {
    const payload = {
      runId: input.runId,
      triggerType: input.triggerType,
      requestedTenantId: input.requestedTenantId ?? null,
      selectedTenants: input.selectedTenants,
      tenantResults: input.tenantResults,
      tokensRefreshed: input.tokensRefreshed,
      cursorBefore: input.cursorBefore ?? null,
      cursorAfter: input.cursorAfter ?? null,
      errorMessage: input.errorMessage ?? null,
      generatedAt: Date.now(),
    };
    const stored = await storeImmediateChunkedSensitiveDetailJson({
      adapter,
      bucket: env.SENSITIVE_DETAILS,
      rootKeyHex: env.OBJECT_ENCRYPTION_ROOT_KEY,
      tenantId: input.requestedTenantId ?? getDefaultTenantId(env),
      objectClass: 'operational_log_detail',
      payload,
      contentType: 'application/json',
      surface: 'external_token_refresh',
      logType: 'operational',
    });
    return stored.catalogId;
  } catch (error) {
    log.warn('Token refresh detail artifact unavailable', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return null;
  }
}

function sanitizeErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message.slice(0, 500);
  }
  return String(error).slice(0, 500);
}

// =============================================================================
// Database Types (duplicated from linked-identity-store to avoid circular deps)
// =============================================================================

interface DbLinkedIdentity {
  id: string;
  tenant_id: string;
  user_id: string;
  provider_id: string;
  provider_user_id: string;
  provider_email: string | null;
  email_verified: number;
  access_token_encrypted: string | null;
  refresh_token_encrypted: string | null;
  token_expires_at: number | null;
  raw_claims: string | null;
  profile_data: string | null;
  linked_at: number;
  last_login_at: number | null;
  updated_at: number;
}

function mapDbToLinkedIdentity(db: DbLinkedIdentity): LinkedIdentity {
  return {
    id: db.id,
    tenantId: db.tenant_id,
    userId: db.user_id,
    providerId: db.provider_id,
    providerUserId: db.provider_user_id,
    providerEmail: db.provider_email || undefined,
    emailVerified: db.email_verified === 1,
    accessTokenEncrypted: db.access_token_encrypted || undefined,
    refreshTokenEncrypted: db.refresh_token_encrypted || undefined,
    tokenExpiresAt: db.token_expires_at || undefined,
    rawClaims: db.raw_claims ? JSON.parse(db.raw_claims) : undefined,
    profileData: db.profile_data ? JSON.parse(db.profile_data) : undefined,
    linkedAt: db.linked_at,
    lastLoginAt: db.last_login_at || undefined,
    updatedAt: db.updated_at,
  };
}
