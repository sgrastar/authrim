import { describe, expect, it, vi } from 'vitest';
import { finalizeTenantBackupInputValidation } from '../finalize-input-validation';
import type { TenantBackupStepContext } from '../operation-executor';

const sha256 = async (bytes: Uint8Array) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes)))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
const state = vi.hoisted(() => ({ stats: '{}' }));

vi.mock('../bundle-manifest', () => ({
  encodeTenantBundleManifest: () => new Uint8Array([1, 2, 3]),
}));
vi.mock('../validation-index', () => ({
  DatabaseTenantBundleReferenceIndex: { resume: async () => ({}) },
  parseValidationSummaryDocument: () => ({}),
}));
vi.mock('../container-input-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../container-input-store')>()),
  TenantBackupContainerInputStore: class {
    async load() {
      return {
        manifest_sha256: await sha256(new Uint8Array([1, 2, 3])),
        object_key: 'k',
        object_version: 'v',
        object_etag: 'e',
        object_size: 5,
        dataset_stats_json: state.stats,
      };
    }
  },
}));

const bundleId = 'a'.repeat(32);
const datasetId = 'core.status_lists';

async function run(
  inspectionState: string | null,
  legacyCompleted: string[],
  manifestDatasets: string[] = [datasetId]
) {
  state.stats = JSON.stringify({
    formatVersion: 2,
    datasets: [],
    ...(legacyCompleted.length ? { legacyCompleted } : {}),
  });
  const manifestSha = await sha256(new Uint8Array([1, 2, 3]));
  const reached: string[] = [];
  const cursor = JSON.stringify({
    version: 1,
    sessionId: 's',
    inputSetDigest: 'd',
    after: '',
    examined: 0,
    unresolvedProvenance: 0,
  });
  const context = {
    operation: {
      id: 'op',
      tenant_id: 't',
      kind: 'import',
      state: 'running',
      phase: 'finalize_input_validation',
      cursor_json: cursor,
    },
    lease: { tenantId: 't', operationId: 'op', owner: 'w', fencingToken: 1 },
    signal: new AbortController().signal,
  } as unknown as TenantBackupStepContext;
  const inventory = {
    async headForLease() {
      return { state: 'sealed', chain_digest: 'd', item_count: 1 };
    },
    async readPage() {
      return [
        {
          ordinal: 0,
          payload_json: JSON.stringify({
            kind: 'backup-input',
            manifest: {
              bundleId,
              boundaryUnixMs: 1,
              datasets: manifestDatasets.map((id) => ({ id })),
            },
            identity: { key: 'k', version: 'v', etag: 'e', size: 5 },
          }),
        },
      ];
    },
  };
  const database = {
    async query() {
      return [
        ...manifestDatasets.map((id) => ({
          bundle_id: bundleId,
          dataset_id: id,
          manifest_sha256: manifestSha,
          state: id === datasetId ? inspectionState : null,
        })),
      ];
    },
    async queryOne(sql: string) {
      reached.push(sql.slice(0, 40));
      return null;
    },
    async execute() {
      return { success: true };
    },
  };
  await finalizeTenantBackupInputValidation(context, {
    database: database as never,
    inventory: inventory as never,
    now: () => 10,
  }).catch(() => undefined);
  // The reference summary is read once every inspection receipt has been accepted.
  return reached.some((sql) => sql.includes('count(*) AS ref_count'));
}

describe('a bundle completed for an older backup must not hold current-schema rows', () => {
  it('passes the inspection receipts when the era agrees with the completion', async () => {
    await expect(run('legacy', ['core.credential_issuance_settings'])).resolves.toBe(true);
    await expect(run(null, ['core.credential_issuance_settings'])).resolves.toBe(true);
  });

  it('rejects a completed bundle with a dataset whose rows carry the 010 columns', async () => {
    await expect(run('current', ['core.credential_issuance_settings'])).resolves.toBe(false);
  });

  it('accepts current rows in a bundle that was not completed', async () => {
    await expect(run('current', [])).resolves.toBe(true);
  });
});

describe('a bundle holding the settings dataset must not hold old-schema rows', () => {
  const SETTINGS = 'core.credential_issuance_settings';

  it('rejects old-shape status lists when the settings dataset really is in the bundle', async () => {
    await expect(run('legacy', [], [datasetId, SETTINGS])).resolves.toBe(false);
  });

  it('accepts current rows next to the settings dataset', async () => {
    await expect(run('current', [], [datasetId, SETTINGS])).resolves.toBe(true);
  });

  it('is not affected when the selection leaves the settings dataset out', async () => {
    await expect(run('legacy', [], [datasetId])).resolves.toBe(true);
  });

  it('is not affected when the settings dataset was only completed', async () => {
    await expect(run('legacy', [SETTINGS], [datasetId, SETTINGS])).resolves.toBe(true);
  });
});
