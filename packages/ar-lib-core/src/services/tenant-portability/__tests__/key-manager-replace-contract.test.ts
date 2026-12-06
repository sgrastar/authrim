import { calculateJwkThumbprint, exportJWK, exportPKCS8, generateKeyPair, type JWK } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  keyStateReachable,
  KEY_STATE_TRANSITIONS,
  PORTABLE_KEY_PURPOSES,
  tombstonePriorStates,
} from '../key-manager-key-transitions';
import {
  canonicalSnapshotJson,
  emptyKeyManagerTenantBackupSnapshot,
  keyManagerTenantBackupSnapshotDigest,
  keyManagerTenantBackupSnapshotsEqual,
  MAX_TOMBSTONES_PER_PURPOSE,
  normalizeExtendedKeyManagerTenantBackupSnapshot,
  normalizeKeyManagerTenantBackupSnapshot,
  type KeyManagerTenantBackupSnapshot,
  type PortableKeyTombstone,
} from '../key-manager-portability';
import {
  evaluateKeyManagerSnapshotReplacement,
  type KeyManagerSnapshotReplaceDecision,
} from '../key-manager-replace-contract';

const INVALID = 'backup_key_manager_snapshot_invalid';
const config = { rotationIntervalDays: 90, retentionPeriodDays: 30 };
const THUMB = 'A'.repeat(43);

type Key = {
  kid: string;
  publicJWK: JWK;
  privatePEM: string;
  createdAt: number;
  status: 'active' | 'overlap' | 'revoked';
  expiresAt?: number;
  revokedAt?: number;
};
type EcKey = Key & { algorithm: 'ES256'; curve: 'P-256' };

async function rsa(algorithm: 'RS256' | 'PS256' | 'RSA-OAEP-256', kid: string): Promise<Key> {
  const pair = await generateKeyPair(algorithm, { extractable: true, modulusLength: 2048 });
  return {
    kid,
    publicJWK: {
      ...(await exportJWK(pair.publicKey)),
      kid,
      use: algorithm === 'RSA-OAEP-256' ? 'enc' : 'sig',
      alg: algorithm,
    },
    privatePEM: await exportPKCS8(pair.privateKey),
    createdAt: 100,
    status: 'active',
  };
}

async function ec(kid: string): Promise<EcKey> {
  const pair = await generateKeyPair('ES256', { extractable: true });
  return {
    kid,
    algorithm: 'ES256',
    curve: 'P-256',
    publicJWK: { ...(await exportJWK(pair.publicKey)), kid, use: 'sig', alg: 'ES256' },
    privatePEM: await exportPKCS8(pair.privateKey),
    createdAt: 100,
    status: 'active',
  };
}

const keys = {} as Record<string, Key>;
const ecKeys = {} as Record<string, EcKey>;
const thumb = {} as Record<string, string>;

beforeAll(async () => {
  [keys.r1, keys.r2, keys.r3, keys.r1Other, keys.ps, keys.enc] = await Promise.all([
    rsa('RS256', 'rsa-1'),
    rsa('RS256', 'rsa-2'),
    rsa('RS256', 'rsa-3'),
    rsa('RS256', 'rsa-1'),
    rsa('PS256', 'ps-1'),
    rsa('RSA-OAEP-256', 'enc-1'),
  ]);
  [ecKeys.v1, ecKeys.v2, ecKeys.es] = await Promise.all([ec('vc-1'), ec('vc-2'), ec('es-1')]);
  for (const [name, key] of [...Object.entries(keys), ...Object.entries(ecKeys)])
    thumb[name] = await calculateJwkThumbprint(key.publicJWK, 'sha256');
}, 120_000);

/** A fresh key pair under a new kid (rsa-3 is a tombstone in A, so its kid cannot be reused). */
function renamed(key: Key, kid: string): Key {
  return { ...key, kid, publicJWK: { ...key.publicJWK, kid } };
}

const S1 = { kid: 'secret-1', value: 'value-1', createdAt: 100 };
const S2 = { kid: 'secret-2', value: 'value-2', createdAt: 200 };
const S3 = { kid: 'secret-3', value: 'value-3', createdAt: 300 };
const S4 = { kid: 'secret-4', value: 'value-4', createdAt: 400 };
const REF = 'pairwise:tenant-a';

function secret(active: typeof S1, previous?: typeof S1) {
  return { secretRef: REF, active, ...(previous ? { previous } : {}), updatedAt: 1 };
}

function tomb(
  kid: string,
  thumbprint: string,
  priorState: PortableKeyTombstone['priorState'] = 'overlap',
  purpose: PortableKeyTombstone['purpose'] = 'rsa'
): PortableKeyTombstone {
  return { kid, purpose, jwkThumbprint: thumbprint, deletedAt: 50, priorState };
}

/**
 * A: rsa-1 active, rsa-2 retired (overlap), rsa-3 a tombstone; VC vc-1 active with vc-2's public
 * key retained; one pairwise secret rotated once (S2 active, S1 previous); revision 5.
 */
function stateA(): KeyManagerTenantBackupSnapshot {
  return structuredClone<KeyManagerTenantBackupSnapshot>({
    kind: 'authrim.key_manager_tenant_backup.v1',
    version: 1,
    revision: 5,
    rsa: {
      keys: [keys.r1, { ...keys.r2, status: 'overlap', expiresAt: 500 }],
      activeKeyId: 'rsa-1',
      config,
      lastRotation: 100,
      secrets: { [REF]: secret(S2, S1) },
    },
    vcEc: {
      keys: [ecKeys.v1],
      activeKeyIds: { ES256: 'vc-1', ES384: null, ES512: null },
      config,
      lastRotation: 100,
      retiredPublicKeys: [
        {
          kid: 'vc-2',
          algorithm: 'ES256',
          publicJWK: ecKeys.v2.publicJWK,
          retiredAt: 10,
          retainUntil: 1000,
        },
      ],
    },
    oidcEs256: { keys: [ecKeys.es], activeKeyId: 'es-1', config, lastRotation: 100 },
    oidcPs256: { keys: [keys.ps], activeKeyId: 'ps-1', config, lastRotation: 100 },
    requestObjectEnc: { keys: [keys.enc], activeKeyId: 'enc-1', config, lastRotation: 100 },
    tombstones: [tomb('rsa-3', thumb.r3)],
  });
}

/** A copy of A one revision ahead, changed by `edit`. */
function next(
  edit: (b: KeyManagerTenantBackupSnapshot) => void = () => undefined,
  from = stateA()
): KeyManagerTenantBackupSnapshot {
  const b = structuredClone(from);
  b.revision = (from.revision ?? 0) + 1;
  edit(b);
  return b;
}

async function decide(
  a: KeyManagerTenantBackupSnapshot,
  b: KeyManagerTenantBackupSnapshot,
  options: { digest?: string; incomingTenantId?: string } = {}
): Promise<KeyManagerSnapshotReplaceDecision> {
  const current = await normalizeExtendedKeyManagerTenantBackupSnapshot(a);
  const incoming = await normalizeExtendedKeyManagerTenantBackupSnapshot(b);
  return evaluateKeyManagerSnapshotReplacement({
    current,
    incoming,
    expectedCurrentDigest: options.digest ?? (await keyManagerTenantBackupSnapshotDigest(current)),
    currentTenantId: 'tenant-a',
    incomingTenantId: options.incomingTenantId ?? 'tenant-a',
  });
}

const REPLACE = { ok: true, kind: 'replace' };
const refused = (reason: string): unknown => expect.objectContaining({ ok: false, reason });

describe('transition table', () => {
  it('reaches retired, revoked and tombstone states but never goes back to active', () => {
    for (const purpose of PORTABLE_KEY_PURPOSES) {
      expect(keyStateReachable(purpose, 'active', 'active')).toBe(true);
      expect(keyStateReachable(purpose, 'active', 'tombstone')).toBe(true);
      expect(keyStateReachable(purpose, 'overlap', 'revoked')).toBe(true);
      for (const from of ['overlap', 'revoked', 'retained_public_key', 'tombstone'] as const)
        expect(keyStateReachable(purpose, from, 'active')).toBe(false);
      expect(keyStateReachable(purpose, 'revoked', 'overlap')).toBe(false);
      for (const to of ['active', 'overlap', 'revoked', 'retained_public_key'] as const)
        expect(keyStateReachable(purpose, 'tombstone', to)).toBe(false);
    }
  });

  it('gives only VC keys a retained public key state, before their tombstone', () => {
    expect(keyStateReachable('vcEc', 'overlap', 'retained_public_key')).toBe(true);
    expect(KEY_STATE_TRANSITIONS.vcEc.overlap).not.toContain('tombstone');
    expect(tombstonePriorStates('vcEc').sort()).toEqual(['retained_public_key', 'revoked']);
    expect(keyStateReachable('vcEc', 'retained_public_key', 'revoked')).toBe(false);
    for (const purpose of PORTABLE_KEY_PURPOSES.filter((p) => p !== 'vcEc')) {
      expect(keyStateReachable(purpose, 'overlap', 'retained_public_key')).toBe(false);
      expect(tombstonePriorStates(purpose).sort()).toEqual(['overlap', 'revoked']);
    }
  });
});

describe('snapshot format: revision and tombstones', () => {
  function oldFormat(): Record<string, unknown> {
    const { revision: _revision, tombstones: _tombstones, ...rest } = stateA();
    return rest;
  }

  it('reads an old-format snapshot as revision 0 without tombstones, byte for byte as before', async () => {
    const old = await normalizeExtendedKeyManagerTenantBackupSnapshot(oldFormat());
    expect(Object.keys(old)).toEqual([
      'kind',
      'version',
      'rsa',
      'vcEc',
      'oidcEs256',
      'oidcPs256',
      'requestObjectEnc',
    ]);
    const explicit = await normalizeExtendedKeyManagerTenantBackupSnapshot({
      ...oldFormat(),
      revision: 0,
      tombstones: [],
    });
    expect(JSON.stringify(explicit)).toBe(JSON.stringify(old));
    expect(keyManagerTenantBackupSnapshotsEqual(old, explicit)).toBe(true);
    expect(await keyManagerTenantBackupSnapshotDigest(old)).toBe(
      await keyManagerTenantBackupSnapshotDigest({ ...old, revision: 0, tombstones: [] })
    );
  });

  it('keeps the base entry point closed to revision and tombstones', async () => {
    const { revision: _r, tombstones: _t, ...old } = stateA();
    await expect(normalizeKeyManagerTenantBackupSnapshot(old)).resolves.toBeDefined();
    for (const patch of [{ revision: 3 }, { revision: 0 }, { tombstones: [tomb('x', THUMB)] }]) {
      await expect(normalizeKeyManagerTenantBackupSnapshot({ ...old, ...patch })).rejects.toThrow(
        INVALID
      );
      await expect(
        normalizeExtendedKeyManagerTenantBackupSnapshot({ ...old, ...patch })
      ).resolves.toBeDefined();
    }
    await expect(normalizeKeyManagerTenantBackupSnapshot(stateA())).rejects.toThrow(INVALID);
  });

  it('orders digest keys by code unit, not by locale', async () => {
    const snapshot = emptyKeyManagerTenantBackupSnapshot();
    for (const ref of ['i', 'I', 'b', 'B'])
      snapshot.rsa.secrets[ref] = {
        secretRef: ref,
        active: { kid: `secret-${ref}`, value: 'v', createdAt: 1 },
        updatedAt: 1,
      };
    const json = canonicalSnapshotJson(snapshot.rsa.secrets);
    expect(json.indexOf('"B":')).toBeLessThan(json.indexOf('"I":'));
    expect(json.indexOf('"I":')).toBeLessThan(json.indexOf('"b":'));
    expect(json.indexOf('"b":')).toBeLessThan(json.indexOf('"i":'));
    expect(await keyManagerTenantBackupSnapshotDigest(snapshot)).toBe(
      'eac911e1ccb44e7dc2ed4286fca4b8e16e1f72c9aa6d304566d72f30f4ddd266'
    );
  });

  it('keeps revision and tombstones and puts them in the digest', async () => {
    const a = await normalizeExtendedKeyManagerTenantBackupSnapshot(stateA());
    expect(a.revision).toBe(5);
    expect(a.tombstones).toEqual([tomb('rsa-3', thumb.r3)]);
    const digest = await keyManagerTenantBackupSnapshotDigest(a);
    expect(digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(await keyManagerTenantBackupSnapshotDigest({ ...a, revision: 6 })).not.toBe(digest);
    expect(await keyManagerTenantBackupSnapshotDigest({ ...a, tombstones: [] })).not.toBe(digest);
    expect(await keyManagerTenantBackupSnapshotDigest(structuredClone(a))).toBe(digest);
  });

  it.each([
    ['a negative revision', { revision: -1 }],
    ['a fractional revision', { revision: 1.5 }],
    ['a string revision', { revision: '1' }],
    ['tombstones that are not a list', { tombstones: {} }],
    ['an unknown tombstone field', { tombstones: [{ ...tomb('x', THUMB), privatePEM: 'x' }] }],
    ['a missing tombstone field', { tombstones: [{ kid: 'x', purpose: 'rsa', deletedAt: 1 }] }],
    ['an unknown purpose', { tombstones: [tomb('x', THUMB, 'overlap', 'saml' as never)] }],
    ['a malformed thumbprint', { tombstones: [tomb('x', 'not-a-thumbprint')] }],
    [
      'a prior state the purpose cannot delete from',
      { tombstones: [tomb('x', THUMB, 'active' as never)] },
    ],
    [
      'a retained public key prior state outside VC',
      { tombstones: [tomb('x', THUMB, 'retained_public_key')] },
    ],
    ['a VC tombstone straight from overlap', { tombstones: [tomb('x', THUMB, 'overlap', 'vcEc')] }],
    ['a duplicate kid in one purpose', { tombstones: [tomb('x', THUMB), tomb('x', THUMB)] }],
    ['a tombstone for a live key', { tombstones: [tomb('rsa-1', THUMB)] }],
    [
      'a tombstone for a retained public key',
      { tombstones: [tomb('vc-2', THUMB, 'revoked', 'vcEc')] },
    ],
  ])('rejects %s', async (_name, patch) => {
    await expect(
      normalizeExtendedKeyManagerTenantBackupSnapshot({ ...stateA(), ...patch })
    ).rejects.toThrow(INVALID);
  });

  it('lets the same kid be a tombstone in two purposes', async () => {
    const result = await normalizeExtendedKeyManagerTenantBackupSnapshot({
      ...stateA(),
      tombstones: [tomb('x', THUMB), tomb('x', THUMB, 'overlap', 'oidcEs256')],
    });
    expect(result.tombstones).toHaveLength(2);
  });

  it('caps tombstones at 128 per purpose, apart from the key caps', async () => {
    const many = (purpose: PortableKeyTombstone['purpose'], count: number) =>
      Array.from({ length: count }, (_, i) =>
        tomb(`${purpose}-gone-${i}`, THUMB, 'revoked', purpose)
      );
    const full = await normalizeExtendedKeyManagerTenantBackupSnapshot({
      ...stateA(),
      tombstones: [...many('rsa', MAX_TOMBSTONES_PER_PURPOSE), ...many('oidcEs256', 128)],
    });
    expect(full.tombstones).toHaveLength(256);
    await expect(
      normalizeExtendedKeyManagerTenantBackupSnapshot({
        ...stateA(),
        tombstones: many('rsa', MAX_TOMBSTONES_PER_PURPOSE + 1),
      })
    ).rejects.toThrow(INVALID);
  });
});

describe('replace contract', () => {
  it('treats an exact copy as a retry, whatever digest the caller saw', async () => {
    expect(await decide(stateA(), stateA())).toEqual({ ok: true, kind: 'exact_retry' });
    expect(await decide(stateA(), stateA(), { digest: 'stale' })).toEqual({
      ok: true,
      kind: 'exact_retry',
    });
  });

  it('refuses a snapshot bound to another tenant, even an exact copy', async () => {
    expect(await decide(stateA(), stateA(), { incomingTenantId: 'tenant-b' })).toEqual(
      refused('tenant_mismatch')
    );
  });

  it('accepts one normal rotation and refuses it when A changed meanwhile', async () => {
    const rotated = next((b) => {
      b.rsa.keys = [
        { ...keys.r1, status: 'overlap', expiresAt: 900 },
        { ...keys.r2, status: 'overlap', expiresAt: 500 },
        renamed(keys.r1Other, 'rsa-4'),
      ];
      b.rsa.activeKeyId = 'rsa-4';
    });
    expect(await decide(stateA(), rotated)).toEqual(REPLACE);
    const other = await normalizeExtendedKeyManagerTenantBackupSnapshot(next());
    expect(
      await decide(stateA(), rotated, { digest: await keyManagerTenantBackupSnapshotDigest(other) })
    ).toEqual(refused('digest_mismatch'));
  });

  it('refuses an old or equal revision', async () => {
    const atRevision = (revision: number) =>
      next((b) => {
        b.revision = revision;
        b.rsa.keys[1] = { ...keys.r2, status: 'revoked', revokedAt: 600, expiresAt: 500 };
      });
    expect(await decide(stateA(), atRevision(6))).toEqual(REPLACE);
    expect(await decide(stateA(), atRevision(5))).toEqual(refused('revision_not_newer'));
    expect(await decide(stateA(), atRevision(4))).toEqual(refused('revision_not_newer'));
  });

  it('refuses the same kid with another key pair', async () => {
    const swapped = next((b) => {
      b.rsa.keys[0] = keys.r1Other;
    });
    expect(await decide(stateA(), swapped)).toEqual(refused('key_material_changed'));
  });

  it('refuses a retired (overlap) key that comes back as active', async () => {
    const revived = next((b) => {
      b.rsa.keys = [
        { ...keys.r1, status: 'overlap', expiresAt: 900 },
        { ...keys.r2, status: 'active' },
      ];
      b.rsa.activeKeyId = 'rsa-2';
    });
    expect(await decide(stateA(), revived)).toEqual(refused('key_transition_not_allowed'));
    const revoked = next((b) => {
      b.rsa.keys[1] = { ...keys.r2, status: 'revoked', revokedAt: 600, expiresAt: 500 };
    });
    expect(await decide(stateA(), revoked)).toEqual(REPLACE);
  });

  it('refuses a revoked key that comes back as overlap', async () => {
    const a = next((s) => {
      s.rsa.keys[1] = { ...keys.r2, status: 'revoked', revokedAt: 600, expiresAt: 500 };
    });
    const back = next((b) => {
      b.rsa.keys[1] = { ...keys.r2, status: 'overlap', expiresAt: 500 };
    }, a);
    expect(await decide(a, back)).toEqual(refused('key_transition_not_allowed'));
    expect(await decide(a, next(undefined, a))).toEqual(REPLACE);
  });

  it('reads a legacy overlap key as retired and refuses making it active', async () => {
    const { revision: _r, tombstones: _t, ...legacy } = stateA();
    const a = legacy as KeyManagerTenantBackupSnapshot;
    const activated = next((b) => {
      b.rsa.keys = [
        { ...keys.r1, status: 'overlap' },
        { ...keys.r2, status: 'active' },
      ];
      b.rsa.activeKeyId = 'rsa-2';
    }, a);
    expect(activated.revision).toBe(1);
    expect(await decide(a, activated)).toEqual(refused('key_transition_not_allowed'));
    expect(await decide(a, next(undefined, a))).toEqual(REPLACE);
  });

  it('accepts a jump over several rotations that the table can reach', async () => {
    const jumped = next((b) => {
      // rsa-1: active -> overlap -> tombstone; rsa-2: overlap -> revoked -> tombstone.
      b.rsa.keys = [renamed(keys.r1Other, 'rsa-9')];
      b.rsa.activeKeyId = 'rsa-9';
      b.tombstones = [
        tomb('rsa-3', thumb.r3),
        tomb('rsa-1', thumb.r1, 'overlap'),
        tomb('rsa-2', thumb.r2, 'revoked'),
      ];
    });
    expect(await decide(stateA(), jumped)).toEqual(REPLACE);
  });

  it('refuses a tombstone whose prior state A cannot reach', async () => {
    const a = next((s) => {
      s.rsa.keys[1] = { ...keys.r2, status: 'revoked', revokedAt: 600, expiresAt: 500 };
    });
    const bad = next((b) => {
      b.rsa.keys = [keys.r1];
      b.tombstones = [tomb('rsa-3', thumb.r3), tomb('rsa-2', thumb.r2, 'overlap')];
    }, a);
    expect(await decide(a, bad)).toEqual(refused('key_transition_not_allowed'));
    const good = next((b) => {
      b.rsa.keys = [keys.r1];
      b.tombstones = [tomb('rsa-3', thumb.r3), tomb('rsa-2', thumb.r2, 'revoked')];
    }, a);
    expect(await decide(a, good)).toEqual(REPLACE);
  });

  it('refuses a tombstone with another public key thumbprint', async () => {
    const bad = next((b) => {
      b.rsa.keys = [keys.r1];
      b.tombstones = [tomb('rsa-3', thumb.r3), tomb('rsa-2', thumb.r1)];
    });
    expect(await decide(stateA(), bad)).toEqual(refused('key_material_changed'));
  });

  it('refuses a key revived from its tombstone', async () => {
    const revived = next((b) => {
      b.rsa.keys.push({ ...keys.r3, status: 'overlap', expiresAt: 500 });
      b.tombstones = [];
    });
    expect(await decide(stateA(), revived)).toEqual(refused('key_transition_not_allowed'));
  });

  it('refuses a tombstone that disappears or changes, keeps a tombstone-only kid', async () => {
    expect(
      await decide(
        stateA(),
        next((b) => (b.tombstones = []))
      )
    ).toEqual(refused('tombstone_missing'));
    expect(
      await decide(
        stateA(),
        next((b) => (b.tombstones = [{ ...tomb('rsa-3', thumb.r3), deletedAt: 51 }]))
      )
    ).toEqual(refused('tombstone_changed'));
    // rsa-3 exists only as a tombstone in A and B, and B adds a tombstone-only kid of its own.
    expect(
      await decide(
        stateA(),
        next((b) => b.tombstones?.push(tomb('never-seen', THUMB, 'revoked', 'oidcPs256')))
      )
    ).toEqual(REPLACE);
  });

  it('refuses a key that disappears without a tombstone', async () => {
    const dropped = next((b) => {
      b.rsa.keys = [keys.r1];
    });
    expect(await decide(stateA(), dropped)).toEqual(refused('key_missing'));
  });

  it('refuses a kid that moves to another purpose', async () => {
    const moved = next((b) => {
      b.rsa.keys = [keys.r1];
      b.tombstones?.push(tomb('rsa-2', thumb.r2, 'overlap', 'oidcPs256'));
    });
    expect(await decide(stateA(), moved)).toEqual(
      expect.objectContaining({
        ok: false,
        reason: 'key_purpose_changed',
        purpose: 'rsa',
        kid: 'rsa-2',
      })
    );
    const kept = next((b) => {
      b.rsa.keys = [keys.r1];
      b.tombstones?.push(tomb('rsa-2', thumb.r2, 'overlap', 'rsa'));
    });
    expect(await decide(stateA(), kept)).toEqual(REPLACE);
  });

  it('refuses a longer life for a key that keeps its state', async () => {
    const at = (expiresAt?: number) =>
      next((b) => {
        b.rsa.keys[1] = { ...keys.r2, status: 'overlap', ...(expiresAt ? { expiresAt } : {}) };
      });
    expect(await decide(stateA(), at(400))).toEqual(REPLACE);
    expect(await decide(stateA(), at(1000))).toEqual(refused('key_expiry_extended'));
    expect(await decide(stateA(), at(undefined))).toEqual(refused('key_expiry_extended'));
  });

  it('refuses a longer life for a key that changes state too', async () => {
    const a = next((s) => {
      s.rsa.keys[0] = { ...keys.r1, expiresAt: 500 };
    });
    const retired = (extra: Partial<Key>) =>
      next((b) => {
        const { expiresAt: _e, ...r1 } = keys.r1;
        b.rsa.keys = [
          { ...r1, status: 'overlap', ...extra },
          { ...keys.r2, status: 'overlap', expiresAt: 500 },
          renamed(keys.r1Other, 'rsa-4'),
        ];
        b.rsa.activeKeyId = 'rsa-4';
      }, a);
    expect(await decide(a, retired({ expiresAt: 500 }))).toEqual(REPLACE);
    expect(await decide(a, retired({ expiresAt: 400 }))).toEqual(REPLACE);
    expect(await decide(a, retired({ expiresAt: 1000 }))).toEqual(refused('key_expiry_extended'));
    expect(await decide(a, retired({}))).toEqual(refused('key_expiry_extended'));
    expect(await decide(a, retired({ status: 'revoked', revokedAt: 600 }))).toEqual(
      refused('key_expiry_extended')
    );
    expect(await decide(a, retired({ status: 'revoked', revokedAt: 600, expiresAt: 500 }))).toEqual(
      REPLACE
    );
  });

  it('refuses a longer retention for a retained public key', async () => {
    const retain = (retainUntil: number) =>
      next((b) => {
        b.vcEc.retiredPublicKeys = [{ ...(stateA().vcEc.retiredPublicKeys ?? [])[0], retainUntil }];
      });
    expect(await decide(stateA(), retain(900))).toEqual(REPLACE);
    expect(await decide(stateA(), retain(1001))).toEqual(refused('key_expiry_extended'));
  });

  describe('VC retained public keys are not tombstones', () => {
    it('keeps a retired VC key as a retained public key without a tombstone', async () => {
      const a = next((s) => {
        s.vcEc.keys.push({ ...ecKeys.v2, status: 'overlap', expiresAt: 500 });
        s.vcEc.retiredPublicKeys = [];
      });
      const retained = next((b) => {
        b.vcEc.keys = [ecKeys.v1];
        b.vcEc.retiredPublicKeys = stateA().vcEc.retiredPublicKeys;
      }, a);
      expect(await decide(a, retained)).toEqual(REPLACE);
    });

    it('refuses a retained public key that disappears without a tombstone', async () => {
      const dropped = next((b) => {
        b.vcEc.retiredPublicKeys = [];
      });
      expect(await decide(stateA(), dropped)).toEqual(refused('key_missing'));
      const tombstoned = next((b) => {
        b.vcEc.retiredPublicKeys = [];
        b.tombstones?.push(tomb('vc-2', thumb.v2, 'retained_public_key', 'vcEc'));
      });
      expect(await decide(stateA(), tombstoned)).toEqual(REPLACE);
    });

    it('refuses a retained public key that comes back as a signing key', async () => {
      const back = next((b) => {
        b.vcEc.keys.push({ ...ecKeys.v2, status: 'overlap', expiresAt: 500 });
        b.vcEc.retiredPublicKeys = [];
      });
      expect(await decide(stateA(), back)).toEqual(refused('key_transition_not_allowed'));
    });
  });

  describe('secret continuity', () => {
    const withSecret = (active: typeof S1, previous?: typeof S1) =>
      next((b) => {
        b.rsa.secrets = { [REF]: secret(active, previous) };
      });

    it('accepts an unchanged secret and exactly one rotation', async () => {
      expect(await decide(stateA(), withSecret(S2, S1))).toEqual(REPLACE);
      expect(await decide(stateA(), withSecret(S3, S2))).toEqual(REPLACE);
    });

    it('accepts one rotation whose new version is older after a clock step back', async () => {
      expect(await decide(stateA(), withSecret({ ...S3, createdAt: 150 }, S2))).toEqual(REPLACE);
    });

    it('refuses a secret two rotations ahead', async () => {
      expect(await decide(stateA(), withSecret(S4, S3))).toEqual(refused('secret_not_continuous'));
    });

    it('refuses active and previous swapped back', async () => {
      expect(await decide(stateA(), withSecret(S1, S2))).toEqual(refused('secret_not_continuous'));
    });

    it('refuses a replaced or dropped previous version', async () => {
      expect(await decide(stateA(), withSecret(S2, S3))).toEqual(refused('secret_not_continuous'));
      expect(await decide(stateA(), withSecret(S2))).toEqual(refused('secret_not_continuous'));
    });

    it('refuses the same version kid with another value or time', async () => {
      expect(await decide(stateA(), withSecret({ ...S2, value: 'other' }, S1))).toEqual(
        refused('secret_version_changed')
      );
      expect(await decide(stateA(), withSecret(S2, { ...S1, createdAt: 101 }))).toEqual(
        refused('secret_version_changed')
      );
    });

    it('refuses an explicitly replaced identifier salt (new active, nothing kept)', async () => {
      expect(await decide(stateA(), withSecret(S3))).toEqual(refused('secret_not_continuous'));
    });

    it('accepts a secretRef only B has, and refuses a secretRef of A that is gone', async () => {
      const added = next((b) => {
        b.rsa.secrets['pairwise:tenant-b'] = { ...secret(S4), secretRef: 'pairwise:tenant-b' };
      });
      expect(await decide(stateA(), added)).toEqual(REPLACE);
      const missing = next((b) => {
        b.rsa.secrets = { 'pairwise:tenant-b': { ...secret(S4), secretRef: 'pairwise:tenant-b' } };
      });
      expect(await decide(stateA(), missing)).toEqual(
        expect.objectContaining({ ok: false, reason: 'secret_missing', secretRef: REF })
      );
    });

    it('refuses a secretRef only B has that already holds a previous version', async () => {
      const added = next((b) => {
        b.rsa.secrets['pairwise:tenant-b'] = {
          ...secret(S4, S3),
          secretRef: 'pairwise:tenant-b',
        };
      });
      expect(await decide(stateA(), added)).toEqual(refused('secret_added_invalid'));
    });
  });
});
