const b64 = (value: Uint8Array): string =>
  btoa(String.fromCharCode(...value))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const bytes = (value: string): Uint8Array =>
  Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));
const hash = async (value: Uint8Array) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', value));

// WebAuthn transmits DER ECDSA signatures, while WebCrypto produces r || s.
function derSignature(raw: Uint8Array): Uint8Array {
  const integer = (bytes: Uint8Array) => {
    let offset = 0;
    while (offset < bytes.length - 1 && bytes[offset] === 0) offset++;
    const value = Array.from(bytes.slice(offset));
    if (value[0] & 0x80) value.unshift(0);
    return [2, value.length, ...value];
  };
  const values = [...integer(raw.slice(0, 32)), ...integer(raw.slice(32))];
  return new Uint8Array([0x30, values.length, ...values]);
}

export async function adminPasskeyAssertion(
  counter = 1,
  existingKeys?: CryptoKeyPair,
  challenge = b64(new Uint8Array(32).fill(7))
) {
  const keys =
    existingKeys ??
    ((await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair);
  const jwk = (await crypto.subtle.exportKey('jwk', keys.publicKey)) as JsonWebKey;
  if (!jwk.x || !jwk.y) throw new Error('Expected a P-256 public key');
  const publicKey = new Uint8Array([
    0xa5,
    1,
    2,
    3,
    0x26,
    0x20,
    1,
    0x21,
    0x58,
    32,
    ...bytes(jwk.x),
    0x22,
    0x58,
    32,
    ...bytes(jwk.y),
  ]);
  const rpID = 'admin.example.com';
  const clientData = new TextEncoder().encode(
    JSON.stringify({
      type: 'webauthn.get',
      challenge,
      origin: `https://${rpID}`,
      crossOrigin: false,
    })
  );
  const authData = new Uint8Array([
    ...(await hash(new TextEncoder().encode(rpID))),
    5,
    0,
    0,
    0,
    counter,
  ]);
  const signature = derSignature(
    new Uint8Array(
      await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        keys.privateKey,
        new Uint8Array([...authData, ...(await hash(clientData))])
      )
    )
  );
  const id = b64(new Uint8Array([1, 2, 3]));
  return {
    keys,
    response: {
      id,
      rawId: id,
      type: 'public-key' as const,
      response: {
        clientDataJSON: b64(clientData),
        authenticatorData: b64(authData),
        signature: b64(signature),
      },
      clientExtensionResults: {},
    },
    expectedChallenge: challenge,
    expectedOrigin: `https://${rpID}`,
    expectedRPID: rpID,
    credential: { id, publicKey, counter: 0 },
    requireUserVerification: true,
  };
}
