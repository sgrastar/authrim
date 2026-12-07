/**
 * Wire shapes of the backup export notice Control action. Kept free of imports so modules that
 * scripts/control-plane and scripts/tenant-backup type-check without Workers types can name them.
 */

/** The export step's "not yet": background permits opened before the notice are still open. */
export const TENANT_BACKUP_EXPORT_NOTICE_PENDING = 'backup_export_notice_pending';

export type TenantBackupExportNoticeRequest =
  | {
      action: 'arm';
      tenantId: string;
      operationId: string;
      /** How long the notice lasts unless the export renews it. */
      ttlMs: number;
      /** How long the export waits, from its first notice, for background permits to finish. */
      maxWaitMs: number;
    }
  | { action: 'clear'; tenantId: string; operationId: string };

/** `ready`: the export may admit its boundary now. A cleared notice answers `ready: true`. */
export interface TenantBackupExportNoticeResponse {
  ready: boolean;
}
