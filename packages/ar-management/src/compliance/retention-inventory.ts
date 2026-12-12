/**
 * How long each kind of data is kept for a tenant, read from what actually decides it.
 *
 * Retention is not one policy: audit logs follow the audit profile (or a logging destination,
 * or the tenant's PII config), tokens and sessions simply expire, the lookup directory has its
 * own policy, and some data is removed by a scheduled task. Each category says what keeps it,
 * where an admin changes that, and what removes the data, so the compliance view never shows a
 * value nothing enforces. Values that cannot be read throw (the API answers 503); nothing here
 * falls back to a default the runtime would not use.
 */
import {
  ensureDatabaseAdapter,
  resolveAccountTombstonePolicy,
  resolveEffectiveSettings,
  resolvePlatformSettingsWithSources,
  resolveTenantAuditProfileFromEnv,
  type AuditProfile,
  resolveTenantAuditRetentionFromEnv,
  readTenantSessionSettingsStrict,
  loadTenantProfileStrict,
  sessionExtensionPolicyFromSettings,
  sessionTtlFromSettings,
  SESSION_TTL_DEFINITIONS,
  type AuditRetentionSource,
  type DatabaseAdapter,
  type Env,
  type SessionTtlContext,
} from '@authrim/ar-lib-core';
import {
  diagnosticRetentionDays,
  getScheduledMaintenanceTaskView,
  type ScheduledMaintenanceTaskId,
} from '../r2-storage-maintenance';
import { readTenantRetentionRuns, type TenantRetentionRun } from '../retention-tenant-runs';
import { REPORT_EXPIRY_DAYS } from './reports';

export type RetentionCategoryId =
  | 'audit_events'
  | 'audit_pii'
  | 'check_api_audit'
  | 'user_tombstones'
  | 'compliance_reports'
  | 'lookup_directory'
  | 'diagnostic_logs'
  | 'sessions'
  | 'refresh_tokens'
  | 'authorization_codes'
  | 'access_tokens';

export const RETENTION_CATEGORY_IDS: readonly RetentionCategoryId[] = [
  'audit_events',
  'audit_pii',
  'check_api_audit',
  'user_tombstones',
  'compliance_reports',
  'lookup_directory',
  'diagnostic_logs',
  'sessions',
  'refresh_tokens',
  'authorization_codes',
  'access_tokens',
];

/** What decides the retention. */
export type RetentionSource =
  | { kind: 'setting'; category: string; key: string; level: 'tenant' | 'platform' }
  | { kind: 'session_settings'; keys: string[] }
  | { kind: 'audit'; from: AuditRetentionSource }
  | { kind: 'lookup_policy' }
  /** A default each record may differ from (set when the record is made). */
  | { kind: 'default' };

/** Where an admin changes it. */
export type RetentionEdit =
  | { kind: 'settings'; category: string; key: string; level: 'tenant' | 'platform' }
  | { kind: 'session_settings' }
  | { kind: 'audit_pii_config' }
  | { kind: 'audit_profile' }
  /** The audit storage routing rules (a rule sets this retention for the tenant's writes). */
  | { kind: 'audit_routing_rules' }
  | { kind: 'lookup_directory' }
  | { kind: 'none' };

/** What removes the data once it is past its retention. */
export type RetentionDeletion =
  | {
      kind: 'scheduled_task';
      task: ScheduledMaintenanceTaskId;
      enabled: boolean;
      disabled_reason: string | null;
      status: string;
      last_started_at: number | null;
      last_completed_at: number | null;
      last_error_code: string | null;
      next_run_at: number | null;
      /** When the task last ran for this tenant (a run covers only some tenants). */
      tenant_last_run: TenantRetentionRun | null;
    }
  /** Kept with an expiry by the store that holds it (Durable Objects); gone when it expires. */
  | { kind: 'expiry' }
  /** Not kept: a signed token is valid until it expires and nothing stores it. */
  | { kind: 'not_stored' }
  /** Kept past expiry: nothing removes it once it expires (refresh token families). */
  | { kind: 'not_deleted'; reason: 'expired_refresh_families_kept' }
  /**
   * Nothing removes it yet: the lookup directory policy is projected to Control (`projection`),
   * but no purge acts on it.
   */
  | {
      kind: 'not_deleted';
      reason: 'lookup_purge_not_available';
      projection: 'current' | 'pending';
    };

export interface RetentionCategory {
  id: RetentionCategoryId;
  retention: { value: number; unit: 'days' | 'seconds' };
  source: RetentionSource;
  edit: RetentionEdit;
  deletion: RetentionDeletion;
  /**
   * When the value is a default that something more specific can change: a logging route
   * (by event category or app), an app's own token settings, or the sign-in method.
   */
  varies: 'by_route' | 'by_app' | 'by_sign_in_method' | 'by_request' | null;
  /** A limit below the setting that applies instead (the tenant profile's token lifetime). */
  cap?: { kind: 'tenant_profile'; seconds: number };
  /** Records kept now and those past their retention; null when they cannot be counted here. */
  counts: { total: number; expired: number } | null;
  counts_unavailable_reason?: string;
  /**
   * For sessions: an active session can be extended by `per_refresh_seconds` at a time, up to
   * `absolute_limit_seconds` from sign-in (null: nothing bounds it). Absent when extension is off.
   */
  extension?: { per_refresh_seconds: number; absolute_limit_seconds: number | null };
  /**
   * Per sign-in method, for sessions: the settings that set it (`key`), or a lifetime fixed in
   * code (`fixed: true`; `key` names the sign-in path).
   */
  breakdown?: Array<{ key: string; seconds: number; fixed?: boolean }>;
  /**
   * For audit logs: a copy also goes to an archive (R2). The deletion above covers the primary
   * store only; Authrim deletes nothing from the archive (an R2 lifecycle rule set outside
   * Authrim may).
   */
  archive?: { deletion: 'not_deleted' };
}

export interface RetentionInventoryInput {
  env: Env;
  tenantId: string;
  /** The tenant's default core database (audit hot query aside). */
  coreAdapter: DatabaseAdapter;
  /** The tenant's PII stores (deleted users' tombstones). */
  piiAdapters: DatabaseAdapter[];
  /** Skip the record counts (the categories list does not need them). */
  withCounts?: boolean;
  /** The tenant's audit profile read strictly, when the caller has it (else read here). */
  auditProfile?: AuditProfile;
  now?: number;
}

const DAY_SECONDS = 24 * 60 * 60;
/** The most one session refresh extends a session by (ar-auth session-management.ts). */
const SESSION_REFRESH_MAX_SECONDS = DAY_SECONDS;
/** Sign-in paths whose sessions have a lifetime fixed in code, not set by session settings. */
// External IdP and SAML sign-in and a session made for an RP take session.default_ttl.
const FIXED_SESSION_LIFETIMES: ReadonlyArray<{ key: string; seconds: number; fixed: true }> = [
  // ar-bridge handlers/handoff.ts
  { key: 'session_handoff', seconds: 60 * 60, fixed: true },
];
const LOOKUP_RETENTION_MIN_DAYS = 30;
const LOOKUP_RETENTION_MAX_DAYS = 3650;

function positiveInteger(value: unknown, what: string): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  throw new Error(`retention_inventory_invalid_${what}`);
}

function sumCounts(rows: Array<{ total: number | null; expired: number | null } | null>): {
  total: number;
  expired: number;
} {
  let total = 0;
  let expired = 0;
  for (const row of rows) {
    total += Number(row?.total ?? 0);
    expired += Number(row?.expired ?? 0);
  }
  return { total, expired };
}

async function scheduledTask(
  env: Env,
  task: ScheduledMaintenanceTaskId,
  now: number,
  tenantRun: TenantRetentionRun | null
): Promise<RetentionDeletion> {
  const view = await getScheduledMaintenanceTaskView(env, task, now);
  return {
    kind: 'scheduled_task',
    task,
    enabled: view.enabled,
    disabled_reason: view.disabledReason,
    status: view.status,
    last_started_at: view.lastStartedAt,
    last_completed_at: view.lastCompletedAt,
    last_error_code: view.lastErrorCode,
    next_run_at: view.nextRunAt,
    tenant_last_run: tenantRun,
  };
}

function auditEdit(from: AuditRetentionSource): RetentionEdit {
  if (from === 'delivery_plan') return { kind: 'audit_routing_rules' };
  if (from === 'audit_profile') return { kind: 'audit_profile' };
  return { kind: 'audit_pii_config' };
}

async function lookupPolicy(adapter: DatabaseAdapter, tenantId: string) {
  const tenantRow = await adapter.queryOne<{
    lookup_retention_policy_json: string | null;
  }>('SELECT lookup_retention_policy_json FROM tenants WHERE id = ?', [tenantId], {
    consistencyClass: 'primary_required',
  });
  let row: { retention_days: number; policy_generation: number } | null = null;
  if (tenantRow?.lookup_retention_policy_json) {
    try {
      const parsed = JSON.parse(tenantRow.lookup_retention_policy_json) as {
        retention_days?: unknown;
        policy_generation?: unknown;
      };
      if (parsed.retention_days !== undefined) {
        row = {
          retention_days: Number(parsed.retention_days),
          policy_generation: Number(parsed.policy_generation ?? 1),
        };
      }
    } catch {
      throw new Error('retention_inventory_invalid_lookup_policy');
    }
  }
  // A tenant without a row has the table's default (180 days), as the purge does.
  const days = row ? Number(row.retention_days) : 180;
  if (
    !Number.isSafeInteger(days) ||
    days < LOOKUP_RETENTION_MIN_DAYS ||
    days > LOOKUP_RETENTION_MAX_DAYS
  ) {
    throw new Error('retention_inventory_invalid_lookup_policy');
  }
  // The policy in effect is projected once a projection of its generation succeeded; older
  // generations left pending are superseded.
  const projected = row
    ? await adapter.queryOne<{ projected: number }>(
        `SELECT COUNT(*) AS projected FROM core_event_outbox
          WHERE tenant_id = ? AND outbox_kind = 'lookup_retention_projection'
            AND route_generation = ? AND status = 'succeeded'`,
        [tenantId, Number(row.policy_generation)],
        { consistencyClass: 'primary_required' }
      )
    : null;
  return { days, projectionPending: row !== null && Number(projected?.projected ?? 0) === 0 };
}

/** Every category, in RETENTION_CATEGORY_IDS order. */
export async function buildRetentionInventory(
  input: RetentionInventoryInput
): Promise<RetentionCategory[]> {
  const { env, tenantId, coreAdapter, piiAdapters } = input;
  const now = input.now ?? Date.now();
  const withCounts = input.withCounts !== false;
  // One strict read of the profile for the retention and the counts, so they agree.
  const auditProfile =
    input.auditProfile ?? (await resolveTenantAuditProfileFromEnv(env, tenantId, { strict: true }));

  const [audit, checkAudit, diagnostic, oauth, sessionSettings, lookup, tenantProfile, tombstones] =
    await Promise.all([
      resolveTenantAuditRetentionFromEnv(env, tenantId, { auditProfile }),
      // Not the runtime cache: an admin sees a change as soon as it is saved.
      resolvePlatformSettingsWithSources(env, 'check-api-audit', { fresh: true }),
      resolveEffectiveSettings(env, 'diagnostic-logging', { tenantId, fresh: true }),
      resolveEffectiveSettings(env, 'oauth', { tenantId, fresh: true }),
      readTenantSessionSettingsStrict(env, tenantId),
      lookupPolicy(coreAdapter, tenantId),
      // Its max_token_ttl_seconds caps every access token issued for the tenant.
      loadTenantProfileStrict(env.AUTHRIM_CONFIG, env, tenantId),
      resolveAccountTombstonePolicy(env, tenantId, { fresh: true }),
    ]);
  // Whole days: a write adds them to the calendar date, dropping any fraction.
  const auditEventDays = positiveInteger(audit.event.days, 'audit_event_retention_days');
  const auditPiiDays = positiveInteger(audit.pii.days, 'audit_pii_retention_days');
  const auditArchive = (archived: boolean) =>
    archived ? { archive: { deletion: 'not_deleted' as const } } : {};
  const checkAuditDays = positiveInteger(
    checkAudit.values['audit.check_api_retention_days'],
    'check_api_retention_days'
  );
  // As the cleanup applies it (fractions of a day included, within 1 to 3650 days).
  const rawDiagnosticDays = diagnostic['diagnostic-logging.retention_days'];
  if (
    rawDiagnosticDays !== undefined &&
    rawDiagnosticDays !== null &&
    (typeof rawDiagnosticDays !== 'number' || !Number.isFinite(rawDiagnosticDays))
  ) {
    throw new Error('retention_inventory_invalid_diagnostic_retention_days');
  }
  const diagnosticDays = diagnosticRetentionDays(rawDiagnosticDays);

  const tenantRuns = await readTenantRetentionRuns(env, tenantId);
  const [auditTask, checkAuditTask, tombstoneTask, diagnosticTask, reportTask] = await Promise.all([
    scheduledTask(env, 'audit_retention', now, tenantRuns.audit_retention ?? null),
    scheduledTask(env, 'audit_retention', now, tenantRuns.audit_retention ?? null),
    scheduledTask(
      env,
      'user_tombstone_retention',
      now,
      tenantRuns.user_tombstone_retention ?? null
    ),
    scheduledTask(env, 'audit_retention', now, tenantRuns.audit_retention ?? null),
    scheduledTask(
      env,
      'compliance_report_retention',
      now,
      tenantRuns.compliance_report_retention ?? null
    ),
  ]);

  const [eventCounts, checkAuditCounts, tombstoneCounts, reportCounts] = withCounts
    ? await Promise.all([
        Promise.resolve(null),
        // The authorized reader omits expired rows. Physical expired counts require separate metadata.
        Promise.resolve(null),
        Promise.all(
          piiAdapters.map((adapter) =>
            adapter.queryOne<{ total: number; expired: number }>(
              `SELECT COUNT(*) AS total, SUM(CASE WHEN retention_until < ? THEN 1 ELSE 0 END) AS expired
                 FROM pii_erasure_tombstones
                WHERE tenant_id = ? AND erasure_kind = 'tombstone'`,
              [now, tenantId]
            )
          )
        ).then(sumCounts),
        // Reports whose file is kept now (as the retention task finds them: completed, or never
        // completed with a file left), and those past their time.
        (env.DB_ADMIN
          ? ensureDatabaseAdapter(env.DB_ADMIN, 'retention-inventory-admin')
          : coreAdapter
        )
          .queryOne<{ total: number; expired: number }>(
            `SELECT COUNT(*) AS total,
                    CAST(COALESCE(SUM(CASE WHEN expires_at <= ? THEN 1 ELSE 0 END), 0) AS BIGINT) AS expired
               FROM admin_jobs
              WHERE tenant_id = ? AND job_type = 'compliance_report'
                AND status IN ('completed', 'generating', 'failed')
                AND (object_catalog_id IS NOT NULL OR result_object_key IS NOT NULL)`,
            [now, tenantId]
          )
          .then((row) => sumCounts([row])),
      ])
    : [null, null, null, null];

  const sessionBreakdown: Array<{ key: string; seconds: number; fixed?: boolean }> = [
    ...(Object.keys(SESSION_TTL_DEFINITIONS) as SessionTtlContext[]).map((context) => {
      const ttl = sessionTtlFromSettings(env, sessionSettings, context);
      return { key: ttl.key, seconds: ttl.seconds };
    }),
    ...FIXED_SESSION_LIFETIMES,
  ];
  const sessionExtension = sessionExtensionPolicyFromSettings(env, sessionSettings);

  const oauthSeconds = (key: string) => positiveInteger(oauth[key], key.replace('oauth.', ''));
  const oauthCategory = (
    id: RetentionCategoryId,
    key: string,
    deletion: RetentionDeletion,
    capSeconds?: number
  ): RetentionCategory => {
    const configured = oauthSeconds(key);
    const capped = capSeconds !== undefined && capSeconds < configured;
    return {
      id,
      retention: { value: capped ? capSeconds : configured, unit: 'seconds' },
      source: { kind: 'setting', category: 'oauth', key, level: 'tenant' },
      edit: { kind: 'settings', category: 'oauth', key, level: 'tenant' },
      deletion,
      varies: 'by_app',
      counts: null,
      ...(capped ? { cap: { kind: 'tenant_profile' as const, seconds: capSeconds } } : {}),
    };
  };

  return [
    {
      id: 'audit_events',
      retention: { value: auditEventDays, unit: 'days' },
      source: { kind: 'audit', from: audit.event.source },
      edit: auditEdit(audit.event.source),
      deletion: auditTask,
      varies: audit.event.variesByRoute ? 'by_route' : null,
      counts: eventCounts,
      counts_unavailable_reason: 'iceberg_physical_expired_counts_unavailable',
      ...auditArchive(audit.event.archived),
    },
    {
      id: 'audit_pii',
      retention: { value: auditPiiDays, unit: 'days' },
      source: { kind: 'audit', from: audit.pii.source },
      edit: auditEdit(audit.pii.source),
      deletion: auditTask,
      varies: audit.pii.variesByRoute ? 'by_route' : null,
      counts: null,
      ...auditArchive(audit.pii.archived),
    },
    {
      id: 'check_api_audit',
      retention: { value: checkAuditDays, unit: 'days' },
      source: {
        kind: 'setting',
        category: 'check-api-audit',
        key: 'audit.check_api_retention_days',
        level: 'platform',
      },
      edit: {
        kind: 'settings',
        category: 'check-api-audit',
        key: 'audit.check_api_retention_days',
        level: 'platform',
      },
      deletion: checkAuditTask,
      varies: null,
      counts: checkAuditCounts,
      counts_unavailable_reason: 'iceberg_physical_expired_counts_unavailable',
    },
    {
      id: 'user_tombstones',
      // New tombstones get this retention unless the deletion asks for another.
      retention: { value: tombstones.retentionDays, unit: 'days' },
      source: {
        kind: 'setting',
        category: 'account-lifecycle',
        key: 'account-lifecycle.deletion.tombstone_retention_days',
        level: 'tenant',
      },
      edit: {
        kind: 'settings',
        category: 'account-lifecycle',
        key: 'account-lifecycle.deletion.tombstone_retention_days',
        level: 'tenant',
      },
      deletion: tombstoneTask,
      // An erasure request may set its own retention; each tombstone keeps its retention_until.
      varies: 'by_request',
      counts: tombstoneCounts,
    },
    {
      id: 'compliance_reports',
      retention: { value: REPORT_EXPIRY_DAYS, unit: 'days' },
      source: { kind: 'default' },
      edit: { kind: 'none' },
      deletion: reportTask,
      varies: null,
      counts: reportCounts,
    },
    {
      id: 'lookup_directory',
      retention: { value: lookup.days, unit: 'days' },
      source: { kind: 'lookup_policy' },
      edit: { kind: 'lookup_directory' },
      deletion: {
        kind: 'not_deleted',
        reason: 'lookup_purge_not_available',
        projection: lookup.projectionPending ? 'pending' : 'current',
      },
      varies: null,
      counts: null,
    },
    {
      id: 'diagnostic_logs',
      retention: { value: diagnosticDays, unit: 'days' },
      source: {
        kind: 'setting',
        category: 'diagnostic-logging',
        key: 'diagnostic-logging.retention_days',
        level: 'tenant',
      },
      edit: {
        kind: 'settings',
        category: 'diagnostic-logging',
        key: 'diagnostic-logging.retention_days',
        level: 'tenant',
      },
      deletion: diagnosticTask,
      varies: null,
      counts: null,
    },
    {
      id: 'sessions',
      retention: {
        value: Math.max(...sessionBreakdown.map((entry) => entry.seconds)),
        unit: 'seconds',
      },
      source: {
        kind: 'session_settings',
        keys: sessionBreakdown.filter((entry) => !entry.fixed).map((entry) => entry.key),
      },
      edit: { kind: 'session_settings' },
      deletion: { kind: 'expiry' },
      varies: 'by_sign_in_method',
      counts: null,
      // POST /api/sessions/refresh extends by up to a day each time (unless
      // session.refresh_default turns it off), never past session.max_ttl from sign-in.
      ...(sessionExtension.enabled
        ? {
            extension: {
              per_refresh_seconds: SESSION_REFRESH_MAX_SECONDS,
              absolute_limit_seconds: Math.floor(sessionExtension.maxLifetimeMs / 1000),
            },
          }
        : {}),
      breakdown: sessionBreakdown,
    },
    // A family ends its validity at expiry but its record stays until it is rotated or revoked.
    oauthCategory('refresh_tokens', 'oauth.refresh_token_expiry', {
      kind: 'not_deleted',
      reason: 'expired_refresh_families_kept',
    }),
    oauthCategory('authorization_codes', 'oauth.auth_code_ttl', { kind: 'expiry' }),
    oauthCategory(
      'access_tokens',
      'oauth.access_token_expiry',
      { kind: 'not_stored' },
      tenantProfile.max_token_ttl_seconds
    ),
  ];
}
