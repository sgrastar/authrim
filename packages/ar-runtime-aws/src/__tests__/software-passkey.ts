// A software passkey for tests: a P-256 key whose registration ("none" attestation) and assertion
// responses pass @simplewebauthn/server's verification for the given origin, as a browser would
// send them. Not a test file itself.
import { webcrypto } from 'node:crypto';

export const base64url = (value: Uint8Array): string =>
  btoa(String.fromCharCode(...value))
    .replace(/\+/gu, '-')
    .replace(/\//gu, '_')
    .replace(/=+$/u, '');

function fromBase64url(value: string): Uint8Array {
  const decoded = atob(value.replace(/-/gu, '+').replace(/_/gu, '/'));
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
}

async function sha256(value: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await webcrypto.subtle.digest('SHA-256', value));
}

function derSignature(raw: Uint8Array): Uint8Array {
  const integer = (bytes: Uint8Array) => {
    let offset = 0;
    while (offset < bytes.length - 1 && bytes[offset] === 0) offset += 1;
    const value = Array.from(bytes.slice(offset));
    if (value[0] & 0x80) value.unshift(0);
    return [2, value.length, ...value];
  };
  const integers = [...integer(raw.slice(0, 32)), ...integer(raw.slice(32))];
  return new Uint8Array([0x30, integers.length, ...integers]);
}

/** CBOR head for major type `major` and length `length` (enough for these small documents). */
function head(major: number, length: number): number[] {
  if (length < 24) return [(major << 5) | length];
  if (length < 256) return [(major << 5) | 24, length];
  return [(major << 5) | 25, length >> 8, length & 0xff];
}
const text = (value: string) => {
  const bytes = new TextEncoder().encode(value);
  return [...head(3, bytes.length), ...bytes];
};
const bytes = (value: Uint8Array) => [...head(2, value.length), ...value];

export interface SoftwarePasskey {
  /** `navigator.credentials.create()`'s JSON for the registration options' challenge. */
  register(challenge: string): Promise<Record<string, unknown>>;
  /** `navigator.credentials.get()`'s JSON for the authentication options' challenge. */
  assert(challenge: string, userHandle: string): Promise<Record<string, unknown>>;
}

export async function createSoftwarePasskey(origin: string): Promise<SoftwarePasskey> {
  const rpId = new URL(origin).hostname;
  const keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  const jwk = await webcrypto.subtle.exportKey('jwk', keys.publicKey);
  if (!jwk.x || !jwk.y) throw new Error('software passkey JWK lacks coordinates');
  const x = fromBase64url(jwk.x);
  const y = fromBase64url(jwk.y);
  // COSE EC2 key: kty 2, alg -7 (ES256), crv 1 (P-256), x, y.
  const cosePublicKey = new Uint8Array([
    0xa5,
    0x01,
    0x02,
    0x03,
    0x26,
    0x20,
    0x01,
    0x21,
    0x58,
    0x20,
    ...x,
    0x22,
    0x58,
    0x20,
    ...y,
  ]);
  const credentialId = webcrypto.getRandomValues(new Uint8Array(16));
  const id = base64url(credentialId);
  const rpIdHash = await sha256(new TextEncoder().encode(rpId));
  let counter = 0;
  const clientData = (type: string, challenge: string) =>
    new TextEncoder().encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }));

  return {
    async register(challenge) {
      // Flags: user present, user verified, attested credential data.
      const authData = new Uint8Array([
        ...rpIdHash,
        0x45,
        0,
        0,
        0,
        0,
        ...new Uint8Array(16),
        credentialId.length >> 8,
        credentialId.length & 0xff,
        ...credentialId,
        ...cosePublicKey,
      ]);
      const attestationObject = new Uint8Array([
        0xa3,
        ...text('fmt'),
        ...text('none'),
        ...text('attStmt'),
        0xa0,
        ...text('authData'),
        ...bytes(authData),
      ]);
      return {
        id,
        rawId: id,
        type: 'public-key',
        response: {
          clientDataJSON: base64url(clientData('webauthn.create', challenge)),
          attestationObject: base64url(attestationObject),
          transports: ['internal'],
        },
        clientExtensionResults: {},
      };
    },
    async assert(challenge, userHandle) {
      counter += 1;
      // Flags: user present, user verified.
      const authData = new Uint8Array([
        ...rpIdHash,
        0x05,
        (counter >> 24) & 0xff,
        (counter >> 16) & 0xff,
        (counter >> 8) & 0xff,
        counter & 0xff,
      ]);
      const data = clientData('webauthn.get', challenge);
      const signature = derSignature(
        new Uint8Array(
          await webcrypto.subtle.sign(
            { name: 'ECDSA', hash: 'SHA-256' },
            keys.privateKey,
            new Uint8Array([...authData, ...(await sha256(data))])
          )
        )
      );
      return {
        id,
        rawId: id,
        type: 'public-key',
        response: {
          clientDataJSON: base64url(data),
          authenticatorData: base64url(authData),
          signature: base64url(signature),
          userHandle,
        },
        clientExtensionResults: {},
      };
    },
  };
}
