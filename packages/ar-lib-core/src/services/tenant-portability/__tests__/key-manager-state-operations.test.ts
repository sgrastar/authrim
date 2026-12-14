import { calculateJwkThumbprint } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  canonicalSnapshotJson,
  emptyKeyManagerTenantBackupSnapshot,
  MAX_TOMBSTONES_PER_PURPOSE,
  normalizeExtendedKeyManagerTenantBackupSnapshot,
  type KeyManagerTenantBackupSnapshot,
} from '../key-manager-portability';
import {
  initializeOidcKeyState,
  KeyStateOperationError,
  OIDC_KEY_PURPOSES,
  rotateOidcKeys,
  type OidcKeyPurpose,
} from '../key-manager-state-operations';
import { testEcKey } from './key-manager-state-test-support';

const T0 = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const KID_FORMATS: Record<OidcKeyPurpose, RegExp> = {
  rsa: /^key-\d+-[0-9a-f-]{36}$/u,
  oidcEs256: /^oidc-es256-\d+-[0-9a-f-]{36}$/u,
  oidcPs256: /^oidc-ps256-\d+-[0-9a-f-]{36}$/u,
  requestObjectEnc: /^request-object-enc-\d+-[0-9a-f-]{36}$/u,
};

/** Normalizing again must give the same bytes: every output is a normalized snapshot. */
async function expectNormalized(snapshot: KeyManagerTenantBackupSnapshot) {
  const again = await normalizeExtendedKeyManagerTenantBackupSnapshot(snapshot);
  expect(canonicalSnapshotJson(again)).toBe(canonicalSnapshotJson(snapshot));
}

function vcAndSecrets(snapshot: KeyManagerTenantBackupSnapshot): string {
  return canonicalSnapshotJson({ vcEc: snapshot.vcEc, secrets: snapshot.rsa.secrets });
}

function keyOf(snapshot: KeyManagerTenantBackupSnapshot, purpose: OidcKeyPurpose, kid: string) {
  return (snapshot[purpose].keys as { kid: string }[]).find((key) => key.kid === kid) as
    | (Record<string, unknown> & { kid: string; publicJWK: Record<string, unknown> })
    | undefined;
}

let base: KeyManagerTenantBackupSnapshot;
let initialized: KeyManagerTenantBackupSnapshot;
let initialKids: Record<OidcKeyPurpose, string>;

beforeAll(async () => {
  base = emptyKeyManagerTenantBackupSnapshot();
  const vcKey = await testEcKey('vc-es256-1');
  base.vcEc.keys.push(vcKey);
  base.vcEc.activeKeyIds.ES256 = vcKey.kid;
  base.rsa.secrets['client-secret-hmac'] = {
    secretRef: 'client-secret-hmac',
    active: { kid: 'secret-2', value: 'second-value', createdAt: 200 },
    previous: { kid: 'secret-1', value: 'first-value', createdAt: 100 },
    updatedAt: 200,
  };
  base = await normalizeExtendedKeyManagerTenantBackupSnapshot(base);
  const result = await initializeOidcKeyState({ now: T0, snapshot: base });
  initialized = result.snapshot;
  initialKids = Object.fromEntries(
    result.created.map(({ purpose, kid }) => [purpose, kid])
  ) as Record<OidcKeyPurpose, string>;
}, 120_000);

describe('initializeOidcKeyState', () => {
  it('creates one active key per OIDC purpose, shaped like the KeyManager builds them', async () => {
    expect(Object.keys(initialKids).sort()).toEqual([...OIDC_KEY_PURPOSES].sort());
    expect(initialized.revision).toBe(1);
    for (const purpose of OIDC_KEY_PURPOSES) {
      const state = initialized[purpose];
      expect(state.keys).toHaveLength(1);
      expect(state.activeKeyId).toBe(initialKids[purpose]);
      expect(state.lastRotation).toBe(T0);
      expect(initialKids[purpose]).toMatch(KID_FORMATS[purpose]);
      const key = keyOf(initialized, purpose, initialKids[purpose]);
      expect(key?.status).toBe('active');
      expect(key?.createdAt).toBe(T0);
      expect(key?.publicJWK.kid).toBe(initialKids[purpose]);
      expect(key?.publicJWK).not.toHaveProperty('d');
    }
    expect(initialized.rsa.keys[0].publicJWK).toMatchObject({
      kty: 'RSA',
      use: 'sig',
      alg: 'RS256',
    });
    expect(initialized.oidcEs256.keys[0]).toMatchObject({ algorithm: 'ES256', curve: 'P-256' });
    expect(initialized.oidcEs256.keys[0].publicJWK).toMatchObject({
      kty: 'EC',
      crv: 'P-256',
      use: 'sig',
      alg: 'ES256',
    });
    expect(initialized.oidcPs256.keys[0].publicJWK).toMatchObject({ use: 'sig', alg: 'PS256' });
    expect(initialized.requestObjectEnc.keys[0].publicJWK).toMatchObject({
      use: 'enc',
      alg: 'RSA-OAEP-256',
    });
    // RS256 keys use the production modulus (3072 bits = 384 bytes, base64url 512 chars).
    expect(String(initialized.rsa.keys[0].publicJWK.n)).toHaveLength(512);
    expect(vcAndSecrets(initialized)).toBe(vcAndSecrets(base));
    await expectNormalized(initialized);
  });

  it('is idempotent: a state with every active key is returned unchanged', async () => {
    const again = await initializeOidcKeyState({ now: T0 + DAY, snapshot: initialized });
    expect(again.changed).toBe(false);
    expect(again.created).toEqual([]);
    expect(canonicalSnapshotJson(again.snapshot)).toBe(canonicalSnapshotJson(initialized));
  });

  it('refuses an invalid snapshot or clock', async () => {
    await expect(initializeOidcKeyState({ now: -1, snapshot: initialized })).rejects.toMatchObject({
      code: 'invalid_input',
    });
    await expect(
      initializeOidcKeyState({
        now: T0,
        snapshot: { ...initialized, kind: 'other' } as unknown as KeyManagerTenantBackupSnapshot,
      })
    ).rejects.toBeInstanceOf(KeyStateOperationError);
  });
});

describe('rotateOidcKeys', () => {
  let firstRotation: Awaited<ReturnType<typeof rotateOidcKeys>>;
  const T1 = T0 + HOUR;

  beforeAll(async () => {
    firstRotation = await rotateOidcKeys({ now: T1, snapshot: initialized, mode: 'routine' });
  }, 120_000);

  it('routine: activates new keys and keeps the previous ones in overlap for 24 hours', async () => {
    const { snapshot, rotated, tombstoned } = firstRotation;
    expect(snapshot.revision).toBe(2);
    expect(tombstoned).toEqual([]);
    expect(rotated.map(({ purpose }) => purpose)).toEqual([...OIDC_KEY_PURPOSES]);
    for (const entry of rotated) {
      expect(entry.previousKid).toBe(initialKids[entry.purpose]);
      expect(entry.previousState).toBe('overlap');
      expect(entry.newKid).toMatch(KID_FORMATS[entry.purpose]);
      expect(snapshot[entry.purpose].activeKeyId).toBe(entry.newKid);
      expect(snapshot[entry.purpose].lastRotation).toBe(T1);
      const previous = keyOf(snapshot, entry.purpose, entry.previousKid as string);
      expect(previous).toMatchObject({ status: 'overlap', expiresAt: T1 + DAY });
    }
    expect(vcAndSecrets(snapshot)).toBe(vcAndSecrets(base));
    await expectNormalized(snapshot);
  });

  it('routine after the overlap: the expired key becomes a tombstone; other purposes stay', async () => {
    const T2 = T1 + DAY + 1;
    const { snapshot, rotated, tombstoned } = await rotateOidcKeys({
      now: T2,
      snapshot: firstRotation.snapshot,
      purposes: ['oidcEs256', 'rsa'],
      mode: 'routine',
    });
    expect(snapshot.revision).toBe(3);
    expect(rotated.map(({ purpose }) => purpose)).toEqual(['oidcEs256', 'rsa']);
    const expected = await Promise.all(
      (['oidcEs256', 'rsa'] as const).map(async (purpose) => ({
        kid: initialKids[purpose],
        purpose,
        jwkThumbprint: await calculateJwkThumbprint(
          keyOf(initialized, purpose, initialKids[purpose])?.publicJWK as never,
          'sha256'
        ),
        deletedAt: T2,
        priorState: 'overlap',
      }))
    );
    expect(tombstoned).toEqual(expected);
    expect(snapshot.tombstones).toEqual(expected);
    for (const purpose of ['oidcEs256', 'rsa'] as const) {
      expect(keyOf(snapshot, purpose, initialKids[purpose])).toBeUndefined();
      // The key from the first rotation is now in overlap, the new one active.
      expect(snapshot[purpose].keys.map((key) => key.status)).toEqual(['overlap', 'active']);
    }
    // Purposes not selected are byte-for-byte unchanged, even with an expired overlap key.
    for (const purpose of ['oidcPs256', 'requestObjectEnc'] as const) {
      expect(canonicalSnapshotJson(snapshot[purpose])).toBe(
        canonicalSnapshotJson(firstRotation.snapshot[purpose])
      );
    }
    expect(vcAndSecrets(snapshot)).toBe(vcAndSecrets(base));
    await expectNormalized(snapshot);
  }, 60_000);

  it('emergency: revokes at once, keeps the revoked key for the retention period, then tombstones it', async () => {
    const withShortRetention = structuredClone(initialized);
    withShortRetention.rsa.config.retentionPeriodDays = 1;
    withShortRetention.oidcEs256.config.retentionPeriodDays = 1;
    const TE = T0 + 2 * HOUR;
    const emergency = await rotateOidcKeys({
      now: TE,
      snapshot: withShortRetention,
      purposes: ['rsa', 'oidcEs256'],
      mode: 'emergency',
      reason: 'key_compromise',
    });
    expect(emergency.snapshot.revision).toBe(2);
    expect(emergency.tombstoned).toEqual([]);
    for (const purpose of ['rsa', 'oidcEs256'] as const) {
      expect(emergency.rotated.find((entry) => entry.purpose === purpose)?.previousState).toBe(
        'revoked'
      );
      const revoked = keyOf(emergency.snapshot, purpose, initialKids[purpose]);
      expect(revoked).toMatchObject({
        status: 'revoked',
        revokedAt: TE,
        revokedReason: 'key_compromise',
      });
      expect(revoked?.expiresAt).toBeUndefined();
    }
    await expectNormalized(emergency.snapshot);

    // Within the retention period the revoked key stays.
    const early = await rotateOidcKeys({
      now: TE + DAY - 1,
      snapshot: emergency.snapshot,
      purposes: ['oidcEs256'],
      mode: 'routine',
    });
    expect(early.tombstoned).toEqual([]);
    expect(keyOf(early.snapshot, 'oidcEs256', initialKids.oidcEs256)?.status).toBe('revoked');
    expect(early.snapshot.revision).toBe(3);

    const TL = TE + DAY;
    const late = await rotateOidcKeys({
      now: TL,
      snapshot: early.snapshot,
      purposes: ['rsa', 'oidcEs256'],
      mode: 'routine',
    });
    expect(late.snapshot.revision).toBe(4);
    const revokedTombstones = late.tombstoned.filter((item) => item.priorState === 'revoked');
    expect(revokedTombstones.map(({ purpose, kid }) => [purpose, kid]).sort()).toEqual(
      [
        ['oidcEs256', initialKids.oidcEs256],
        ['rsa', initialKids.rsa],
      ].sort()
    );
    for (const item of revokedTombstones) {
      expect(item.deletedAt).toBe(TL);
      expect(item.jwkThumbprint).toBe(
        await calculateJwkThumbprint(
          keyOf(initialized, item.purpose as OidcKeyPurpose, item.kid)?.publicJWK as never,
          'sha256'
        )
      );
    }
    expect(vcAndSecrets(late.snapshot)).toBe(vcAndSecrets(base));
    await expectNormalized(late.snapshot);
  }, 60_000);

  it('emergency without an active key is refused', async () => {
    await expect(
      rotateOidcKeys({
        now: T0,
        snapshot: emptyKeyManagerTenantBackupSnapshot(),
        purposes: ['oidcEs256'],
        mode: 'emergency',
      })
    ).rejects.toMatchObject({ code: 'no_active_key', purpose: 'oidcEs256' });
  });

  it('refuses VC keys, unknown or repeated purposes', async () => {
    for (const purposes of [['vcEc'], ['rsa', 'rsa'], []]) {
      await expect(
        rotateOidcKeys({
          now: T0,
          snapshot: initialized,
          purposes: purposes as OidcKeyPurpose[],
          mode: 'routine',
        })
      ).rejects.toMatchObject({ code: 'invalid_input' });
    }
  });

  it('refuses the whole operation when a purpose would exceed the tombstone cap', async () => {
    const full = structuredClone(firstRotation.snapshot);
    full.tombstones = Array.from({ length: MAX_TOMBSTONES_PER_PURPOSE }, (_, index) => ({
      kid: `old-es256-${index}`,
      purpose: 'oidcEs256' as const,
      jwkThumbprint: 'A'.repeat(43),
      deletedAt: 1,
      priorState: 'overlap' as const,
    }));
    const normalized = await normalizeExtendedKeyManagerTenantBackupSnapshot(full);
    const before = canonicalSnapshotJson(normalized);
    // oidcPs256 comes first and is fine on its own: nothing may be changed for it either.
    await expect(
      rotateOidcKeys({
        now: T1 + DAY + 1,
        snapshot: normalized,
        purposes: ['oidcPs256', 'oidcEs256'],
        mode: 'routine',
      })
    ).rejects.toMatchObject({ code: 'tombstone_cap_exceeded', purpose: 'oidcEs256' });
    expect(canonicalSnapshotJson(normalized)).toBe(before);
  });
});
