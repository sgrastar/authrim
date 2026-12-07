import {
  parseTenantBackupExportNoticeRequest,
  TenantBackupExportNotices,
  type TenantBackupExportNoticeResponse,
} from '@authrim/ar-lib-core/services/tenant-portability/export-notice';
import { controlBackupIdentity } from './tenant-backup-mutation-permits';
import type { ControlEnv } from './types';

/** Entry point must authenticate service-binding props before calling this storage executor. */
export async function controlTenantBackupExportNotice(input: {
  database: ControlEnv['CONTROL_DB'];
  environmentId: string;
  request: unknown;
  now: number;
  /** Opt-in SAML DR requires explicit completion of every admitted writer. */
  strictIncompletePermits?: boolean;
}): Promise<TenantBackupExportNoticeResponse> {
  const parsed = parseTenantBackupExportNoticeRequest(input.request);
  // The same tenant identity the permits carry, so a notice matches the tenant's permits.
  const tenant = await controlBackupIdentity(
    'authrim-mutation-tenant-v1',
    input.environmentId,
    parsed.tenantId
  );
  const database = input.database;
  const notices = new TenantBackupExportNotices(
    {
      async queryOne<T>(sql: string, params: unknown[] = []) {
        return database
          .prepare(sql)
          .bind(...params)
          .first<T>();
      },
      async execute(sql: string, params: unknown[] = []) {
        const result = await database
          .prepare(sql)
          .bind(...params)
          .run();
        return { success: result.success, rowsAffected: result.meta.changes ?? 0 };
      },
    },
    input.environmentId,
    input.strictIncompletePermits === true
  );
  if (parsed.action === 'clear') {
    await notices.clear({ tenantId: tenant, operationId: parsed.operationId, now: input.now });
    return { ready: true };
  }
  return {
    ready: await notices.arm({
      tenantId: tenant,
      operationId: parsed.operationId,
      now: input.now,
      ttlMs: parsed.ttlMs,
      maxWaitMs: parsed.maxWaitMs,
    }),
  };
}
