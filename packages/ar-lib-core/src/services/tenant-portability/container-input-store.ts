import type { DatabaseAdapter } from '../../db/adapter';
import type { TenantBackupContainerManifestV2 } from './backup-container-v2';
import type { TenantBackupInputIdentity } from './input-frame-reader';
import type { TenantBackupLease } from './operation-store';

export interface SavedContainerInput {
  object_key: string;
  object_version: string;
  object_etag: string;
  object_size: number;
  manifest_sha256: string;
  dataset_stats_json: string;
  verified_at?: number;
}

const CAS_ATTEMPTS = 12;

function fail(): never {
  throw new Error('backup_container_input_store_invalid');
}

async function digest(value: string): Promise<string> {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))),
    (byte) => byte.toString(16).padStart(2, '0')
  ).join('');
}

function parseContainerInputs(raw: string | null | undefined): Record<string, SavedContainerInput> {
  try {
    const parsed = JSON.parse(raw ?? '{}') as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail();
    return parsed as Record<string, SavedContainerInput>;
  } catch {
    return fail();
  }
}

/** Durable input-level verification; no row, event or empty-dataset checkpoints. */
export class TenantBackupContainerInputStore {
  constructor(
    private readonly database: Pick<DatabaseAdapter, 'queryOne'>,
    private readonly lease: TenantBackupLease,
    private readonly now: () => number
  ) {}

  async save(
    bundleId: string,
    identity: Readonly<TenantBackupInputIdentity>,
    manifest: TenantBackupContainerManifestV2,
    /** Datasets an older backup lacked and that were completed as empty (see legacy-container-manifest). */
    legacyCompleted: readonly string[] = []
  ): Promise<void> {
    const timestamp = this.now();
    const stats = JSON.stringify({
      formatVersion: 2,
      datasets: manifest.datasets,
      ...(legacyCompleted.length ? { legacyCompleted: [...legacyCompleted] } : {}),
      registeredDatasets: manifest.backup.datasets.map((dataset) => ({
        id: dataset.id,
        module: dataset.module,
        kind: dataset.kind,
        store: dataset.store,
        schemaVersion: dataset.schemaVersion,
        disposition: dataset.disposition,
      })),
      totalRows: manifest.totalRows,
      totalBytes: manifest.totalBytes,
      dataSha256: manifest.dataSha256,
    });
    const manifestSha256 = await digest(JSON.stringify(manifest.backup));
    if (
      !/^[a-f0-9]{32}$/.test(bundleId) ||
      !identity.key ||
      !identity.version ||
      !identity.etag ||
      !Number.isSafeInteger(identity.size) ||
      identity.size < 1 ||
      !Number.isSafeInteger(timestamp) ||
      timestamp < 0
    )
      fail();

    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const currentTs = this.now();
      if (!Number.isSafeInteger(currentTs) || currentTs < 0) fail();
      const row = await this.database.queryOne<{ container_inputs_json: string }>(
        `SELECT container_inputs_json FROM tenant_backup_operations
         WHERE id=? AND tenant_id=? AND kind='import' AND state='running'
           AND lease_owner=? AND fencing_token=? AND lease_expires_at>? AND updated_at<=?`,
        [
          this.lease.operationId,
          this.lease.tenantId,
          this.lease.owner,
          this.lease.fencingToken,
          currentTs,
          currentTs,
        ]
      );
      if (!row) fail();
      const map = parseContainerInputs(row.container_inputs_json);
      if (!Object.hasOwn(map, bundleId)) {
        const nextMap: Record<string, SavedContainerInput> = {
          ...map,
          [bundleId]: {
            object_key: identity.key,
            object_version: identity.version,
            object_etag: identity.etag,
            object_size: identity.size,
            manifest_sha256: manifestSha256,
            dataset_stats_json: stats,
            verified_at: currentTs,
          },
        };
        const updated = await this.database.queryOne<{ id: string }>(
          `UPDATE tenant_backup_operations SET container_inputs_json=?
           WHERE id=? AND tenant_id=? AND kind='import' AND state='running'
             AND lease_owner=? AND fencing_token=? AND lease_expires_at>? AND updated_at<=?
             AND container_inputs_json=? RETURNING id`,
          [
            JSON.stringify(nextMap),
            this.lease.operationId,
            this.lease.tenantId,
            this.lease.owner,
            this.lease.fencingToken,
            currentTs,
            currentTs,
            row.container_inputs_json,
          ]
        );
        if (!updated) continue;
      }
      break;
    }

    const saved = await this.load(bundleId);
    if (
      saved.object_key !== identity.key ||
      saved.object_version !== identity.version ||
      saved.object_etag !== identity.etag ||
      saved.object_size !== identity.size ||
      saved.manifest_sha256 !== manifestSha256 ||
      saved.dataset_stats_json !== stats
    )
      fail();
  }

  async load(bundleId: string): Promise<SavedContainerInput> {
    const timestamp = this.now();
    if (!/^[a-f0-9]{32}$/.test(bundleId) || !Number.isSafeInteger(timestamp) || timestamp < 0)
      fail();
    const row = await this.database.queryOne<{ container_inputs_json: string }>(
      `SELECT container_inputs_json FROM tenant_backup_operations
       WHERE id=? AND tenant_id=? AND kind='import' AND state='running'
         AND lease_owner=? AND fencing_token=? AND lease_expires_at>? AND updated_at<=?`,
      [
        this.lease.operationId,
        this.lease.tenantId,
        this.lease.owner,
        this.lease.fencingToken,
        timestamp,
        timestamp,
      ]
    );
    if (!row) fail();
    const map = parseContainerInputs(row.container_inputs_json);
    const saved = Object.hasOwn(map, bundleId) ? map[bundleId] : undefined;
    if (
      !saved ||
      typeof saved.object_key !== 'string' ||
      typeof saved.object_version !== 'string' ||
      typeof saved.object_etag !== 'string' ||
      !Number.isSafeInteger(saved.object_size) ||
      typeof saved.manifest_sha256 !== 'string' ||
      typeof saved.dataset_stats_json !== 'string'
    )
      fail();
    return {
      object_key: saved.object_key,
      object_version: saved.object_version,
      object_etag: saved.object_etag,
      object_size: saved.object_size,
      manifest_sha256: saved.manifest_sha256,
      dataset_stats_json: saved.dataset_stats_json,
    };
  }
}

/** The datasets completed for an older backup, from a saved receipt's statistics. */
export function legacyCompletedDatasetIds(datasetStatsJson: string): string[] {
  try {
    const stats = JSON.parse(datasetStatsJson) as { legacyCompleted?: unknown };
    if (stats.legacyCompleted === undefined) return [];
    if (
      !Array.isArray(stats.legacyCompleted) ||
      stats.legacyCompleted.some((id) => typeof id !== 'string')
    )
      return fail();
    return stats.legacyCompleted as string[];
  } catch {
    return fail();
  }
}
