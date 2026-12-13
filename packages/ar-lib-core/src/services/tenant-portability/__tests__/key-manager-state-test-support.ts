/**
 * Test-only helpers for the key state modules. Never exported from the package entry.
 */
import { exportJWK, exportPKCS8, generateKeyPair, type JWK } from 'jose';
import { canonicalSnapshotJson } from '../key-manager-portability';
import type { KeyStateDataKeyPort } from '../key-manager-state-envelope';

export function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

export function fromBase64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

export interface InMemoryDataKeyPort extends KeyStateDataKeyPort {
  /** Every plaintext data key handed out, to check that callers zero them. */
  readonly issued: Uint8Array[];
  generateCalls: number;
}

/**
 * Wraps data keys with AES-256-GCM under a random master key; the encryption context is the
 * additional authenticated data, so unwrapping under another context fails, as with AWS KMS.
 */
export async function createInMemoryDataKeyPort(
  keyId = 'test-wrapping-key'
): Promise<InMemoryDataKeyPort> {
  const master = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ]);
  const aad = (context: Record<string, string>) =>
    new TextEncoder().encode(canonicalSnapshotJson(context));
  const port: InMemoryDataKeyPort = {
    issued: [],
    generateCalls: 0,
    async generateDataKey(context) {
      port.generateCalls += 1;
      const plaintext = crypto.getRandomValues(new Uint8Array(32));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const sealed = new Uint8Array(
        await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv, additionalData: aad(context) },
          master,
          plaintext
        )
      );
      const wrapped = new Uint8Array(iv.length + sealed.length);
      wrapped.set(iv);
      wrapped.set(sealed, iv.length);
      port.issued.push(plaintext);
      return { plaintext, wrapped: toBase64(wrapped), keyId };
    },
    async unwrapDataKey(input) {
      if (input.keyId !== keyId) throw new Error('unknown_key');
      const bytes = fromBase64(input.wrapped);
      return new Uint8Array(
        await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: aad(input.context) },
          master,
          bytes.subarray(12)
        )
      );
    },
  };
  return port;
}

export type TestKeyStatus = 'active' | 'overlap' | 'revoked';

export interface TestRsaKey {
  kid: string;
  publicJWK: JWK;
  privatePEM: string;
  createdAt: number;
  status: TestKeyStatus;
  expiresAt?: number;
  revokedAt?: number;
  revokedReason?: string;
}

export interface TestEcKey extends TestRsaKey {
  algorithm: 'ES256';
  curve: 'P-256';
}

/** A 2048-bit RSA key (faster than the 3072-bit production default). */
export async function testRsaKey(
  algorithm: 'RS256' | 'PS256' | 'RSA-OAEP-256',
  kid: string,
  extra: Partial<TestRsaKey> = {}
): Promise<TestRsaKey> {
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
    ...extra,
  };
}

export async function testEcKey(kid: string, extra: Partial<TestRsaKey> = {}): Promise<TestEcKey> {
  const pair = await generateKeyPair('ES256', { extractable: true });
  return {
    kid,
    algorithm: 'ES256',
    curve: 'P-256',
    publicJWK: { ...(await exportJWK(pair.publicKey)), kid, use: 'sig', alg: 'ES256' },
    privatePEM: await exportPKCS8(pair.privateKey),
    createdAt: 100,
    status: 'active',
    ...extra,
  };
}
