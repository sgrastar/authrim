import { readCurrentStreamSql } from '../../../../../../test/helpers/migration-source.mjs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseAdapter } from '../../../db/adapter';
import {
  TENANT_BACKUP_MUTATION_PERMIT_LEASE_MS,
  TenantBackupMutationAdmission,
} from '../mutation-admission';
import {
  createTenantBackupExportNoticeClient,
  parseTenantBackupExportNoticeRequest,
  TENANT_BACKUP_EXPORT_NOTICE_CLOCK_SLACK_MS,
  TENANT_BACKUP_EXPORT_NOTICE_RETENTION_MS,
  TENANT_BACKUP_EXPORT_NOTICE_SWEEP_LIMIT,
  TenantBackupExportNotices,
} from '../export-notice';

const ENVIRONMENT = 'env-a';
const TTL = 120_000;
const WAIT = 60_000;
let db: DatabaseSync;
let adapter: Pick<DatabaseAdapter, 'queryOne' | 'execute'>;
let admission: TenantBackupMutationAdmission;
let notices: TenantBackupExportNotices;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  for (const ddl of readCurrentStreamSql(
    new URL('../../../../../../migrations/control/d1/', import.meta.url)
  ))
    db.exec(ddl);
  adapter = {
    async queryOne<T>(sql: string, params: unknown[] = []) {
      return (db.prepare(sql).get(...(params as SQLInputValue[])) as T) ?? null;
    },
    async execute(sql: string, params: unknown[] = []) {
      return {
        success: true,
        rowsAffected: Number(db.prepare(sql).run(...(params as SQLInputValue[])).changes),
      };
    },
  };
  admission = new TenantBackupMutationAdmission(adapter, ENVIRONMENT);
  notices = new TenantBackupExportNotices(adapter, ENVIRONMENT);
});
afterEach(() => db.close());

const arm = (now: number, tenantId = 'tenant-a', operationId = 'export-1') =>
  notices.arm({ tenantId, operationId, now, ttlMs: TTL, maxWaitMs: WAIT });

describe('background permits under an export notice', () => {
  it('refuses background tenant permits of the noticed tenant only, and never other permits', async () => {
    await arm(1_000);
    await expect(
      admission.acquire('tenant-a', 'background-a', 2_000, { background: true })
    ).resolves.toBe(false);
    await expect(admission.acquire('tenant-a', 'request-a', 2_000)).resolves.toBe(true);
    await expect(
      admission.acquire('tenant-b', 'background-b', 2_000, { background: true })
    ).resolves.toBe(true);
    expect(
      db
        .prepare(
          "SELECT resource_id AS id FROM control_backup_boundaries WHERE boundary_kind='mutation_permit' ORDER BY resource_id"
        )
        .all()
    ).toEqual([{ id: 'background-b' }, { id: 'request-a' }]);
  });

  it('refuses background environment permits while any tenant has a notice', async () => {
    await expect(
      admission.acquireEnvironment('background-before', 500, { background: true })
    ).resolves.toBe(true);
    await arm(1_000, 'tenant-b');
    await expect(
      admission.acquireEnvironment('background-env', 2_000, { background: true })
    ).resolves.toBe(false);
    await expect(admission.acquireEnvironment('request-env', 2_000)).resolves.toBe(true);
  });

  it('admits background permits again once the notice expires or is cleared', async () => {
    await arm(1_000);
    await expect(
      admission.acquire('tenant-a', 'during', 1_000 + TTL - 1, { background: true })
    ).resolves.toBe(false);
    await expect(
      admission.acquire('tenant-a', 'expired', 1_000 + TTL, { background: true })
    ).resolves.toBe(true);
    await arm(500_000, 'tenant-a', 'export-2');
    await expect(
      admission.acquireEnvironment('env-during', 500_001, { background: true })
    ).resolves.toBe(false);
    await notices.clear({ tenantId: 'tenant-a', operationId: 'export-2', now: 500_002 });
    await expect(
      admission.acquireEnvironment('env-cleared', 500_003, { background: true })
    ).resolves.toBe(true);
  });

  it('ignores notices of another environment', async () => {
    await new TenantBackupExportNotices(adapter, 'env-b').arm({
      tenantId: 'tenant-a',
      operationId: 'export-1',
      now: 1_000,
      ttlMs: TTL,
      maxWaitMs: WAIT,
    });
    await expect(
      admission.acquire('tenant-a', 'background', 2_000, { background: true })
    ).resolves.toBe(true);
  });
});

describe('export notice drain', () => {
  it('is ready at once when no permit is open', async () => {
    await expect(arm(1_000)).resolves.toBe(true);
  });

  it('waits for permits opened before the notice, of the tenant and of the environment scope', async () => {
    await admission.acquire('tenant-a', 'tenant-permit', 900);
    await admission.acquireEnvironment('environment-permit', 950);
    await admission.acquire('tenant-b', 'other-tenant', 960);
    await expect(arm(1_000)).resolves.toBe(false);
    await admission.complete('tenant-a', 'tenant-permit', 1_100);
    await expect(arm(1_200)).resolves.toBe(false);
    await admission.completeEnvironment('environment-permit', 1_300);
    await expect(arm(1_400)).resolves.toBe(true);
  });

  it('does not wait for user permits opened after the notice', async () => {
    await arm(1_000);
    await admission.acquire(
      'tenant-a',
      'request',
      1_000 + TENANT_BACKUP_EXPORT_NOTICE_CLOCK_SLACK_MS + 1
    );
    await expect(arm(5_000)).resolves.toBe(true);
  });

  it('admits as before once it has waited the longest wait since the notice began', async () => {
    await admission.acquire('tenant-a', 'stuck', 900);
    await expect(arm(1_000)).resolves.toBe(false);
    await expect(arm(1_000 + WAIT - 1)).resolves.toBe(false);
    await expect(arm(1_000 + WAIT)).resolves.toBe(true);
  });

  it('measures the drain from a renewal after the notice had expired', async () => {
    const short = (now: number) =>
      notices.arm({
        tenantId: 'tenant-a',
        operationId: 'export-1',
        now,
        ttlMs: 60_000,
        maxWaitMs: 300_000,
      });
    await short(1_000);
    // Expired: a background permit may open while there is no notice.
    await admission.acquire('tenant-a', 'gap', 61_010, { background: true });
    await expect(short(61_020)).resolves.toBe(false);
    expect(
      db
        .prepare(
          "SELECT created_at,armed_at,expires_at FROM control_backup_boundaries WHERE boundary_kind='export_notice'"
        )
        .get()
    ).toEqual({ created_at: 1_000, armed_at: 61_020, expires_at: 121_020 });
  });

  it('measures the longest wait from the first notice, across renewals after expiry', async () => {
    // TTL 1 minute renewed every minute and a little late: each renewal follows an expiry.
    const minute = (now: number) =>
      notices.arm({
        tenantId: 'tenant-a',
        operationId: 'export-1',
        now,
        ttlMs: 60_000,
        maxWaitMs: 120_000,
      });
    await admission.acquire('tenant-a', 'stuck', 900);
    await expect(minute(1_000)).resolves.toBe(false);
    await expect(minute(61_500)).resolves.toBe(false);
    await expect(minute(122_000)).resolves.toBe(true);
  });

  it('stops renewing the notice after the longest wait and one lifetime, so background work resumes', async () => {
    await admission.acquire('tenant-a', 'stuck', 900);
    await arm(1_000);
    // Renewed every minute while the boundary keeps failing: the expiry never passes the cap.
    for (let now = 61_000; now < 1_000 + WAIT + TTL; now += 60_000) await arm(now);
    expect(
      db
        .prepare(
          "SELECT expires_at FROM control_backup_boundaries WHERE boundary_kind='export_notice'"
        )
        .get()
    ).toEqual({
      expires_at: 1_000 + WAIT + TTL,
    });
    await expect(arm(1_000 + WAIT + TTL)).resolves.toBe(true);
    await expect(arm(1_000 + WAIT + TTL + 60_000)).resolves.toBe(true);
    expect(
      db
        .prepare(
          "SELECT expires_at FROM control_backup_boundaries WHERE boundary_kind='export_notice'"
        )
        .get()
    ).toEqual({
      expires_at: 1_000 + WAIT + TTL,
    });
    await expect(
      admission.acquire('tenant-a', 'background', 1_000 + WAIT + TTL, { background: true })
    ).resolves.toBe(true);
  });

  it('keeps the origin of an operation that keeps arming for longer than the retention', async () => {
    await admission.acquire('tenant-a', 'stuck', 900);
    await arm(1_000);
    // A boundary that keeps failing re-arms (past its life: the expiry stays); other exports'
    // clears sweep in between.
    for (const now of [43_200_000, 86_400_000, 129_600_000, 172_800_000]) {
      await expect(arm(now)).resolves.toBe(true);
      await notices.clear({ tenantId: 'tenant-z', operationId: 'other', now });
    }
    expect(
      db
        .prepare(
          "SELECT created_at,expires_at,renewed_at FROM control_backup_boundaries WHERE boundary_kind='export_notice'"
        )
        .get()
    ).toEqual({ created_at: 1_000, expires_at: 1_000 + TTL, renewed_at: 172_800_000 });
    await expect(
      admission.acquire('tenant-a', 'background', 172_800_001, { background: true })
    ).resolves.toBe(true);
  });

  it('sweeps rows nobody armed for a day from arm itself, a bounded number per call', async () => {
    for (let i = 0; i < TENANT_BACKUP_EXPORT_NOTICE_SWEEP_LIMIT + 8; i++)
      await arm(1_000, 'tenant-old', `export-${i}`);
    const count = () =>
      (
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM control_backup_boundaries WHERE boundary_kind='export_notice'"
          )
          .get() as { n: number }
      ).n;
    // Armed again a moment short of the retention: kept.
    await arm(TENANT_BACKUP_EXPORT_NOTICE_RETENTION_MS, 'tenant-new', 'export-new');
    expect(count()).toBe(TENANT_BACKUP_EXPORT_NOTICE_SWEEP_LIMIT + 9);
    const later = 1_000 + TENANT_BACKUP_EXPORT_NOTICE_RETENTION_MS;
    await arm(later, 'tenant-new', 'export-new');
    expect(count()).toBe(9);
    await arm(later + 1, 'tenant-new', 'export-new');
    expect(
      db
        .prepare(
          "SELECT operation_id FROM control_backup_boundaries WHERE boundary_kind='export_notice'"
        )
        .all()
    ).toEqual([{ operation_id: 'export-new' }]);
  });

  it('renews an unexpired notice without moving its start', async () => {
    await arm(1_000);
    await arm(30_000);
    expect(
      db
        .prepare(
          "SELECT created_at,armed_at,expires_at FROM control_backup_boundaries WHERE boundary_kind='export_notice'"
        )
        .get()
    ).toEqual({ created_at: 1_000, armed_at: 1_000, expires_at: 30_000 + TTL });
  });

  it('skips permits past the legacy lease unless strict SAML DR admission is on', async () => {
    await admission.acquire('tenant-a', 'ancient', 1_000);
    const now = 1_000 + TENANT_BACKUP_MUTATION_PERMIT_LEASE_MS + 1;
    await expect(arm(now)).resolves.toBe(true);
    const strict = new TenantBackupExportNotices(adapter, ENVIRONMENT, true);
    await expect(
      strict.arm({
        tenantId: 'tenant-a',
        operationId: 'export-2',
        now,
        ttlMs: TTL,
        maxWaitMs: WAIT,
      })
    ).resolves.toBe(false);
  });

  it('clears its own notice and rows nobody armed for a day, and leaves other notices', async () => {
    await arm(1_000, 'tenant-a', 'export-1');
    await arm(1_000, 'tenant-b', 'export-2');
    await arm(500_000, 'tenant-c', 'export-3');
    // Expired but recently armed notices stay: they hold their operation's first notice.
    await notices.clear({ tenantId: 'tenant-c', operationId: 'export-3', now: 500_001 });
    expect(
      db
        .prepare(
          "SELECT tenant_id FROM control_backup_boundaries WHERE boundary_kind='export_notice' ORDER BY tenant_id"
        )
        .all()
    ).toEqual([{ tenant_id: 'tenant-a' }, { tenant_id: 'tenant-b' }]);
    await arm(TENANT_BACKUP_EXPORT_NOTICE_RETENTION_MS, 'tenant-c', 'export-3');
    await notices.clear({
      tenantId: 'tenant-c',
      operationId: 'export-3',
      now: TENANT_BACKUP_EXPORT_NOTICE_RETENTION_MS + 1_000 + TTL,
    });
    expect(
      db
        .prepare(
          "SELECT tenant_id FROM control_backup_boundaries WHERE boundary_kind='export_notice'"
        )
        .all()
    ).toEqual([]);
    await arm(600_000, 'tenant-a', 'export-1');
    await arm(600_000, 'tenant-b', 'export-2');
    await notices.clear({ tenantId: 'tenant-a', operationId: 'export-1', now: 600_001 });
    expect(
      db
        .prepare(
          "SELECT tenant_id FROM control_backup_boundaries WHERE boundary_kind='export_notice'"
        )
        .all()
    ).toEqual([{ tenant_id: 'tenant-b' }]);
  });

  it('refuses lifetimes and waits that are not among the choices', async () => {
    await expect(
      notices.arm({ tenantId: 'tenant-a', operationId: 'x', now: 1, ttlMs: 1, maxWaitMs: WAIT })
    ).rejects.toThrow('backup_export_notice_input');
    await expect(
      notices.arm({ tenantId: 'tenant-a', operationId: 'x', now: 1, ttlMs: TTL, maxWaitMs: 5 })
    ).rejects.toThrow('backup_export_notice_input');
  });
});

describe('export notice request and client', () => {
  it('accepts exactly the arm and clear shapes', () => {
    const arm = { action: 'arm', tenantId: 't', operationId: 'o', ttlMs: TTL, maxWaitMs: WAIT };
    expect(parseTenantBackupExportNoticeRequest(arm)).toEqual(arm);
    expect(
      parseTenantBackupExportNoticeRequest({ action: 'clear', tenantId: 't', operationId: 'o' })
    ).toEqual({ action: 'clear', tenantId: 't', operationId: 'o' });
    for (const bad of [
      null,
      [],
      { ...arm, extra: 1 },
      { ...arm, ttlMs: 1 },
      { ...arm, maxWaitMs: '60000' },
      { ...arm, tenantId: '../t' },
      { action: 'clear', tenantId: 't', operationId: 'o', ttlMs: TTL },
      { action: 'drop', tenantId: 't', operationId: 'o' },
    ])
      expect(() => parseTenantBackupExportNoticeRequest(bad)).toThrow(
        'invalid_backup_export_notice_request'
      );
  });

  it('pins the operation, validates the answer, and is absent without the RPC', async () => {
    expect(
      createTenantBackupExportNoticeClient(undefined, { tenantId: 't', operationId: 'o' })
    ).toBeNull();
    expect(
      createTenantBackupExportNoticeClient({}, { tenantId: 't', operationId: 'o' })
    ).toBeNull();
    const requests: unknown[] = [];
    let answer: unknown = { ready: false };
    const client = createTenantBackupExportNoticeClient(
      {
        async tenantBackupExportNotice(request) {
          requests.push(request);
          return answer as { ready: boolean };
        },
      },
      { tenantId: 't', operationId: 'o' }
    );
    await expect(client?.arm(TTL, WAIT)).resolves.toBe(false);
    await client?.clear();
    expect(requests).toEqual([
      { action: 'arm', tenantId: 't', operationId: 'o', ttlMs: TTL, maxWaitMs: WAIT },
      { action: 'clear', tenantId: 't', operationId: 'o' },
    ]);
    answer = { ready: 'yes' };
    await expect(client?.arm(TTL, WAIT)).rejects.toThrow('backup_export_notice_rpc_invalid');
  });
});
