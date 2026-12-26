/**
 * The way out to identity providers (`EXTERNAL_IDP_HTTP_PORT`) through the relay outside the VPC.
 *
 * A request leaves only for the provider being used: over HTTPS, to a host that is the issuer's,
 * one of its configured endpoints', a fixed one of its built-in kind, or one its discovery
 * document names. Any other is refused here, before the relay is asked. The relay does not know
 * the provider, so this is the only place that can tell.
 */
import type {
  ExternalIdpHttpPort,
  ExternalIdpHttpTarget,
  SafeFetchTransport,
} from '@authrim/ar-lib-core';
import {
  EGRESS_RELAY_INVOCATION_MARGIN_MS,
  EGRESS_RELAY_LIMITS,
  EGRESS_RELAY_METHODS,
  decodeEgressBody,
  encodeEgressBody,
  isEgressRelayFailure,
  parseEgressRelayRequest,
  parseEgressRelayResponse,
  parseEgressUrl,
  type EgressRelayInvoker,
  type EgressRelayMethod,
} from './relay-contract';
import { egressTimes } from './request-deadline';

/** The destination is not an endpoint of the provider being used. */
export const AWS_EXTERNAL_IDP_DESTINATION_REFUSED = 'aws_external_idp_destination_refused';
/** The relay could not be asked, or answered with something it may not. */
export const AWS_EXTERNAL_IDP_RELAY_UNAVAILABLE = 'aws_external_idp_relay_unavailable';

/** The hosts each built-in provider's sign-in talks to beyond those its record names. */
const BUILT_IN_PROVIDER_HOSTS: readonly (readonly string[])[] = [
  [
    'accounts.google.com',
    'oauth2.googleapis.com',
    'openidconnect.googleapis.com',
    'www.googleapis.com',
  ],
  ['login.microsoftonline.com', 'graph.microsoft.com'],
  ['github.com', 'api.github.com'],
  ['appleid.apple.com'],
  ['www.facebook.com', 'graph.facebook.com'],
  ['twitter.com', 'api.twitter.com', 'x.com', 'api.x.com'],
  ['www.linkedin.com', 'api.linkedin.com'],
];

/** The endpoints of a discovery document this side of sign-in calls. */
const DISCOVERED_ENDPOINTS = [
  'token_endpoint',
  'userinfo_endpoint',
  'jwks_uri',
  'registration_endpoint',
  'pushed_authorization_request_endpoint',
  'revocation_endpoint',
] as const;

const NULL_BODY_STATUS: ReadonlySet<number> = new Set([204, 205, 304]);

/** Host and port, so that a port the provider does not name is refused too. */
function hostOf(value: unknown): string | undefined {
  return parseEgressUrl(value)?.host;
}

function configuredHosts(target: ExternalIdpHttpTarget): Set<string> {
  const hosts = new Set<string>();
  for (const url of [target.issuer, target.discoveryUrl, ...target.endpoints]) {
    const host = hostOf(url);
    if (host) hosts.add(host);
  }
  const named = [...hosts];
  for (const kind of BUILT_IN_PROVIDER_HOSTS)
    if (named.some((host) => kind.includes(host))) for (const host of kind) hosts.add(host);
  return hosts;
}

const withoutTrailingSlash = (value: string): string => value.replace(/\/$/u, '');

function discoveryUrlOf(target: ExternalIdpHttpTarget): string | undefined {
  if (target.discoveryUrl) return target.discoveryUrl;
  return target.issuer
    ? `${withoutTrailingSlash(target.issuer)}/.well-known/openid-configuration`
    : undefined;
}

/** The hosts a discovery document of this issuer names; none for another issuer's. */
function discoveredHosts(body: Uint8Array, issuer: string | undefined): string[] {
  let document: unknown;
  try {
    document = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return [];
  }
  if (typeof document !== 'object' || document === null) return [];
  const metadata = document as Record<string, unknown>;
  if (
    !issuer ||
    typeof metadata.issuer !== 'string' ||
    withoutTrailingSlash(metadata.issuer) !== withoutTrailingSlash(issuer)
  )
    return [];
  return DISCOVERED_ENDPOINTS.map((name) => hostOf(metadata[name])).filter(
    (host): host is string => host !== undefined
  );
}

function limit(value: number, ceiling: number): number {
  return value > 0 ? Math.min(Math.ceil(value), ceiling) : ceiling;
}

/** Settles with `work`, or rejects as soon as the caller gives up. */
async function untilAborted<T>(work: Promise<T>, signal: AbortSignal | null | undefined) {
  if (!signal) return work;
  let stop: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    stop = () => reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
  // An invocation that fails after the caller gave up has nobody left to tell.
  work.catch(() => undefined);
  try {
    return await Promise.race([work, aborted]);
  } finally {
    if (stop) signal.removeEventListener('abort', stop);
  }
}

export function createAwsExternalIdpHttpPort(relay: EgressRelayInvoker): ExternalIdpHttpPort {
  return {
    forProvider(target): SafeFetchTransport {
      const hosts = configuredHosts(target);
      const discoveryUrl = parseEgressUrl(discoveryUrlOf(target));
      return async (url, init, limits) => {
        const destination = parseEgressUrl(url);
        if (!destination || !hosts.has(destination.host))
          throw new Error(AWS_EXTERNAL_IDP_DESTINATION_REFUSED);
        const method = (init.method ?? 'GET').toUpperCase();
        if (!(EGRESS_RELAY_METHODS as readonly string[]).includes(method))
          throw new Error(AWS_EXTERNAL_IDP_DESTINATION_REFUSED);
        const headers = new Headers(init.headers);
        let bodyBase64: string | undefined;
        if (init.body !== undefined && init.body !== null) {
          const encoded = new Request(url, { method, headers, body: init.body });
          const contentType = encoded.headers.get('content-type');
          if (contentType) headers.set('content-type', contentType);
          bodyBase64 = encodeEgressBody(new Uint8Array(await encoded.arrayBuffer()));
        }
        headers.delete('content-length');
        headers.delete('host');
        const maxResponseBytes = limit(limits.maxResponseSize, EGRESS_RELAY_LIMITS.responseBytes);
        const times = egressTimes(
          limit(
            limits.timeoutMs,
            EGRESS_RELAY_LIMITS.timeoutMs + EGRESS_RELAY_INVOCATION_MARGIN_MS
          ),
          method as EgressRelayMethod
        );
        if (!times) throw new Error(`${AWS_EXTERNAL_IDP_RELAY_UNAVAILABLE}:timeout`);
        const request = parseEgressRelayRequest({
          url: destination.href,
          method: method as EgressRelayMethod,
          headers: Object.fromEntries(headers),
          ...(bodyBase64 !== undefined ? { bodyBase64 } : {}),
          ...times,
          maxResponseBytes,
        });
        if (!request) throw new Error(AWS_EXTERNAL_IDP_RELAY_UNAVAILABLE);
        // Nothing is sent for a caller that has given up already.
        init.signal?.throwIfAborted();
        const answer = parseEgressRelayResponse(
          await untilAborted(relay.invoke(request, init.signal ?? undefined), init.signal),
          maxResponseBytes
        );
        if (!answer) throw new Error(AWS_EXTERNAL_IDP_RELAY_UNAVAILABLE);
        if (isEgressRelayFailure(answer))
          throw new Error(`${AWS_EXTERNAL_IDP_RELAY_UNAVAILABLE}:${answer.error}`);
        const body = decodeEgressBody(answer.bodyBase64);
        if (answer.status === 200 && method === 'GET' && destination.href === discoveryUrl?.href)
          for (const host of discoveredHosts(body, target.issuer)) hosts.add(host);
        const replyHeaders = new Headers(answer.headers);
        // They describe the bytes the relay received, not the decoded ones it passed on.
        replyHeaders.delete('content-encoding');
        replyHeaders.delete('content-length');
        return new Response(NULL_BODY_STATUS.has(answer.status) ? null : body, {
          status: answer.status,
          headers: replyHeaders,
        });
      };
    },
  };
}
