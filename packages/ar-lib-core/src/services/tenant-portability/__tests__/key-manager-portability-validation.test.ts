/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
import { exportJWK, exportPKCS8, generateKeyPair } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  emptyKeyManagerTenantBackupSnapshot,
  keyManagerTenantBackupSnapshotIsEmpty,
  keyManagerTenantBackupSnapshotsEqual,
  normalizeKeyManagerTenantBackupSnapshot,
  type KeyManagerTenantBackupSnapshot,
  type PortableECAlgorithm,
} from '../key-manager-portability';

/**
 * Field-by-field validation of a tenant KeyManager snapshot. A backup is restored into a live
 * signing service, so each shape, bound and invariant here must be enforced exactly.
 */
const INVALID = 'backup_key_manager_snapshot_invalid';
const config = { rotationIntervalDays: 90, retentionPeriodDays: 30 };
const curveOf = { ES256: 'P-256', ES384: 'P-384', ES512: 'P-521' } as const;

async function rsa(algorithm: 'RS256' | 'PS256' | 'RSA-OAEP-256', kid: string) {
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
    status: 'active' as const,
  };
}
async function ec(algorithm: PortableECAlgorithm, kid: string) {
  const pair = await generateKeyPair(algorithm, { extractable: true });
  return {
    kid,
    algorithm,
    curve: curveOf[algorithm],
    publicJWK: { ...(await exportJWK(pair.publicKey)), kid, use: 'sig', alg: algorithm },
    privatePEM: await exportPKCS8(pair.privateKey),
    createdAt: 100,
    status: 'active' as const,
  };
}

describe('key manager tenant snapshot validation', () => {
  let base: KeyManagerTenantBackupSnapshot;
  let es384: Awaited<ReturnType<typeof ec>>;
  let es512: Awaited<ReturnType<typeof ec>>;
  let foreignRsa: Awaited<ReturnType<typeof rsa>>;
  let foreignEc: Awaited<ReturnType<typeof ec>>;
  beforeAll(async () => {
    const rsaKey = await rsa('RS256', 'rsa-a');
    const vcKey = await ec('ES256', 'vc-a');
    const oidcEs = await ec('ES256', 'oidc-es-a');
    const oidcPs = await rsa('PS256', 'oidc-ps-a');
    const enc = await rsa('RSA-OAEP-256', 'enc-a');
    es384 = await ec('ES384', 'vc-384');
    es512 = await ec('ES512', 'vc-512');
    foreignRsa = await rsa('RS256', 'rsa-a');
    foreignEc = await ec('ES256', 'vc-a');
    base = {
      kind: 'authrim.key_manager_tenant_backup.v1',
      version: 1,
      rsa: { keys: [rsaKey], activeKeyId: 'rsa-a', config, lastRotation: 100, secrets: {} },
      vcEc: {
        keys: [vcKey],
        activeKeyIds: { ES256: 'vc-a', ES384: null, ES512: null },
        config,
        lastRotation: 100,
      },
      oidcEs256: { keys: [oidcEs], activeKeyId: 'oidc-es-a', config, lastRotation: 100 },
      oidcPs256: { keys: [oidcPs], activeKeyId: 'oidc-ps-a', config, lastRotation: 100 },
      requestObjectEnc: { keys: [enc], activeKeyId: 'enc-a', config, lastRotation: 100 },
    };
  }, 120_000);

  const copy = () => structuredClone(base) as any;
  const accepts = async (edit: (s: any) => void) => {
    const s = copy();
    edit(s);
    return normalizeKeyManagerTenantBackupSnapshot(s);
  };
  const rejects = async (edit: (s: any) => void) => {
    const s = copy();
    edit(s);
    await expect(normalizeKeyManagerTenantBackupSnapshot(s)).rejects.toThrow(INVALID);
  };
  const secret = (ref: string, active = 'a', previous?: string) => ({
    secretRef: ref,
    active: { kid: active, value: 'v', createdAt: 1 },
    ...(previous ? { previous: { kid: previous, value: 'w', createdAt: 0 } } : {}),
    updatedAt: 2,
  });

  it('round-trips a valid snapshot without sharing structure with the input', async () => {
    const out = await normalizeKeyManagerTenantBackupSnapshot(base);
    expect(out).toEqual(base);
    expect(out.rsa.keys[0].publicJWK).not.toBe(base.rsa.keys[0].publicJWK);
  });

  it('only accepts the exact top-level shape', async () => {
    for (const input of [null, undefined, [], 'x', 1, true])
      await expect(normalizeKeyManagerTenantBackupSnapshot(input)).rejects.toThrow(INVALID);
    const circular: any = copy();
    circular.self = circular;
    await expect(normalizeKeyManagerTenantBackupSnapshot(circular)).rejects.toThrow(INVALID);
    await rejects((s) => (s.kind = 'other'));
    await rejects((s) => (s.version = 2));
    await rejects((s) => (s.extra = 1));
    for (const key of ['kind', 'version', 'rsa', 'vcEc', 'oidcEs256', 'oidcPs256'])
      await rejects((s) => delete s[key]);
    for (const key of ['rsa', 'vcEc', 'oidcEs256', 'oidcPs256', 'requestObjectEnc']) {
      await rejects((s) => (s[key] = null));
      await rejects((s) => (s[key] = []));
      await rejects((s) => (s[key].extra = 1));
      await rejects((s) => delete s[key].keys);
      await rejects((s) => delete s[key].config);
      await rejects((s) => delete s[key].lastRotation);
    }
    for (const key of ['rsa', 'oidcEs256', 'oidcPs256', 'requestObjectEnc'])
      await rejects((s) => delete s[key].activeKeyId);
    await rejects((s) => delete s.vcEc.activeKeyIds);
  });

  it('bounds the serialized snapshot at 8 MiB', async () => {
    const big = (count: number) => (s: any) => {
      for (let i = 0; i < count; i++)
        s.rsa.secrets[`ref-${i}`] = {
          ...secret(`ref-${i}`),
          active: { kid: 'a', value: 'x'.repeat(128 * 1024), createdAt: 1 },
        };
    };
    await expect(accepts(big(60))).resolves.toBeTruthy();
    await rejects(big(65));
  });

  it('requires non-empty strings within their byte limits', async () => {
    const kid = (value: string) => (s: any) => {
      s.rsa.keys[0].kid = value;
      s.rsa.keys[0].publicJWK.kid = value;
      s.rsa.activeKeyId = value;
    };
    await accepts(kid('k'.repeat(256)));
    await rejects(kid('k'.repeat(257)));
    await rejects(kid(''));
    await accepts(kid('é'.repeat(128)));
    await rejects(kid('é'.repeat(129)));
    await rejects((s) => (s.rsa.keys[0].kid = 1));
    await rejects((s) => (s.rsa.keys[0].privatePEM = ''));
    await rejects((s) => (s.rsa.keys[0].privatePEM = 7));
  });

  it('requires timestamps to be non-negative safe integers', async () => {
    const created = (value: unknown) => (s: any) => (s.rsa.keys[0].createdAt = value);
    await accepts(created(0));
    for (const bad of [-1, 1.5, '1', null, Number.NaN, Number.MAX_SAFE_INTEGER + 1, undefined])
      await rejects(created(bad));
    const last = (value: unknown) => (s: any) => (s.rsa.lastRotation = value);
    await accepts(last(null));
    await accepts(last(0));
    for (const bad of [-1, 1.5, '1', undefined]) await rejects(last(bad));
  });

  it('validates key status and the revocation record', async () => {
    for (const status of ['overlap', 'revoked']) {
      const out = await accepts((s) => {
        s.rsa.keys.push({
          ...structuredClone(s.rsa.keys[0]),
          kid: 'extra',
          publicJWK: { ...s.rsa.keys[0].publicJWK, kid: 'extra' },
          status,
          revokedAt: 5,
        });
      });
      expect(out.rsa.keys[1].status).toBe(status);
      expect(out.rsa.keys[1].revokedAt).toBe(5);
    }
    await rejects((s) => (s.rsa.keys[0].status = 'bogus'));
    await rejects((s) => (s.rsa.keys[0].status = undefined));
    const revoked = (extra: Record<string, unknown>) => (s: any) => {
      s.rsa.keys[0].status = 'revoked';
      s.rsa.activeKeyId = null;
      Object.assign(s.rsa.keys[0], extra);
    };
    await rejects(revoked({}));
    const out = await accepts(revoked({ revokedAt: 5, revokedReason: 'r', expiresAt: 9 }));
    expect(out.rsa.keys[0]).toMatchObject({
      status: 'revoked',
      revokedAt: 5,
      revokedReason: 'r',
      expiresAt: 9,
    });
    await accepts(revoked({ revokedAt: 5, revokedReason: 'r'.repeat(2048) }));
    await rejects(revoked({ revokedAt: 5, revokedReason: 'r'.repeat(2049) }));
    await rejects(revoked({ revokedAt: 5, revokedReason: '' }));
    await rejects(revoked({ revokedAt: -1 }));
    await rejects((s) => (s.rsa.keys[0].expiresAt = -1));
    await rejects((s) => (s.rsa.keys[0].unknown = 1));
  });

  it('requires a PKCS8 private key envelope', async () => {
    const pem = base.rsa.keys[0].privatePEM;
    await rejects(
      (s) => (s.rsa.keys[0].privatePEM = pem.replace('BEGIN PRIVATE', 'BEGIN RSA PRIVATE'))
    );
    await rejects((s) => (s.rsa.keys[0].privatePEM = pem.replace('END PRIVATE KEY', 'END KEY')));
    await rejects((s) => (s.rsa.keys[0].privatePEM = ` ${pem}`));
    await rejects((s) => (s.rsa.keys[0].privatePEM = `${pem}${'x'.repeat(64 * 1024)}`));
  });

  it('rejects a private key without its closing line even though the importer tolerates it', async () => {
    const pem = base.rsa.keys[0].privatePEM;
    await rejects((s) => (s.rsa.keys[0].privatePEM = pem.replace('-----END PRIVATE KEY-----', '')));
  });

  it('rejects a public JWK that actually carries private key material', async () => {
    // The signature check cannot verify with a private key, and the explicit check refuses it too.
    const pair = await generateKeyPair('RS256', { extractable: true, modulusLength: 2048 });
    const privateJwk = {
      ...(await exportJWK(pair.privateKey)),
      kid: 'rsa-a',
      use: 'sig',
      alg: 'RS256',
    };
    expect(privateJwk).toHaveProperty('d');
    const privatePEM = await exportPKCS8(pair.privateKey);
    await rejects((s) => {
      s.rsa.keys[0].privatePEM = privatePEM;
      s.rsa.keys[0].publicJWK = privateJwk;
    });
    const { d: _d, p: _p, q: _q, dp: _dp, dq: _dq, qi: _qi, ...publicOnly } = privateJwk;
    await accepts((s) => {
      s.rsa.keys[0].privatePEM = privatePEM;
      s.rsa.keys[0].publicJWK = publicOnly;
    });
  });

  it('does not accept a key named like an internal default in a strict object', async () => {
    await rejects((s) => (s.rsa.config['Stryker was here!'] = 1));
    await rejects((s) => (s.rsa.keys[0]['Stryker was here!'] = 1));
    await rejects((s) => (s.vcEc.keys[0]['Stryker was here!'] = 1));
    await rejects((s) => (s.rsa.secrets = { a: { ...secret('a'), 'Stryker was here!': 1 } }));
  });

  it('validates the rotation config bounds', async () => {
    const setConfig = (value: unknown) => (s: any) => (s.rsa.config = value);
    const ok = { rotationIntervalDays: 1, retentionPeriodDays: 0 };
    expect((await accepts(setConfig(ok))).rsa.config).toEqual(ok);
    const high = { rotationIntervalDays: 3650, retentionPeriodDays: 3650 };
    expect((await accepts(setConfig(high))).rsa.config).toEqual(high);
    await rejects(setConfig({ ...ok, rotationIntervalDays: 0 }));
    await rejects(setConfig({ ...ok, rotationIntervalDays: 3651 }));
    await rejects(setConfig({ ...ok, retentionPeriodDays: 3651 }));
    await rejects(setConfig({ ...ok, retentionPeriodDays: -1 }));
    await rejects(setConfig({ ...ok, rotationIntervalDays: 1.5 }));
    await rejects(setConfig({ rotationIntervalDays: 1 }));
    await rejects(setConfig({ retentionPeriodDays: 1 }));
    await rejects(setConfig({ ...ok, extra: 1 }));
    await rejects(setConfig(null));
    await rejects(setConfig([]));
    for (const key of ['oidcEs256', 'oidcPs256', 'vcEc', 'requestObjectEnc'])
      await rejects((s) => (s[key].config = { ...ok, rotationIntervalDays: 0 }));
  });

  it('binds each public JWK to its key id, purpose, algorithm and type', async () => {
    const edit = (path: string[], jwk: (j: any) => void) => (s: any) => {
      jwk(path.reduce((o, k) => o[k], s).publicJWK);
    };
    const rsaPath = ['rsa', 'keys', '0'];
    await rejects(edit(rsaPath, (j) => (j.kid = 'other')));
    await rejects(edit(rsaPath, (j) => (j.use = 'enc')));
    await rejects(edit(rsaPath, (j) => (j.alg = 'PS256')));
    await rejects(edit(rsaPath, (j) => (j.kty = 'EC')));
    await rejects(edit(rsaPath, (j) => (j.d = 'secret')));
    await rejects((s) => (s.rsa.keys[0].publicJWK = null));
    await rejects((s) => (s.rsa.keys[0].publicJWK = []));
    const vcPath = ['vcEc', 'keys', '0'];
    await rejects(edit(vcPath, (j) => (j.crv = 'P-384')));
    await rejects(edit(vcPath, (j) => (j.kty = 'RSA')));
    await rejects(edit(vcPath, (j) => (j.use = 'enc')));
    await rejects(edit(vcPath, (j) => (j.alg = 'ES384')));
    await rejects(edit(vcPath, (j) => (j.d = 'secret')));
    await rejects(edit(['requestObjectEnc', 'keys', '0'], (j) => (j.use = 'sig')));
    await rejects(edit(['requestObjectEnc', 'keys', '0'], (j) => (j.alg = 'RS256')));
    await rejects(edit(['oidcPs256', 'keys', '0'], (j) => (j.alg = 'RS256')));
    await rejects(edit(['oidcEs256', 'keys', '0'], (j) => (j.alg = 'ES384')));
  });

  it('proves every signing and encryption pair works', async () => {
    await rejects((s) => (s.rsa.keys[0].privatePEM = foreignRsa.privatePEM));
    await rejects((s) => (s.vcEc.keys[0].privatePEM = foreignEc.privatePEM));
    await rejects((s) => (s.oidcEs256.keys[0].privatePEM = foreignEc.privatePEM));
    await rejects((s) => (s.oidcPs256.keys[0].privatePEM = foreignRsa.privatePEM));
    await rejects((s) => (s.requestObjectEnc.keys[0].privatePEM = foreignRsa.privatePEM));
  });

  it('accepts a certificate on RSA keys and only with a certificate envelope', async () => {
    const cert = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----';
    const out = await accepts((s) =>
      Object.assign(s.rsa.keys[0], {
        certificatePEM: cert,
        certificateCreatedAt: 7,
        certificateSha256Thumbprint: 'thumb',
      })
    );
    expect(out.rsa.keys[0]).toMatchObject({
      certificatePEM: cert,
      certificateCreatedAt: 7,
      certificateSha256Thumbprint: 'thumb',
    });
    await rejects((s) => (s.rsa.keys[0].certificatePEM = 'not a certificate'));
    await rejects(
      (s) => (s.rsa.keys[0].certificatePEM = cert.replace('BEGIN CERT', 'BEGIN X509 CERT'))
    );
    await rejects(
      (s) => (s.rsa.keys[0].certificatePEM = cert.replace('END CERT', 'END X509 CERT'))
    );
    await rejects((s) => (s.rsa.keys[0].certificatePEM = ''));
    await rejects((s) => (s.rsa.keys[0].certificatePEM = `${cert}${'x'.repeat(32 * 1024)}`));
    await rejects((s) => (s.rsa.keys[0].certificateCreatedAt = -1));
    await rejects((s) => (s.rsa.keys[0].certificateSha256Thumbprint = 'x'.repeat(257)));
    await rejects((s) => (s.rsa.keys[0].certificateSha256Thumbprint = ''));
    await rejects((s) => (s.vcEc.keys[0].certificatePEM = cert));
  });

  it('ties each EC key to its algorithm and curve', async () => {
    const out = await accepts((s) => {
      s.vcEc.keys.push(es384, es512);
      s.vcEc.activeKeyIds = { ES256: 'vc-a', ES384: 'vc-384', ES512: 'vc-512' };
    });
    expect(out.vcEc.activeKeyIds).toEqual({ ES256: 'vc-a', ES384: 'vc-384', ES512: 'vc-512' });
    await rejects((s) => (s.vcEc.keys[0].algorithm = 'ES999'));
    await rejects((s) => (s.vcEc.keys[0].algorithm = 'toString'));
    await rejects((s) => (s.vcEc.keys[0].curve = 'P-384'));
    await rejects((s) => delete s.vcEc.keys[0].curve);
    await rejects((s) => delete s.vcEc.keys[0].algorithm);
    await rejects((s) => {
      s.oidcEs256.keys[0] = {
        ...es384,
        kid: 'oidc-es-a',
        publicJWK: { ...es384.publicJWK, kid: 'oidc-es-a' },
      };
    });
  });

  it('keeps active key ids consistent with key statuses', async () => {
    await rejects((s) => (s.rsa.activeKeyId = null));
    await rejects((s) => (s.rsa.activeKeyId = 'missing'));
    await rejects((s) => (s.rsa.activeKeyId = 1));
    await rejects((s) => (s.rsa.activeKeyId = ''));
    await rejects((s) => (s.rsa.keys[0].status = 'overlap'));
    await accepts((s) => {
      s.rsa.keys[0].status = 'overlap';
      s.rsa.activeKeyId = null;
    });
    await rejects((s) => {
      s.rsa.keys.push({
        ...structuredClone(s.rsa.keys[0]),
        kid: 'second',
        publicJWK: { ...s.rsa.keys[0].publicJWK, kid: 'second' },
      });
    });
    await rejects((s) => {
      s.rsa.keys.push({
        ...structuredClone(s.rsa.keys[0]),
        kid: 'second',
        publicJWK: { ...s.rsa.keys[0].publicJWK, kid: 'second' },
        status: 'overlap',
      });
      s.rsa.activeKeyId = 'second';
    });
    for (const key of ['oidcEs256', 'oidcPs256', 'requestObjectEnc']) {
      await rejects((s) => (s[key].activeKeyId = null));
      await rejects((s) => (s[key].activeKeyId = 'missing'));
    }
    await rejects((s) => (s.vcEc.activeKeyIds.ES256 = null));
    await rejects((s) => (s.vcEc.activeKeyIds.ES384 = 'vc-a'));
    await rejects((s) => (s.vcEc.activeKeyIds.ES512 = 'missing'));
    await rejects((s) => delete s.vcEc.activeKeyIds.ES512);
    await rejects((s) => (s.vcEc.activeKeyIds.ES1024 = null));
    await rejects((s) => (s.vcEc.activeKeyIds = null));
  });

  it('bounds the key arrays and rejects duplicate key ids', async () => {
    const clones = (count: number) => (s: any) => {
      for (let i = 0; i < count; i++)
        s.vcEc.keys.push({
          ...structuredClone(s.vcEc.keys[0]),
          kid: `c${i}`,
          publicJWK: { ...s.vcEc.keys[0].publicJWK, kid: `c${i}` },
          status: 'overlap',
        });
    };
    expect((await accepts(clones(127))).vcEc.keys).toHaveLength(128);
    await rejects(clones(128));
    await rejects((s) => {
      s.vcEc.keys.push({
        ...structuredClone(s.vcEc.keys[0]),
        status: 'overlap',
      });
    });
    await rejects((s) => (s.rsa.keys = {}));
    await rejects((s) => (s.rsa.keys = null));
    await rejects((s) => (s.rsa.keys = [null]));
  });

  it('validates retained public keys', async () => {
    const retired = {
      kid: 'old',
      algorithm: 'ES256',
      publicJWK: { ...base.vcEc.keys[0].publicJWK, kid: 'old' },
      retiredAt: 10,
      retainUntil: 10,
    };
    const out = await accepts((s) => (s.vcEc.retiredPublicKeys = [retired]));
    expect(out.vcEc.retiredPublicKeys).toEqual([retired]);
    expect((await accepts((s) => (s.vcEc.retiredPublicKeys = []))).vcEc.retiredPublicKeys).toEqual(
      []
    );
    expect((await normalizeKeyManagerTenantBackupSnapshot(base)).vcEc).not.toHaveProperty(
      'retiredPublicKeys'
    );
    const edit = (patch: Record<string, unknown>) => (s: any) =>
      (s.vcEc.retiredPublicKeys = [{ ...retired, ...patch }]);
    await rejects(edit({ retainUntil: 9 }));
    await rejects(edit({ retiredAt: -1 }));
    await rejects(edit({ retainUntil: -1 }));
    await rejects(edit({ algorithm: 'ES999' }));
    await rejects(edit({ algorithm: 'ES384' }));
    await rejects(edit({ kid: 'other' }));
    await rejects(edit({ extra: 1 }));
    await rejects(edit({ kid: 'vc-a', publicJWK: { ...retired.publicJWK, kid: 'vc-a' } }));
    await rejects((s) => (s.vcEc.retiredPublicKeys = [retired, retired]));
    await rejects((s) => (s.vcEc.retiredPublicKeys = [null]));
    await rejects((s) => (s.vcEc.retiredPublicKeys = {}));
  });

  it('validates managed secrets', async () => {
    const withSecrets = (entries: Record<string, unknown>) => (s: any) => (s.rsa.secrets = entries);
    const out = await accepts(withSecrets({ 'a:b/c.d_e-f': secret('a:b/c.d_e-f', 'k1', 'k0') }));
    expect(out.rsa.secrets['a:b/c.d_e-f']).toEqual(secret('a:b/c.d_e-f', 'k1', 'k0'));
    expect((await accepts((s) => (s.rsa.secrets = undefined))).rsa.secrets).toEqual({});
    await rejects((s) => delete s.rsa.secrets);
    // null is treated like an absent secrets map
    expect((await accepts(withSecrets(null as never))).rsa.secrets).toEqual({});
    await rejects(withSecrets([] as never));
    for (const ref of [
      '',
      '.a',
      '-a',
      '_a',
      'a b',
      'a\n',
      '\na',
      'a@b',
      `a${'b'.repeat(256)}`,
      'constructor-no',
      'é',
    ])
      if (ref !== 'constructor-no') await rejects(withSecrets({ [ref]: secret(ref) }));
    await accepts(withSecrets({ [`a${'b'.repeat(255)}`]: secret(`a${'b'.repeat(255)}`) }));
    await rejects(withSecrets({ constructor: secret('constructor') }));
    await rejects(withSecrets({ prototype: secret('prototype') }));
    await rejects(
      withSecrets(JSON.parse('{"__proto__":' + JSON.stringify(secret('__proto__')) + '}'))
    );
    await rejects(withSecrets({ a: secret('b') }));
    await rejects(withSecrets({ a: secret('a', 'same', 'same') }));
    await rejects(withSecrets({ a: { ...secret('a'), extra: 1 } }));
    await rejects(withSecrets({ a: { ...secret('a'), active: { kid: 'k', value: 'v' } } }));
    await rejects(withSecrets({ a: { ...secret('a'), active: { kid: 'k', createdAt: 1 } } }));
    await rejects(withSecrets({ a: { ...secret('a'), active: { value: 'v', createdAt: 1 } } }));
    await rejects(
      withSecrets({ a: { ...secret('a'), active: { kid: 'k', value: 'v', createdAt: 1, x: 1 } } })
    );
    await rejects(
      withSecrets({ a: { ...secret('a'), active: { kid: 'k', value: '', createdAt: 1 } } })
    );
    await rejects(withSecrets({ a: { ...secret('a'), updatedAt: -1 } }));
    await rejects(withSecrets({ a: { ...secret('a'), active: null } }));
    await rejects(withSecrets({ a: null }));
    await accepts(
      withSecrets({
        a: { ...secret('a'), active: { kid: 'k', value: 'x'.repeat(128 * 1024), createdAt: 1 } },
      })
    );
    await rejects(
      withSecrets({
        a: {
          ...secret('a'),
          active: { kid: 'k', value: 'x'.repeat(128 * 1024 + 1), createdAt: 1 },
        },
      })
    );
    const many = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`s${i}`, secret(`s${i}`)]));
    expect(Object.keys((await accepts(withSecrets(many(256)))).rsa.secrets)).toHaveLength(256);
    await rejects(withSecrets(many(257)));
  });

  it('treats a snapshot without request object keys as having an empty default', async () => {
    const out = await accepts((s) => delete s.requestObjectEnc);
    expect(out.requestObjectEnc).toEqual({
      keys: [],
      activeKeyId: null,
      config: { rotationIntervalDays: 90, retentionPeriodDays: 30 },
      lastRotation: null,
    });
    await rejects((s) => (s.requestObjectEnc = null));
  });

  it('describes an empty snapshot and detects any key material', async () => {
    const empty = emptyKeyManagerTenantBackupSnapshot();
    expect(empty).toEqual({
      kind: 'authrim.key_manager_tenant_backup.v1',
      version: 1,
      rsa: { keys: [], activeKeyId: null, config, lastRotation: null, secrets: {} },
      vcEc: {
        keys: [],
        activeKeyIds: { ES256: null, ES384: null, ES512: null },
        config,
        lastRotation: null,
      },
      oidcEs256: { keys: [], activeKeyId: null, config, lastRotation: null },
      oidcPs256: { keys: [], activeKeyId: null, config, lastRotation: null },
      requestObjectEnc: { keys: [], activeKeyId: null, config, lastRotation: null },
    });
    expect(keyManagerTenantBackupSnapshotIsEmpty(empty)).toBe(true);
    expect(await normalizeKeyManagerTenantBackupSnapshot(empty)).toEqual(empty);
    const other = emptyKeyManagerTenantBackupSnapshot();
    other.rsa.config.rotationIntervalDays = 1;
    expect(emptyKeyManagerTenantBackupSnapshot().rsa.config.rotationIntervalDays).toBe(90);
    expect(empty.vcEc.config).not.toBe(empty.rsa.config);
    const nonEmpty: Array<(s: any) => void> = [
      (s) => (s.rsa.keys = [1]),
      (s) => (s.rsa.secrets = { a: 1 }),
      (s) => (s.vcEc.keys = [1]),
      (s) => (s.oidcEs256.keys = [1]),
      (s) => (s.oidcPs256.keys = [1]),
      (s) => (s.requestObjectEnc.keys = [1]),
    ];
    for (const edit of nonEmpty) {
      const s: any = emptyKeyManagerTenantBackupSnapshot();
      edit(s);
      expect(keyManagerTenantBackupSnapshotIsEmpty(s)).toBe(false);
    }
  });

  it('compares snapshots structurally, ignoring key order and undefined fields', async () => {
    const left = emptyKeyManagerTenantBackupSnapshot();
    const right: any = JSON.parse(JSON.stringify(left));
    expect(keyManagerTenantBackupSnapshotsEqual(left, right)).toBe(true);
    const reordered = { requestObjectEnc: right.requestObjectEnc, ...right };
    expect(keyManagerTenantBackupSnapshotsEqual(left, reordered)).toBe(true);
    right.rsa.extra = undefined;
    expect(keyManagerTenantBackupSnapshotsEqual(left, right)).toBe(true);
    right.rsa.lastRotation = 1;
    expect(keyManagerTenantBackupSnapshotsEqual(left, right)).toBe(false);
    right.rsa.lastRotation = null;
    right.rsa.activeKeyId = 'x';
    expect(keyManagerTenantBackupSnapshotsEqual(left, right)).toBe(false);
    right.rsa.activeKeyId = null;
    right.rsa.keys = [{ a: 1 }];
    const other: any = JSON.parse(JSON.stringify(right));
    expect(keyManagerTenantBackupSnapshotsEqual(right, other)).toBe(true);
    other.rsa.keys = [{ a: 2 }];
    expect(keyManagerTenantBackupSnapshotsEqual(right, other)).toBe(false);
    right.rsa.keys = [1, 2];
    other.rsa.keys = [2, 1];
    expect(keyManagerTenantBackupSnapshotsEqual(right, other)).toBe(false);
    other.rsa.keys = [1, 2];
    expect(keyManagerTenantBackupSnapshotsEqual(right, other)).toBe(true);
    other.rsa.keys = [1, 2, 3];
    expect(keyManagerTenantBackupSnapshotsEqual(right, other)).toBe(false);
    // Keys that only differ by a nested key name are different.
    right.rsa.keys = [{ a: { b: 1 } }];
    other.rsa.keys = [{ a: { c: 1 } }];
    expect(keyManagerTenantBackupSnapshotsEqual(right, other)).toBe(false);
  });
});
