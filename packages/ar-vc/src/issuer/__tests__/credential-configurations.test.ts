import { describe, expect, it } from 'vitest';
import {
  getCredentialConfiguration,
  toCredentialConfigurationMetadata,
} from '../credential-configurations';

describe('identity credential configuration (1C C1)', () => {
  const identity = getCredentialConfiguration('AuthrimIdentityCredential');
  if (!identity) throw new Error('identity configuration expected');

  it('declares a HAIP key attestation at the default level, and ja display names', () => {
    expect(identity.haipKeyAttestation).toEqual({ requiredKeyStorage: 'iso_18045_high' });
    expect(identity.display.map((display) => display.locale)).toEqual(['en', 'ja']);
    for (const claim of identity.claims ?? []) {
      expect(claim.display?.map((display) => display.locale)).toEqual(['en', 'ja']);
    }
  });

  it('lists the key storage requirement only for a HAIP tenant', () => {
    const on = toCredentialConfigurationMetadata(identity, { haip: true }) as {
      proof_types_supported: { jwt: Record<string, unknown> };
    };
    expect(on.proof_types_supported.jwt.key_attestations_required).toEqual({
      key_storage: ['iso_18045_high'],
    });
    const off = toCredentialConfigurationMetadata(identity) as typeof on;
    expect(off.proof_types_supported.jwt.key_attestations_required).toBeUndefined();
  });
});
