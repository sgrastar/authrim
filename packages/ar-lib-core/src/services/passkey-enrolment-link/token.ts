/**
 * The enrolment link's secret: 32 random bytes as base64url without padding. Only its lowercase
 * hex SHA-256 is stored, and only the first 8 hex characters of that hash may appear in audit.
 *
 * The link carries the user id and the token in the URL fragment, which browsers never send to a
 * server or put in a Referer header: `<loginOrigin>/enroll/passkey#u=<user id>&t=<token>`.
 */

const TOKEN_BYTES = 32;
/** 32 bytes in base64url without padding. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const SHA256_HEX = /^[0-9a-f]{64}$/u;
const MAX_USER_ID_LENGTH = 255;
// Control characters are refused in a user id taken from a URL.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;
export const ENROLMENT_LINK_PATH = '/enroll/passkey';

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** A new token (WebCrypto randomness). */
export function generateEnrolmentToken(): string {
  const bytes = new Uint8Array(TOKEN_BYTES);
  crypto.getRandomValues(bytes);
  return base64url(bytes);
}

/** Whether a value has the shape of a token (not whether it is the right one). */
export function isEnrolmentTokenShape(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_PATTERN.test(value);
}

/** The lowercase hex SHA-256 of the token, as it is stored. */
export async function hashEnrolmentToken(token: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
}

/**
 * Whether `token` hashes to `hashHex`. The two hex strings are compared without an early exit,
 * so the time taken does not tell how much of the hash matched; a stored value that is not a
 * SHA-256 hex string never matches.
 */
export async function enrolmentTokenMatches(hashHex: string, token: string): Promise<boolean> {
  const actual = await hashEnrolmentToken(typeof token === 'string' ? token : '');
  const expected = typeof hashHex === 'string' ? hashHex : '';
  let difference = expected.length ^ actual.length;
  const length = Math.max(expected.length, actual.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (expected.charCodeAt(index) || 0) ^ (actual.charCodeAt(index) || 0);
  }
  return difference === 0 && SHA256_HEX.test(expected);
}

/** The only form of the token hash allowed in audit records: its first 8 hex characters. */
export function tokenHashPrefix(hashHex: string): string {
  if (!SHA256_HEX.test(hashHex)) throw new Error('enrolment_token_hash_invalid');
  return hashHex.slice(0, 8);
}

/** Whether a value is a lowercase hex SHA-256. */
export function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX.test(value);
}

function isUserId(value: string): boolean {
  return value.length > 0 && value.length <= MAX_USER_ID_LENGTH && !CONTROL_CHARACTERS.test(value);
}

/**
 * The URL the user opens. `loginOrigin` must be an http(s) origin (no path, query or fragment);
 * anything else throws rather than producing a link that points somewhere unexpected.
 */
export function buildEnrolmentLinkUrl(loginOrigin: string, userId: string, token: string): string {
  let origin: string;
  try {
    const url = new URL(loginOrigin);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('protocol');
    if (url.username || url.password) throw new Error('credentials');
    origin = url.origin;
    if (loginOrigin.replace(/\/$/u, '') !== origin) throw new Error('not an origin');
  } catch {
    throw new Error('enrolment_login_origin_invalid');
  }
  if (!isUserId(userId)) throw new Error('enrolment_user_id_invalid');
  if (!isEnrolmentTokenShape(token)) throw new Error('enrolment_token_invalid');
  return `${origin}${ENROLMENT_LINK_PATH}#u=${encodeURIComponent(userId)}&t=${token}`;
}

/**
 * Reads `u` and `t` from the link's fragment (with or without the leading `#`). Exactly those two
 * parameters, each once; anything else, a malformed escape, a control character in the user id
 * or a token of the wrong shape gives null.
 */
export function parseEnrolmentFragment(fragment: string): { userId: string; token: string } | null {
  if (typeof fragment !== 'string' || fragment.length > 2048) return null;
  const body = fragment.startsWith('#') ? fragment.slice(1) : fragment;
  const parts = body.split('&');
  if (parts.length !== 2) return null;
  const values = new Map<string, string>();
  for (const part of parts) {
    const separator = part.indexOf('=');
    if (separator <= 0) return null;
    const name = part.slice(0, separator);
    if ((name !== 'u' && name !== 't') || values.has(name)) return null;
    values.set(name, part.slice(separator + 1));
  }
  const rawUserId = values.get('u');
  const token = values.get('t');
  if (rawUserId === undefined || token === undefined) return null;
  let userId: string;
  try {
    userId = decodeURIComponent(rawUserId);
  } catch {
    return null;
  }
  if (!isUserId(userId) || !isEnrolmentTokenShape(token)) return null;
  return { userId, token };
}
