/**
 * A0 plumbing: the protocol surface no-op contract, its digest and the early-check hook.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  protocolSurface,
  surfaceDigest,
  surfaceRefusal,
  type OidcProtocolSurface,
} from '../protocol-surface';

describe('protocol surface', () => {
  it('no surface (Cloudflare): everything mounted, a constant digest, no refusal', () => {
    expect(protocolSurface({})).toBeNull();
    expect(surfaceDigest({})).toBe('full');
    expect(surfaceRefusal({}, 'client_jwks_uri')).toBeNull();
  });

  it('an empty unmounted list digests as the full surface', () => {
    expect(surfaceDigest({ OIDC_PROTOCOL_SURFACE: { version: 1, unmounted: [] } })).toBe('full');
  });

  it('refuses an unmounted feature with its code, and digests it stably', () => {
    const env = { OIDC_PROTOCOL_SURFACE: { version: 1, unmounted: ['client_jwks_uri'] } } as {
      OIDC_PROTOCOL_SURFACE: OidcProtocolSurface;
    };
    expect(surfaceRefusal(env, 'client_jwks_uri')).toBe('client_jwks_uri_unavailable');
    expect(surfaceDigest(env)).toBe('v1-client_jwks_uri');
    expect(
      surfaceDigest({
        OIDC_PROTOCOL_SURFACE: { version: 1, unmounted: ['client_jwks_uri', 'client_jwks_uri'] },
      })
    ).toBe('v1-client_jwks_uri');
  });

  it.each([
    [{ version: 2, unmounted: [] }],
    [{ version: 1, unmounted: ['par'] }],
    [{ version: 1 }],
    [null],
    ['full'],
  ])('a malformed declared surface %j never throws and fails closed', (surface) => {
    const env = { OIDC_PROTOCOL_SURFACE: surface as unknown as OidcProtocolSurface };
    expect(protocolSurface(env)).toBe('malformed');
    expect(surfaceDigest(env)).toBe('invalid');
    expect(surfaceRefusal(env, 'client_jwks_uri')).toBe('client_jwks_uri_unavailable');
  });

  it('parses a declared surface once: a malformed one is reported once, not per request', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const env = {
      OIDC_PROTOCOL_SURFACE: { version: 3, unmounted: [] } as unknown as OidcProtocolSurface,
    };
    for (let request = 0; request < 3; request += 1) {
      surfaceDigest(env);
      surfaceRefusal(env, 'client_jwks_uri');
    }
    const reports = errors.mock.calls.filter((call) =>
      String(call[0]).includes('OIDC_PROTOCOL_SURFACE')
    );
    expect(reports).toHaveLength(1);
    errors.mockRestore();
  });
});
