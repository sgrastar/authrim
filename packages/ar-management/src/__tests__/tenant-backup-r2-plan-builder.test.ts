// @ts-expect-error node:sqlite is available in the required runtime but this package omits Node types.
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core';
import type { PlannedInstalledSqliteDataset } from '@authrim/ar-lib-core/services/tenant-portability/installed-sqlite-datasets';
import type { PortableR2DatasetId } from '@authrim/ar-lib-core/services/tenant-portability/portable-r2-object';
import {
  SQLITE_SNAPSHOT_SCHEMA,
  sqliteSnapshotTriggers,
  type CaptureSchema,
  type SnapshotTableSchema,
} from '@authrim/ar-lib-core/services/tenant-portability/sqlite-snapshot';
import type { AdapterContext } from '../tenant-backup-export-dispatcher';
import { prepareTenantBackupR2Plans } from '../tenant-backup-r2-plan-builder';
import type { DeferredEncryptedTenantBackupRecordSnapshotPort } from '../tenant-backup-record-snapshot-port';

type SqlValue = string | number | bigint | null | Uint8Array;
const TENANT = 'tenant-a';
const TENANT_KEY = 'key-a';
const BOUNDARY = 100 * 86_400_000;
const SHA = 'a'.repeat(64);

const logCatalog: SnapshotTableSchema = {
  table: 'log_object_catalog',
  tenantColumn: 'tenant_key',
  tenantIdentity: 'tenantKey',
  columns: [
    'id',
    'tenant_key',
    'log_type',
    'plane',
    'object_key',
    'object_kind',
    'status',
    'record_count',
    'byte_count',
    'checksum_sha256',
    'compression',
    'encryption_scope',
    'key_version',
    'created_at',
    'committed_at',
    'deleted_at',
    'source_table',
    'chunk_id',
    'first_event_at',
    'last_event_at',
    'max_expires_at',
    'never_expires',
  ],
  primaryKey: ['id'],
  uniqueKeys: [],
  rowPartition: {
    column: 'object_kind',
    values: [
      'chunk',
      'manifest',
      'dlq_payload',
      'export_artifact',
      'chunk_manifest',
      'cold_batch',
      'iceberg_batch',
      'iceberg_publication',
      'iceberg_backup_seen',
    ],
  },
};
const recordIndex: SnapshotTableSchema = {
  table: 'log_chunk_record_index',
  tenantColumn: 'tenant_key',
  tenantIdentity: 'tenantKey',
  columns: [
    'index_kind',
    'record_id',
    'tenant_key',
    'tenant_id',
    'object_class',
    'log_type',
    'plane',
    'object_catalog_id',
    'object_key',
    'content_encoding',
    'chunk_id',
    'line_number',
    'record_offset',
    'record_length',
    'key_version',
    'checksum_sha256',
    'event_at',
    'created_at',
    'status',
    'deleted_at',
  ],
  primaryKey: ['index_kind', 'tenant_key', 'log_type', 'plane', 'record_id'],
  uniqueKeys: [],
};
const coreObjectCatalog: SnapshotTableSchema = {
  table: 'object_catalog',
  tenantColumn: 'tenant_id',
  columns: ['id', 'tenant_id', 'object_class', 'deleted_at'],
  primaryKey: ['id'],
  uniqueKeys: [],
};
const adminObjectCatalog: SnapshotTableSchema = {
  table: 'object_catalog',
  tenantColumn: 'tenant_id',
  columns: ['id', 'tenant_id', 'object_class', 'representations_json', 'deleted_at'],
  primaryKey: ['id'],
  uniqueKeys: [],
};
const objects: CaptureSchema = {
  table: 'object_catalog_objects',
  columns: [
    'id',
    'catalog_id',
    'bucket_binding',
    'object_key',
    'key_version',
    'checksum_sha256',
    'total_bytes',
    'deleted_at',
  ],
  primaryKey: ['id'],
  uniqueKeys: [],
  parent: { schema: coreObjectCatalog, childColumns: ['catalog_id'] },
};
const sensitive: SnapshotTableSchema = {
  table: 'sensitive_detail_chunk_index',
  tenantColumn: 'tenant_id',
  columns: [
    'catalog_id',
    'tenant_id',
    'object_class',
    'object_key',
    'content_encoding',
    'line_number',
    'byte_offset',
    'byte_length',
    'key_version',
    'checksum_sha256',
    'created_at',
    'deleted_at',
  ],
  primaryKey: ['catalog_id'],
  uniqueKeys: [],
};
const deliveryEvents: SnapshotTableSchema = {
  table: 'logging_delivery_events',
  tenantColumn: 'tenant_key',
  tenantIdentity: 'tenantKey',
  columns: ['id', 'record_kind', 'tenant_key', 'payload_object_ref', 'status'],
  primaryKey: ['id'],
  uniqueKeys: [],
  rowPartition: {
    column: 'record_kind',
    values: ['delivery_event', 'dlq_item'],
  },
};
const jobs: SnapshotTableSchema = {
  table: 'logging_message_jobs',
  tenantColumn: 'tenant_key',
  tenantIdentity: 'tenantKey',
  columns: ['id', 'tenant_key', 'payload_object_ref', 'payload_sha256', 'status'],
  primaryKey: ['id'],
  uniqueKeys: [],
};
const CORE_SCHEMAS: readonly CaptureSchema[] = [coreObjectCatalog, objects, sensitive];
const ADMIN_SCHEMAS: readonly CaptureSchema[] = [
  logCatalog,
  recordIndex,
  adminObjectCatalog,
  deliveryEvents,
  jobs,
];

const schemasFor = (family: 'core' | 'admin') => (family === 'core' ? CORE_SCHEMAS : ADMIN_SCHEMAS);

function createDatabase(family: 'core' | 'admin'): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  if (family === 'core') {
    db.exec(`
      CREATE TABLE object_catalog (id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL,
        object_class TEXT NOT NULL, deleted_at INTEGER);
      CREATE TABLE object_catalog_objects (id TEXT PRIMARY KEY NOT NULL, catalog_id TEXT NOT NULL,
        bucket_binding TEXT NOT NULL, object_key TEXT NOT NULL, key_version INTEGER NOT NULL,
        checksum_sha256 TEXT, total_bytes INTEGER, deleted_at INTEGER);
      CREATE TABLE sensitive_detail_chunk_index (catalog_id TEXT PRIMARY KEY NOT NULL,
        tenant_id TEXT NOT NULL, object_class TEXT NOT NULL, object_key TEXT NOT NULL,
        content_encoding TEXT NOT NULL, line_number INTEGER NOT NULL, byte_offset INTEGER,
        byte_length INTEGER, key_version INTEGER NOT NULL, checksum_sha256 TEXT,
        created_at INTEGER NOT NULL, deleted_at INTEGER);
      ${SQLITE_SNAPSHOT_SCHEMA}
      ${schemasFor('core')
        .map((schema) => sqliteSnapshotTriggers(schema))
        .join('\n')}`);
  } else {
    db.exec(`
      CREATE TABLE log_object_catalog (id TEXT PRIMARY KEY NOT NULL, tenant_key TEXT NOT NULL,
        log_type TEXT NOT NULL, plane TEXT NOT NULL, object_key TEXT NOT NULL,
        object_kind TEXT NOT NULL, status TEXT NOT NULL, record_count INTEGER NOT NULL,
        byte_count INTEGER NOT NULL, checksum_sha256 TEXT, compression TEXT,
        encryption_scope TEXT, key_version INTEGER, created_at INTEGER NOT NULL,
        committed_at INTEGER, deleted_at INTEGER, source_table TEXT, chunk_id TEXT,
        first_event_at INTEGER, last_event_at INTEGER, max_expires_at INTEGER,
        never_expires INTEGER);
      CREATE TABLE log_chunk_record_index (
        index_kind TEXT NOT NULL DEFAULT 'log_record',
        record_id TEXT NOT NULL, tenant_key TEXT NOT NULL, tenant_id TEXT,
        object_class TEXT, log_type TEXT NOT NULL, plane TEXT NOT NULL,
        object_catalog_id TEXT NOT NULL, object_key TEXT, content_encoding TEXT,
        chunk_id TEXT, line_number INTEGER, record_offset INTEGER, record_length INTEGER,
        key_version INTEGER, checksum_sha256 TEXT, event_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, deleted_at INTEGER,
        PRIMARY KEY (index_kind, tenant_key, log_type, plane, record_id));
      CREATE INDEX idx_record_object ON log_chunk_record_index(object_catalog_id);
      CREATE TABLE object_catalog (id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL,
        object_class TEXT NOT NULL, representations_json TEXT NOT NULL DEFAULT '[]',
        deleted_at INTEGER);
      CREATE TABLE logging_delivery_events (id TEXT PRIMARY KEY NOT NULL,
        record_kind TEXT NOT NULL DEFAULT 'dlq_item', tenant_key TEXT NOT NULL,
        payload_object_ref TEXT, status TEXT NOT NULL);
      CREATE TABLE logging_message_jobs (id TEXT PRIMARY KEY NOT NULL, tenant_key TEXT,
        payload_object_ref TEXT NOT NULL, payload_sha256 TEXT NOT NULL, status TEXT NOT NULL);
      ${SQLITE_SNAPSHOT_SCHEMA}
      ${schemasFor('admin')
        .map((schema) => sqliteSnapshotTriggers(schema))
        .join('\n')}`);
  }
  return db;
}

function adapter(db: DatabaseSync): DatabaseAdapter {
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      return db.prepare(sql).all(...(params as SqlValue[])) as T[];
    },
    async queryOne<T>(sql: string, params: unknown[] = []) {
      return (db.prepare(sql).get(...(params as SqlValue[])) as T | undefined) ?? null;
    },
  } as DatabaseAdapter;
}

function chunk(
  db: DatabaseSync,
  id: string,
  events: number[],
  overrides: Record<string, SqlValue> = {}
) {
  const row = {
    id,
    tenant_key: TENANT_KEY,
    log_type: 'audit',
    plane: 'archive',
    object_key: `logs/${id}`,
    object_kind: 'chunk',
    status: 'committed',
    record_count: events.length,
    byte_count: 10,
    checksum_sha256: SHA,
    compression: 'gzip_block',
    encryption_scope: 'tenant-log-archive',
    key_version: 1,
    created_at: events[0] ?? 0,
    committed_at: events[0] ?? 0,
    deleted_at: null,
    source_table: null,
    chunk_id: null,
    first_event_at: null,
    last_event_at: null,
    max_expires_at: null,
    never_expires: null,
    ...overrides,
  };
  const columns = (
    db.prepare("SELECT name FROM pragma_table_info('log_object_catalog')").all() as {
      name: string;
    }[]
  ).map(({ name }) => name);
  db.prepare(
    `INSERT INTO log_object_catalog (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`
  ).run(...columns.map((column) => (row as Record<string, SqlValue>)[column]));
  for (const [index, eventAt] of events.entries())
    db.prepare(
      'INSERT INTO log_chunk_record_index(index_kind,record_id,tenant_key,log_type,plane,object_catalog_id,chunk_id,event_at,created_at,status) VALUES (?,?,?,?,?,?,?,?,?,?)'
    ).run(
      'log_record',
      `${id}-r${index}`,
      row.tenant_key,
      row.log_type,
      row.plane,
      id,
      `chk-${id}`,
      eventAt,
      eventAt,
      'committed'
    );
}

function startSnapshot(db: DatabaseSync, id: string) {
  db.prepare(
    "INSERT INTO tenant_backup_snapshots(id,tenant_id,state,tenant_key) VALUES (?,?,'capturing',?)"
  ).run(id, TENANT, TENANT_KEY);
}

function planned(): PlannedInstalledSqliteDataset[] {
  let ordinal = 0;
  return (['core', 'admin'] as const).flatMap((family) =>
    schemasFor(family).map((schema) => {
      const id =
        family === 'admin' && schema.table === 'log_object_catalog'
          ? 'admin.log_object_catalog.log_dependencies'
          : family === 'admin' && schema.table === 'logging_delivery_events'
            ? 'admin.logging_delivery_events.admin'
            : `${family}.${schema.table}`;
      const partitions =
        family === 'admin' && schema.table === 'log_object_catalog'
          ? ['chunk', 'manifest', 'dlq_payload', 'export_artifact', 'chunk_manifest']
          : family === 'admin' && schema.table === 'logging_delivery_events'
            ? ['dlq_item']
            : undefined;
      return {
        ordinal: ordinal++,
        firstOrdinal: 0,
        resourceId: `${family}-db`,
        family,
        table: schema.table,
        capture: schema,
        ...(partitions ? { partitions } : {}),
        dataset: {
          id,
          kind: 'log_dependencies',
          store: 'database',
          disposition: 'include',
        } as never,
      };
    })
  );
}

interface Recorded {
  pages: Map<number, string[]>;
  published: number | null;
  /** The call that last wrote a page and the one that published. */
  lastWriteCall: number;
  publishCall: number;
}

let currentCall = 0;

function recordingPort(recorded: Recorded): DeferredEncryptedTenantBackupRecordSnapshotPort {
  return {
    resourceId: 'r2-bodies:test',
    async writePlanPage(_context, _snapshotId, ordinal, plans) {
      if (recorded.published !== null) throw new Error('written after publication');
      recorded.lastWriteCall = currentCall;
      recorded.pages.set(
        ordinal,
        plans.map((plan) => new TextDecoder().decode(plan))
      );
    },
    async publishPlans(_context, _snapshotId, boundaryUnixMs, pages) {
      expect(boundaryUnixMs).toBe(BOUNDARY);
      recorded.published = pages;
      recorded.publishCall = currentCall;
    },
  } as DeferredEncryptedTenantBackupRecordSnapshotPort;
}

describe('R2 plans listed from the T0 snapshot after the hold', () => {
  let core: DatabaseSync;
  let admin: DatabaseSync;
  const databases = () => ({ 'core-db': core, 'admin-db': admin });
  const selection = {
    settings: true,
    users: true,
    admin: true,
    artifacts: true,
    logs: { audit: true, other: true, sensitive: true, period: 7 as const },
  };
  function context(overrides: Partial<AdapterContext['selection']> = {}): AdapterContext {
    return {
      context: {
        lease: { tenantId: TENANT, operationId: 'op', fencingToken: 1 },
        signal: new AbortController().signal,
      },
      selection: { ...selection, ...overrides },
      snapshotResources: {
        loadCapture: async (_lease: unknown, resourceId: string) => ({
          resourceId,
          snapshotId: `snap-${resourceId}`,
        }),
      },
      resolveSource: async ({ resourceId }: { resourceId: string }) =>
        adapter(databases()[resourceId as 'core-db' | 'admin-db']),
    } as unknown as AdapterContext;
  }
  async function prepareAll(
    datasets: PortableR2DatasetId[],
    input: AdapterContext = context(),
    sliceQueryBudget?: number
  ): Promise<{ recorded: Recorded[]; calls: number }> {
    const recorded = datasets.map(
      () => ({ pages: new Map(), published: null, lastWriteCall: -1, publishCall: -1 }) as Recorded
    );
    let cursor: string | null = null;
    let calls = 0;
    do {
      currentCall = calls;
      const result = await prepareTenantBackupR2Plans({
        context: input,
        planned: planned(),
        targets: datasets.map((datasetId, index) => ({
          datasetId,
          port: recordingPort(recorded[index]),
          snapshotId: `plans-${datasetId}`,
        })),
        tenantKey: TENANT_KEY,
        boundaryUnixMs: BOUNDARY,
        cursor,
        ...(sliceQueryBudget ? { sliceQueryBudget } : {}),
      });
      calls++;
      if (result.done) break;
      cursor = result.cursor;
    } while (calls < 1000);
    return { recorded, calls };
  }
  const plans = (recorded: Recorded) =>
    [...recorded.pages.entries()]
      .sort(([left], [right]) => left - right)
      .flatMap(([, page]) => page.map((plan) => JSON.parse(plan).descriptor));

  beforeEach(() => {
    core = createDatabase('core');
    admin = createDatabase('admin');
  });
  afterEach(() => {
    core.close();
    admin.close();
  });

  it('plans whole committed chunks whose events reach into the window, as of T0', async () => {
    const day = 86_400_000;
    chunk(admin, 'inside', [BOUNDARY - day]);
    chunk(admin, 'crossing', [BOUNDARY - 9 * day, BOUNDARY - 2 * day]);
    chunk(admin, 'outside', [BOUNDARY - 9 * day]);
    chunk(admin, 'pending', [BOUNDARY - day], { status: 'pending' });
    chunk(admin, 'other-tenant', [BOUNDARY - day], { tenant_key: 'key-b' });
    chunk(admin, 'plain', [BOUNDARY - day], { encryption_scope: null, key_version: null });
    chunk(admin, 'rewrapped', [BOUNDARY - day]);
    chunk(admin, 'deleted-later', [BOUNDARY - day]);
    startSnapshot(core, 'snap-core-db');
    startSnapshot(admin, 'snap-admin-db');
    // After T0: a rewrap moves the object, a chunk is deleted with its index, one is added.
    admin
      .prepare(
        "UPDATE log_object_catalog SET object_key='logs-rewrapped/x', key_version=2 WHERE id='rewrapped'"
      )
      .run();
    admin.prepare("UPDATE log_object_catalog SET status='deleted' WHERE id='deleted-later'").run();
    admin
      .prepare(
        "UPDATE log_chunk_record_index SET status='deleted' WHERE object_catalog_id='deleted-later'"
      )
      .run();
    chunk(admin, 'after-boundary', [BOUNDARY + 1]);

    const { recorded } = await prepareAll(['logs.archive_object_bodies']);
    const listed = plans(recorded[0]);
    expect(recorded[0].published).toBe(recorded[0].pages.size);
    expect(listed.map((plan) => plan.context.sourceRowId).sort()).toEqual(
      ['crossing', 'deleted-later', 'inside', 'plain', 'rewrapped'].sort()
    );
    const byId = new Map(listed.map((plan) => [plan.context.sourceRowId, plan]));
    expect(byId.get('rewrapped')).toMatchObject({
      objectKey: 'logs/rewrapped',
      sourceEncoding: 'log_chunk_v1',
      context: { chunkId: 'chk-rewrapped', keyVersion: 1, sourceEncrypted: true },
    });
    expect(byId.get('plain')?.context).toMatchObject({
      sourceEncrypted: false,
      targetEncryptionScope: 'tenant-log-archive',
    });
    expect(byId.get('plain')?.context).not.toHaveProperty('keyVersion');
  });

  it('plans archived row chunks from their catalog row, which has no record index', async () => {
    const day = 86_400_000;
    const archived = (id: string, first: number, last: number) =>
      chunk(admin, id, [], {
        source_table: 'core.audit_log',
        chunk_id: `arc_${id}`,
        record_count: 1000,
        first_event_at: first,
        last_event_at: last,
        never_expires: 1,
        created_at: first,
        committed_at: last,
      });
    archived('rows-inside', BOUNDARY - 6 * day, BOUNDARY - 5 * day);
    archived('rows-outside', BOUNDARY - 20 * day, BOUNDARY - 19 * day);
    // Non-archived chunks in the Admin catalog are planned from their record index alongside archived chunks.
    chunk(admin, 'indexed-chunk', [BOUNDARY - day]);
    startSnapshot(core, 'snap-core-db');
    startSnapshot(admin, 'snap-admin-db');
    // A batch archived after T0 is not part of the backup.
    archived('rows-after', BOUNDARY - 4 * day, BOUNDARY - 3 * day);

    const { recorded } = await prepareAll(['logs.archive_object_bodies']);
    const listed = plans(recorded[0]);
    expect(listed.map((plan) => plan.context.sourceRowId).sort()).toEqual([
      'indexed-chunk',
      'rows-inside',
    ]);
    expect(listed.find((plan) => plan.context.sourceRowId === 'rows-inside')).toMatchObject({
      sourceEncoding: 'log_chunk_v1',
      context: { chunkId: 'arc_rows-inside', sourceEncrypted: true },
    });
  });

  it('leaves out a chunk whose record index was not committed yet at T0', async () => {
    const day = 86_400_000;
    chunk(admin, 'inside', [BOUNDARY - day]);
    // The writer committed the catalog row; the boundary came before its index commit.
    chunk(admin, 'split-commit', [BOUNDARY - day, BOUNDARY - day + 1]);
    admin
      .prepare(
        "UPDATE log_chunk_record_index SET status='pending' WHERE object_catalog_id='split-commit'"
      )
      .run();
    startSnapshot(core, 'snap-core-db');
    startSnapshot(admin, 'snap-admin-db');
    admin
      .prepare(
        "UPDATE log_chunk_record_index SET status='committed' WHERE object_catalog_id='split-commit'"
      )
      .run();

    const { recorded } = await prepareAll(['logs.archive_object_bodies']);
    expect(plans(recorded[0]).map((plan) => plan.context.sourceRowId)).toEqual(['inside']);
  });

  it('pages more than 4,096 chunks deterministically across calls', async () => {
    admin.exec('BEGIN');
    for (let index = 0; index < 4200; index++)
      chunk(admin, `c${String(index).padStart(5, '0')}`, [BOUNDARY - 1000]);
    admin.exec('COMMIT');
    startSnapshot(core, 'snap-core-db');
    startSnapshot(admin, 'snap-admin-db');

    const first = await prepareAll(['logs.archive_object_bodies']);
    expect(plans(first.recorded[0])).toHaveLength(4200);
    expect(first.recorded[0].pages.size).toBe(Math.ceil(4200 / 256));
    expect(first.recorded[0].published).toBe(first.recorded[0].pages.size);
    expect(first.calls).toBeGreaterThan(1);
    // Publication runs from a saved cursor, never in the call that wrote the last page.
    expect(first.recorded[0].publishCall).toBeGreaterThan(first.recorded[0].lastWriteCall);
    // The same snapshot yields the same pages again.
    const second = await prepareAll(['logs.archive_object_bodies']);
    expect([...second.recorded[0].pages]).toEqual([...first.recorded[0].pages]);
  }, 30_000);

  it('counts large chunks in SQL and skips long runs of rows the snapshot omits', async () => {
    admin.exec('BEGIN');
    // Another tenant's rows sort first; reading past them takes many budgeted slices.
    for (let index = 0; index < 3000; index++)
      chunk(admin, `a-other-${String(index).padStart(6, '0')}`, [BOUNDARY - 1000], {
        tenant_key: 'key-b',
      });
    chunk(
      admin,
      'z-large',
      Array.from({ length: 2000 }, (_, index) => BOUNDARY - 5000 + index)
    );
    admin.exec('COMMIT');
    startSnapshot(core, 'snap-core-db');
    startSnapshot(admin, 'snap-admin-db');

    const { recorded, calls } = await prepareAll(['logs.archive_object_bodies'], context(), 2);
    // Slices that met only omitted rows end at the budget and keep their position.
    expect(calls).toBeGreaterThan(1);
    const listed = plans(recorded[0]);
    expect(listed.map((plan) => plan.context.sourceRowId)).toEqual(['z-large']);
    expect(recorded[0].published).toBe(1);
  }, 30_000);

  it('joins artifacts with their T0 catalog and sensitive detail rows', async () => {
    for (const db of [core]) {
      db.prepare("INSERT INTO object_catalog VALUES ('cat-a',?, 'admin_audit_detail', NULL)").run(
        TENANT
      );
      db.prepare(
        "INSERT INTO object_catalog VALUES ('cat-gone',?, 'admin_audit_detail', NULL)"
      ).run(TENANT);
      db.prepare("INSERT INTO object_catalog VALUES ('cat-b','tenant-b','export', NULL)").run();
      db.prepare(
        "INSERT INTO object_catalog_objects VALUES ('obj-a','cat-a','SENSITIVE_DETAILS','details/a',1,?,10,NULL)"
      ).run(SHA);
      db.prepare(
        "INSERT INTO object_catalog_objects VALUES ('obj-gone','cat-gone','SENSITIVE_DETAILS','details/g',1,?,10,NULL)"
      ).run(SHA);
      db.prepare(
        "INSERT INTO object_catalog_objects VALUES ('obj-b','cat-b','EXPORT_ARTIFACTS','export/b',1,?,10,NULL)"
      ).run(SHA);
      db.prepare(
        "INSERT INTO sensitive_detail_chunk_index VALUES ('cat-a',?, 'admin_audit_detail','details/a','none',0,NULL,NULL,1,?,?,NULL)"
      ).run(TENANT, SHA, BOUNDARY - 1000);
      db.prepare(
        "INSERT INTO sensitive_detail_chunk_index VALUES ('cat-gone',?, 'admin_audit_detail','details/g','none',0,NULL,NULL,1,?,?,NULL)"
      ).run(TENANT, SHA, BOUNDARY - 1000);
    }
    admin
      .prepare("INSERT INTO object_catalog VALUES ('admin-cat-a',?,'admin_audit_detail',?,NULL)")
      .run(
        TENANT,
        JSON.stringify([
          {
            id: 'admin-obj-a',
            bucket_binding: 'SENSITIVE_DETAILS',
            object_key: 'details/admin-a',
            key_version: 1,
            checksum_sha256: SHA,
            total_bytes: 10,
            deleted_at: null,
          },
        ])
      );
    admin
      .prepare(
        `INSERT INTO log_chunk_record_index(
          index_kind,record_id,tenant_key,tenant_id,object_class,log_type,plane,
          object_catalog_id,object_key,content_encoding,line_number,record_offset,record_length,
          key_version,checksum_sha256,created_at,status
        ) VALUES ('sensitive_detail','admin-cat-a',?,?,'admin_audit_detail','admin_audit',
          'sensitive_detail','admin-cat-a','details/admin-a','none',0,NULL,NULL,1,?,?,'committed')`
      )
      .run(TENANT_KEY, TENANT, SHA, BOUNDARY - 1000);
    startSnapshot(core, 'snap-core-db');
    startSnapshot(admin, 'snap-admin-db');
    // Deleted after T0: still planned with its T0 rows.
    core.prepare("UPDATE object_catalog SET deleted_at=1 WHERE id='cat-gone'").run();
    core.prepare("DELETE FROM sensitive_detail_chunk_index WHERE catalog_id='cat-gone'").run();

    const { recorded } = await prepareAll(['artifacts.object_catalog_bodies']);
    const listed = plans(recorded[0]);
    expect(listed.map((plan) => [plan.context.sourceRowId, plan.sourceEncoding]).sort()).toEqual([
      ['admin-obj-a', 'sensitive_detail_record_v1'],
      ['obj-a', 'sensitive_detail_record_v1'],
      ['obj-gone', 'sensitive_detail_record_v1'],
    ]);
  });

  it('plans held logging payloads only when Admin data is selected', async () => {
    admin
      .prepare("INSERT INTO logging_delivery_events VALUES ('dlq-a','dlq_item',?, 'dlq/a','open')")
      .run(TENANT_KEY);
    admin
      .prepare(
        "INSERT INTO logging_delivery_events VALUES ('dlq-b','dlq_item',?, 'dlq/b','replayed')"
      )
      .run(TENANT_KEY);
    admin
      .prepare("INSERT INTO logging_message_jobs VALUES ('job-a',?, 'jobs/a',?, 'queued')")
      .run(TENANT_KEY, SHA);
    startSnapshot(core, 'snap-core-db');
    startSnapshot(admin, 'snap-admin-db');
    const selected = await prepareAll(['logs.archive_object_bodies']);
    expect(plans(selected.recorded[0]).map((plan) => plan.context.sourceRowId)).toEqual([
      'held-dlq.dlq-a',
      'held-message.job-a',
    ]);
    const unselected = await prepareAll(['logs.archive_object_bodies'], context({ admin: false }));
    expect(plans(unselected.recorded[0])).toEqual([]);
    expect(unselected.recorded[0].published).toBe(0);
  });

  // About 1 s here for its 5,001 rows and four times that on a loaded CI runner with coverage, so
  // it has the room of the other large tests rather than the 5 s default.
  it('stops as too large when the lookup tables changed too much since T0', async () => {
    chunk(admin, 'a', [BOUNDARY - 1000]);
    admin.exec('BEGIN');
    for (let index = 0; index < 5001; index++)
      admin
        .prepare(
          'INSERT INTO log_chunk_record_index(index_kind,record_id,tenant_key,log_type,plane,object_catalog_id,chunk_id,event_at,created_at,status) VALUES (?,?,?,?,?,?,?,?,?,?)'
        )
        .run(
          'log_record',
          `noise-${index}`,
          TENANT_KEY,
          'audit',
          'archive',
          'noise',
          'chk-noise',
          1,
          1,
          'committed'
        );
    admin.exec('COMMIT');
    startSnapshot(core, 'snap-core-db');
    startSnapshot(admin, 'snap-admin-db');
    admin
      .prepare("UPDATE log_chunk_record_index SET status='deleted' WHERE object_catalog_id='noise'")
      .run();
    await expect(prepareAll(['logs.archive_object_bodies'])).rejects.toThrow(
      'backup_export_too_large'
    );
  }, 30_000);
});
