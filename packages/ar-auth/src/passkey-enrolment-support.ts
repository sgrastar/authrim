/**
 * The request, link and encoding helpers of the passkey enrolment link endpoints
 * (passkey-enrolment.ts): the uniform refusals, the opening of a link (everything before the
 * token comparison answers the same 404), and the passkey encodings Direct Auth stores.
 */
import type { Context } from 'hono';
import type { VerifiedRegistrationResponse } from '@simplewebauthn/server';
import { isoBase64URL } from '@simplewebauthn/server/helpers';
import {
  awsPresentedOrigin,
  CanonicalRuntimeUserStore,
  checkRateLimit,
  cloudflarePresentedOrigin,
  createAccountAuthContextFromHono,
  createPIIContextFromHono,
  enrolmentLinkBoundToAccount,
  enrolmentTokenMatches,
  getTenantIdFromContext,
  readAccountGateSnapshot,
  readEnrolmentLink,
  resolveAccountDataContextFromHono,
  resolveEnrolmentMinIssuedAtMs,
  resolveTenantLoginOrigin,
  type AccountGateSnapshot,
  type DatabaseAdapter,
  type EnrolmentLinkRecord,
  type Env,
  type PresentedBrowserOrigin,
} from '@authrim/ar-lib-core';
import { usesRoutedAccountStorage } from './account-provisioning';
import {
  resolvePasskeyEnrolmentPublication,
  type PasskeyEnrolmentPublication,
} from './passkey-enrolment-publication';

/** A user id the account routes can name; anything else cannot be a user's. */
const USER_ID = /^[A-Za-z0-9._:@-]{1,128}$/u;

export type C = Context<{ Bindings: Env }>;

export class Refusal extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 410 | 429 | 503,
    readonly code: string,
    readonly description: string
  ) {
    super(code);
  }
}

export const invalid = () => new Refusal(404, 'enrolment_link_invalid', 'The link is not valid.');
export const unavailable = () =>
  new Refusal(503, 'enrolment_unavailable', 'Passkey enrolment is unavailable.');
export const REFUSALS = {
  used: () => new Refusal(410, 'enrolment_link_used', 'The link has already been used.'),
  expired: () => new Refusal(410, 'enrolment_link_expired', 'The link has expired.'),
  revoked: () => new Refusal(410, 'enrolment_link_revoked', 'The link has been revoked.'),
  hasPasskey: () =>
    new Refusal(409, 'user_already_has_passkey', 'The account already has a passkey.'),
  notActive: () => new Refusal(409, 'account_not_active', 'The account is not active.'),
  busy: () => new Refusal(409, 'account_busy', 'The account changed. Open the link again.'),
  registered: () =>
    new Refusal(409, 'credential_already_registered', 'The passkey is already registered.'),
  badRequest: () => new Refusal(400, 'invalid_request', 'The request is not valid.'),
  origin: () =>
    new Refusal(400, 'webauthn_origin_mismatch', 'The page origin does not match the link.'),
  verification: () =>
    new Refusal(400, 'webauthn_verification_failed', 'The passkey could not be verified.'),
  challenge: () => new Refusal(400, 'challenge_invalid', 'The registration expired. Start again.'),
};

// ---------------------------------------------------------------------------------------------
// Request reading
// ---------------------------------------------------------------------------------------------

export async function readBody<K extends string>(
  c: C,
  keys: readonly K[]
): Promise<Record<K, unknown>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw REFUSALS.badRequest();
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw REFUSALS.badRequest();
  const record = body as Record<string, unknown>;
  if (Object.keys(record).some((key) => !(keys as readonly string[]).includes(key)))
    throw REFUSALS.badRequest();
  if (typeof record.userId !== 'string' || typeof record.token !== 'string')
    throw REFUSALS.badRequest();
  return record;
}

const loginOrigins = new WeakMap<C, Promise<string>>();

/**
 * The tenant's login page origin, the only page its links are opened on: the tenant's own UI
 * base URL or host (as the Admin API builds the link), not the deployment-wide UI_URL. Resolved
 * once per request; the CSRF check and the handler share the answer.
 */
export function loginOriginOf(c: C): Promise<string> {
  let pending = loginOrigins.get(c);
  if (!pending) {
    pending = (async () => {
      try {
        return await resolveTenantLoginOrigin(c.env, getTenantIdFromContext(c));
      } catch {
        throw unavailable();
      }
    })();
    loginOrigins.set(c, pending);
  }
  return pending;
}

/** The browser origin: the ingress's evidence on AWS, the request's headers on Cloudflare. */
export function presentedOrigin(c: C): PresentedBrowserOrigin {
  return c.env.AUTH_RUNTIME_PORTS ? awsPresentedOrigin(c) : cloudflarePresentedOrigin(c);
}

/**
 * The per-link attempt budget, charged only once the token matched (wrong tokens are bounded by
 * the per-address limit alone, so a stranger who knows a user id cannot use up the user's
 * budget). Keyed by the link version: a re-issued link starts afresh.
 */
export async function limitLink(c: C, opened: Opened): Promise<void> {
  let result: { allowed: boolean };
  try {
    result = await checkRateLimit(
      c.env,
      `enrolment:${opened.userId}:${opened.link.version}`,
      {
        maxRequests: 10,
        windowSeconds: 600,
        endpointClass: 'auth_passkey_enrolment_link',
        requireAtomic: true,
      },
      opened.tenantId
    );
  } catch {
    throw unavailable();
  }
  if (!result.allowed)
    throw new Refusal(429, 'rate_limit_exceeded', 'Too many attempts. Try again later.');
}

// ---------------------------------------------------------------------------------------------
// The link
// ---------------------------------------------------------------------------------------------

export interface Opened {
  tenantId: string;
  userId: string;
  core: DatabaseAdapter;
  account: AccountGateSnapshot;
  link: EnrolmentLinkRecord & { value: NonNullable<EnrolmentLinkRecord['value']> };
  minIssuedAtMs: number;
}

/**
 * The user's account and link, when `token` is the link's. Everything up to the token comparison
 * answers the same 404; the token is hashed whatever happens before.
 */
export async function openLink(c: C, userId: string, token: string): Promise<Opened> {
  const tenantId = getTenantIdFromContext(c);
  const tokenCheck = (hash: string | undefined) => enrolmentTokenMatches(hash ?? '', token);
  if (!USER_ID.test(userId)) {
    await tokenCheck(undefined);
    throw invalid();
  }
  let core: DatabaseAdapter;
  try {
    const context = await resolveAccountDataContextFromHono(c, userId);
    if (context.legacyUserId !== userId) throw new Error('account_data_route_not_found');
    core = createAccountAuthContextFromHono(c, tenantId).coreAdapter;
  } catch (error) {
    await tokenCheck(undefined);
    if (isUnknownAccount(error)) throw invalid();
    throw unavailable();
  }
  let account: AccountGateSnapshot | null;
  let link: EnrolmentLinkRecord | null;
  try {
    account = await readAccountGateSnapshot(core, tenantId, userId);
    link = await readEnrolmentLink(core, tenantId, userId);
  } catch (error) {
    await tokenCheck(undefined);
    if (error instanceof Error && /^enrolment_(link|account)_row_invalid$/u.test(error.message))
      throw invalid();
    throw unavailable();
  }
  const matches = await tokenCheck(link?.value?.tokenSha256);
  if (!account || !link?.value || !matches) throw invalid();
  if (link.value.accountId !== account.accountId) throw invalid();
  let minIssuedAtMs: number;
  try {
    minIssuedAtMs = await resolveEnrolmentMinIssuedAtMs(c.env, tenantId);
  } catch {
    throw unavailable();
  }
  return {
    tenantId,
    userId,
    core,
    account,
    link: link as Opened['link'],
    minIssuedAtMs,
  };
}

/**
 * A route resolution failure that says only that there is no usable account: answered as the
 * same 404 as a wrong token. That includes an account that is not active, as Cloudflare's lookup
 * reports it and as the AWS data ports do (they resolve active accounts only), so a suspended
 * account answers exactly as an unknown user does before the token is checked.
 */
export function isUnknownAccount(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.message === 'account_data_route_not_found' ||
    error.message === 'account_data_account_id_invalid' ||
    error.message === 'account_data_destination_account_inactive' ||
    (error.message === 'lookup_destination_revalidation_failed' &&
      error.cause === 'account_inactive')
  );
}

/** Refuses a link that cannot be used now (it is the caller's: the token matched). */
export function assertLinkUsable(opened: Opened, now: number): void {
  const { link } = opened;
  if (link.status === 'consumed') throw REFUSALS.used();
  if (link.status === 'revoked') throw REFUSALS.revoked();
  if (link.expiresAtMs === null || link.expiresAtMs <= now) throw REFUSALS.expired();
  // Links issued before the tenant's fence are treated as expired.
  if (link.issuedAtMs < opened.minIssuedAtMs) throw REFUSALS.expired();
}

/** The link, and the account it registers a passkey for. */
export function assertUsable(opened: Opened, now: number): void {
  assertLinkUsable(opened, now);
  if (!accountActive(opened.account)) throw REFUSALS.notActive();
  assertBound(opened);
}

/**
 * Refuses a link the account has moved on from: every lifecycle transition since the issue
 * rewrote the account's metadata, and such a link stays dead even once the account is active
 * again.
 */
export function assertBound(opened: Opened): void {
  if (!enrolmentLinkBoundToAccount(opened.link, opened.account)) throw REFUSALS.revoked();
}

function accountActive(account: AccountGateSnapshot): boolean {
  return account.lifecycleState === 'active' && account.directoryPublicationState === 'active';
}

/** Links are usable only where routed accounts are, and only with a route publication. */
export function publicationFor(c: C): PasskeyEnrolmentPublication {
  let routed: boolean;
  try {
    routed = usesRoutedAccountStorage(c);
  } catch {
    routed = false;
  }
  const publication = routed ? resolvePasskeyEnrolmentPublication(c) : null;
  if (!publication) throw unavailable();
  return publication;
}

// ---------------------------------------------------------------------------------------------
// Encodings (as Direct Auth stores a passkey)
// ---------------------------------------------------------------------------------------------

export interface RegisteredCredential {
  credentialId: string;
  publicKey: string;
  counter: number;
  aaguid: string | null;
}

export function registeredCredential(
  verification: VerifiedRegistrationResponse
): RegisteredCredential | null {
  if (!verification.verified || !verification.registrationInfo) return null;
  const info = verification.registrationInfo as unknown as {
    credential?: { id?: string | Uint8Array; publicKey?: Uint8Array; counter?: number };
    credentialID?: string | Uint8Array;
    credentialPublicKey?: Uint8Array;
    counter?: number;
    aaguid?: string;
  };
  const id = info.credentialID ?? info.credential?.id;
  const publicKey = info.credentialPublicKey ?? info.credential?.publicKey;
  const counter = info.counter ?? info.credential?.counter ?? 0;
  if (!id || !publicKey || !Number.isSafeInteger(counter) || counter < 0) return null;
  const credentialId = credentialIdOf(id);
  if (!credentialId) return null;
  return {
    credentialId,
    // Standard base64, as Direct Auth stores a public key.
    publicKey: isoBase64URL.fromBuffer(new Uint8Array(publicKey), 'base64'),
    counter,
    aaguid: info.aaguid ?? null,
  };
}

/** Any credential id as unpadded base64url. */
export function credentialIdOf(input: string | Uint8Array | null | undefined): string | null {
  if (!input) return null;
  if (typeof input !== 'string') return isoBase64URL.fromBuffer(new Uint8Array(input));
  if (isoBase64URL.isBase64URL(input)) return isoBase64URL.trimPadding(input);
  if (isoBase64URL.isBase64(input))
    return isoBase64URL.fromBuffer(isoBase64URL.toBuffer(input, 'base64'));
  return isoBase64URL.fromUTF8String(input);
}

export async function displayNames(
  c: C,
  tenantId: string,
  userId: string
): Promise<{ userName: string; displayName: string }> {
  try {
    const user = await new CanonicalRuntimeUserStore({
      coreAdapter: createAccountAuthContextFromHono(c, tenantId).coreAdapter,
      piiAdapter: createPIIContextFromHono(c, tenantId).defaultPiiAdapter,
      tenantId,
    }).findById(userId);
    return {
      userName: user?.email || userId,
      displayName: user?.name || user?.email || userId,
    };
  } catch {
    return { userName: userId, displayName: userId };
  }
}

/** A fixed code for a log line: never a message that could carry a value. */
export function errorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return /^[a-z][a-z0-9_]{2,80}$/u.test(message) ? message : 'unexpected_error';
}
