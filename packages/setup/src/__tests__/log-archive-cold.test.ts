import { describe, expect, it, vi } from 'vitest';
import {
  LOG_ARCHIVE_COLD_ICEBERG_SCHEMA,
  LOG_ARCHIVE_COLD_PARTITION_SPEC,
  LOG_ARCHIVE_COLD_WRITE_ORDER,
  type IcebergLoadedTable,
} from '@authrim/ar-lib-logging/iceberg';
import { createLogArchiveConfig } from '../core/log-archive-config.js';
import {
  getProvisioningResourceCount,
  getRequiredR2Buckets,
  type ProvisionedResources,
} from '../core/cloudflare.js';
import { getSecretNamesForWorker } from '../core/secrets.js';
import { requiredWorkerSecretNames } from '../core/deploy.js';
import { parseGeneratedLogArchiveCold } from '../core/wrangler.js';
import { createLockFile } from '../core/lock.js';
import { LogArchiveApi } from '../core/log-archive.js';
import {
  LOG_ARCHIVE_COLD_MAINTENANCE_POLICY_DIGEST,
  LOG_ARCHIVE_COLD_SCHEMA_DIGEST,
  assertLogArchiveColdLockMatches,
  deriveLogArchiveColdPlace,
  logArchiveColdRuntimeVars,
  planLogArchiveCold,
  provisionLogArchiveCold,
  type LogArchiveColdProvisionOptions,
} from '../core/log-archive-cold.js';
import type { ProvisioningResourceCheckpoint } from '../core/provisioning-intent.js';

const accountId = 'a'.repeat(32);
const writeToken = 'fake-write-token';
const writeTokenId = 'f'.repeat(32);
const gen = '11111111-2222-4333-8444-555555555555';
const place = { bucketName: 'demo-logs-cold', namespace: 'logs', tableName: 'cold_events' };

interface Policy {
  compaction?: Record<string, unknown>;
  snapshot_expiration?: Record<string, unknown>;
}

function fixture(
  options: {
    ignoreCatalogPolicy?: boolean;
    ignoreTablePolicy?: boolean;
    ignoreCompactionPolicy?: boolean;
    tableMissingCalls?: number;
    snapshots?: boolean;
  } = {}
) {
  const calls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  const catalogPath = `basin-catalog/${place.bucketName}`;
  const tablePath = `${catalogPath}/namespaces/${place.namespace}/tables/${place.tableName}/maintenance-configs`;
  let catalog: Record<string, unknown> | undefined;
  let credential = 'absent';
  const catalogPolicy: Policy = {};
  const tablePolicy: Policy = {
    compaction: { state: 'enabled', target_size_mb: '128' },
    snapshot_expiration: { state: 'disabled' },
  };
  let tableMisses = options.tableMissingCalls ?? 0;
  const reply = (result: unknown, status = 200) =>
    new Response(JSON.stringify({ success: status < 400, result }), { status });
  const fetcher = vi.fn(async (url: string | URL | Request, init?: Parameters<typeof fetch>[1]) => {
    const path = String(url).split(`/accounts/${accountId}/`)[1] ?? '';
    const method = init?.method ?? 'GET';
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : undefined;
    calls.push({ method, path, body });
    if (path === 'tokens/verify') return reply({ id: writeTokenId, status: 'active' });
    if (path === catalogPath && method === 'GET')
      return catalog
        ? reply(catalog)
        : new Response(
            JSON.stringify({
              success: false,
              result: null,
              errors: [{ code: 40401, message: 'Warehouse not found' }],
            }),
            { status: 404 }
          );
    if (path === `${catalogPath}/enable` && method === 'POST') {
      catalog = {
        id: 'cold-catalog-id',
        name: `${accountId}_${place.bucketName}`,
        status: 'active',
      };
      return reply(catalog);
    }
    if (path === `${catalogPath}/credential` && method === 'POST') {
      credential = 'present';
      return reply({});
    }
    if (path === `${catalogPath}/maintenance-configs`) {
      if (method === 'POST' && !options.ignoreCatalogPolicy)
        Object.assign(catalogPolicy, body as Policy);
      return reply(
        method === 'POST' ? catalogPolicy : { credential_status: credential, ...catalogPolicy }
      );
    }
    if (path === tablePath) {
      if (method === 'GET' && tableMisses > 0) {
        tableMisses--;
        return reply(null, 404);
      }
      if (method === 'POST' && !options.ignoreTablePolicy) {
        const next = { ...(body as Policy) };
        if (options.ignoreCompactionPolicy) delete next.compaction;
        Object.assign(tablePolicy, next);
      }
      return reply({ maintenance_config: tablePolicy });
    }
    return reply(undefined, 404);
  }) as unknown as typeof fetch;

  const metadata = {
    'format-version': 2,
    'table-uuid': 'cc2d8f7a-861e-4b6e-9df1-48faea8ae806',
    location: `s3://${place.bucketName}/${place.namespace}/${place.tableName}`,
    'last-sequence-number': 0,
    'last-updated-ms': 1793000000000,
    properties: {
      'authrim.storage-generation': gen,
      'authrim.schema-digest': LOG_ARCHIVE_COLD_SCHEMA_DIGEST,
    },
    'last-column-id': 21,
    'current-schema-id': 0,
    schemas: [structuredClone(LOG_ARCHIVE_COLD_ICEBERG_SCHEMA)],
    'default-spec-id': 0,
    'partition-specs': [structuredClone(LOG_ARCHIVE_COLD_PARTITION_SPEC)],
    'last-partition-id': 1001,
    'sort-orders': [structuredClone(LOG_ARCHIVE_COLD_WRITE_ORDER)],
    'default-sort-order-id': 1,
    ...(options.snapshots
      ? { 'current-snapshot-id': 5, snapshots: [{ 'snapshot-id': 5, 'timestamp-ms': 1 }] }
      : {}),
  } as unknown as IcebergLoadedTable['metadata'];

  const checkpoints: Record<string, ProvisioningResourceCheckpoint> = {};
  const order: string[] = [];
  const provision: LogArchiveColdProvisionOptions = {
    place,
    storageGeneration: gen,
    hotBucketName: 'demo-logs',
    api: new LogArchiveApi(accountId, 'setup-control-token', fetcher),
    catalogWriteToken: writeToken,
    checkpoints,
    checkpoint: async (resource) => {
      checkpoints[`${resource.kind}:${resource.binding}`] = resource;
    },
    bucketCreationDate: '2026-11-08T01:31:19.733Z',
    assertBucketOwned: async () => {
      order.push('owned');
    },
    prepareColdTable: async () => {
      order.push('table');
      return {
        metadata,
        metadataLocation: `${metadata.location}/metadata/00000.json`,
      };
    },
    loadColdTable: async () => ({
      metadata,
      metadataLocation: `${metadata.location}/metadata/00000.json`,
    }),
    waitForReadiness: async () => undefined,
  };
  return { calls, provision, order, catalogPolicy, tablePolicy, checkpoints, fetcher };
}

describe('cold log archive provisioning', () => {
  it('plans a separate bucket and catalog and validates names without a request', () => {
    const plan = planLogArchiveCold(place);
    expect(plan.resources.map((r) => `${r.kind}:${r.binding}`)).toEqual([
      'r2:LOG_ARCHIVE_COLD',
      'catalog:LOG_ARCHIVE_COLD_CATALOG',
    ]);
    expect(() => planLogArchiveCold({ ...place, namespace: 'Bad-Name' })).toThrow('namespace');
    expect(() => planLogArchiveCold({ ...place, tableName: "x'; DROP" })).toThrow('table');
  });

  it('enables the catalog policy before the table policy and stays inside the cold bucket', async () => {
    const f = fixture();
    const lock = await provisionLogArchiveCold(f.provision);
    expect(f.order).toEqual(['owned', 'table']);
    const posts = f.calls.filter(
      (c) => c.method === 'POST' && c.path.endsWith('maintenance-configs')
    );
    expect(posts.map((c) => c.path.includes('/tables/'))).toEqual([false, true]);
    expect(f.catalogPolicy.snapshot_expiration).toMatchObject({
      state: 'enabled',
      max_snapshot_age: '2d',
      min_snapshots_to_keep: 5,
    });
    expect(f.tablePolicy.compaction).toEqual({ state: 'disabled' });
    expect(f.tablePolicy.snapshot_expiration).toMatchObject({ state: 'enabled' });
    expect(lock.maintenance.policyDigest).toBe(LOG_ARCHIVE_COLD_MAINTENANCE_POLICY_DIGEST);
    expect(lock.maintenance.credential.tokenId).toBe(writeTokenId);
    expect(lock.activation.tableUuid).toBe('cc2d8f7a-861e-4b6e-9df1-48faea8ae806');
    // Every provider call targets the cold bucket (or the account's token verification).
    for (const call of f.calls)
      expect(call.path === 'tokens/verify' || call.path.includes(place.bucketName)).toBe(true);
  });

  it('is idempotent: a second run changes nothing at the provider', async () => {
    const f = fixture();
    await provisionLogArchiveCold(f.provision);
    const before = f.calls.length;
    await provisionLogArchiveCold(f.provision);
    const again = f.calls.slice(before);
    expect(again.some((c) => c.path.endsWith('/enable'))).toBe(false);
    expect(again.some((c) => c.method === 'POST' && c.path.endsWith('maintenance-configs'))).toBe(
      false
    );
  });

  it('fails closed when the provider ignores the catalog snapshot expiration, before the table policy', async () => {
    const f = fixture({ ignoreCatalogPolicy: true });
    await expect(provisionLogArchiveCold(f.provision)).rejects.toThrow(
      'log_archive_cold_catalog_snapshot_expiration_not_enabled'
    );
    expect(f.calls.some((c) => c.path.includes('/tables/') && c.method === 'POST')).toBe(false);
  });

  it('fails closed when the provider ignores the table policy', async () => {
    const f = fixture({ ignoreTablePolicy: true });
    await expect(provisionLogArchiveCold(f.provision)).rejects.toThrow(
      'log_archive_cold_snapshot_expiration_not_enabled'
    );
  });

  it('fails closed when the provider keeps compacting the cold table itself', async () => {
    const f = fixture({ ignoreCompactionPolicy: true });
    await expect(provisionLogArchiveCold(f.provision)).rejects.toThrow(
      'log_archive_cold_provider_compaction_not_disabled'
    );
  });

  it('waits for the table to initialize and refuses a table that already has snapshots', async () => {
    const waited = fixture({ tableMissingCalls: 2 });
    const wait = vi.fn(async () => undefined);
    await provisionLogArchiveCold({ ...waited.provision, waitForReadiness: wait });
    expect(wait).toHaveBeenCalledTimes(2);

    const used = fixture({ snapshots: true });
    await expect(provisionLogArchiveCold(used.provision)).rejects.toThrow(
      'log_archive_cold_initial_table_not_empty'
    );
    // A refused table must not be left with expiration enabled.
    expect(
      used.calls.some((c) => c.method === 'POST' && c.path.endsWith('maintenance-configs'))
    ).toBe(false);
  });

  it('refuses a table swapped between creation and maintenance, before any policy change', async () => {
    const f = fixture();
    const swapped = {
      ...f.provision,
      loadColdTable: async () => {
        const loaded = await f.provision.loadColdTable();
        return {
          ...loaded,
          metadata: { ...loaded.metadata, 'table-uuid': 'dd2d8f7a-861e-4b6e-9df1-48faea8ae806' },
        };
      },
    };
    await expect(provisionLogArchiveCold(swapped)).rejects.toThrow(
      'log_archive_cold_table_changed_during_setup'
    );
    expect(f.calls.some((c) => c.method === 'POST' && c.path.endsWith('maintenance-configs'))).toBe(
      false
    );
  });

  it('refuses a table swapped while waiting for readiness, after the catalog policy', async () => {
    const f = fixture();
    let loads = 0;
    await expect(
      provisionLogArchiveCold({
        ...f.provision,
        loadColdTable: async () => {
          const loaded = await f.provision.loadColdTable();
          // 1st load = first probe; the 2nd (right before the table policy) sees a replacement.
          return ++loads < 2
            ? loaded
            : {
                ...loaded,
                metadata: {
                  ...loaded.metadata,
                  'table-uuid': 'ee2d8f7a-861e-4b6e-9df1-48faea8ae806',
                },
              };
        },
      })
    ).rejects.toThrow('log_archive_cold_table_changed_during_setup');
    expect(f.calls.some((c) => c.method === 'POST' && c.path.includes('/tables/'))).toBe(false);
  });

  it('refuses a table swapped during the readiness wait, before the table policy is written', async () => {
    const f = fixture({ tableMissingCalls: 1 });
    let swapped = false;
    await expect(
      provisionLogArchiveCold({
        ...f.provision,
        waitForReadiness: async () => {
          swapped = true;
        },
        loadColdTable: async () => {
          const loaded = await f.provision.loadColdTable();
          return swapped
            ? {
                ...loaded,
                metadata: {
                  ...loaded.metadata,
                  'table-uuid': 'ff2d8f7a-861e-4b6e-9df1-48faea8ae806',
                },
              }
            : loaded;
        },
      })
    ).rejects.toThrow('log_archive_cold_table_changed_during_setup');
    expect(f.calls.some((c) => c.method === 'POST' && c.path.includes('/tables/'))).toBe(false);
  });

  it('refuses a physical schema change under the same table uuid during setup', async () => {
    const f = fixture();
    let loads = 0;
    await expect(
      provisionLogArchiveCold({
        ...f.provision,
        loadColdTable: async () => {
          const loaded = await f.provision.loadColdTable();
          return ++loads < 2
            ? loaded
            : {
                ...loaded,
                metadata: {
                  ...loaded.metadata,
                  'current-schema-id': 1,
                  schemas: [
                    ...(loaded.metadata.schemas as unknown[]),
                    {
                      ...structuredClone(LOG_ARCHIVE_COLD_ICEBERG_SCHEMA),
                      'schema-id': 1,
                    },
                  ],
                } as never,
              };
        },
      })
    ).rejects.toThrow();
    expect(f.calls.some((c) => c.method === 'POST' && c.path.includes('/tables/'))).toBe(false);
  });

  it('refuses a schema change right after the table was prepared (first re-read)', async () => {
    const f = fixture();
    let loads = 0;
    await expect(
      provisionLogArchiveCold({
        ...f.provision,
        loadColdTable: async () => {
          const loaded = await f.provision.loadColdTable();
          return ++loads < 1
            ? loaded
            : {
                ...loaded,
                metadata: {
                  ...loaded.metadata,
                  'current-schema-id': 1,
                  schemas: [
                    ...(loaded.metadata.schemas as unknown[]),
                    {
                      ...structuredClone(LOG_ARCHIVE_COLD_ICEBERG_SCHEMA),
                      'schema-id': 1,
                    },
                  ],
                } as never,
              };
        },
      })
    ).rejects.toThrow('log_archive_cold_table_changed_during_setup');
    expect(f.calls.some((c) => c.method === 'POST' && c.path.includes('/tables/'))).toBe(false);
  });

  it('refuses the hot bucket before any request, so the hot catalog is never touched', async () => {
    const f = fixture();
    await expect(
      provisionLogArchiveCold({ ...f.provision, hotBucketName: place.bucketName })
    ).rejects.toThrow('log_archive_cold_bucket_must_differ_from_hot');
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.order).toEqual([]);
  });

  it('stops before any provider request when the bucket is not proven ours', async () => {
    const f = fixture();
    await expect(
      provisionLogArchiveCold({
        ...f.provision,
        assertBucketOwned: async () => {
          throw new Error('log_archive_bucket_ownership_incomplete');
        },
      })
    ).rejects.toThrow('ownership');
    expect(f.fetcher).not.toHaveBeenCalled();
  });
});

describe('cold log archive lock and bucket identity', () => {
  const archive = createLogArchiveConfig('demo', 'scheduled');

  it('derives a cold place that can never equal the hot bucket', () => {
    const cold = deriveLogArchiveColdPlace(archive);
    expect(cold.bucketName).toBe('demo-log-archive-cold');
    expect(cold.bucketName).not.toBe(archive.bucketName);
    expect(cold.tableName).toContain(archive.storageGeneration.replaceAll('-', ''));
  });

  it('accepts a matching lock and rejects other generation, bucket, account or catalog', async () => {
    const base = deriveLogArchiveColdPlace(archive);
    const good = {
      ...base,
      storageGeneration: archive.storageGeneration,
      accountId,
      catalogUri: `https://catalog.cloudflarestorage.com/${accountId}/${base.bucketName}`,
      warehouse: `${accountId}_${base.bucketName}`,
      catalog: { id: 'c', name: `${accountId}_${base.bucketName}` },
      maintenance: {
        policyDigest: LOG_ARCHIVE_COLD_MAINTENANCE_POLICY_DIGEST,
        snapshotExpiration: { state: 'enabled', maxSnapshotAge: '2d', minSnapshotsToKeep: 5 },
        providerCompaction: 'disabled',
        credential: {
          tokenId: writeTokenId,
          source: 'catalog_write_token',
          status: 'present',
          registeredAt: '2026-12-03T00:00:00.000Z',
        },
      },
      activation: {
        basis: 'new_owned_empty_table',
        tableUuid: 'cc2d8f7a-861e-4b6e-9df1-48faea8ae806',
        schemaId: 0,
        specId: 0,
        physicalFingerprint: 'e'.repeat(64),
        metadataLocation: 's3://x/y',
        checkedAt: '2026-12-03T00:00:00.000Z',
      },
    };
    expect(() => assertLogArchiveColdLockMatches(archive, good, accountId)).not.toThrow();
    const bad = (patch: Record<string, unknown>, account = accountId) =>
      expect(() =>
        assertLogArchiveColdLockMatches(archive, { ...good, ...patch }, account)
      ).toThrow('cold');
    bad({ storageGeneration: '11111111-2222-4333-8444-555555555555' });
    bad({ bucketName: archive.bucketName });
    bad({ catalogUri: 'https://catalog.cloudflarestorage.com/x/y' });
    bad({}, 'b'.repeat(32));
  });

  it('adds the cold bucket to the required R2 buckets only when asked', () => {
    const without = getRequiredR2Buckets('demo', { logArchiveBucketName: 'demo-log-archive' });
    expect(without.some((b) => b.binding === 'LOG_ARCHIVE_COLD')).toBe(false);
    const withCold = getRequiredR2Buckets('demo', {
      logArchiveBucketName: 'demo-log-archive',
      logArchiveColdBucketName: 'demo-log-archive-cold',
    });
    expect(withCold.find((b) => b.binding === 'LOG_ARCHIVE_COLD')?.name).toBe(
      'demo-log-archive-cold'
    );
  });

  it('projects runtime vars only from a lock that matches the config', () => {
    const base = deriveLogArchiveColdPlace(archive);
    const lock = {
      ...base,
      storageGeneration: archive.storageGeneration,
      accountId,
      catalogUri: `https://catalog.cloudflarestorage.com/${accountId}/${base.bucketName}`,
      warehouse: `${accountId}_${base.bucketName}`,
      catalog: { id: 'c', name: `${accountId}_${base.bucketName}` },
      maintenance: {
        policyDigest: LOG_ARCHIVE_COLD_MAINTENANCE_POLICY_DIGEST,
        snapshotExpiration: { state: 'enabled', maxSnapshotAge: '2d', minSnapshotsToKeep: 5 },
        providerCompaction: 'disabled',
        credential: {
          tokenId: writeTokenId,
          source: 'catalog_write_token',
          status: 'present',
          registeredAt: '2026-12-03T00:00:00.000Z',
        },
      },
      activation: {
        basis: 'new_owned_empty_table',
        tableUuid: 'cc2d8f7a-861e-4b6e-9df1-48faea8ae806',
        schemaId: 0,
        specId: 0,
        physicalFingerprint: 'e'.repeat(64),
        metadataLocation: 's3://x/y',
        checkedAt: '2026-12-03T00:00:00.000Z',
      },
    };
    const vars = logArchiveColdRuntimeVars(archive, lock, accountId);
    expect(vars.AUTHRIM_LOG_ARCHIVE_COLD_BUCKET).toBe('demo-log-archive-cold');
    expect(vars.AUTHRIM_LOG_ARCHIVE_COLD_TABLE).toBe(base.tableName);
    expect(() =>
      logArchiveColdRuntimeVars(archive, { ...lock, bucketName: archive.bucketName }, accountId)
    ).toThrow('cold');
    // A lock for another account must not pass even when it is internally consistent.
    expect(() => logArchiveColdRuntimeVars(archive, lock, 'b'.repeat(32))).toThrow('cold');
  });

  it('persists the cold lock in a freshly created lock file', () => {
    const cold = { marker: 'cold' } as unknown as NonNullable<
      ProvisionedResources['logArchiveCold']
    >;
    const lock = createLockFile('demo', {
      d1: [],
      kv: [],
      queues: [],
      r2: [],
      logArchiveCold: cold,
    } as unknown as ProvisionedResources);
    expect(lock.logArchiveCold).toBe(cold);
  });

  it('distributes the cold write token only to ar-management, and only when cold is configured', () => {
    const name = 'LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN';
    expect(getSecretNamesForWorker('ar-management', { logArchive: true })).not.toContain(name);
    expect(
      getSecretNamesForWorker('ar-management', { logArchive: true, logArchiveCold: true })
    ).toContain(name);
    expect(
      getSecretNamesForWorker('ar-auth', { logArchive: true, logArchiveCold: true })
    ).not.toContain(name);
    expect(
      requiredWorkerSecretNames('ar-management', undefined, {
        logArchive: true,
        logArchiveCold: true,
      }).all
    ).toContain(name);
  });

  it('detects the cold place in a generated config only inside the selected environment', () => {
    const toml = '[env.demo.vars]\nAUTHRIM_LOG_ARCHIVE_COLD_BUCKET = "demo-log-archive-cold"\n';
    expect(parseGeneratedLogArchiveCold(toml, 'demo')).toBe(true);
    expect(parseGeneratedLogArchiveCold(toml, 'other')).toBe(false);
  });

  it('counts the cold bucket and catalog in the planned resources', () => {
    const base = { env: 'demo', createR2: false, logArchive: archive } as never;
    const without = getProvisioningResourceCount(base);
    const withCold = getProvisioningResourceCount({
      ...(base as object),
      logArchiveColdBucketName: 'demo-log-archive-cold',
    } as never);
    expect(withCold - without).toBe(2);
  });
});
