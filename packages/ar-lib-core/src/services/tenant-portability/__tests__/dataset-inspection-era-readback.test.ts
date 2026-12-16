import { describe, expect, it, vi } from 'vitest';
import {
  finalizeSqliteDatasetBatchInspections,
  finalizeSqliteDatasetInspection,
} from '../dataset-inspection-receipt';
import {
  sqliteDatasetInspectionPolicyDescriptor,
  type SqliteDatasetInspectionPolicy,
} from '../sqlite-dataset-inspector';
import type { TenantBackupStepContext } from '../operation-executor';
import type { TenantBundleManifest } from '../bundle-manifest';

const MANIFEST_BYTES = new Uint8Array([1, 2, 3]);
const sha256 = async (bytes: Uint8Array) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes)))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');

vi.mock('../bundle-manifest', () => ({
  encodeTenantBundleManifest: () => new Uint8Array([1, 2, 3]),
}));
vi.mock('../validation-index', () => ({
  DatabaseTenantBundleReferenceIndex: { resume: async () => ({}) },
  parseValidationSummaryDocument: () => ({ sessions: { s: { state: 'open', fencing_token: 1 } } }),
}));
vi.mock('../container-input-store', () => ({
  TenantBackupContainerInputStore: class {
    async load() {
      return { manifest_sha256: await sha256(new Uint8Array([1, 2, 3])) };
    }
  },
}));

const bundleId = 'a'.repeat(32);
const dataset = {
  id: 'core.status_lists',
  module: 'credentials' as const,
  kind: 'settings' as const,
  store: 'database' as const,
  schemaVersion: 1,
  disposition: 'include' as const,
};
const policy = {
  dataset,
  schema: {
    table: 'status_lists',
    columns: ['id', 'tenant_id'],
    primaryKey: ['id'],
    uniqueKeys: [],
    tenantColumn: 'tenant_id',
  },
  async inspectRow() {
    return [];
  },
} as SqliteDatasetInspectionPolicy;
const manifest = {
  formatVersion: 1,
  bundleId,
  source: { tenantId: 'a', issuer: 'https://i.example', productVersion: '1' },
  datasets: [dataset],
} as unknown as TenantBundleManifest;

const context = (phase: string, cursor: string) =>
  ({
    operation: {
      id: 'op',
      tenant_id: 'a',
      kind: 'import',
      state: 'running',
      phase,
      cursor_json: cursor,
    },
    lease: { tenantId: 'a', operationId: 'op', owner: 'w', fencingToken: 1 },
    signal: new AbortController().signal,
  }) as unknown as TenantBackupStepContext;

/** A database whose receipt row already exists with `stored` as its era (DO NOTHING keeps it). */
async function database(stored: string | null, rows: number) {
  const policySha256 = await sha256(
    new TextEncoder().encode(JSON.stringify(sqliteDatasetInspectionPolicyDescriptor(policy)))
  );
  const saved = {
    dataset_id: dataset.id,
    manifest_sha256: await sha256(MANIFEST_BYTES),
    policy_sha256: policySha256,
    record_count: rows,
    state: stored,
  };
  return {
    async query() {
      return [saved];
    },
    async queryOne(sql: string) {
      if (sql.startsWith('SELECT validation_summary_json'))
        return { validation_summary_json: '{}' };
      if (sql.startsWith('INSERT')) return null;
      return saved;
    },
    async execute() {
      return { success: true };
    },
    async batch() {
      return [{ success: true }];
    },
  };
}

describe('an existing inspection receipt must carry the era just determined', () => {
  const cursor = JSON.stringify({
    version: 1,
    sessionId: 's',
    bundleId,
    datasetId: dataset.id,
    rows: 1,
    sourceCursor: 'c',
    era: 'current',
  });
  const single = async (stored: string | null) =>
    finalizeSqliteDatasetInspection(context('advance_validation_dataset', cursor), {
      database: (await database(stored, 1)) as never,
      manifest,
      policy,
      now: () => 10,
      assertPinnedInput: async () => undefined,
      operationCursorGuard: cursor,
    });
  const batch = async (stored: string | null) =>
    finalizeSqliteDatasetBatchInspections(context('validate_input_modules', '{}'), {
      database: (await database(stored, 1)) as never,
      manifest,
      datasets: [{ policy, recordCount: 1, era: 'current' }],
      sessionId: 's',
      now: () => 10,
      assertPinnedInput: async () => undefined,
      operationCursorGuard: '{}',
    });

  it('accepts an identical receipt', async () => {
    await expect(single('current')).resolves.toMatchObject({ recordCount: 1 });
    await expect(batch('current')).resolves.toBeUndefined();
  });

  it('rejects a receipt that differs only in its era', async () => {
    await expect(single('legacy')).rejects.toThrow('backup_dataset_inspection_receipt_invalid');
    await expect(single(null)).rejects.toThrow('backup_dataset_inspection_receipt_invalid');
    await expect(batch('legacy')).rejects.toThrow('backup_dataset_inspection_receipt_invalid');
    await expect(batch(null)).rejects.toThrow('backup_dataset_inspection_receipt_invalid');
  });
});
