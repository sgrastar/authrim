/**
 * Tenant Backup Settings Category
 *
 * How a tenant backup export takes its snapshot. Platform only: the window bounds how long a
 * tenant's writes may be refused, and the export notice pauses background work of every tenant,
 * which is the operator's choice, not the tenant's.
 * API: GET/PATCH /api/admin/platform/settings/tenant-backup
 * Config Level: platform
 */

import type { CategoryMeta, SettingMeta } from '../../utils/settings-manager';

export type TenantBackupBoundaryDeadline = '5s' | '15s' | '60s';

export type TenantBackupExportNoticeTtl = 'off' | '1m' | '2m' | '5m' | '10m';
export type TenantBackupExportNoticeMaxWait = '30s' | '1m' | '2m' | '5m';

export interface TenantBackupSettings {
  'tenant_backup.boundary_deadline': TenantBackupBoundaryDeadline;
  'tenant_backup.export_notice_ttl': TenantBackupExportNoticeTtl;
  'tenant_backup.export_notice_max_wait': TenantBackupExportNoticeMaxWait;
}

export const TENANT_BACKUP_BOUNDARY_DEADLINE_KEY = 'tenant_backup.boundary_deadline';
/** The window used when nothing is saved or set in the environment (the shortest freeze). */
export const TENANT_BACKUP_DEFAULT_BOUNDARY_DEADLINE: TenantBackupBoundaryDeadline = '5s';

export const TENANT_BACKUP_EXPORT_NOTICE_TTL_KEY = 'tenant_backup.export_notice_ttl';
export const TENANT_BACKUP_EXPORT_NOTICE_MAX_WAIT_KEY = 'tenant_backup.export_notice_max_wait';
/**
 * How long an export notice stays in force when the export that wrote it stops renewing it. While
 * it is in force, background work (cron) of the tenant, and background work of the environment
 * scope, skips its writes. Short, so an export that stops does not hold background work for long.
 */
export const TENANT_BACKUP_DEFAULT_EXPORT_NOTICE_TTL: TenantBackupExportNoticeTtl = '2m';
/** How long an export waits for background writes opened before its notice to finish. */
export const TENANT_BACKUP_DEFAULT_EXPORT_NOTICE_MAX_WAIT: TenantBackupExportNoticeMaxWait = '2m';

const EXPORT_NOTICE_TTL_MS: Readonly<Record<Exclude<TenantBackupExportNoticeTtl, 'off'>, number>> =
  Object.freeze({ '1m': 60_000, '2m': 120_000, '5m': 300_000, '10m': 600_000 });
const EXPORT_NOTICE_MAX_WAIT_MS: Readonly<Record<TenantBackupExportNoticeMaxWait, number>> =
  Object.freeze({ '30s': 30_000, '1m': 60_000, '2m': 120_000, '5m': 300_000 });
/** The notice lifetimes Control accepts, in milliseconds. */
export const TENANT_BACKUP_EXPORT_NOTICE_TTLS_MS: readonly number[] = Object.freeze(
  Object.values(EXPORT_NOTICE_TTL_MS)
);
/** The drain waits Control accepts, in milliseconds. */
export const TENANT_BACKUP_EXPORT_NOTICE_MAX_WAITS_MS: readonly number[] = Object.freeze(
  Object.values(EXPORT_NOTICE_MAX_WAIT_MS)
);

const BOUNDARY_DEADLINE_MS: Readonly<Record<TenantBackupBoundaryDeadline, number>> = Object.freeze({
  '5s': 5_000,
  '15s': 15_000,
  '60s': 60_000,
});

export const TENANT_BACKUP_SETTINGS_META: Record<keyof TenantBackupSettings, SettingMeta> = {
  'tenant_backup.boundary_deadline': {
    key: 'tenant_backup.boundary_deadline',
    type: 'enum',
    default: TENANT_BACKUP_DEFAULT_BOUNDARY_DEADLINE,
    envKey: 'TENANT_BACKUP_BOUNDARY_DEADLINE',
    label: 'Backup Snapshot Window',
    description:
      "The longest a tenant backup export may hold the tenant's writes while it takes its snapshot. Writes are refused only until the snapshot is taken (usually a few seconds); the window matters when an export stops partway, when writes stay refused until it ends. Choose a longer window when exports fail with backup_boundary_not_held.",
    enum: ['5s', '15s', '60s'],
    scopes: ['platform'],
    visibility: 'admin',
  },
  'tenant_backup.export_notice_ttl': {
    key: 'tenant_backup.export_notice_ttl',
    type: 'enum',
    default: TENANT_BACKUP_DEFAULT_EXPORT_NOTICE_TTL,
    envKey: 'TENANT_BACKUP_EXPORT_NOTICE_TTL',
    label: 'Backup Notice to Background Work',
    description:
      "Before a tenant backup export takes its snapshot, it asks background work (scheduled log maintenance and other cron work) to pause its writes, so the snapshot does not wait behind them. Requests from users are never paused. This is how long the notice lasts if the export stops renewing it; background work for the tenant, and background work for the whole environment, waits at most this long. 'off' sends no notice.",
    enum: ['off', '1m', '2m', '5m', '10m'],
    scopes: ['platform'],
    visibility: 'admin',
  },
  'tenant_backup.export_notice_max_wait': {
    key: 'tenant_backup.export_notice_max_wait',
    type: 'enum',
    default: TENANT_BACKUP_DEFAULT_EXPORT_NOTICE_MAX_WAIT,
    envKey: 'TENANT_BACKUP_EXPORT_NOTICE_MAX_WAIT',
    label: 'Backup Wait for Background Work',
    description:
      'How long a tenant backup export waits, after its notice, for background writes that had already started to finish. After that it takes its snapshot as it would without a notice.',
    enum: ['30s', '1m', '2m', '5m'],
    scopes: ['platform'],
    visibility: 'admin',
  },
};

export const TENANT_BACKUP_CATEGORY_META: CategoryMeta = {
  category: 'tenant-backup',
  label: 'Tenant Backup',
  description: 'How a tenant backup export takes its snapshot',
  settings: TENANT_BACKUP_SETTINGS_META,
};

export const TENANT_BACKUP_DEFAULTS: TenantBackupSettings = {
  'tenant_backup.boundary_deadline': TENANT_BACKUP_DEFAULT_BOUNDARY_DEADLINE,
  'tenant_backup.export_notice_ttl': TENANT_BACKUP_DEFAULT_EXPORT_NOTICE_TTL,
  'tenant_backup.export_notice_max_wait': TENANT_BACKUP_DEFAULT_EXPORT_NOTICE_MAX_WAIT,
};

/** The window in milliseconds; a value that is not one of the choices reads as the default. */
export function tenantBackupBoundaryDeadlineMs(value: unknown): number {
  return typeof value === 'string' && Object.hasOwn(BOUNDARY_DEADLINE_MS, value)
    ? BOUNDARY_DEADLINE_MS[value as TenantBackupBoundaryDeadline]
    : BOUNDARY_DEADLINE_MS[TENANT_BACKUP_DEFAULT_BOUNDARY_DEADLINE];
}

/**
 * The notice lifetime in milliseconds, or null when the notice is off. A value that is not one of
 * the choices reads as the default.
 */
export function tenantBackupExportNoticeTtlMs(value: unknown): number | null {
  if (value === 'off') return null;
  return typeof value === 'string' && Object.hasOwn(EXPORT_NOTICE_TTL_MS, value)
    ? EXPORT_NOTICE_TTL_MS[value as Exclude<TenantBackupExportNoticeTtl, 'off'>]
    : EXPORT_NOTICE_TTL_MS[
        TENANT_BACKUP_DEFAULT_EXPORT_NOTICE_TTL as Exclude<TenantBackupExportNoticeTtl, 'off'>
      ];
}

/** The drain wait in milliseconds; a value that is not one of the choices reads as the default. */
export function tenantBackupExportNoticeMaxWaitMs(value: unknown): number {
  return typeof value === 'string' && Object.hasOwn(EXPORT_NOTICE_MAX_WAIT_MS, value)
    ? EXPORT_NOTICE_MAX_WAIT_MS[value as TenantBackupExportNoticeMaxWait]
    : EXPORT_NOTICE_MAX_WAIT_MS[TENANT_BACKUP_DEFAULT_EXPORT_NOTICE_MAX_WAIT];
}
