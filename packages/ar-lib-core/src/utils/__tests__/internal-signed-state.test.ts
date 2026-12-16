import { describe, expect, it } from 'vitest';
import { decodeProtectedHeader, type JWK } from 'jose';
import {
  assertInternalSignedStatePayload,
  encodeInternalSignedStateClaims,
  INTERNAL_SIGNED_STATE_SUB_FORBIDDEN,
} from '../internal-signed-state';
import {
  signRuntimeRegistrySnapshotPayloadJws,
  verifyRuntimeRegistrySnapshotPayloadJws,
} from '../../services/tenant-runtime-registry-snapshot';

const encode = (value: string) => new TextEncoder().encode(value);

async function ed25519Jwks(kid: string) {
  const keyPair = (await crypto.subtle.generateKey('Ed25519', true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const privateJwk = (await crypto.subtle.exportKey('jwk', keyPair.privateKey)) as JWK;
  const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JWK;
  return {
    privateJwk: { ...privateJwk, kid, alg: 'EdDSA', use: 'sig' },
    publicJwk: { ...publicJwk, kid, alg: 'EdDSA', use: 'sig' },
  };
}

describe('class-S output contract (no top-level sub)', () => {
  it('refuses a JSON object payload with a top-level sub, however it is spelled', () => {
    for (const json of ['{"sub":"user-1"}', '{"a":1,"sub":null}', '{"\\u0073ub":"x"}']) {
      expect(() => assertInternalSignedStatePayload(encode(json))).toThrow(
        INTERNAL_SIGNED_STATE_SUB_FORBIDDEN
      );
    }
    expect(() => encodeInternalSignedStateClaims({ iss: 'x', sub: 'y' })).toThrow(
      INTERNAL_SIGNED_STATE_SUB_FORBIDDEN
    );
  });

  it('passes claims without sub, nested sub members, and payloads that are not JSON objects', () => {
    for (const value of [
      '{"iss":"x","nested":{"sub":"y"}}',
      '[{"sub":"x"}]',
      '"sub"',
      'authrim-backup-key-check',
      '',
    ]) {
      expect(() => assertInternalSignedStatePayload(encode(value))).not.toThrow();
    }
    expect(new TextDecoder().decode(encodeInternalSignedStateClaims({ iss: 'x' }))).toBe(
      '{"iss":"x"}'
    );
  });

  it('is enforced at the runtime-registry byte-signing boundary; the non-JSON probe still signs', async () => {
    const { privateJwk, publicJwk } = await ed25519Jwks('rr-key-1');
    await expect(
      signRuntimeRegistrySnapshotPayloadJws({
        payload: encode('{"sub":"user-1","iss":"x"}'),
        privateJwk,
        keyId: 'rr-key-1',
      })
    ).rejects.toThrow(INTERNAL_SIGNED_STATE_SUB_FORBIDDEN);

    // The key-verification probe signs non-JWT bytes ("not a JWT payload").
    const probe = encode('authrim-runtime-registry-signing-key-probe');
    const probeToken = await signRuntimeRegistrySnapshotPayloadJws({
      payload: probe,
      privateJwk,
      keyId: 'rr-key-1',
    });
    await expect(
      verifyRuntimeRegistrySnapshotPayloadJws({
        token: probeToken,
        payload: probe,
        keys: [{ keyId: 'rr-key-1', publicJwk }],
        expectedKeyId: 'rr-key-1',
      })
    ).resolves.toBe(true);

    // Real snapshot-shaped output: markerless header, accepted unchanged by the strict reader.
    const snapshot = encode('{"version":4,"tenantId":"tenant-a"}');
    const token = await signRuntimeRegistrySnapshotPayloadJws({
      payload: snapshot,
      privateJwk,
      keyId: 'rr-key-1',
    });
    expect(Object.keys(decodeProtectedHeader(token)).sort()).toEqual(['alg', 'kid', 'typ']);
    await expect(
      verifyRuntimeRegistrySnapshotPayloadJws({
        token,
        payload: snapshot,
        keys: [{ keyId: 'rr-key-1', publicJwk }],
        expectedKeyId: 'rr-key-1',
      })
    ).resolves.toBe(true);
  });
});
