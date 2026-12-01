import { describe, expect, it } from 'vitest';
import { verifyAuthenticationResponse } from '@simplewebauthn/server';

import { adminPasskeyAssertion } from './helpers/admin-passkey-assertion';

describe('Admin passkey real cryptographic verification', () => {
  it('verifies a DER ES256 assertion using the installed library dependency graph', async () => {
    const verified = await verifyAuthenticationResponse(await adminPasskeyAssertion());
    expect(verified.verified).toBe(true);
    expect(verified.authenticationInfo.newCounter).toBe(1);
  });

  it('rejects an otherwise valid assertion for a different browser origin', async () => {
    const options = await adminPasskeyAssertion();
    await expect(
      verifyAuthenticationResponse({
        ...options,
        expectedOrigin: 'https://other.example.com',
      })
    ).rejects.toThrow('origin');
  });

  it('rejects a tampered signature', async () => {
    const options = await adminPasskeyAssertion();
    const signature = Buffer.from(options.response.response.signature, 'base64url');
    signature[signature.length - 1] ^= 1;
    options.response.response.signature = Buffer.from(signature).toString('base64url');
    const result = await verifyAuthenticationResponse(options);
    expect(result.verified).toBe(false);
  });
});
