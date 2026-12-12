import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import type { TenantBundleManifest } from '@authrim/ar-lib-core/services/tenant-portability/bundle-manifest';
import type { TenantBackupRequestIntent } from '@authrim/ar-lib-core/services/tenant-portability/operation-request';
import { DatabaseSync, type SQLiteDatabase, type SQLInputValue } from './test-sqlite';
import { readTenantBackupExportReceipt } from '../tenant-backup-export-receipt';

const opened: SQLiteDatabase[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
function fixture(count = 2) {
  const db = new DatabaseSync(':memory:');
  opened.push(db);
  db.exec(`
    CREATE TABLE tenant_backup_operations(
      id TEXT,tenant_id TEXT,kind TEXT,state TEXT,phase TEXT,request_digest TEXT,
      published_attempt_id TEXT,publication_expires_at INTEGER,publication_json TEXT
    );
    CREATE TABLE tenant_backup_artifacts(
      id TEXT,tenant_id TEXT,artifact_kind TEXT,operation_id TEXT,parent_artifact_id TEXT,
      state TEXT,part_count INTEGER,byte_count INTEGER,payload_text TEXT,checksum_sha256 TEXT,
      ordinal INTEGER,secondary_ordinal INTEGER
    );
    CREATE TABLE tenant_backup_operation_datasets(
      id TEXT,tenant_id TEXT,operation_id TEXT,entry_kind TEXT,state TEXT,
      digest_sha256 TEXT,secondary_digest_sha256 TEXT
    );
  `);
  db.prepare('INSERT INTO tenant_backup_operations VALUES(?,?,?,?,?,?,?,?,?)').run(
    'operation-a',
    'tenant-a',
    'export',
    'ready',
    'export_complete',
    'request-a',
    'attempt-a',
    1000,
    JSON.stringify({ attempt_id: 'attempt-a', published_at: 100, expires_at: 1000 })
  );
  const intent: TenantBackupRequestIntent = {
    version: 1,
    kind: 'export',
    inputs: [],
    source: { tenantId: 'tenant-a', issuer: 'https://idp.example.test', productVersion: '0.4.2' },
    selection: {
      settings: true,
      users: true,
      admin: false,
      artifacts: false,
      logs: { audit: false, other: false, sensitive: false, period: 'all' },
    },
  };
  const manifest: TenantBundleManifest = {
    formatVersion: 1,
    bundleId: 'a'.repeat(32),
    source: intent.source,
    snapshotId: 'snapshot-a',
    boundaryUnixMs: 99,
    inventoryDigestSha256: 'b'.repeat(64),
    selection: intent.selection,
    datasets: [
      {
        id: 'core.users',
        module: 'users',
        kind: 'users',
        store: 'database',
        schemaVersion: 1,
        disposition: 'include',
      },
    ],
  };
  const initialJson = JSON.stringify(manifest);
  db.prepare('INSERT INTO tenant_backup_artifacts VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(
    'attempt-a',
    'tenant-a',
    'export_attempt',
    'operation-a',
    null,
    'sealed',
    count,
    count * 7,
    initialJson,
    hash(initialJson),
    null,
    null
  );
  function saveManifest() {
    const json = JSON.stringify(manifest);
    db.prepare(
      "UPDATE tenant_backup_artifacts SET payload_text=?,checksum_sha256=? WHERE id='attempt-a' AND artifact_kind='export_attempt'"
    ).run(json, hash(json));
  }
  saveManifest();
  db.prepare('INSERT INTO tenant_backup_operation_datasets VALUES(?,?,?,?,?,?,?)').run(
    'execution_inventory_head:operation-a',
    'tenant-a',
    'operation-a',
    'execution_inventory_head',
    'sealed',
    manifest.inventoryDigestSha256,
    'request-a'
  );
  for (let ordinal = 0; ordinal < count; ordinal++)
    db.prepare('INSERT INTO tenant_backup_artifacts VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(
      `export_part:attempt-a:${ordinal}`,
      'tenant-a',
      'export_part',
      'operation-a',
      'attempt-a',
      'sealed',
      null,
      7,
      null,
      hash(String(ordinal)),
      ordinal,
      1
    );
  const queryCalls = vi.fn();
  const database: Pick<DatabaseAdapter, 'query' | 'queryOne'> = {
    async query<T>(sql: string, params?: unknown[]) {
      queryCalls(sql, params);
      return db.prepare(sql).all(...((params ?? []) as SQLInputValue[])) as T[];
    },
    async queryOne<T>(sql: string, params?: unknown[]) {
      return (db.prepare(sql).get(...((params ?? []) as SQLInputValue[])) ?? null) as T | null;
    },
  };
  const input = {
    database,
    tenantId: 'tenant-a',
    operationId: 'operation-a',
    intent,
    now: () => 200,
    signal: new AbortController().signal,
  };
  return {
    db,
    database,
    queryCalls,
    input,
    intent,
    manifest,
    saveManifest,
    read: () => readTenantBackupExportReceipt(input),
  };
}

describe('authenticated publication receipt metadata', () => {
  it('uses sealed server metadata with exact ordered concatenated download boundaries and bounded pages', async () => {
    const f = fixture(130);
    const receipt = await f.read();
    expect(receipt.receipt.parts).toEqual(
      Array.from({ length: 130 }, (_, i) => ({ size: 7, sha256: hash(String(i)) }))
    );
    expect(receipt).toMatchObject({
      formatVersion: 1,
      operationId: 'operation-a',
      expiresAt: 1000,
      byteCount: 910,
      boundaryUnixMs: 99,
      selection: f.intent.selection,
      datasets: f.manifest.datasets,
      receipt: { source: f.intent.source, bundleId: f.manifest.bundleId },
    });
    expect(f.queryCalls).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(receipt)).not.toMatch(/attempt-a|request-a|object_key|manifest_json/);
  });
  it.each([
    "UPDATE tenant_backup_operations SET state='running'",
    "UPDATE tenant_backup_operations SET phase='prepare'",
    "UPDATE tenant_backup_operations SET publication_expires_at=200,publication_json='{\"attempt_id\":\"attempt-a\",\"published_at\":100,\"expires_at\":200}'",
    "UPDATE tenant_backup_operations SET publication_json='{\"attempt_id\":\"attempt-a\",\"published_at\":201,\"expires_at\":1000}'",
    "UPDATE tenant_backup_artifacts SET state='writing' WHERE artifact_kind='export_attempt'",
    "UPDATE tenant_backup_artifacts SET operation_id='other-operation' WHERE artifact_kind='export_attempt'",
    "UPDATE tenant_backup_operation_datasets SET state='building' WHERE entry_kind='execution_inventory_head'",
    "UPDATE tenant_backup_operation_datasets SET secondary_digest_sha256='other-request' WHERE entry_kind='execution_inventory_head'",
    "UPDATE tenant_backup_operation_datasets SET digest_sha256='cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc' WHERE entry_kind='execution_inventory_head'",
    "UPDATE tenant_backup_artifacts SET checksum_sha256='cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc' WHERE artifact_kind='export_attempt'",
    "UPDATE tenant_backup_artifacts SET secondary_ordinal=0 WHERE artifact_kind='export_part' AND ordinal=0",
    "DELETE FROM tenant_backup_artifacts WHERE artifact_kind='export_part' AND ordinal=0",
    "UPDATE tenant_backup_artifacts SET ordinal=9 WHERE artifact_kind='export_part' AND ordinal=1",
    "UPDATE tenant_backup_artifacts SET byte_count=6 WHERE artifact_kind='export_part' AND ordinal=1",
    "INSERT INTO tenant_backup_artifacts SELECT 'export_part:attempt-a:2',tenant_id,'export_part',operation_id,parent_artifact_id,state,part_count,byte_count,payload_text,checksum_sha256,2,secondary_ordinal FROM tenant_backup_artifacts WHERE artifact_kind='export_part' AND ordinal=1",
  ])('rejects unavailable, altered or incomplete publication: %s', async (sql) => {
    const f = fixture();
    f.db.exec(sql);
    await expect(f.read()).rejects.toThrow();
  });
  it.each(['tenant', 'issuer', 'selection', 'boundary'] as const)(
    'rejects manifest mismatch: %s',
    async (kind) => {
      const f = fixture();
      f.manifest = structuredClone(f.manifest); // mutate the persisted document below, not the authorized request
      if (kind === 'tenant') f.manifest.source.tenantId = 'tenant-b';
      if (kind === 'issuer') f.manifest.source.issuer = 'https://other.example.test';
      if (kind === 'selection') f.manifest.selection.admin = true;
      if (kind === 'boundary') f.manifest.boundaryUnixMs = 201;
      const json = JSON.stringify(f.manifest);
      f.db
        .prepare(
          "UPDATE tenant_backup_artifacts SET payload_text=?,checksum_sha256=? WHERE artifact_kind='export_attempt'"
        )
        .run(json, hash(json));
      await expect(f.read()).rejects.toThrow();
    }
  );
  it('rejects cross-tenant requests and expiry between pages', async () => {
    const f = fixture(130);
    f.input.tenantId = 'tenant-b';
    await expect(f.read()).rejects.toThrow();
    f.input.tenantId = 'tenant-a';
    const query = f.database.query.bind(f.database);
    f.database.query = async <T>(sql: string, params?: unknown[]) => {
      const result = await query<T>(sql, params);
      f.db.exec(
        "UPDATE tenant_backup_operations SET publication_expires_at=200,publication_json='{\"attempt_id\":\"attempt-a\",\"published_at\":100,\"expires_at\":200}'"
      );
      return result;
    };
    await expect(f.read()).rejects.toThrow();
  });
});
