import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { encodeTenantBackupContainerV2 } from '@authrim/ar-lib-core/services/tenant-portability/backup-container-v2';
import { createTenantBundleKeyEnvelope } from '@authrim/ar-lib-core/services/tenant-portability/bundle-key-envelope';
import type { TenantBundleManifest } from '@authrim/ar-lib-core/services/tenant-portability/bundle-manifest';
import type { TenantPortableDataset } from '@authrim/ar-lib-core/services/tenant-portability/module-contract';
import { openVerifiedTenantBackupV2, type OpenVerifiedTenantBackupV2Input } from './backup-reader';

// Lets one test present a container whose dataset list disagrees with its bundle manifest.
const tamper = vi.hoisted(() => ({ addSettings: false }));
vi.mock(
  '@authrim/ar-lib-core/services/tenant-portability/input-container-verification',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@authrim/ar-lib-core/services/tenant-portability/input-container-verification')
      >();
    return {
      ...actual,
      verifyTenantBackupContainerV2Slice: (
        input: Parameters<typeof actual.verifyTenantBackupContainerV2Slice>[0]
      ) =>
        actual.verifyTenantBackupContainerV2Slice({
          ...input,
          acceptManifest: (manifest) =>
            input.acceptManifest(
              tamper.addSettings
                ? {
                    ...manifest,
                    datasets: [
                      ...manifest.datasets,
                      {
                        id: 'core.credential_issuance_settings',
                        rows: 0,
                        bytes: 0,
                        sha256: createHash('sha256').update('').digest('hex'),
                        offset: manifest.totalBytes,
                      },
                    ],
                  }
                : manifest
            ),
        }),
    };
  }
);

const TENANT = 'tenant-a';
const NOW = 1_700_000_000_000;
const PASSPHRASE = 'synthetic-test-passphrase-only';
const dataset = (
  id: string,
  module: TenantPortableDataset['module'],
  kind: TenantPortableDataset['kind']
): TenantPortableDataset => ({
  id,
  module,
  kind,
  store: 'database',
  schemaVersion: 1,
  disposition: 'include',
});
const ACCOUNTS = dataset('core.identity_accounts', 'users', 'users');
const SETTINGS = dataset('core.credential_issuance_settings', 'credentials', 'settings');
const BAN = dataset('admin.admin_coordination_state.users', 'users', 'users');
const ROW = { tenant_id: ['text', TENANT], id: ['text', 'account:alice'] };
const SELECTION = {
  settings: true,
  users: true,
  admin: false,
  artifacts: false,
  logs: { audit: false, other: false, sensitive: false, period: 7 as const },
};
const SOURCE = {
  tenantId: TENANT,
  issuer: 'https://tenant-a.example.test',
  productVersion: '0.4.2',
};

let artifact: Uint8Array;
let manifest: TenantBundleManifest;
const directories: string[] = [];

beforeAll(async () => {
  const session = await createTenantBundleKeyEnvelope(PASSPHRASE);
  const bundleId = Array.from(session.envelope.subarray(1, 17), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
  // Taken before core migration 010: the settings dataset does not exist yet.
  manifest = {
    formatVersion: 1,
    bundleId,
    source: SOURCE,
    snapshotId: 'snapshot-a',
    boundaryUnixMs: NOW - 60_000,
    inventoryDigestSha256: 'a'.repeat(64),
    selection: SELECTION,
    datasets: [ACCOUNTS],
  };
  const encoded = await encodeTenantBackupContainerV2({
    manifest,
    session,
    datasets: (async function* () {
      yield {
        datasetId: ACCOUNTS.id,
        chunks: (async function* () {
          yield new TextEncoder().encode(`${JSON.stringify(ROW)}\n`);
        })(),
      };
    })(),
  });
  artifact = encoded.parts[0];
});

afterEach(async () => {
  tamper.addSettings = false;
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))
  );
});

async function input(installed: TenantPortableDataset[]): Promise<OpenVerifiedTenantBackupV2Input> {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'authrim-offline-backup-'));
  directories.push(directory);
  const path = join(directory, 'part-0.bin');
  await writeFile(path, artifact);
  return {
    partPaths: [path],
    receipt: {
      source: SOURCE,
      bundleId: manifest.bundleId,
      snapshotId: manifest.snapshotId,
      inventoryDigestSha256: manifest.inventoryDigestSha256,
      parts: [
        { size: artifact.length, sha256: createHash('sha256').update(artifact).digest('hex') },
      ],
    },
    passphrase: PASSPHRASE,
    selection: SELECTION,
    datasets: installed,
    maxSnapshotAgeMs: 60 * 60 * 1000,
    nowMs: NOW,
  };
}

describe('offline reader and a backup from before core migration 010', () => {
  it('opens it against the current dataset list, with the settings dataset empty', async () => {
    const verified = await openVerifiedTenantBackupV2(await input([ACCOUNTS, SETTINGS]));
    expect(verified.manifest.datasets.map(({ id }) => id)).toEqual([ACCOUNTS.id, SETTINGS.id]);
    expect(verified.legacyCompletedDatasetIds).toEqual([SETTINGS.id]);
    const accounts = verified.dataset(ACCOUNTS.id);
    expect(JSON.parse((await accounts.readNextRow(null))?.rowJson ?? '{}')).toEqual(ROW);
    const settings = verified.dataset(SETTINGS.id);
    expect(settings.rows).toBe(0);
    expect(settings.bytes).toBe(0);
    expect(await settings.readNextRow(null)).toBeNull();
    await verified.close();
  });

  it('still rejects a backup missing any other installed dataset', async () => {
    const other = dataset('core.roles', 'authorization', 'settings');
    await expect(
      openVerifiedTenantBackupV2(await input([ACCOUNTS, SETTINGS, other]))
    ).rejects.toThrow('aws_backup_reader_invalid');
  });

  it('rejects a container that lists the settings dataset when the bundle manifest does not', async () => {
    tamper.addSettings = true;
    await expect(openVerifiedTenantBackupV2(await input([ACCOUNTS, SETTINGS]))).rejects.toThrow(
      'aws_backup_reader_invalid'
    );
  });

  it('opens a backup from before the identifier ban dataset too, completing both as empty', async () => {
    const verified = await openVerifiedTenantBackupV2(await input([ACCOUNTS, SETTINGS, BAN]));
    expect(verified.manifest.datasets.map(({ id }) => id)).toEqual([
      ACCOUNTS.id,
      SETTINGS.id,
      BAN.id,
    ]);
    expect(verified.legacyCompletedDatasetIds).toEqual([SETTINGS.id, BAN.id]);
    for (const id of [SETTINGS.id, BAN.id]) {
      const empty = verified.dataset(id);
      expect([empty.rows, empty.bytes]).toEqual([0, 0]);
      expect(await empty.readNextRow(null)).toBeNull();
    }
    await verified.close();
  });

  it('does not accept a missing ban dataset without the missing settings dataset', async () => {
    // Installed set without the settings dataset: the backup cannot be shown to be pre-010.
    await expect(openVerifiedTenantBackupV2(await input([ACCOUNTS, BAN]))).rejects.toThrow(
      'aws_backup_reader_invalid'
    );
  });
});
