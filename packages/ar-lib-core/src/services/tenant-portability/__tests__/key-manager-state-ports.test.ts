import { beforeAll, describe, expect, it } from 'vitest';
import type { OIDCSigningAlgorithm } from '../../../utils/oidc-signing';
import {
  emptyKeyManagerTenantBackupSnapshot,
  normalizeExtendedKeyManagerTenantBackupSnapshot,
  type KeyManagerTenantBackupSnapshot,
} from '../key-manager-portability';
import {
  createKeyRuntimePortsFromState,
  type LoadedKeyManagerState,
} from '../key-manager-state-ports';
import { testEcKey, testRsaKey } from './key-manager-state-test-support';

const NOW = 1_800_000_000_000;
const PRIVATE_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'];

let snapshot: KeyManagerTenantBackupSnapshot;
let loaded: LoadedKeyManagerState;

beforeAll(async () => {
  const draft = emptyKeyManagerTenantBackupSnapshot();
  const [rsaActive, rsaOverlap, rsaRevoked, ps, encActive, encOverlap, encExpired] =
    await Promise.all([
      testRsaKey('RS256', 'rsa-active'),
      testRsaKey('RS256', 'rsa-overlap', { status: 'overlap', expiresAt: NOW - 1 }),
      testRsaKey('RS256', 'rsa-revoked', { status: 'revoked', revokedAt: NOW - 10 }),
      testRsaKey('PS256', 'ps-active'),
      testRsaKey('RSA-OAEP-256', 'enc-active'),
      testRsaKey('RSA-OAEP-256', 'enc-overlap', { status: 'overlap', expiresAt: NOW + 1 }),
      testRsaKey('RSA-OAEP-256', 'enc-expired', { status: 'overlap', expiresAt: NOW }),
    ]);
  const [esActive, esRevoked, vc] = await Promise.all([
    testEcKey('es-active'),
    testEcKey('es-revoked', { status: 'revoked', revokedAt: NOW - 10 }),
    testEcKey('vc-active'),
  ]);
  draft.rsa.keys.push(rsaActive, rsaOverlap, rsaRevoked);
  draft.rsa.activeKeyId = 'rsa-active';
  draft.oidcEs256.keys.push(esRevoked, esActive);
  draft.oidcEs256.activeKeyId = 'es-active';
  draft.oidcPs256.keys.push(ps);
  draft.oidcPs256.activeKeyId = 'ps-active';
  draft.requestObjectEnc.keys.push(encExpired, encActive, encOverlap);
  draft.requestObjectEnc.activeKeyId = 'enc-active';
  draft.vcEc.keys.push(vc);
  draft.vcEc.activeKeyIds.ES256 = 'vc-active';
  draft.rsa.secrets['client-secret-hmac'] = {
    secretRef: 'client-secret-hmac',
    active: { kid: 'secret-2', value: 'second', createdAt: 200 },
    previous: { kid: 'secret-1', value: 'first', createdAt: 100 },
    updatedAt: 200,
  };
  draft.rsa.secrets['single'] = {
    secretRef: 'single',
    active: { kid: 'only', value: 'only-value', createdAt: 300 },
    updatedAt: 300,
  };
  draft.revision = 12;
  snapshot = await normalizeExtendedKeyManagerTenantBackupSnapshot(draft);
  loaded = { snapshot, revision: '12', digest: 'd'.repeat(64) };
}, 60_000);

function ports(now = NOW) {
  return createKeyRuntimePortsFromState(
    async (tenantId) => (tenantId === 'tenant-a' ? loaded : null),
    { now: () => now }
  );
}

const pemOf = (kid: string) =>
  [
    ...snapshot.rsa.keys,
    ...snapshot.oidcEs256.keys,
    ...snapshot.oidcPs256.keys,
    ...snapshot.requestObjectEnc.keys,
  ].find((key) => key.kid === kid)?.privatePEM;

describe('createKeyRuntimePortsFromState: getSigningKey', () => {
  it('returns the active key of each algorithm with the state identity', async () => {
    const cases: [OIDCSigningAlgorithm, string][] = [
      ['RS256', 'rsa-active'],
      ['ES256', 'es-active'],
      ['PS256', 'ps-active'],
    ];
    for (const [algorithm, kid] of cases) {
      await expect(ports().getSigningKey({ tenantId: 'tenant-a', algorithm })).resolves.toEqual({
        kid,
        privateKeyPem: pemOf(kid),
        revision: '12',
        digest: 'd'.repeat(64),
      });
    }
  });

  it('selects by kid only a key that is not revoked or expired, within the algorithm', async () => {
    const get = (algorithm: OIDCSigningAlgorithm, kid: string, now = NOW) =>
      ports(now).getSigningKey({ tenantId: 'tenant-a', algorithm, kid });
    // The overlap key expires at NOW - 1: it signs until then and not after.
    await expect(get('RS256', 'rsa-overlap', NOW - 2)).resolves.toMatchObject({
      kid: 'rsa-overlap',
      privateKeyPem: pemOf('rsa-overlap'),
    });
    await expect(get('RS256', 'rsa-overlap', NOW - 1)).resolves.toBeNull();
    await expect(get('RS256', 'rsa-overlap')).resolves.toBeNull();
    await expect(get('RS256', 'rsa-active')).resolves.toMatchObject({ kid: 'rsa-active' });
    await expect(get('RS256', 'rsa-revoked')).resolves.toBeNull();
    await expect(get('ES256', 'es-revoked')).resolves.toBeNull();
    await expect(get('RS256', 'unknown')).resolves.toBeNull();
    await expect(get('RS256', 'es-active')).resolves.toBeNull();
    await expect(get('ES256', 'vc-active')).resolves.toBeNull();
  });

  it('returns null for a missing tenant state or an algorithm without a purpose', async () => {
    await expect(
      ports().getSigningKey({ tenantId: 'tenant-b', algorithm: 'RS256' })
    ).resolves.toBeNull();
    await expect(
      ports().getSigningKey({
        tenantId: 'tenant-a',
        algorithm: 'HS256' as unknown as OIDCSigningAlgorithm,
      })
    ).resolves.toBeNull();
  });

  it('returns null when the purpose has no active key', async () => {
    const empty = createKeyRuntimePortsFromState(async () => ({
      snapshot: emptyKeyManagerTenantBackupSnapshot(),
      revision: '0',
      digest: 'e'.repeat(64),
    }));
    await expect(
      empty.getSigningKey({ tenantId: 'tenant-a', algorithm: 'PS256' })
    ).resolves.toBeNull();
  });
});

describe('createKeyRuntimePortsFromState: getPublicKeys', () => {
  it('rsa-signing: the RS256 keys that are not revoked', async () => {
    const result = await ports().getPublicKeys({ tenantId: 'tenant-a', set: 'rsa-signing' });
    expect(result.keys.map((key) => key.kid)).toEqual(['rsa-active', 'rsa-overlap']);
    expect(result).toMatchObject({ revision: '12', digest: 'd'.repeat(64) });
  });

  it('oidc: RS256, ES256 and PS256 keys not revoked, then usable encryption keys', async () => {
    const result = await ports().getPublicKeys({ tenantId: 'tenant-a', set: 'oidc' });
    expect(result.keys.map((key) => key.kid)).toEqual([
      'rsa-active',
      'rsa-overlap',
      'es-active',
      'ps-active',
      'enc-active',
      'enc-overlap',
    ]);
  });

  it('never returns private JWK members, and returns copies', async () => {
    for (const set of ['rsa-signing', 'oidc'] as const) {
      const { keys } = await ports().getPublicKeys({ tenantId: 'tenant-a', set });
      for (const key of keys) {
        for (const member of PRIVATE_MEMBERS) expect(key).not.toHaveProperty(member);
      }
      keys[0].kid = 'mutated';
    }
    expect(snapshot.rsa.keys[0].publicJWK.kid).toBe('rsa-active');
  });

  it('a missing tenant state is an empty set', async () => {
    for (const set of ['rsa-signing', 'oidc'] as const) {
      await expect(ports().getPublicKeys({ tenantId: 'tenant-b', set })).resolves.toEqual({
        keys: [],
        revision: '0',
        digest: '',
      });
    }
  });
});

describe('createKeyRuntimePortsFromState: getSecret', () => {
  it('returns a secret with its versions and the state identity', async () => {
    await expect(
      ports().getSecret({ tenantId: 'tenant-a', secretRef: 'client-secret-hmac' })
    ).resolves.toEqual({
      secretRef: 'client-secret-hmac',
      active: { kid: 'secret-2', value: 'second', createdAt: 200 },
      previous: { kid: 'secret-1', value: 'first', createdAt: 100 },
      revision: '12',
      digest: 'd'.repeat(64),
    });
    const single = await ports().getSecret({ tenantId: 'tenant-a', secretRef: 'single' });
    expect(single).not.toHaveProperty('previous');
    expect(single?.active.value).toBe('only-value');
  });

  it('returns null for unknown secrets, inherited names and missing state', async () => {
    for (const secretRef of ['unknown', '__proto__', 'constructor', 'toString']) {
      await expect(ports().getSecret({ tenantId: 'tenant-a', secretRef })).resolves.toBeNull();
    }
    await expect(
      ports().getSecret({ tenantId: 'tenant-b', secretRef: 'single' })
    ).resolves.toBeNull();
  });
});
