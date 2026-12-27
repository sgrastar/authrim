import type { Env, SafeFetchTransport } from '@authrim/ar-lib-core';
import type { UpstreamProvider } from '../types';
import { getFapi2ProviderQuirks } from './fapi2-provider';

/** The `safeFetch` options that send a request to a provider. */
export interface ProviderHttp {
  transport: SafeFetchTransport;
}

/**
 * How this runtime reaches the provider; undefined where `fetch` does. Made once per request and
 * shared by its calls: a transport that learns endpoints from discovery must see the discovery and
 * the calls after it.
 */
export function providerHttp(env: Env, provider: UpstreamProvider): ProviderHttp | undefined {
  const port = env.EXTERNAL_IDP_HTTP_PORT;
  if (!port) return undefined;
  const fapi2 = getFapi2ProviderQuirks(provider);
  const revocationEndpoint = provider.providerQuirks?.revocationEndpoint;
  const discoveryUrl = fapi2?.discoveryUrl;
  return {
    transport: port.forProvider({
      ...(provider.issuer ? { issuer: provider.issuer } : {}),
      ...(typeof discoveryUrl === 'string' ? { discoveryUrl } : {}),
      endpoints: [
        provider.tokenEndpoint,
        provider.userinfoEndpoint,
        provider.jwksUri,
        fapi2?.resourceUrl,
        revocationEndpoint,
      ].filter((url): url is string => typeof url === 'string' && url.length > 0),
    }),
  };
}
