import { describe, expect, it, vi } from 'vitest';
import type { TenantBackupStepContext } from '../operation-executor';
import type { SqliteDatasetInspectionPolicy } from '../sqlite-dataset-inspector';
import type { TenantBundleManifest } from '../bundle-manifest';
import { runSqliteInputValidationStep } from '../validate-sqlite-input-step';

vi.mock('../sqlite-input-inspection', () => ({ inspectSqliteInputRow: async () => undefined }));
vi.mock('../validation-index', () => ({
  DatabaseTenantBundleReferenceIndex: {
    resume: async () => ({ recordInspectionBatch: async () => undefined }),
  },
}));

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
    columns: ['id', 'tenant_id', 'haip_signing_required'],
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
  bundleId: 'a'.repeat(32),
  source: { tenantId: 'a', issuer: 'https://i.example', productVersion: '1' },
  datasets: [dataset],
} as unknown as TenantBundleManifest;
const old = JSON.stringify({ id: ['text', 'l1'], tenant_id: ['text', 'a'] });
const current = JSON.stringify({
  id: ['text', 'l2'],
  tenant_id: ['text', 'a'],
  haip_signing_required: ['integer', '1'],
});
const partial = JSON.stringify({
  id: ['text', 'l3'],
  tenant_id: ['text', 'a'],
  extra: ['null', null],
});

function step(cursor: object, rows: string[], from = 0) {
  const operation = {
    id: 'op',
    tenant_id: 'a',
    kind: 'import',
    state: 'running',
    phase: 'validate_sqlite_dataset',
    cursor_json: JSON.stringify(cursor),
  };
  const context = {
    operation,
    lease: { tenantId: 'a', operationId: 'op', owner: 'w', fencingToken: 1 },
    signal: new AbortController().signal,
  } as unknown as TenantBackupStepContext;
  return runSqliteInputValidationStep(context, {
    database: {} as never,
    now: () => 1,
    sessionId: 's',
    policy,
    manifest,
    assertPinnedInput: async () => undefined,
    readNextRow: async (sourceCursor) => {
      const index = sourceCursor === null ? from : Number(sourceCursor);
      return index < from + rows.length
        ? { rowJson: rows[index - from], nextCursor: String(index + 1) }
        : null;
    },
  });
}
const base = {
  version: 1,
  sessionId: 's',
  bundleId: 'a'.repeat(32),
  datasetId: 'core.status_lists',
  sourceCursor: null,
  rows: 0,
};

describe('schema era across the real input validation step', () => {
  it('rejects a dataset mixing old and current rows within one slice', async () => {
    await expect(step(base, [old, current])).rejects.toThrow();
    await expect(step(base, [current, old])).rejects.toThrow();
  });

  it('keeps the judgement in the cursor so a resumed slice rejects a mix', async () => {
    const first = await step(base, [old]);
    const saved = JSON.parse(first.cursor ?? '{}') as { era?: string; rows: number };
    expect(saved.era).toBe('legacy');
    // The resumed slice sees only a current-schema row, yet the cursor remembers the old era.
    await expect(step(saved, [current], 1)).rejects.toThrow();
    // The same era continues.
    await expect(step(saved, [old], 1)).resolves.toBeDefined();
  });
});
