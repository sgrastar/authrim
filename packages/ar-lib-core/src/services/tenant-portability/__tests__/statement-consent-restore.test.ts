import { afterEach, describe, expect, it } from 'vitest';
import { sqliteAdapter } from '../../../repositories/__tests__/sqlite-core-schema';
import { SqliteRestoreTarget } from '../sqlite-restore-target';
import { phase8RestoreHoldReason } from '../phase8-restore-holds';
import type { SqliteDatasetInspectionPolicy } from '../sqlite-dataset-inspector';
import type { TenantBundleManifest } from '../bundle-manifest';

const closed: (() => void)[] = [];
afterEach(() => {
  for (const close of closed.splice(0)) close();
});
const portable = (row: Record<string, unknown>) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(row).map(([key, value]) => [
        key,
        value === null
          ? ['null', null]
          : typeof value === 'number'
            ? ['integer', String(value)]
            : ['text', value],
      ])
    )
  );

describe('statement consent restore target rebinding', () => {
  it.each(['empty', 'executing'])(
    'seals only a safe %s target without leaking in-flight consent operations',
    async (kind) => {
      const target = sqliteAdapter('core');
      closed.push(() => target.db.close());
      if (kind === 'executing') {
        target.db.exec(`INSERT INTO idempotency_records
          (id,tenant_id,scope,actor_id,idempotency_key,body_hash,method,path,status,created_at,updated_at,expires_at)
          VALUES('op-1','tenant-a','statement_consent','actor-1','key-1','hash-1','POST','/consent','executing',1,1,9999999999)`);
      }
      if (kind === 'empty') {
        target.db.exec(`INSERT INTO consent_statements
          (id,tenant_id,slug,is_active,definition_generation,closed_generation,created_at,updated_at)
          VALUES('retired','tenant-a','retired',0,3,2,1,1)`);
      }
      const restorer = await SqliteRestoreTarget.open({
        database: target.adapter,
        identity: {
          id: 'target',
          tenantId: 'tenant-a',
          operationId: 'import',
          resourceId: 'target-db',
          planDigest: 'a'.repeat(64),
          seedFingerprint: 'b'.repeat(64),
        },
        lease: { owner: 'restorer', fencingToken: 1, expiresAt: Date.now() + 600000 },
        now: () => Date.now(),
        authorize: async () => {},
        readSeedFingerprint: async () => 'b'.repeat(64),
      });
      if (kind === 'empty') await restorer.seal();
      else
        await expect(restorer.seal()).rejects.toThrow('statement_consent_restore_rebind_required');
      expect(
        await target.adapter.queryOne(
          "SELECT state FROM core_snapshot_boundaries WHERE boundary_kind = 'restore_target'"
        )
      ).toEqual({ state: kind === 'empty' ? 'sealed' : 'loading' });
    }
  );

  it('restores consent records and completed operations idempotently and holds executing operations', async () => {
    const source = sqliteAdapter('core');
    closed.push(() => source.db.close());
    source.db.exec(`
      INSERT INTO consent_statements(id,tenant_id,slug,is_active,definition_generation,closed_generation,created_at,updated_at)
      VALUES('stmt-1','tenant-a','privacy',1,1,0,1,1);
      INSERT INTO user_consent_records(id,tenant_id,user_id,statement_id,version_id,version,status,granted_at,created_at,updated_at)
      VALUES('rec-1','tenant-a','user-1','stmt-1',NULL,'1.0','granted',100,100,100);
      INSERT INTO idempotency_records(id,tenant_id,scope,actor_id,idempotency_key,body_hash,method,path,status,created_at,updated_at,expires_at)
      VALUES('op-done','tenant-a','statement_consent','actor-1','key-done','hash-done','POST','/consent','completed',100,100,9999999999);
    `);
    const target = sqliteAdapter('core');
    closed.push(() => target.db.close());
    target.db.exec(`
      INSERT INTO consent_statements(id,tenant_id,slug,is_active,definition_generation,closed_generation,created_at,updated_at)
      VALUES('stmt-1','tenant-a','privacy',1,1,0,1,1);
    `);
    const tables = ['user_consent_records', 'idempotency_records'];
    const policies: SqliteDatasetInspectionPolicy[] = [];
    for (const table of tables) {
      const cols = await target.adapter.query<{ name: string; pk: number }>(
        `PRAGMA table_info(${table})`
      );
      policies.push({
        dataset: {
          id: `core.${table}`,
          module: 'consent',
          kind: 'users',
          store: 'database',
          disposition: 'include',
          schemaVersion: 1,
        },
        schema: {
          table,
          columns: cols.map((c) => c.name),
          primaryKey: cols
            .filter((c) => c.pk)
            .sort((a, b) => a.pk - b.pk)
            .map((c) => c.name),
          uniqueKeys: [],
          tenantColumn: 'tenant_id',
        },
        async inspectRow() {
          return [];
        },
      });
    }
    const manifest: TenantBundleManifest = {
      formatVersion: 1,
      bundleId: 'a'.repeat(32),
      source: { tenantId: 'tenant-a', issuer: 'https://fixture.example', productVersion: '0.6.0' },
      selection: {
        settings: false,
        users: true,
        admin: false,
        artifacts: false,
        logs: { audit: false, other: true, sensitive: false, period: 'all' },
      },
      snapshotId: 'snapshot',
      boundaryUnixMs: Date.now(),
      inventoryDigestSha256: 'b'.repeat(64),
      datasets: policies.map((p) => p.dataset),
    };
    const open = (mode: 'write' | 'seal' | 'verify' = 'write') =>
      SqliteRestoreTarget.open({
        database: target.adapter,
        identity: {
          id: 'target',
          tenantId: 'tenant-a',
          operationId: 'new-import',
          resourceId: 'new-physical',
          planDigest: 'a'.repeat(64),
          seedFingerprint: 'b'.repeat(64),
        },
        lease: { owner: 'restorer', fencingToken: 1, expiresAt: Date.now() + 600000 },
        now: () => Date.now(),
        authorize: async () => {},
        readSeedFingerprint: async () => 'b'.repeat(64),
        mode,
      });
    const restorer = await open();
    for (const policy of policies) {
      const rows = await source.adapter.query<Record<string, unknown>>(
        `SELECT * FROM ${policy.schema.table} WHERE tenant_id='tenant-a'`
      );
      const encoded = rows.map(portable);
      await restorer.writeRows(policy, manifest, encoded);
      await restorer.writeRows(policy, manifest, encoded);
      await restorer.verifyRows(policy, manifest, encoded);
    }
    await restorer.seal();
    const verifier = await open('verify');
    for (const policy of policies) {
      await verifier.verifyRows(
        policy,
        manifest,
        (
          await source.adapter.query<Record<string, unknown>>(
            `SELECT * FROM ${policy.schema.table} WHERE tenant_id='tenant-a'`
          )
        ).map(portable)
      );
    }
    expect(
      phase8RestoreHoldReason(
        'core.idempotency_records',
        JSON.stringify({
          id: ['text', 'op-1'],
          method: ['text', 'POST'],
          scope: ['text', 'statement_consent'],
          status: ['text', 'executing'],
        })
      )
    ).toBe('source_consent_operation');
    expect(
      phase8RestoreHoldReason(
        'core.idempotency_records',
        JSON.stringify({
          id: ['text', 'op-done'],
          method: ['text', 'POST'],
          scope: ['text', 'statement_consent'],
          status: ['text', 'completed'],
        })
      )
    ).toBeNull();
  });
});
