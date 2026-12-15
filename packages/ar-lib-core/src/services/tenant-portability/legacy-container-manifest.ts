import type {
  TenantBackupContainerDatasetV2,
  TenantBackupContainerManifestV2,
} from './backup-container-v2';
import {
  encodeTenantBundleManifest,
  type TenantBundleManifest,
  type TenantBundleManifestExpectation,
} from './bundle-manifest';
import { LEGACY_ABSENT_DATASET_IDS } from './legacy-sqlite-compat';

/**
 * The container and the bundle manifest must list the same datasets in the same order. Only then
 * may a dataset missing from both be completed; a manifest naming a dataset the container lacks
 * (or the reverse) is never completed.
 */
export function assertContainerDatasetsMatchBackup(
  backup: Pick<TenantBundleManifest, 'datasets'>,
  container: readonly { id: string }[]
): void {
  if (
    backup.datasets.length !== container.length ||
    backup.datasets.some((dataset, index) => dataset.id !== container[index]?.id)
  )
    throw new Error('invalid_tenant_backup_container_v2');
}

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

/**
 * A verified container from before a dataset existed: the bundle manifest gains that dataset
 * (validated against the installed registry) and the container gains an empty, zero-length entry
 * for it at the end, so every later reader sees a complete, zero-row dataset. A container that
 * lacks anything else is returned unchanged and fails the exact checks as before.
 */
export function completeLegacyContainerManifest(
  manifest: TenantBackupContainerManifestV2,
  expected: TenantBundleManifestExpectation
): TenantBackupContainerManifestV2 {
  assertContainerDatasetsMatchBackup(manifest.backup, manifest.datasets);
  const backup = JSON.parse(
    new TextDecoder().decode(encodeTenantBundleManifest(manifest.backup, expected))
  ) as TenantBundleManifest;
  const present = new Set(manifest.datasets.map(({ id }) => id));
  const added: TenantBackupContainerDatasetV2[] = backup.datasets
    .filter(({ id }) => !present.has(id) && LEGACY_ABSENT_DATASET_IDS.includes(id))
    .map(({ id }) => ({
      id,
      rows: 0,
      bytes: 0,
      sha256: EMPTY_SHA256,
      offset: manifest.totalBytes,
    }));
  return { ...manifest, backup, datasets: [...manifest.datasets, ...added] };
}
