import {
  ensureDatabaseAdapter,
  getTenantEmailSettings,
  HUMAN_VERIFICATION_FLOWS,
  isHumanVerificationPluginEnabled,
  isHumanVerificationRequired,
  listEnvironmentTenantDefaultStores,
  putTenantEmailSettings,
  readHumanVerificationSelection,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import {
  decryptSecretFields,
  getPluginEncryptionKey,
  type EncryptedConfig,
} from '@authrim/ar-lib-plugin';
import {
  disableTenantBuiltinNotificationProvider,
  projectTenantNotificationProviderCredential,
  removeTenantNotificationProviderFromOrder,
} from './notification-provider-projection';
import {
  BUILTIN_HUMAN_VERIFICATION_PROVIDER_IDS,
  disableTenantHumanVerificationProvider,
  projectTenantHumanVerificationProvider,
} from './human-verification-provider-projection';

const BUILTIN_NOTIFICATION_PROVIDER_IDS = new Set(['notifier-resend', 'notifier-cloudflare']);
const SUPPORTED_PROVIDER_IDS = [
  ...BUILTIN_NOTIFICATION_PROVIDER_IDS,
  ...BUILTIN_HUMAN_VERIFICATION_PROVIDER_IDS,
] as const;
const JOB_TYPE = 'provider_reprojection';
const TENANT_JOB_TYPE = 'provider_reprojection_tenant';
const JOB_BATCH_SIZE = 10;
const JOB_LEASE_SECONDS = 120;

interface DesiredRevision {
  revision: string;
  updatedAt: number;
}

interface AdminReprojectionJobRow {
  id: string;
  tenant_key: string | null;
  control_operation_id: string | null;
  scope_key: string | null;
  status: string;
  cursor_json: string | null;
  progress: string | null;
  attempt_count: number | string;
  max_attempts: number | string;
  fencing_token: number | string;
  error_code: string | null;
  created_at: number | string;
  updated_at: number | string;
}

interface ReprojectionProgress {
  totalTenants: number;
  processedTenants: number;
  succeededTenants: number;
  skippedTenants: number;
  failedTenants: number;
}

interface ReprojectionCursor {
  cursorTenantId: string | null;
}

export interface ProviderReprojectionLogger {
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
}

export interface ProviderReprojectionSummary {
  claimed: number;
  completed: number;
  retried: number;
  superseded: number;
}

export interface ProviderReprojectionStatus {
  pluginId: string;
  revision: string;
  status: 'pending' | 'processing' | 'completed' | 'failed' | 'superseded';
  total: number;
  processed: number;
  succeeded: number;
  skipped: number;
  failed: number;
  lastErrorCode: string | null;
  updatedAt: number;
}

function revisionKey(pluginId: string): string {
  return `plugins:provider-projection:desired:${pluginId}`;
}

function safeCount(value: number | string | undefined): number {
  const parsed = typeof value === 'number' ? value : Number(value ?? 0);
  if (!Number.isSafeInteger(parsed) || parsed < 0)
    throw new Error('provider_reprojection_row_invalid');
  return parsed;
}

function parseProgress(raw: string | null): ReprojectionProgress {
  if (!raw) {
    return {
      totalTenants: 0,
      processedTenants: 0,
      succeededTenants: 0,
      skippedTenants: 0,
      failedTenants: 0,
    };
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new Error('provider_reprojection_row_invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('provider_reprojection_row_invalid');
  }
  return {
    totalTenants: safeCount(parsed.totalTenants as number | string | undefined),
    processedTenants: safeCount(parsed.processedTenants as number | string | undefined),
    succeededTenants: safeCount(parsed.succeededTenants as number | string | undefined),
    skippedTenants: safeCount(parsed.skippedTenants as number | string | undefined),
    failedTenants: safeCount(parsed.failedTenants as number | string | undefined),
  };
}

function parseCursor(raw: string | null): string | null {
  if (!raw) return null;
  let parsed: ReprojectionCursor;
  try {
    parsed = JSON.parse(raw) as ReprojectionCursor;
  } catch {
    throw new Error('provider_reprojection_row_invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('provider_reprojection_row_invalid');
  }
  if (parsed.cursorTenantId === null || parsed.cursorTenantId === undefined) return null;
  if (typeof parsed.cursorTenantId !== 'string') {
    throw new Error('provider_reprojection_row_invalid');
  }
  return parsed.cursorTenantId;
}

function resolvePluginAndRevision(row: {
  tenant_key: string | null;
  control_operation_id: string | null;
  scope_key: string | null;
}): { pluginId: string; desiredRevision: string } {
  if (row.tenant_key && row.control_operation_id) {
    return { pluginId: row.tenant_key, desiredRevision: row.control_operation_id };
  }
  if (row.scope_key) {
    const colonIdx = row.scope_key.indexOf(':');
    if (colonIdx > 0 && colonIdx < row.scope_key.length - 1) {
      return {
        pluginId: row.tenant_key ?? row.scope_key.slice(0, colonIdx),
        desiredRevision: row.control_operation_id ?? row.scope_key.slice(colonIdx + 1),
      };
    }
  }
  throw new Error('provider_reprojection_row_invalid');
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function adminAdapter(env: Env): DatabaseAdapter {
  if (!env.DB_ADMIN) throw new Error('provider_reprojection_admin_db_unavailable');
  return ensureDatabaseAdapter(env.DB_ADMIN, 'provider-reprojection-jobs');
}

async function readDesiredRevision(env: Env, pluginId: string): Promise<DesiredRevision | null> {
  const raw = await env.SETTINGS?.get(revisionKey(pluginId));
  if (!raw) return null;
  const parsed = JSON.parse(raw) as Partial<DesiredRevision>;
  if (
    typeof parsed.revision !== 'string' ||
    !/^[0-9a-f-]{36}$/u.test(parsed.revision) ||
    !Number.isSafeInteger(parsed.updatedAt) ||
    (parsed.updatedAt as number) < 1
  ) {
    throw new Error('provider_reprojection_revision_invalid');
  }
  return parsed as DesiredRevision;
}

async function readGlobalConfig(env: Env, pluginId: string): Promise<Record<string, unknown>> {
  const raw = await env.SETTINGS?.get(`plugins:config:${pluginId}`);
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('provider_reprojection_config_invalid');
  }
  const encrypted = parsed as EncryptedConfig;
  if (!encrypted._encrypted?.length) return parsed as Record<string, unknown>;
  const key = await getPluginEncryptionKey(
    env as { PLUGIN_ENCRYPTION_KEY?: string; PLUGIN_ENCRYPTION_SALT?: string }
  );
  return decryptSecretFields(encrypted, key);
}

async function ensureJob(
  _env: Env,
  adapter: DatabaseAdapter,
  pluginId: string,
  desired: DesiredRevision,
  now: number
): Promise<void> {
  const jobId = `provider-reprojection-${await sha256(`${pluginId}\0${desired.revision}`)}`;
  const scopeKey = `${pluginId}:${desired.revision}`;
  const initialProgress: ReprojectionProgress = {
    totalTenants: 0,
    processedTenants: 0,
    succeededTenants: 0,
    skippedTenants: 0,
    failedTenants: 0,
  };
  await adapter.execute(
    `INSERT INTO admin_jobs (
       id, tenant_id, tenant_key, job_type, status, scope_key, control_operation_id,
       progress, max_attempts, next_run_at, created_by, created_at, updated_at
     ) VALUES (?, 'platform', ?, ?, 'pending', ?, ?, ?, 100, ?, 'system', ?, ?)
     ON CONFLICT (id) DO NOTHING`,
    [
      jobId,
      pluginId,
      JOB_TYPE,
      scopeKey,
      desired.revision,
      JSON.stringify(initialProgress),
      now,
      now,
      now,
    ]
  );
  await adapter.execute(
    `UPDATE admin_jobs
        SET status = 'superseded', lease_owner = NULL, lease_expires_at = NULL,
            completed_at = ?, updated_at = ?
      WHERE job_type = ? AND tenant_key = ? AND control_operation_id <> ?
        AND status IN ('pending', 'processing')`,
    [now, now, JOB_TYPE, pluginId, desired.revision]
  );
}

export async function markGlobalProviderDesiredRevision(
  env: Env,
  pluginId: string,
  now = Math.floor(Date.now() / 1_000)
): Promise<string> {
  if (!SUPPORTED_PROVIDER_IDS.includes(pluginId) || !env.SETTINGS) {
    throw new Error('provider_reprojection_provider_unsupported');
  }
  const desired = { revision: crypto.randomUUID(), updatedAt: now };
  await env.SETTINGS.put(revisionKey(pluginId), JSON.stringify(desired));
  try {
    await ensureJob(env, adminAdapter(env), pluginId, desired, now);
  } catch {
    // Cron reconciles fixed provider revision keys, so a transient enqueue failure is recoverable.
  }
  return desired.revision;
}

async function pluginIsEnabled(env: Env, pluginId: string, tenantId: string): Promise<boolean> {
  const tenant = await env.SETTINGS?.get(`plugins:enabled:${pluginId}:tenant:${tenantId}`);
  if (tenant !== null && tenant !== undefined) return tenant === 'true';
  return (await env.SETTINGS?.get(`plugins:enabled:${pluginId}`)) !== 'false';
}

async function projectTenant(
  env: Env,
  pluginId: string,
  tenantId: string,
  config: Record<string, unknown>,
  revision: string
): Promise<{ status: 'applied' | 'skipped'; source: 'inherited' | 'override' }> {
  const override = await env.SETTINGS?.get(`plugins:config:${pluginId}:tenant:${tenantId}`);
  if (override !== null && override !== undefined) {
    return { status: 'skipped', source: 'override' };
  }
  // A human verification provider is on only once an admin enabled it (an unset flag is off, as
  // for the API and the servers); the email providers keep their own default (unset is on).
  const isEnabled = BUILTIN_NOTIFICATION_PROVIDER_IDS.has(pluginId)
    ? await pluginIsEnabled(env, pluginId, tenantId)
    : await isHumanVerificationPluginEnabled(env, tenantId, pluginId);
  if (BUILTIN_NOTIFICATION_PROVIDER_IDS.has(pluginId)) {
    const settings = await getTenantEmailSettings(env, tenantId);
    if (!isEnabled) {
      await disableTenantBuiltinNotificationProvider(env, {
        tenantId,
        channel: 'email',
        pluginId,
      });
      await removeTenantNotificationProviderFromOrder(env, {
        tenantId,
        channel: 'email',
        pluginId,
        operationId: `provider-reprojection-disable-${revision}-${tenantId}`,
      });
      await putTenantEmailSettings(env, tenantId, {
        strategy: 'priority_failover',
        providerOrder: settings.providerOrder.filter((candidate) => candidate !== pluginId),
      });
      return { status: 'applied', source: 'inherited' };
    }
    if (!settings.providerOrder.includes(pluginId)) {
      return { status: 'skipped', source: 'inherited' };
    }
    await projectTenantNotificationProviderCredential(env, {
      tenantId,
      channel: 'email',
      pluginId,
      config,
    });
    return { status: 'applied', source: 'inherited' };
  }

  // The selection the API and the servers use (trimmed provider, blank means the default), not
  // the raw values: a provider written as ' human-verification-cloudflare-turnstile ' is Turnstile.
  const selection = await readHumanVerificationSelection(env, tenantId);
  const selected = selection.pluginId;
  const inUse = isHumanVerificationRequired(selection, HUMAN_VERIFICATION_FLOWS);
  if (selected !== pluginId) {
    await disableTenantHumanVerificationProvider(env, {
      tenantId,
      pluginId,
      operationId: `provider-reprojection-disable-${revision}-${tenantId}`,
    });
    return { status: 'applied', source: 'inherited' };
  }
  if (!isEnabled || !inUse) {
    await disableTenantHumanVerificationProvider(env, {
      tenantId,
      pluginId,
      operationId: `provider-reprojection-disable-${revision}-${tenantId}`,
    });
    return { status: 'applied', source: 'inherited' };
  }
  await projectTenantHumanVerificationProvider(env, {
    tenantId,
    pluginId,
    config,
    operationId: `provider-reprojection-config-${revision}-${tenantId}`,
  });
  return { status: 'applied', source: 'inherited' };
}

function errorCode(error: unknown): string {
  const code = error instanceof Error ? error.message : '';
  return /^[a-z][a-z0-9_]{0,127}$/u.test(code) ? code : 'provider_reprojection_failed';
}

async function recordTenantState(
  adapter: DatabaseAdapter,
  input: {
    pluginId: string;
    tenantId: string;
    revision: string;
    source: 'inherited' | 'override';
    status: 'applied' | 'skipped' | 'failed';
    error: string | null;
    now: number;
  }
): Promise<void> {
  const id = `provider-reprojection-tenant:${input.pluginId}:${input.tenantId}`;
  const scopeKey = `${input.pluginId}:${input.tenantId}`;
  const jobStatus =
    input.status === 'applied' ? 'completed' : input.status === 'skipped' ? 'skipped' : 'failed';
  const resultJson = JSON.stringify({
    desiredRevision: input.revision,
    appliedRevision: input.status === 'applied' ? input.revision : null,
    sourceScope: input.source,
    status: input.status,
  });
  await adapter.execute(
    `INSERT INTO admin_jobs (
       id, tenant_id, tenant_key, job_type, status, scope_key, control_operation_id,
       result, error_code, created_by, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'system', ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       status = excluded.status,
       control_operation_id = excluded.control_operation_id,
       result = excluded.result,
       error_code = excluded.error_code,
       updated_at = excluded.updated_at`,
    [
      id,
      input.tenantId,
      input.pluginId,
      TENANT_JOB_TYPE,
      jobStatus,
      scopeKey,
      input.revision,
      resultJson,
      input.error,
      input.now,
      input.now,
    ]
  );
}

async function claimJob(
  adapter: DatabaseAdapter,
  job: AdminReprojectionJobRow,
  owner: string,
  now: number
): Promise<AdminReprojectionJobRow | null> {
  const claimed = await adapter.execute(
    `UPDATE admin_jobs
        SET status = 'processing', lease_owner = ?, lease_expires_at = ?,
            fencing_token = fencing_token + 1, updated_at = ?
      WHERE id = ? AND job_type = ? AND (
        (status = 'pending' AND (next_run_at IS NULL OR next_run_at <= ?)) OR
        (status = 'processing' AND lease_expires_at <= ?)
      )`,
    [owner, now + JOB_LEASE_SECONDS, now, job.id, JOB_TYPE, now, now]
  );
  if (claimed.rowsAffected !== 1) return null;
  return adapter.queryOne<AdminReprojectionJobRow>(
    `SELECT id, tenant_key, control_operation_id, scope_key, status, cursor_json,
            progress, attempt_count, max_attempts, fencing_token, error_code,
            created_at, updated_at
       FROM admin_jobs WHERE id = ? AND job_type = ? AND lease_owner = ?`,
    [job.id, JOB_TYPE, owner]
  );
}

export async function processProviderReprojectionJobs(
  env: Env,
  logger: ProviderReprojectionLogger,
  options: { now?: number; limit?: number } = {}
): Promise<ProviderReprojectionSummary> {
  const summary = { claimed: 0, completed: 0, retried: 0, superseded: 0 };
  if (!env.SETTINGS || !env.DB_ADMIN) return summary;
  const now = options.now ?? Math.floor(Date.now() / 1_000);
  const adapter = adminAdapter(env);
  for (const pluginId of SUPPORTED_PROVIDER_IDS) {
    try {
      const desired = await readDesiredRevision(env, pluginId);
      if (desired) await ensureJob(env, adapter, pluginId, desired, now);
    } catch {
      logger.warn('Provider reprojection desired state reconciliation failed', { pluginId });
    }
  }
  const due = await adapter.query<AdminReprojectionJobRow>(
    `SELECT id, tenant_key, control_operation_id, scope_key, status, cursor_json,
            progress, attempt_count, max_attempts, fencing_token, error_code,
            created_at, updated_at
       FROM admin_jobs
      WHERE job_type = ?
        AND ((status = 'pending' AND (next_run_at IS NULL OR next_run_at <= ?))
          OR (status = 'processing' AND lease_expires_at <= ?))
      ORDER BY created_at ASC LIMIT ?`,
    [JOB_TYPE, now, now, options.limit ?? 3]
  );
  for (const candidate of due) {
    const owner = `provider-reprojection-${crypto.randomUUID()}`;
    const job = await claimJob(adapter, candidate, owner, now);
    if (!job) continue;
    summary.claimed += 1;
    const fence = safeCount(job.fencing_token);
    const { pluginId, desiredRevision } = resolvePluginAndRevision(job);
    const desired = await readDesiredRevision(env, pluginId);
    if (!desired || desired.revision !== desiredRevision) {
      await adapter.execute(
        `UPDATE admin_jobs
            SET status = 'superseded', lease_owner = NULL, lease_expires_at = NULL,
                completed_at = ?, updated_at = ?
          WHERE id = ? AND job_type = ? AND lease_owner = ? AND fencing_token = ?`,
        [now, now, job.id, JOB_TYPE, owner, fence]
      );
      summary.superseded += 1;
      continue;
    }
    const prevProgress = parseProgress(job.progress);
    const prevCursor = parseCursor(job.cursor_json);
    const config = await readGlobalConfig(env, pluginId);
    const tenants = await listEnvironmentTenantDefaultStores(env, {
      afterTenantId: prevCursor ?? undefined,
      limit: JOB_BATCH_SIZE + 1,
      concurrency: 4,
      // One pass per revision: a tenant that cannot be reached now must fail the run, not be missed.
      unservableTenants: 'throw',
    });
    const batch = tenants.slice(0, JOB_BATCH_SIZE);
    let cursor = prevCursor;
    let succeeded = 0;
    let skipped = 0;
    let failure: { tenantId: string; code: string } | null = null;
    for (const tenant of batch) {
      try {
        const outcome = await projectTenant(
          env,
          pluginId,
          tenant.tenantId,
          config,
          desiredRevision
        );
        await recordTenantState(adapter, {
          pluginId,
          tenantId: tenant.tenantId,
          revision: desiredRevision,
          source: outcome.source,
          status: outcome.status,
          error: null,
          now,
        });
        cursor = tenant.tenantId;
        if (outcome.status === 'applied') succeeded += 1;
        else skipped += 1;
      } catch (error) {
        failure = { tenantId: tenant.tenantId, code: errorCode(error) };
        await recordTenantState(adapter, {
          pluginId,
          tenantId: tenant.tenantId,
          revision: desiredRevision,
          source: 'inherited',
          status: 'failed',
          error: failure.code,
          now,
        });
        break;
      }
    }
    const processedNext = prevProgress.processedTenants + succeeded + skipped;
    const cursorJson = cursor ? JSON.stringify({ cursorTenantId: cursor }) : null;
    if (failure) {
      const attempts = safeCount(job.attempt_count) + 1;
      const terminal = attempts >= safeCount(job.max_attempts);
      const nextProgress: ReprojectionProgress = {
        totalTenants: Math.max(prevProgress.totalTenants, processedNext),
        processedTenants: processedNext,
        succeededTenants: prevProgress.succeededTenants + succeeded,
        skippedTenants: prevProgress.skippedTenants + skipped,
        failedTenants: 1,
      };
      await adapter.execute(
        `UPDATE admin_jobs
            SET status = ?, cursor_json = ?, progress = ?,
                attempt_count = ?, next_run_at = ?, error_code = ?,
                lease_owner = NULL, lease_expires_at = NULL,
                completed_at = ?, updated_at = ?
          WHERE id = ? AND job_type = ? AND lease_owner = ? AND fencing_token = ?`,
        [
          terminal ? 'failed' : 'pending',
          cursorJson,
          JSON.stringify(nextProgress),
          attempts,
          terminal ? null : now + Math.min(3_600, 2 ** Math.min(attempts, 10)),
          failure.code,
          terminal ? now : null,
          now,
          job.id,
          JOB_TYPE,
          owner,
          fence,
        ]
      );
      summary.retried += terminal ? 0 : 1;
      logger.warn('Provider reprojection tenant failed', {
        pluginId,
        tenantId: failure.tenantId,
        code: failure.code,
      });
      continue;
    }
    const complete = tenants.length <= JOB_BATCH_SIZE;
    const nextProgress: ReprojectionProgress = {
      totalTenants: Math.max(prevProgress.totalTenants, processedNext),
      processedTenants: processedNext,
      succeededTenants: prevProgress.succeededTenants + succeeded,
      skippedTenants: prevProgress.skippedTenants + skipped,
      failedTenants: 0,
    };
    await adapter.execute(
      `UPDATE admin_jobs
          SET status = ?, cursor_json = ?, progress = ?,
              attempt_count = 0, next_run_at = ?, error_code = NULL,
              lease_owner = NULL, lease_expires_at = NULL,
              completed_at = ?, updated_at = ?
        WHERE id = ? AND job_type = ? AND lease_owner = ? AND fencing_token = ?`,
      [
        complete ? 'completed' : 'pending',
        cursorJson,
        JSON.stringify(nextProgress),
        complete ? null : now,
        complete ? now : null,
        now,
        job.id,
        JOB_TYPE,
        owner,
        fence,
      ]
    );
    if (complete) summary.completed += 1;
  }
  return summary;
}

export async function listProviderReprojectionStatus(
  env: Env
): Promise<ProviderReprojectionStatus[]> {
  const rows = await adminAdapter(env).query<AdminReprojectionJobRow>(
    `SELECT job.id, job.tenant_key, job.control_operation_id, job.scope_key,
            job.status, job.cursor_json, job.progress, job.attempt_count,
            job.max_attempts, job.fencing_token, job.error_code,
            job.created_at, job.updated_at
       FROM admin_jobs job
      WHERE job.job_type = ?
        AND job.id = (
          SELECT latest.id
            FROM admin_jobs latest
           WHERE latest.job_type = ?
             AND latest.tenant_key = job.tenant_key
           ORDER BY latest.created_at DESC,
                    CASE WHEN latest.status = 'superseded' THEN 1 ELSE 0 END ASC,
                    latest.updated_at DESC,
                    latest.id DESC
           LIMIT 1
        )
      ORDER BY job.tenant_key`,
    [JOB_TYPE, JOB_TYPE]
  );
  return rows.map((row) => {
    const { pluginId, desiredRevision } = resolvePluginAndRevision(row);
    const prog = parseProgress(row.progress);
    return {
      pluginId,
      revision: desiredRevision,
      status: row.status as ProviderReprojectionStatus['status'],
      total: prog.totalTenants,
      processed: prog.processedTenants,
      succeeded: prog.succeededTenants,
      skipped: prog.skippedTenants,
      failed: prog.failedTenants,
      lastErrorCode: row.error_code,
      updatedAt: safeCount(row.updated_at),
    };
  });
}
