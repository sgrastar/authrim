/**
 * A signed statement from the login host's edge about one request: which public host it came
 * through, which browser origin it presented, and the method, target and client address it
 * carried. The signer and the verifier share an HMAC secret. It is not a JWT: it uses Web
 * Crypto only and is never presented to a third party.
 */

export const LOGIN_UI_ASSERTION_HEADER = 'x-authrim-login-ui-assertion';

/** What the browser presented as its origin, if anything. */
export type PresentedBrowserOrigin =
  | { kind: 'absent' }
  | { kind: 'present'; origin: string; source: 'origin' | 'referer' };

export interface LoginUiAssertionV1 {
  v: 1;
  hostRole: 'login';
  publicHost: string;
  hostBrowserOrigin: string;
  presentedOrigin: PresentedBrowserOrigin;
  method: string;
  target: string;
  /** Milliseconds since the epoch when the assertion was made. */
  ts: number;
  clientIp: string;
}

const MAX_SKEW_MS = 60_000;
const encoder = new TextEncoder();
// Malformed UTF-8 throws (and the statement is dropped) instead of becoming U+FFFD, and a
// leading byte order mark is kept as a character, so it can never equal the canonical JSON.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function canonicalize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The canonical JSON of an assertion: keys sorted at every level, no whitespace. */
export function canonicalLoginUiAssertion(assertion: LoginUiAssertionV1): string {
  return canonicalize(assertion);
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  try {
    const padded =
      text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

async function hmacKey(secret: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    [usage]
  );
}

/** `base64url(canonical JSON) + '.' + base64url(HMAC-SHA256 of the canonical JSON)`. */
export async function signLoginUiAssertion(
  secret: string,
  assertion: LoginUiAssertionV1
): Promise<string> {
  const payload = encoder.encode(canonicalLoginUiAssertion(assertion));
  const mac = new Uint8Array(
    await crypto.subtle.sign('HMAC', await hmacKey(secret, 'sign'), payload)
  );
  return `${toBase64Url(payload)}.${toBase64Url(mac)}`;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isPresentedOrigin(value: unknown): value is PresentedBrowserOrigin {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.kind === 'absent') return Object.keys(candidate).length === 1;
  return (
    candidate.kind === 'present' &&
    isString(candidate.origin) &&
    (candidate.source === 'origin' || candidate.source === 'referer') &&
    Object.keys(candidate).length === 3
  );
}

function isAssertion(value: unknown): value is LoginUiAssertionV1 {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.v === 1 &&
    candidate.hostRole === 'login' &&
    isString(candidate.publicHost) &&
    isString(candidate.hostBrowserOrigin) &&
    isPresentedOrigin(candidate.presentedOrigin) &&
    isString(candidate.method) &&
    isString(candidate.target) &&
    typeof candidate.ts === 'number' &&
    Number.isFinite(candidate.ts) &&
    isString(candidate.clientIp) &&
    Object.keys(candidate).length === 9
  );
}

/**
 * The assertion when the MAC is valid, the timestamp is within the skew of `nowMs` and the
 * method and target match the request; otherwise null (the caller drops the request). Never
 * throws. Only the canonical encoding verifies: the parts must equal the module's own base64url
 * encoding of the decoded bytes, and those bytes must equal the UTF-8 bytes of the canonical JSON
 * of the assertion, so padding, alternate encodings, extra keys, reordered keys, a byte order mark
 * and malformed UTF-8 are refused.
 *
 * What the caller must still enforce: the host binding (`publicHost` and `hostBrowserOrigin`
 * against the caller's own host map), and that a replay of the same assertion inside the skew
 * window is accepted here (de-duplication, if wanted, is the caller's).
 */
export async function verifyLoginUiAssertion(
  secret: string,
  header: string,
  expect: { method: string; target: string; nowMs: number; maxSkewMs?: number }
): Promise<LoginUiAssertionV1 | null> {
  try {
    const parts = header.split('.');
    if (parts.length !== 2) return null;
    const payload = fromBase64Url(parts[0]);
    const mac = fromBase64Url(parts[1]);
    if (!payload || !mac) return null;
    const valid = await crypto.subtle.verify('HMAC', await hmacKey(secret, 'verify'), mac, payload);
    if (!valid) return null;
    const text = decoder.decode(payload);
    const parsed: unknown = JSON.parse(text);
    if (!isAssertion(parsed)) return null;
    // The signed bytes must be exactly the UTF-8 bytes of the canonical JSON.
    const canonical = encoder.encode(canonicalLoginUiAssertion(parsed));
    if (
      canonical.length !== payload.length ||
      canonical.some((byte, index) => byte !== payload[index])
    )
      return null;
    // Only the canonical encoding verifies: the received parts must be what this module's own
    // encoder produces for the decoded bytes (no alternate trailing bits).
    if (toBase64Url(payload) !== parts[0] || toBase64Url(mac) !== parts[1]) return null;
    const skew = Math.min(expect.maxSkewMs ?? MAX_SKEW_MS, MAX_SKEW_MS);
    if (Math.abs(expect.nowMs - parsed.ts) > skew) return null;
    if (parsed.method !== expect.method || parsed.target !== expect.target) return null;
    return parsed;
  } catch {
    return null;
  }
}
