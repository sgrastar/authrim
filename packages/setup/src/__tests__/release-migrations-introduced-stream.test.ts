import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  readReleaseMigrationManifest,
  ReleaseMigrationManifestSchema,
  serializeReleaseMigrationManifest,
  type ReleaseMigrationManifest,
} from '../core/release-migrations.js';

const DRAFT_MANIFEST = fileURLToPath(
  new URL('../../../../migrations/release-manifest.draft.json', import.meta.url)
);
const BASELINE_ERROR = 'Fresh-install streams must contain exactly one selected series baseline';

type Stream = ReleaseMigrationManifest['streams'][number];

function file(path: string, fill: string): { path: string; checksum: string } {
  return { path, checksum: fill.repeat(64) };
}

function controlPostgresql(paths: string[]): Stream {
  return {
    id: 'control-postgresql',
    schemaFamily: 'control',
    dialect: 'postgresql',
    targetKind: 'postgresql-connection',
    logicalRoles: ['control'],
    files: paths.map((path, index) => file(path, String(index + 1))),
  };
}

function coreD1(paths: string[]): Stream {
  return {
    id: 'core-d1',
    schemaFamily: 'core',
    dialect: 'sqlite',
    targetKind: 'cloudflare-d1',
    logicalRoles: ['core', 'tenant_core'],
    files: paths.map((path, index) => file(path, String(index + 5))),
  };
}

function manifest(productVersion: string, baseline: string, streams: Stream[]) {
  return ReleaseMigrationManifestSchema.safeParse({
    formatVersion: 2,
    productVersion,
    freshInstallBaseline: { productVersion: baseline },
    streams,
  });
}

function issues(result: ReturnType<typeof manifest>): string[] {
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
}

describe('fresh-install baseline rule for a stream introduced inside a series', () => {
  it('accepts the repository draft, which carries the 0.5.2 PostgreSQL streams without a baseline', () => {
    const draft = readReleaseMigrationManifest(DRAFT_MANIFEST);
    expect(draft.freshInstallBaseline).toEqual({ productVersion: '0.5.0' });
    expect(draft.streams.find((stream) => stream.id === 'control-postgresql')?.files).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: '001_control_rollout_status.sql' })])
    );
    expect(
      draft.streams
        .find((stream) => stream.id === 'control-postgresql')
        ?.files.some((item) => item.path.endsWith('_baseline.sql'))
    ).toBe(false);
    expect(draft.streams.find((stream) => stream.id === 'admin-postgresql')?.files).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: '001_admin_identity.sql' })])
    );
    expect(
      draft.streams
        .find((stream) => stream.id === 'admin-postgresql')
        ?.files.some((item) => item.path.endsWith('_baseline.sql'))
    ).toBe(false);
    // The contract-only field never reaches manifest JSON.
    expect(serializeReleaseMigrationManifest(draft)).not.toContain('introducedInProductVersion');
  });

  it('rejects a control-postgresql baseline under a baseline older than the stream', () => {
    const result = manifest('0.5.2', '0.5.0', [
      coreD1(['001_0_5_0_core_baseline.sql']),
      controlPostgresql(['001_0_5_0_control_baseline.sql', '001_control_rollout_status.sql']),
    ]);
    expect(result.success).toBe(false);
    expect(issues(result).some((message) => message.startsWith(BASELINE_ERROR))).toBe(true);
    expect(
      manifest('0.5.2', '0.5.0', [
        coreD1(['001_0_5_0_core_baseline.sql']),
        controlPostgresql(['001_control_rollout_status.sql']),
      ]).success
    ).toBe(true);
  });

  it('still rejects an existing stream that has files but no series baseline', () => {
    const result = manifest('0.5.2', '0.5.0', [
      coreD1(['002_0_5_1_core_delta.sql']),
      controlPostgresql(['001_control_rollout_status.sql']),
    ]);
    expect(result.success).toBe(false);
    expect(issues(result).some((message) => message.startsWith(BASELINE_ERROR))).toBe(true);
  });

  it('requires exactly one baseline once the fresh-install baseline reaches the stream', () => {
    const withoutBaseline = manifest('0.6.0', '0.6.0', [
      coreD1(['001_0_6_0_core_baseline.sql']),
      controlPostgresql(['001_control_rollout_status.sql']),
    ]);
    expect(withoutBaseline.success).toBe(false);
    expect(issues(withoutBaseline).some((message) => message.startsWith(BASELINE_ERROR))).toBe(
      true
    );
    expect(
      manifest('0.6.0', '0.6.0', [
        coreD1(['001_0_6_0_core_baseline.sql']),
        controlPostgresql(['001_0_6_0_control_baseline.sql']),
      ]).success
    ).toBe(true);
  });
});
