/**
 * How external IdP sign-in reaches a provider, where the runtime has no direct way out. Absent
 * (on Cloudflare), requests go through the global `fetch`.
 */

export interface SafeFetchLimits {
  timeoutMs: number;
  /** Bytes; 0: the caller sets no limit. */
  maxResponseSize: number;
}

/**
 * Sends one request in place of the global `fetch`. The URL has passed the SSRF checks; a redirect
 * is answered, never followed.
 */
export type SafeFetchTransport = (
  url: string,
  init: RequestInit,
  limits: SafeFetchLimits
) => Promise<Response>;

/** What a provider's configuration names: the only places a request for it may go. */
export interface ExternalIdpHttpTarget {
  issuer?: string;
  /** The discovery document's own URL, where it is not the issuer's well-known one. */
  discoveryUrl?: string;
  /** Configured endpoint URLs (token, userinfo, JWKS, resource, revocation). */
  endpoints: readonly string[];
}

export interface ExternalIdpHttpPort {
  /**
   * The transport for one provider during one request. It may learn the endpoints the provider's
   * discovery document names, so one transport serves every call of the request.
   */
  forProvider(target: ExternalIdpHttpTarget): SafeFetchTransport;
}
