import { describe, expect, it } from 'vitest';
import {
  decodeTenantBundleManifest,
  encodeTenantBundleManifest,
  type TenantBundleManifest,
  type TenantBundleManifestExpectation,
} from '../bundle-manifest';
import { PHASE8_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS } from '../phase8-sqlite-modules';
import { phase8SqliteRestoreTargetRole } from '../phase8-restore-targets';
import { persistSqliteRestoreSequence } from '../restore-sqlite-sequence';
import { tenantDatasetSelectionRule } from '../selection-contract';
import type { SqliteDatasetInspectionPolicy } from '../sqlite-dataset-inspector';

// The real Phase 8 registrations, from the manifest of a backup through persisting the plan.
const SETTINGS = 'core.credential_issuance_settings';
const BAN = 'admin.admin_coordination_state.users';
const TENANT_STATE = 'admin.admin_coordination_state.tenant_state';
const registrations = PHASE8_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS;
const selection = {
  settings: true,
  users: true,
  admin: false,
  logs: { audit: false, other: false, sensitive: false, period: 'all' as const },
  artifacts: false,
};
const expected: TenantBundleManifestExpectation = {
  bundleId: 'ab'.repeat(16),
  source: { tenantId: 'tenant-a', issuer: 'https://issuer.example', productVersion: '0.4.2' },
  selection,
  datasets: registrations
    .map(({ dataset }) => dataset)
    .filter(({ kind }) => {
      const rule = tenantDatasetSelectionRule(kind, selection);
      return rule.action === 'selected' || rule.action === 'resolve_references';
    }),
};
const written = (absent: string[]) => {
  const canonical = JSON.parse(
    new TextDecoder().decode(
      encodeTenantBundleManifest(
        {
          formatVersion: 1,
          bundleId: expected.bundleId,
          source: expected.source,
          snapshotId: 'snapshot-1',
          boundaryUnixMs: 123,
          inventoryDigestSha256: '12'.repeat(32),
          selection,
          datasets: [...expected.datasets],
        },
        expected
      )
    )
  ) as TenantBundleManifest;
  canonical.datasets = canonical.datasets.filter(({ id }) => !absent.includes(id));
  return new TextEncoder().encode(JSON.stringify(canonical));
};

/** A policy per registered dataset; datasets of one physical table share one schema. */
function policyOf(id: string): SqliteDatasetInspectionPolicy {
  const registration = registrations.find(({ dataset }) => dataset.id === id);
  if (!registration) throw new Error(`unregistered ${id}`);
  return {
    dataset: registration.dataset,
    ...('partitions' in registration && registration.partitions
      ? { partitions: registration.partitions }
      : {}),
    schema: {
      table: registration.table,
      columns: ['id', 'tenant_id'],
      primaryKey: ['id'],
      uniqueKeys: [],
      tenantColumn: 'tenant_id',
    },
    async inspectRow() {
      return [];
    },
  };
}

async function persist(manifest: TenantBundleManifest): Promise<number> {
  const roles = new Map<string, number>();
  let appended = '';
  await persistSqliteRestoreSequence(
    {
      async append(_ordinal: number, _id: string, payload: string) {
        appended = payload;
      },
    } as never,
    1000,
    manifest.datasets.map((dataset) => {
      const role = phase8SqliteRestoreTargetRole(dataset);
      if (!roles.has(role)) roles.set(role, roles.size);
      return {
        targetId: `target:${role.replace('/', '_')}`,
        ordinal: roles.get(role) ?? 0,
        manifest,
        policy: policyOf(dataset.id),
        recordCount: 0,
        byteCount: 0,
      };
    })
  );
  return (JSON.parse(appended) as { jobs: unknown[] }).jobs.length;
}

describe('restore plan for selections that include users, from the real registrations', () => {
  it('shares admin_coordination_state between its disjoint partitions', () => {
    const [tenantState, ban] = [TENANT_STATE, BAN].map(policyOf);
    expect(tenantState.schema.table).toBe(ban.schema.table);
    expect(tenantState.partitions).toEqual(['runtime_cache_generation']);
    expect(ban.partitions).toEqual(['account_identifier_write']);
  });

  it('would collide on the shared table under the old duplicate rule (develop #1257)', () => {
    // origin/develop rejects any repeated [target, table]; the two partitions above repeat it.
    const targets = new Set<string>();
    let repeated = false;
    for (const { dataset, table } of registrations) {
      if (!expected.datasets.some(({ id }) => id === dataset.id)) continue;
      const key = JSON.stringify([phase8SqliteRestoreTargetRole(dataset), table]);
      repeated ||= targets.has(key);
      targets.add(key);
    }
    expect(repeated).toBe(true);
  });

  it('persists the plan of a current backup', async () => {
    const manifest = decodeTenantBundleManifest(written([]), expected);
    expect(manifest.datasets.map(({ id }) => id)).toEqual(
      expect.arrayContaining([BAN, TENANT_STATE])
    );
    await expect(persist(manifest)).resolves.toBe(manifest.datasets.length);
  });

  it('persists the plan of a backup from before migration 010 and the ban dataset', async () => {
    const manifest = decodeTenantBundleManifest(written([SETTINGS, BAN]), expected);
    expect(manifest.datasets.map(({ id }) => id)).toEqual(expect.arrayContaining([SETTINGS, BAN]));
    await expect(persist(manifest)).resolves.toBe(manifest.datasets.length);
  });

  it('persists the plan of a backup from before migration 010 only', async () => {
    const manifest = decodeTenantBundleManifest(written([SETTINGS]), expected);
    await expect(persist(manifest)).resolves.toBe(manifest.datasets.length);
  });
});
