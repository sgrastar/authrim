import { beforeAll, describe, expect, it } from 'vitest';
import {
  canonicalSnapshotJson,
  emptyKeyManagerTenantBackupSnapshot,
  keyManagerTenantBackupSnapshotDigest,
  normalizeExtendedKeyManagerTenantBackupSnapshot,
  type KeyManagerTenantBackupSnapshot,
} from '../key-manager-portability';
import {
  openKeyManagerState,
  sealKeyManagerState,
  type KeyManagerStateEnvelope,
} from '../key-manager-state-envelope';
import {
  createInMemoryDataKeyPort,
  fromBase64,
  testEcKey,
  toBase64,
} from './key-manager-state-test-support';

let snapshot: KeyManagerTenantBackupSnapshot;
let privatePem: string;

beforeAll(async () => {
  const draft = emptyKeyManagerTenantBackupSnapshot();
  const key = await testEcKey('oidc-es256-1');
  privatePem = key.privatePEM;
  draft.oidcEs256.keys.push(key);
  draft.oidcEs256.activeKeyId = key.kid;
  draft.rsa.secrets['client-secret-hmac'] = {
    secretRef: 'client-secret-hmac',
    active: { kid: 'secret-1', value: 'secret-value-not-in-envelope', createdAt: 100 },
    updatedAt: 100,
  };
  draft.revision = 7;
  snapshot = await normalizeExtendedKeyManagerTenantBackupSnapshot(draft);
});

function flipBase64(value: string): string {
  const bytes = fromBase64(value);
  bytes[bytes.length - 1] ^= 0x01;
  return toBase64(bytes);
}

describe('key manager state envelope', () => {
  it('round-trips a snapshot', async () => {
    const dataKeys = await createInMemoryDataKeyPort();
    const envelope = await sealKeyManagerState({ tenantId: 'tenant-a', snapshot, dataKeys });
    expect(envelope).toMatchObject({
      kind: 'authrim.key_manager_state_envelope.v1',
      version: 1,
      tenantId: 'tenant-a',
      revision: 7,
      digest: await keyManagerTenantBackupSnapshotDigest(snapshot),
      keyId: 'test-wrapping-key',
      algorithm: 'AES-256-GCM',
    });
    // Survives storage as JSON text.
    const stored = JSON.parse(JSON.stringify(envelope)) as unknown;
    const opened = await openKeyManagerState({ tenantId: 'tenant-a', envelope: stored, dataKeys });
    expect(opened.revision).toBe(7);
    expect(opened.digest).toBe(envelope.digest);
    expect(canonicalSnapshotJson(opened.snapshot)).toBe(canonicalSnapshotJson(snapshot));
  });

  it('uses a fresh data key per seal and zeroes the plaintext data key', async () => {
    const dataKeys = await createInMemoryDataKeyPort();
    const first = await sealKeyManagerState({ tenantId: 'tenant-a', snapshot, dataKeys });
    const second = await sealKeyManagerState({ tenantId: 'tenant-a', snapshot, dataKeys });
    expect(dataKeys.generateCalls).toBe(2);
    expect(first.wrappedDataKey).not.toBe(second.wrappedDataKey);
    expect(first.iv).not.toBe(second.iv);
    expect(first.ciphertext).not.toBe(second.ciphertext);
    expect(first.digest).toBe(second.digest);
    for (const plaintext of dataKeys.issued)
      expect(plaintext.every((byte) => byte === 0)).toBe(true);
  });

  it('never carries key or secret material in clear', async () => {
    const dataKeys = await createInMemoryDataKeyPort();
    const serialized = JSON.stringify(
      await sealKeyManagerState({ tenantId: 'tenant-a', snapshot, dataKeys })
    );
    expect(serialized).not.toContain('PRIVATE KEY');
    const pemBody = privatePem.split('\n').filter((line) => line && !line.startsWith('-----'));
    for (const line of pemBody) expect(serialized).not.toContain(line);
    expect(serialized).not.toContain('secret-value-not-in-envelope');
    expect(serialized).not.toContain('oidc-es256-1');
  });

  describe('refusals', () => {
    let dataKeys: Awaited<ReturnType<typeof createInMemoryDataKeyPort>>;
    let envelope: KeyManagerStateEnvelope;

    beforeAll(async () => {
      dataKeys = await createInMemoryDataKeyPort();
      envelope = await sealKeyManagerState({ tenantId: 'tenant-a', snapshot, dataKeys });
    });

    const open = (value: unknown, tenantId = 'tenant-a') =>
      openKeyManagerState({ tenantId, envelope: value, dataKeys });

    it('refuses another tenant', async () => {
      await expect(open(envelope, 'tenant-b')).rejects.toMatchObject({ code: 'tenant_mismatch' });
    });

    it('refuses tampered ciphertext, iv and authenticated fields', async () => {
      const cases: Partial<KeyManagerStateEnvelope>[] = [
        { ciphertext: flipBase64(envelope.ciphertext) },
        { iv: flipBase64(envelope.iv) },
        { digest: envelope.digest.replace(/^./u, (c) => (c === '0' ? '1' : '0')) },
        { revision: envelope.revision + 1 },
      ];
      for (const change of cases) {
        await expect(open({ ...envelope, ...change })).rejects.toMatchObject({
          code: 'decrypt_failed',
        });
      }
    });

    it('refuses a data key wrapped for another tenant', async () => {
      // A row moved to another tenant: the wrapping context no longer matches.
      await expect(open({ ...envelope, tenantId: 'tenant-b' }, 'tenant-b')).rejects.toMatchObject({
        code: 'data_key_invalid',
      });
      // Another tenant's data key spliced into this tenant's envelope.
      const other = await sealKeyManagerState({ tenantId: 'tenant-b', snapshot, dataKeys });
      await expect(
        open({ ...envelope, wrappedDataKey: other.wrappedDataKey })
      ).rejects.toMatchObject({ code: 'data_key_invalid' });
      await expect(open({ ...envelope, keyId: 'another-key' })).rejects.toMatchObject({
        code: 'data_key_invalid',
      });
    });

    it('refuses unknown kinds, versions and malformed shapes', async () => {
      await expect(open({ ...envelope, kind: 'authrim.other.v1' })).rejects.toMatchObject({
        code: 'unsupported_kind',
      });
      await expect(open({ ...envelope, version: 2 })).rejects.toMatchObject({
        code: 'unsupported_version',
      });
      const malformed: unknown[] = [
        null,
        [],
        { ...envelope, extra: true },
        (({ iv: _iv, ...rest }) => rest)(envelope),
        { ...envelope, algorithm: 'AES-128-GCM' },
        { ...envelope, keyId: 'k'.repeat(2049) },
        { ...envelope, tenantId: 't'.repeat(257) },
        { ...envelope, wrappedDataKey: 'A'.repeat(4100) },
        { ...envelope, iv: 'not base64!' },
        { ...envelope, iv: toBase64(new Uint8Array(16)) },
        { ...envelope, digest: 'ABC' },
        { ...envelope, revision: -1 },
        { ...envelope, ciphertext: '' },
      ];
      for (const value of malformed) {
        await expect(open(value)).rejects.toMatchObject({ code: 'envelope_invalid' });
      }
    });
  });
});
