// Subject references where tenant secrets are read through KEY_RUNTIME_PORTS: the key comes from
// the tenant's own secret (never the root key), each tenant's references open only under its own
// secret, and a missing or unreadable secret refuses rather than seals under anything else.
import { describe, expect, it, vi } from 'vitest';
import type { KeyRuntimePorts, KeyRuntimeSecret } from '../../types/key-runtime-ports';
import {
  isSubjectReferenceAvailable,
  isSubjectReferenceAvailableForTenant,
  openSubjectReference,
  resolveIssuedTokenAccount,
  sealSubjectReference,
  subjectReferenceSecretRef,
  SUBJECT_REFERENCE_CLAIM,
} from '../subject-reference';

function secretValue(fill: number): string {
  return btoa(String.fromCharCode(...new Uint8Array(32).fill(fill)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function keyPorts(values: Record<string, string | Error>) {
  const getSecret = vi.fn(
    async ({ tenantId, secretRef }: { tenantId: string; secretRef: string }) => {
      const value = values[tenantId];
      if (value instanceof Error) throw value;
      if (value === undefined || secretRef !== subjectReferenceSecretRef(tenantId)) return null;
      return {
        secretRef,
        active: { kid: 'secret-1', value, createdAt: 1 },
        updatedAt: 1,
        revision: '1',
        digest: 'd',
      } satisfies KeyRuntimeSecret;
    }
  );
  return { getSecret } as unknown as KeyRuntimePorts & { getSecret: typeof getSecret };
}

const A = { tenantId: 'tenant-a', clientId: 'app' };
const B = { tenantId: 'tenant-b', clientId: 'app' };

describe('subject references from the tenant key state', () => {
  it('seals and opens under the tenant secret, read by the tenant and its name', async () => {
    const ports = keyPorts({ 'tenant-a': secretValue(7) });
    const env = { KEY_RUNTIME_PORTS: ports };
    const reference = await sealSubjectReference(env, A, 'user-1');
    expect(reference.startsWith('sr1.')).toBe(true);
    await expect(openSubjectReference(env, A, reference)).resolves.toBe('user-1');
    expect(ports.getSecret).toHaveBeenCalledWith({
      tenantId: 'tenant-a',
      secretRef: 'tenant:tenant-a:subject-reference',
    });
  });

  it('never reads the root key when the port is there', async () => {
    const ports = keyPorts({ 'tenant-a': secretValue(7) });
    const withRoot = { KEY_RUNTIME_PORTS: ports, OBJECT_ENCRYPTION_ROOT_KEY: 'ef'.repeat(32) };
    const reference = await sealSubjectReference(withRoot, A, 'user-1');
    // Opens under the tenant secret alone, and not under the root key alone.
    await expect(openSubjectReference({ KEY_RUNTIME_PORTS: ports }, A, reference)).resolves.toBe(
      'user-1'
    );
    await expect(
      openSubjectReference({ OBJECT_ENCRYPTION_ROOT_KEY: 'ef'.repeat(32) }, A, reference)
    ).resolves.toBeNull();
  });

  it("does not open another tenant's reference, even with the same client", async () => {
    const env = {
      KEY_RUNTIME_PORTS: keyPorts({ 'tenant-a': secretValue(7), 'tenant-b': secretValue(9) }),
    };
    const reference = await sealSubjectReference(env, A, 'user-1');
    await expect(openSubjectReference(env, B, reference)).resolves.toBeNull();
  });

  it('does not open after the secret changed', async () => {
    const reference = await sealSubjectReference(
      { KEY_RUNTIME_PORTS: keyPorts({ 'tenant-a': secretValue(7) }) },
      A,
      'user-1'
    );
    await expect(
      openSubjectReference(
        { KEY_RUNTIME_PORTS: keyPorts({ 'tenant-a': secretValue(8) }) },
        A,
        reference
      )
    ).resolves.toBeNull();
  });

  const unusable: Array<[string, Record<string, string | Error>]> = [
    ['missing', {}],
    ['unreadable', { 'tenant-a': new Error('kms down') }],
    ['not a key state secret', { 'tenant-a': 'ef'.repeat(32) }],
    ['too short', { 'tenant-a': secretValue(7).slice(1) }],
  ];
  for (const [name, values] of unusable) {
    it(`refuses to seal or open with a ${name} secret`, async () => {
      const env = {
        KEY_RUNTIME_PORTS: keyPorts(values),
        OBJECT_ENCRYPTION_ROOT_KEY: 'ef'.repeat(32),
      };
      await expect(sealSubjectReference(env, A, 'user-1')).rejects.toThrow(
        'subject_reference_key_unavailable'
      );
      await expect(openSubjectReference(env, A, 'sr1.a.b')).rejects.toThrow(
        'subject_reference_key_unavailable'
      );
      await expect(isSubjectReferenceAvailableForTenant(env, 'tenant-a')).resolves.toBe(false);
      // A token whose reference cannot be opened is unavailable (retryable), never another user.
      await expect(
        resolveIssuedTokenAccount(
          env,
          'tenant-a',
          'app',
          { sub: 'p', [SUBJECT_REFERENCE_CLAIM]: 'sr1.a.b' },
          false
        )
      ).resolves.toEqual({ ok: false, reason: 'unavailable' });
    });
  }

  it('answers availability per tenant, and without a tenant only that a source exists', async () => {
    const env = { KEY_RUNTIME_PORTS: keyPorts({ 'tenant-a': secretValue(7) }) };
    expect(isSubjectReferenceAvailable(env)).toBe(true);
    await expect(isSubjectReferenceAvailableForTenant(env, 'tenant-a')).resolves.toBe(true);
    await expect(isSubjectReferenceAvailableForTenant(env, 'tenant-b')).resolves.toBe(false);
    await expect(isSubjectReferenceAvailableForTenant(env, '')).resolves.toBe(false);
  });

  it('keeps the root key answers where the port is absent', async () => {
    await expect(
      isSubjectReferenceAvailableForTenant(
        { OBJECT_ENCRYPTION_ROOT_KEY: 'ef'.repeat(32) },
        'tenant-a'
      )
    ).resolves.toBe(true);
    await expect(isSubjectReferenceAvailableForTenant({}, 'tenant-a')).resolves.toBe(false);
    expect(isSubjectReferenceAvailable({})).toBe(false);
  });

  it('a token that names its account by sub needs no key at all', async () => {
    const ports = keyPorts({});
    await expect(
      resolveIssuedTokenAccount(
        { KEY_RUNTIME_PORTS: ports },
        'tenant-a',
        'app',
        { sub: 'user-1', jti: 'j' },
        false
      )
    ).resolves.toEqual({ ok: true, userId: 'user-1' });
    expect(ports.getSecret).not.toHaveBeenCalled();
  });
});
