import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { encodeKeyManagerTenantBackupRow } from '../key-manager-dataset';
import {
  normalizeExtendedKeyManagerTenantBackupSnapshot,
  normalizeKeyManagerTenantBackupSnapshot,
} from '../key-manager-portability';

/**
 * Old-format snapshots (no revision, no tombstones) must keep the exact bytes they had before
 * the format grew. The expected hashes were produced by the normalizer and row encoder as they
 * were before revision and tombstones existed, over the fixed inputs in the fixture file
 * (test-only key material). Cases: a full snapshot, one without `requestObjectEnc` and without
 * `retiredPublicKeys`, and the same with an empty `retiredPublicKeys`.
 */
interface GoldenCase {
  input: unknown;
  normalizedJsonSha256: string;
  encodedRowSha256: string;
}

const golden = JSON.parse(
  readFileSync(new URL('./fixtures/key-manager-old-format-golden.json', import.meta.url), 'utf8')
) as Record<string, GoldenCase>;

async function sha256(value: string | Uint8Array): Promise<string> {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

describe('old-format key manager snapshots keep their bytes', () => {
  it('has the three cases', () => {
    expect(Object.keys(golden).sort()).toEqual(['full', 'legacyAbsent', 'legacyEmpty']);
  });

  it.each(Object.entries(golden))('%s', async (_name, item) => {
    for (const normalize of [
      normalizeKeyManagerTenantBackupSnapshot,
      normalizeExtendedKeyManagerTenantBackupSnapshot,
    ]) {
      const normalized = await normalize(structuredClone(item.input));
      expect(await sha256(JSON.stringify(normalized))).toBe(item.normalizedJsonSha256);
      expect(await sha256(await encodeKeyManagerTenantBackupRow('tenant-golden', normalized))).toBe(
        item.encodedRowSha256
      );
    }
  });
});
