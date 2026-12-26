/**
 * What the serving function and the relay outside the VPC say to each other. The serving function
 * has no way out to the internet, so each HTTPS request to an identity provider is one invocation
 * of the relay: a request in, a response or an error code out. Both sides check what they receive
 * with the functions here. Bodies are base64, because both are JSON.
 *
 * The relay sends the request exactly once and answers a redirect as it is. `bodyBase64` of a
 * response is the content as decoded (no `content-encoding`).
 */

export interface EgressRelayRequest {
  url: string;
  method: EgressRelayMethod;
  /** Lower-case names. */
  headers: Record<string, string>;
  bodyBase64?: string;
  timeoutMs: number;
  /** A longer response is answered `response_too_large`, never cut. */
  maxResponseBytes: number;
}

export interface EgressRelayReply {
  status: number;
  /** Lower-case names. */
  headers: Record<string, string>;
  bodyBase64: string;
}

export interface EgressRelayFailure {
  error: EgressRelayErrorCode;
}

export type EgressRelayResponse = EgressRelayReply | EgressRelayFailure;

/** Hands one request to the relay. It rejects only when the relay itself could not be reached. */
export interface EgressRelayInvoker {
  invoke(request: EgressRelayRequest): Promise<unknown>;
}

export const EGRESS_RELAY_METHODS = ['GET', 'POST'] as const;
export type EgressRelayMethod = (typeof EGRESS_RELAY_METHODS)[number];

export const EGRESS_RELAY_ERROR_CODES = [
  /** The request is not one this contract allows. */
  'request_invalid',
  /** The host resolves to an address that is not on the public internet. */
  'destination_refused',
  'timeout',
  'response_too_large',
  /** Name resolution, connection or TLS failed. */
  'connection_failed',
] as const;
export type EgressRelayErrorCode = (typeof EGRESS_RELAY_ERROR_CODES)[number];

export const EGRESS_RELAY_LIMITS = Object.freeze({
  urlLength: 8 * 1024,
  headers: 64,
  headerValueLength: 16 * 1024,
  requestBytes: 256 * 1024,
  /** Base64 of this, and the headers, stay under the 6 MB a synchronous invocation may answer. */
  responseBytes: 4 * 1024 * 1024,
  timeoutMs: 30_000,
});

/** Set by the connection itself, never by a caller. */
const CONNECTION_HEADERS: ReadonlySet<string> = new Set([
  'host',
  'connection',
  'content-length',
  'expect',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
const HEADER_NAME = /^[a-z0-9!#$%&'*+.^_`|~-]{1,128}$/u;
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/u;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

type JsonObject = Record<string, unknown>;

function objectWithOnly(value: unknown, keys: readonly string[]): JsonObject | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return Object.keys(value).every((key) => keys.includes(key)) ? (value as JsonObject) : null;
}

function integerWithin(value: unknown, min: number, max: number): value is number {
  return Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;
}

/** The bytes a base64 text stands for, or null when it is not base64. */
function decodedLength(value: unknown): number | null {
  if (typeof value !== 'string' || !BASE64.test(value)) return null;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

function validHeaders(value: unknown): value is Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length <= EGRESS_RELAY_LIMITS.headers &&
    entries.every(
      ([name, text]) =>
        HEADER_NAME.test(name) &&
        typeof text === 'string' &&
        text.length <= EGRESS_RELAY_LIMITS.headerValueLength &&
        HEADER_VALUE.test(text)
    )
  );
}

/** An absolute `https` URL with a host and no credentials or fragment; null for any other. */
export function parseEgressUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > EGRESS_RELAY_LIMITS.urlLength) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return url.protocol === 'https:' &&
    url.hostname !== '' &&
    url.username === '' &&
    url.password === '' &&
    url.hash === ''
    ? url
    : null;
}

/** The request the relay may send, or null for one it must answer `request_invalid`. */
export function parseEgressRelayRequest(value: unknown): EgressRelayRequest | null {
  const input = objectWithOnly(value, [
    'url',
    'method',
    'headers',
    'bodyBase64',
    'timeoutMs',
    'maxResponseBytes',
  ]);
  if (
    !input ||
    !parseEgressUrl(input.url) ||
    !(EGRESS_RELAY_METHODS as readonly unknown[]).includes(input.method) ||
    !validHeaders(input.headers) ||
    Object.keys(input.headers).some((name) => CONNECTION_HEADERS.has(name)) ||
    !integerWithin(input.timeoutMs, 1, EGRESS_RELAY_LIMITS.timeoutMs) ||
    !integerWithin(input.maxResponseBytes, 1, EGRESS_RELAY_LIMITS.responseBytes)
  )
    return null;
  if (input.bodyBase64 !== undefined) {
    const length = decodedLength(input.bodyBase64);
    if (length === null || length > EGRESS_RELAY_LIMITS.requestBytes || input.method === 'GET')
      return null;
  }
  return value as EgressRelayRequest;
}

/** The relay's answer to a request of `maxResponseBytes`, or null for one that cannot be used. */
export function parseEgressRelayResponse(
  value: unknown,
  maxResponseBytes: number
): EgressRelayResponse | null {
  const failure = objectWithOnly(value, ['error']);
  if (failure && failure.error !== undefined)
    return (EGRESS_RELAY_ERROR_CODES as readonly unknown[]).includes(failure.error)
      ? (value as EgressRelayFailure)
      : null;
  const reply = objectWithOnly(value, ['status', 'headers', 'bodyBase64']);
  if (!reply || !integerWithin(reply.status, 200, 599) || !validHeaders(reply.headers)) return null;
  const length = decodedLength(reply.bodyBase64);
  return length !== null && length <= maxResponseBytes ? (value as EgressRelayReply) : null;
}

/** A body as the contract carries it. */
export function encodeEgressBody(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let at = 0; at < bytes.length; at += 8_192)
    parts.push(String.fromCharCode(...bytes.subarray(at, at + 8_192)));
  return btoa(parts.join(''));
}

/** The bytes of a body the functions here accepted. */
export function decodeEgressBody(bodyBase64: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(bodyBase64), (character) => character.charCodeAt(0));
}

export function isEgressRelayFailure(value: EgressRelayResponse): value is EgressRelayFailure {
  return 'error' in value;
}
