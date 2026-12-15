/**
 * A short record of wallet client attestations this tenant refused, for the administrator who is
 * adding a wallet type to the allowlist: what the wallet called itself, where it wanted the
 * authorization code sent, and the certificates its attestation carried.
 *
 * Nothing here is trusted or verified: it is what an unauthenticated request said. So it is
 * recorded only while an administrator has opened a short capture window, kept to a few distinct
 * entries of bounded size (after which nothing more is written), and it expires by itself. It
 * never holds a token, a proof, an instance key or an address of the caller. The certificates are
 * the ones of the attestation's `x5c`, kept whole, extensions included.
 *
 * Two records per tenant: the window (which capture is current) and that capture's entries, under
 * a key that carries the capture's id. Clearing or restarting replaces the window, so a request
 * that was already writing adds to entries nobody reads any more: what was cleared does not come
 * back. The store has no compare-and-set and is eventually consistent (a change can take a minute
 * to be seen everywhere): two refusals at the same moment may keep only one of them, a refusal
 * right after the window opened may be missed, one right after it was closed may still be written
 * (to entries nobody reads), and the limit of entries is approximate. That is accepted for a
 * diagnostic; nothing decides on this record.
 */

import { decodeJwt, decodeProtectedHeader } from 'jose';
import type { Env } from '../types/env';
import { allowlistStore } from './wallet-allowlist-read';
import { base64ToBytes, bytesToBase64, parseCertificate } from './x509-certificate';

export const WALLET_REFUSAL_CAPTURE_SECONDS = 10 * 60;
export const WALLET_REFUSAL_MAX_ITEMS = 5;
/** The record outlives its capture window by this long, then the store drops it. */
const RECORD_TTL_SECONDS = 24 * 3600;
const MAX_JWT_LENGTH = 16 * 1024;
// As many as the verifier reads (wallet-attestation.ts), so the root of a full chain is kept.
const MAX_CERTIFICATES = 5;
const MAX_URI = 2048;
const MAX_CERTIFICATE_BYTES = 4096;
const MAX_TEXT = 256;

export interface RefusedWalletCertificate {
  /** Lower-case hex SHA-256 of the DER. */
  sha256: string;
  /** Base64 DER, as an allowlist root is submitted. */
  certificate: string;
  subjectCommonNames: string[];
  isCA: boolean;
  /** Subject and issuer names are the same: what a root looks like (not a proof that it is one). */
  selfIssued: boolean;
  /** Epoch seconds. */
  notAfter: number;
}

export interface RefusedWalletAttempt {
  /** Epoch ms. */
  at: number;
  endpoint: 'par';
  /** Why it was refused (`wallet_not_allowed`, `attestation_chain_untrusted`, …). */
  reason: string;
  clientId: string;
  /** Without query or fragment. */
  redirectUri?: string;
  userAgent?: string;
  attestation?: {
    alg?: string;
    typ?: string;
    iss?: string;
    sub?: string;
    /** How many certificates the header carried; `certificates` holds the first few readable ones. */
    x5cCount: number;
    certificates: RefusedWalletCertificate[];
  };
}

export interface WalletRefusalLog {
  version: 1;
  /** Epoch ms until which refusals are recorded; 0 when no window was opened. */
  captureUntil: number;
  items: RefusedWalletAttempt[];
}

interface CaptureWindow {
  version: 1;
  /** Names the entries record of this capture. */
  id: string;
  /** Epoch ms from which refusals belong to this capture. */
  captureFrom: number;
  captureUntil: number;
}

export const EMPTY_WALLET_REFUSAL_LOG: WalletRefusalLog = {
  version: 1,
  captureUntil: 0,
  items: [],
};

/** The current capture of the tenant. */
export function walletRefusalWindowKey(tenantId: string): string {
  return `diag:tenant:${tenantId}:wallet-refusals`;
}

/** The entries of one capture. */
export function walletRefusalItemsKey(tenantId: string, captureId: string): string {
  return `diag:tenant:${tenantId}:wallet-refusals:${captureId}`;
}

/** Printable text of bounded length, or nothing. */
function text(value: unknown, limit: number = MAX_TEXT): string | undefined {
  if (typeof value !== 'string') return undefined;
  // Control characters, and the characters that reorder or break text on screen: what the
  // administrator reads must be what is stored.
  const clean = value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu, '')
    .slice(0, limit);
  return clean.length > 0 ? clean : undefined;
}

function redirectWithoutQuery(value: string | undefined): string | undefined {
  if (!value || value.length > MAX_URI) return undefined;
  try {
    const url = new URL(value);
    // Custom schemes included: which scheme the wallet uses is what the administrator needs.
    // Whole, or the allowlist entry made from it would not match what the wallet sends.
    if (url.username || url.password) {
      return text(`${url.protocol}//${url.host}${url.pathname}`, MAX_URI);
    }
    // As the wallet wrote it (`wallet:/cb` is not `wallet:///cb`), without query and fragment.
    return text(value.split(/[?#]/u, 1)[0], MAX_URI);
  } catch {
    return undefined;
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

async function describeCertificates(x5c: unknown): Promise<RefusedWalletCertificate[]> {
  if (!Array.isArray(x5c)) return [];
  const described: RefusedWalletCertificate[] = [];
  for (const entry of x5c.slice(0, MAX_CERTIFICATES)) {
    if (typeof entry !== 'string' || entry.length > MAX_CERTIFICATE_BYTES * 2) continue;
    try {
      const der = base64ToBytes(entry);
      if (der.length === 0 || der.length > MAX_CERTIFICATE_BYTES) continue;
      const parsed = parseCertificate(der);
      described.push({
        sha256: await sha256Hex(der),
        certificate: bytesToBase64(der),
        subjectCommonNames: parsed.subjectCommonNames
          .slice(0, 4)
          .flatMap((name) => text(name) ?? []),
        isCA: parsed.isCA,
        selfIssued: sameBytes(parsed.subjectName, parsed.issuerName),
        notAfter: Math.floor(parsed.notAfter.getTime() / 1000),
      });
    } catch {
      // Not a certificate this issuer can read: left out, the count still tells there was one.
    }
  }
  return described;
}

export interface RefusedWalletAttemptInput {
  reason: string;
  clientId: string;
  redirectUri?: string;
  userAgent?: string | null;
  /** The `OAuth-Client-Attestation` header as received, unverified. */
  attestation?: string | null;
  now?: number;
}

/** What is kept of a refused attempt. Reads the attestation without trusting any of it. */
export async function describeRefusedWalletAttempt(
  input: RefusedWalletAttemptInput
): Promise<RefusedWalletAttempt> {
  const attempt: RefusedWalletAttempt = {
    at: input.now ?? Date.now(),
    endpoint: 'par',
    reason: text(input.reason) ?? 'unknown',
    clientId: text(input.clientId) ?? '',
  };
  const redirectUri = redirectWithoutQuery(input.redirectUri);
  if (redirectUri) attempt.redirectUri = redirectUri;
  const userAgent = text(input.userAgent);
  if (userAgent) attempt.userAgent = userAgent;
  const jwt = input.attestation;
  if (typeof jwt === 'string' && jwt.length > 0 && jwt.length <= MAX_JWT_LENGTH) {
    try {
      const header = decodeProtectedHeader(jwt);
      const claims = decodeJwt(jwt);
      const alg = text(header.alg);
      const typ = text(header.typ);
      const iss = text(claims.iss);
      const sub = text(claims.sub);
      attempt.attestation = {
        ...(alg ? { alg } : {}),
        ...(typ ? { typ } : {}),
        ...(iss ? { iss } : {}),
        ...(sub ? { sub } : {}),
        x5cCount: Array.isArray(header.x5c) ? header.x5c.length : 0,
        certificates: await describeCertificates(header.x5c),
      };
    } catch {
      // Not a JWT: the reason already says the attestation was malformed.
    }
  }
  return attempt;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The stored value; `null` when there is none or it is not JSON. A store that fails throws. */
async function readJson(kv: KVNamespace, key: string): Promise<unknown> {
  const raw = await kv.get(key, 'text');
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

async function loadWindow(kv: KVNamespace, tenantId: string): Promise<CaptureWindow | null> {
  const value = await readJson(kv, walletRefusalWindowKey(tenantId));
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    typeof value.id !== 'string' ||
    !/^[0-9a-f-]{36}$/u.test(value.id) ||
    typeof value.captureFrom !== 'number' ||
    typeof value.captureUntil !== 'number'
  ) {
    return null;
  }
  return {
    version: 1,
    id: value.id,
    captureFrom: value.captureFrom,
    captureUntil: value.captureUntil,
  };
}

async function loadItems(
  kv: KVNamespace,
  tenantId: string,
  captureId: string
): Promise<RefusedWalletAttempt[]> {
  const value = await readJson(kv, walletRefusalItemsKey(tenantId, captureId));
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.items)) return [];
  return (value.items as RefusedWalletAttempt[]).slice(0, WALLET_REFUSAL_MAX_ITEMS);
}

/**
 * The tenant's record; a missing or malformed one is the empty record. A store that cannot be
 * read throws: "nothing recorded" must not be said of a record that could not be looked at.
 */
export async function loadWalletRefusalLog(env: Env, tenantId: string): Promise<WalletRefusalLog> {
  const kv = allowlistStore(env);
  if (!kv) throw new Error('wallet_refusal_log_storage_unavailable');
  const window = await loadWindow(kv, tenantId);
  if (!window) return EMPTY_WALLET_REFUSAL_LOG;
  return {
    version: 1,
    captureUntil: window.captureUntil,
    items: await loadItems(kv, tenantId, window.id),
  };
}

/** Opens a capture window from now; what an earlier window recorded is no longer read. */
export async function startWalletRefusalCapture(
  env: Env,
  tenantId: string,
  now: number = Date.now()
): Promise<WalletRefusalLog> {
  const kv = allowlistStore(env);
  if (!kv) throw new Error('wallet_refusal_log_storage_unavailable');
  const window: CaptureWindow = {
    version: 1,
    id: crypto.randomUUID(),
    captureFrom: now,
    captureUntil: now + WALLET_REFUSAL_CAPTURE_SECONDS * 1000,
  };
  await kv.put(walletRefusalWindowKey(tenantId), JSON.stringify(window), {
    expirationTtl: RECORD_TTL_SECONDS,
  });
  return { version: 1, captureUntil: window.captureUntil, items: [] };
}

/** Closes the window; what it recorded is no longer read and expires by itself. */
export async function clearWalletRefusalLog(env: Env, tenantId: string): Promise<void> {
  const kv = allowlistStore(env);
  if (!kv) throw new Error('wallet_refusal_log_storage_unavailable');
  await kv.delete(walletRefusalWindowKey(tenantId));
}

/**
 * The refusals worth recording: the wallet is not one the tenant allows (not listed, or listed
 * with another root or leaf), or its chain does not end at a listed root. A listed wallet whose
 * attestation is expired, replayed or badly proven is a fault of that request, not of the list.
 */
const RECORDED_REASONS: ReadonlySet<string> = new Set([
  'wallet_not_allowed',
  'attestation_chain_untrusted',
]);

/** Two attempts that would tell the administrator the same thing. */
function sameAttempt(a: RefusedWalletAttempt, b: RefusedWalletAttempt): boolean {
  const chain = (attempt: RefusedWalletAttempt) =>
    (attempt.attestation?.certificates ?? []).map((certificate) => certificate.sha256).join(' ');
  return (
    a.reason === b.reason &&
    a.clientId === b.clientId &&
    a.redirectUri === b.redirectUri &&
    a.attestation?.iss === b.attestation?.iss &&
    a.attestation?.sub === b.attestation?.sub &&
    a.attestation?.x5cCount === b.attestation?.x5cCount &&
    chain(a) === chain(b)
  );
}

/**
 * Records a refused attempt if an administrator's capture window is open, the capture still has
 * room and it does not already hold the same attempt; otherwise nothing is written. Never throws:
 * a diagnostic must not change how the request is answered.
 */
export async function recordRefusedWalletAttempt(
  env: Env,
  tenantId: string,
  input: RefusedWalletAttemptInput
): Promise<boolean> {
  try {
    // A request without the attestation itself has nothing an administrator could allowlist.
    if (!RECORDED_REASONS.has(input.reason)) return false;
    if (typeof input.attestation !== 'string' || input.attestation.length === 0) return false;
    const kv = allowlistStore(env);
    if (!kv) return false;
    const now = input.now ?? Date.now();
    const window = await loadWindow(kv, tenantId);
    // A request refused before the window was opened is not part of it, even if it gets here late.
    if (!window || now < window.captureFrom || window.captureUntil <= now) return false;
    const items = await loadItems(kv, tenantId, window.id);
    if (items.length >= WALLET_REFUSAL_MAX_ITEMS) return false;
    const attempt = await describeRefusedWalletAttempt({ ...input, now });
    if (items.some((item) => sameAttempt(item, attempt))) return false;
    await kv.put(
      walletRefusalItemsKey(tenantId, window.id),
      JSON.stringify({ version: 1, items: [attempt, ...items] }),
      { expirationTtl: RECORD_TTL_SECONDS }
    );
    return true;
  } catch {
    return false;
  }
}
