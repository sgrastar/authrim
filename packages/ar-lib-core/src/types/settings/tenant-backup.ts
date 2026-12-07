/**
 * Tenant Backup Settings Category
 *
 * How a tenant backup export takes its snapshot. Platform only: the window bounds how long a
 * tenant's writes may be refused, which is the operator's choice, not the tenant's.
 * API: GET/PATCH /api/admin/platform/settings/tenant-backup
 * Config Level: platform
 */

import type { CategoryMeta, SettingMeta } from '../../utils/settings-manager';

export type TenantBackupBoundaryDeadline = '5s' | '15s' | '60s';

export interface TenantBackupSettings {
  'tenant_backup.boundary_deadline': TenantBackupBoundaryDeadline;
}

export const TENANT_BACKUP_BOUNDARY_DEADLINE_KEY = 'tenant_backup.boundary_deadline';
/** The window used when nothing is saved or set in the environment (the shortest freeze). */
export const TENANT_BACKUP_DEFAULT_BOUNDARY_DEADLINE: TenantBackupBoundaryDeadline = '5s';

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
};

export const TENANT_BACKUP_CATEGORY_META: CategoryMeta = {
  category: 'tenant-backup',
  label: 'Tenant Backup',
  description: 'How a tenant backup export takes its snapshot',
  settings: TENANT_BACKUP_SETTINGS_META,
};

export const TENANT_BACKUP_DEFAULTS: TenantBackupSettings = {
  'tenant_backup.boundary_deadline': TENANT_BACKUP_DEFAULT_BOUNDARY_DEADLINE,
};

/** The window in milliseconds; a value that is not one of the choices reads as the default. */
export function tenantBackupBoundaryDeadlineMs(value: unknown): number {
  return typeof value === 'string' && Object.hasOwn(BOUNDARY_DEADLINE_MS, value)
    ? BOUNDARY_DEADLINE_MS[value as TenantBackupBoundaryDeadline]
    : BOUNDARY_DEADLINE_MS[TENANT_BACKUP_DEFAULT_BOUNDARY_DEADLINE];
}
