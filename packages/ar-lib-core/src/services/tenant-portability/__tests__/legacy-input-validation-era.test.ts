import { upgradeLegacySqliteRowJson } from '../legacy-sqlite-compat';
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

function step(cursor: object, rows: string[], from = 0, target = { policy, manifest }) {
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
    policy: target.policy,
    manifest: target.manifest,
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

  it('checks the size of the row as restore will write it, with its filled-in columns', async () => {
    const credentials = {
      ...dataset,
      id: 'core.issued_credentials',
    };
    const credentialPolicy = {
      ...policy,
      dataset: credentials,
      schema: { ...policy.schema, table: 'issued_credentials' },
    } as SqliteDatasetInspectionPolicy;
    const target = {
      policy: credentialPolicy,
      manifest: { ...manifest, datasets: [credentials] } as TenantBundleManifest,
    };
    const cursor = { ...base, datasetId: credentials.id };
    const shell = JSON.stringify({
      id: ['text', 'c'],
      tenant_id: ['text', 'a'],
      pad: ['text', ''],
    });
    // Just under the limit as stored, over it once the 12 columns of migration 010 are added.
    const room = 256 * 1024 - 1 - new TextEncoder().encode(shell).length - 10;
    const nearLimit = JSON.stringify({
      id: ['text', 'c'],
      tenant_id: ['text', 'a'],
      pad: ['text', 'x'.repeat(room)],
    });
    expect(new TextEncoder().encode(nearLimit).length + 1).toBeLessThan(256 * 1024);
    await expect(step(cursor, [nearLimit], 0, target)).rejects.toThrow(
      'backup_sqlite_row_too_large'
    );
    // A row of the same dataset that stays small passes.
    await expect(step(cursor, [shell], 0, target)).resolves.toBeDefined();
  });

  it('still refuses an oversized stored row that shrinks once it is re-serialized', async () => {
    const credentials = { ...dataset, id: 'core.issued_credentials' };
    const credentialPolicy = {
      ...policy,
      dataset: credentials,
      schema: { ...policy.schema, table: 'issued_credentials' },
    } as SqliteDatasetInspectionPolicy;
    const target = {
      policy: credentialPolicy,
      manifest: { ...manifest, datasets: [credentials] } as TenantBundleManifest,
    };
    const cursor = { ...base, datasetId: credentials.id };
    const compact = JSON.stringify({ id: ['text', 'c'], tenant_id: ['text', 'a'] });
    const padded = `{${' '.repeat(300 * 1024)}${compact.slice(1)}`;
    expect(upgradeLegacySqliteRowJson(credentials.id, padded).length).toBeLessThan(256 * 1024);
    await expect(step(cursor, [padded], 0, target)).rejects.toThrow('backup_sqlite_row_too_large');
    await expect(step(cursor, [compact], 0, target)).resolves.toBeDefined();
  });
});
