import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { ControlEnv } from '../types';
import { controlTenantBackupExportNotice } from '../tenant-backup-export-notice';
import { controlTenantMutationPermit } from '../tenant-backup-mutation-permits';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
let sql: DatabaseSync;
let database: ControlEnv['CONTROL_DB'];

beforeEach(() => {
  sql = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
  for (const ddl of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/control/d1')))
    sql.exec(ddl);
  sql.exec('PRAGMA foreign_keys = ON');
  sql.exec(
    "INSERT INTO control_environments(environment_id,environment_name,issuer,created_at,updated_at) VALUES ('env-a','a','urn:authrim:control:env-a',1,1); INSERT INTO control_tenant_shard_assignments(environment_id,record_kind,tenant_id,data_role,residency_partition,shard_id,assignment_generation,state,isolation_policy,residency_policy_id,source_operation_id,idempotency_key,created_at,updated_at) VALUES ('env-a','placement_policy','tenant','__policy__','default','__policy__',1,'active','shared_pool','default','op-a','key-a',1,1),('env-a','placement_policy','other','__policy__','default','__policy__',1,'active','shared_pool','default','op-b','key-b',1,1)"
  );
  database = {
    prepare(statement: string) {
      return {
        bind(...params: unknown[]) {
          return {
            async first<T>() {
              return (sql.prepare(statement).get(...(params as SQLInputValue[])) as T) ?? null;
            },
            async run() {
              return {
                success: true,
                meta: {
                  changes: Number(
                    sql.prepare(statement).run(...(params as SQLInputValue[])).changes
                  ),
                },
              };
            },
          };
        },
      };
    },
  } as unknown as ControlEnv['CONTROL_DB'];
});
afterEach(() => sql.close());

const PERMIT = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const notice = (request: unknown, now: number) =>
  controlTenantBackupExportNotice({ database, environmentId: 'env-a', request, now });
const permit = (
  request: unknown,
  now: number,
  options: { scope?: 'environment'; action?: 'acquire' | 'complete' } = {}
) =>
  controlTenantMutationPermit({
    database,
    environmentId: 'env-a',
    caller: 'ar-lib-core',
    request,
    action: options.action ?? 'acquire',
    ...(options.scope ? { scope: options.scope } : {}),
    now,
  });
const ARM = { action: 'arm', tenantId: 'tenant', operationId: 'export-1', ttlMs: 120_000 };

it('refuses background permits of the noticed tenant, and environment-wide, and never others', async () => {
  await expect(notice({ ...ARM, maxWaitMs: 60_000 }, 1_000)).resolves.toEqual({ ready: true });
  await expect(
    permit({ tenantId: 'tenant', permitId: PERMIT(1), background: true }, 2_000)
  ).resolves.toEqual({ admitted: false });
  await expect(
    permit({ permitId: PERMIT(2), background: true }, 2_000, { scope: 'environment' })
  ).resolves.toEqual({ admitted: false });
  await expect(
    permit({ tenantId: 'other', permitId: PERMIT(3), background: true }, 2_000)
  ).resolves.toEqual({ admitted: true });
  // Requests that do not name the field behave as they always have.
  await expect(permit({ tenantId: 'tenant', permitId: PERMIT(4) }, 2_000)).resolves.toEqual({
    admitted: true,
  });
  await expect(permit({ permitId: PERMIT(5) }, 2_000, { scope: 'environment' })).resolves.toEqual({
    admitted: true,
  });
  await expect(
    notice({ action: 'clear', tenantId: 'tenant', operationId: 'export-1' }, 3_000)
  ).resolves.toEqual({ ready: true });
  await expect(
    permit({ tenantId: 'tenant', permitId: PERMIT(6), background: true }, 4_000)
  ).resolves.toEqual({ admitted: true });
});

it('reports not ready while permits opened before the notice are open', async () => {
  await permit({ tenantId: 'tenant', permitId: PERMIT(1), background: true }, 500);
  await expect(notice({ ...ARM, maxWaitMs: 60_000 }, 1_000)).resolves.toEqual({ ready: false });
  await permit({ tenantId: 'tenant', permitId: PERMIT(1) }, 1_500, { action: 'complete' });
  await expect(notice({ ...ARM, maxWaitMs: 60_000 }, 2_000)).resolves.toEqual({ ready: true });
});

it('accepts only true for background, and only the exact notice requests', async () => {
  for (const request of [
    { tenantId: 'tenant', permitId: PERMIT(1), background: false },
    { tenantId: 'tenant', permitId: PERMIT(1), background: 'true' },
    { tenantId: 'tenant', permitId: PERMIT(1), background: true, extra: 1 },
  ])
    await expect(permit(request, 1_000)).rejects.toThrow('invalid_backup_mutation_permit');
  await expect(
    permit({ permitId: PERMIT(1), background: 1 }, 1_000, { scope: 'environment' })
  ).rejects.toThrow('invalid_backup_mutation_permit');
  for (const request of [
    { ...ARM, maxWaitMs: 1 },
    { ...ARM, ttlMs: 7, maxWaitMs: 60_000 },
    { action: 'clear', tenantId: 'tenant' },
  ])
    await expect(notice(request, 1_000)).rejects.toThrow('invalid_backup_export_notice_request');
});

it('stores the notice under the same tenant identity as the permits', async () => {
  await notice({ ...ARM, maxWaitMs: 60_000 }, 1_000);
  const stored = sql
    .prepare(
      "SELECT tenant_id FROM control_backup_boundaries WHERE boundary_kind = 'export_notice'"
    )
    .get() as {
    tenant_id: string;
  };
  await permit({ tenantId: 'tenant', permitId: PERMIT(1) }, 2_000);
  const permitRow = sql
    .prepare(
      "SELECT tenant_id FROM control_backup_boundaries WHERE boundary_kind = 'mutation_permit'"
    )
    .get() as {
    tenant_id: string;
  };
  expect(stored.tenant_id).toMatch(/^[a-f0-9]{64}$/);
  expect(stored.tenant_id).toBe(permitRow.tenant_id);
});
