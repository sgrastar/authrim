/** Normalize admin-entered domains/origins. Empty arrays explicitly opt out. */
export function normalizeWebAuthnRelatedOrigins(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 100)
    throw new Error('webauthn_related_origins must contain at most 100 origins');
  return [
    ...new Set(
      value.map((item: unknown) => {
        if (typeof item !== 'string' || !item.trim() || item.length > 2048)
          throw new Error('Invalid related origin');
        const input = item.trim();
        const url = new URL(input.includes('://') ? input : `https://${input}`);
        const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
        if (
          (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
          url.username ||
          url.password ||
          url.pathname !== '/' ||
          url.search ||
          url.hash ||
          input.includes('?') ||
          input.includes('#') ||
          url.hostname.includes('*')
        )
          throw new Error(
            'Related origins must be HTTPS domains/origins without paths, credentials or wildcards'
          );
        return url.origin;
      })
    ),
  ];
}

/** Legacy rows are off. Corrupt opt-ins fail closed instead of authorizing an origin. */
export function readWebAuthnRelatedOrigins(value: unknown): string[] {
  if (value === undefined || value === null || value === '') return [];
  return normalizeWebAuthnRelatedOrigins(typeof value === 'string' ? JSON.parse(value) : value);
}

/** Every related site uses the issuer host as its common RP ID. No browser-supplied RP ID. */
export function relatedWebAuthnRpId(issuer: string, origin: string, configured: unknown): string {
  const origins = readWebAuthnRelatedOrigins(configured);
  const caller = new URL(origin);
  if (!origins.length) return caller.hostname;
  const server = new URL(issuer);
  if (server.protocol !== 'https:')
    throw new Error('Related Origin Requests require an HTTPS issuer');
  if (caller.origin !== server.origin && !origins.includes(caller.origin))
    throw new Error('Origin is not enabled for Related Origin Requests');
  return server.hostname;
}
