/**
 * The sealed reference to a user's account that a token carries when its sub is not the user's id
 * (a pairwise or persistent identifier issued by identity mapping). Only the authorization server
 * can open it, so the token keeps the client's view of the user while a Token Exchange or an
 * introspection of it can still find the account (its state and its consent withdrawals).
 *
 * AES-256-GCM under a key derived (HKDF) from OBJECT_ENCRYPTION_ROOT_KEY for this purpose only,
 * bound to the tenant and to the client whose consent the token was granted under. Where tenant
 * secrets are read through `KEY_RUNTIME_PORTS`, the HKDF input is instead the tenant's own
 * subject reference secret from its key state, so no key shared by every tenant is handed to the
 * tenant's runtime; the root key is then never read.
 */

import type { Env } from '../types/env';
import type { KeyRuntimePorts } from '../types/key-runtime-ports';
import { isNonAccountSubject } from '../utils/id';
import { ACCESS_TOKEN_SUBJECT_ISSUER_CLAIM } from '../utils/jwt-bearer';
import {
  ACCESS_TOKEN_CONSENT_GENERATION_CLAIM,
  accessTokenConsentGrant,
} from './oauth-client-consent-revocation';

export const SUBJECT_REFERENCE_CLAIM = 'authrim_subject_ref';

/**
 * The signed claim (true) an ID token carries when its sub is the user's id. An ID token whose sub
 * an identity mapping chose carries the sealed account reference instead, and one with neither
 * (issued before this claim, or before mapped subs needed a reference) names no account.
 */
export const SUBJECT_ACCOUNT_CLAIM = 'authrim_subject_account';

const REFERENCE_PREFIX = 'sr1.';
const ROOT_KEY_HEX = /^[0-9a-fA-F]{64}$/u;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A key state secret as the key manager makes it: 32 random bytes, base64url without padding. */
const TENANT_SECRET_VALUE = /^[A-Za-z0-9_-]{43}$/u;

type SubjectReferenceEnv = Pick<Env, 'OBJECT_ENCRYPTION_ROOT_KEY'> & {
  KEY_RUNTIME_PORTS?: Pick<KeyRuntimePorts, 'getSecret'>;
};

/** The subject reference secret's name in a tenant's key state. */
export const subjectReferenceSecretRef = (tenantId: string): string =>
  `tenant:${tenantId}:subject-reference`;

export interface SubjectReferenceBinding {
  tenantId: string;
  /** The client whose consent the token was granted under. */
  clientId: string;
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  return bytes;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(value: string): Uint8Array {
  const binary = atob(
    value
      .replace(/-/g, '+')
      .replace(/_/g, '/')
      .padEnd(Math.ceil(value.length / 4) * 4, '=')
  );
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/**
 * Whether subject references can be sealed and opened here, as far as can be told without a
 * tenant: the root key is set, or tenant secrets are read through `KEY_RUNTIME_PORTS` (whether a
 * given tenant holds its secret is `isSubjectReferenceAvailableForTenant`).
 */
export function isSubjectReferenceAvailable(env: SubjectReferenceEnv): boolean {
  if (env.KEY_RUNTIME_PORTS) return true;
  return (
    typeof env.OBJECT_ENCRYPTION_ROOT_KEY === 'string' &&
    ROOT_KEY_HEX.test(env.OBJECT_ENCRYPTION_ROOT_KEY)
  );
}

/**
 * Whether subject references of `tenantId` can be sealed and opened here. Without
 * `KEY_RUNTIME_PORTS` this is `isSubjectReferenceAvailable`; with it, the tenant's secret is read
 * and must be usable. A read that fails answers false.
 */
export async function isSubjectReferenceAvailableForTenant(
  env: SubjectReferenceEnv,
  tenantId: string
): Promise<boolean> {
  if (!env.KEY_RUNTIME_PORTS) return isSubjectReferenceAvailable(env);
  try {
    return (await tenantReferenceKeyMaterial(env.KEY_RUNTIME_PORTS, tenantId)) !== null;
  } catch {
    return false;
  }
}

/** The tenant's secret's bytes, or null when it has none that is usable. Throws on a failed read. */
async function tenantReferenceKeyMaterial(
  ports: Pick<KeyRuntimePorts, 'getSecret'>,
  tenantId: string
): Promise<Uint8Array | null> {
  if (!tenantId) return null;
  const secretRef = subjectReferenceSecretRef(tenantId);
  const secret = await ports.getSecret({ tenantId, secretRef });
  const value = secret?.secretRef === secretRef ? secret.active?.value : undefined;
  if (typeof value !== 'string' || !TENANT_SECRET_VALUE.test(value)) return null;
  return fromBase64Url(value);
}

async function referenceKeyMaterial(
  env: SubjectReferenceEnv,
  tenantId: string
): Promise<Uint8Array> {
  if (env.KEY_RUNTIME_PORTS) {
    let material: Uint8Array | null;
    try {
      material = await tenantReferenceKeyMaterial(env.KEY_RUNTIME_PORTS, tenantId);
    } catch {
      throw new Error('subject_reference_key_unavailable');
    }
    if (!material) throw new Error('subject_reference_key_unavailable');
    return material;
  }
  if (!isSubjectReferenceAvailable(env)) throw new Error('subject_reference_key_unavailable');
  return hexToBytes(env.OBJECT_ENCRYPTION_ROOT_KEY as string);
}

async function referenceKey(env: SubjectReferenceEnv, tenantId: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw',
    await referenceKeyMaterial(env, tenantId),
    'HKDF',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode('authrim-subject-reference'),
      info: encoder.encode('authrim:subject-reference:v1'),
    },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

function additionalData(binding: SubjectReferenceBinding): Uint8Array {
  return encoder.encode(`${binding.tenantId}\u0000${binding.clientId}`);
}

/** Seal a user's id for a token of `binding`. Throws when the key is unavailable. */
export async function sealSubjectReference(
  env: SubjectReferenceEnv,
  binding: SubjectReferenceBinding,
  userId: string
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: additionalData(binding), tagLength: 128 },
    await referenceKey(env, binding.tenantId),
    encoder.encode(userId)
  );
  return `${REFERENCE_PREFIX}${toBase64Url(iv)}.${toBase64Url(new Uint8Array(ciphertext))}`;
}

/**
 * The user id a reference seals, or null when it does not open for `binding` (another tenant or
 * client, another key, or not a reference). Throws when the key is unavailable.
 */
export async function openSubjectReference(
  env: SubjectReferenceEnv,
  binding: SubjectReferenceBinding,
  reference: string
): Promise<string | null> {
  const key = await referenceKey(env, binding.tenantId);
  if (!reference.startsWith(REFERENCE_PREFIX)) return null;
  const [iv, ciphertext, ...rest] = reference.slice(REFERENCE_PREFIX.length).split('.');
  if (!iv || !ciphertext || rest.length > 0) return null;
  try {
    const plaintext = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: fromBase64Url(iv),
        additionalData: additionalData(binding),
        tagLength: 128,
      },
      key,
      fromBase64Url(ciphertext)
    );
    const userId = decoder.decode(plaintext);
    return userId.length > 0 ? userId : null;
  } catch {
    return null;
  }
}

/**
 * Whether a token records a user's grant: a consent generation or a sealed account reference,
 * which only the authorization server writes on the tokens of a user's grant.
 */
export function tokenRecordsUserGrant(payload: Record<string, unknown>): boolean {
  return (
    payload[SUBJECT_REFERENCE_CLAIM] !== undefined ||
    payload[ACCESS_TOKEN_CONSENT_GENERATION_CLAIM] !== undefined
  );
}

/**
 * Where the account a token this server signed names is read from, by what its issuance path
 * signed:
 * - 'reference': its sealed account reference (its sub is a pairwise or persistent identifier);
 * - 'sub': its sub, the user's id (or a client or admin principal): an access or refresh token
 *   (one with a token_use and a JWT ID, which no ID token has and no identity mapping output or
 *   custom claim may set; only ID tokens are mapped, and a Token Exchange that keeps a mapped sub
 *   keeps its reference), or an ID token that says its sub is the user's id;
 * - 'unproven': any other token, such as an ID token that says neither or a logout token (a JWT
 *   ID but no token_use, and the sub the app's ID tokens carry). Its sub may be a mapped
 *   identifier that equals another user's id, so it names no account.
 */
export function tokenSubjectAccountSource(
  payload: Record<string, unknown>
): 'reference' | 'sub' | 'unproven' {
  if (payload[SUBJECT_REFERENCE_CLAIM] !== undefined) return 'reference';
  if (
    typeof payload.token_use === 'string' &&
    typeof payload.jti === 'string' &&
    payload.jti.length > 0
  ) {
    return 'sub';
  }
  return payload[SUBJECT_ACCOUNT_CLAIM] === true ? 'sub' : 'unproven';
}

export type PresentedTokenAccount =
  | { ok: true; userId: string }
  | { ok: false; reason: 'invalid' | 'unavailable' };

/**
 * The user a token this server signed (an ID token, say) was issued for: the account its sealed
 * reference opens (for the client whose consent the token was granted under) when its sub is a
 * pairwise or persistent identifier for it, else the sub when the token shows it is the user's id
 * (tokenSubjectAccountSource). 'invalid': no sub, a sub not shown to be the user's id, a reference
 * that does not open for this tenant and client. 'unavailable': the key to open one is not
 * available (retryable).
 */
export async function resolvePresentedTokenAccount(
  env: SubjectReferenceEnv,
  tenantId: string,
  payload: Record<string, unknown>
): Promise<PresentedTokenAccount> {
  const sub = payload.sub;
  if (typeof sub !== 'string' || sub.length === 0) return { ok: false, reason: 'invalid' };
  const source = tokenSubjectAccountSource(payload);
  if (source === 'unproven') return { ok: false, reason: 'invalid' };
  if (source === 'sub') return { ok: true, userId: sub };
  const reference = payload[SUBJECT_REFERENCE_CLAIM];
  const { clientId } = accessTokenConsentGrant(payload);
  if (typeof reference !== 'string' || !clientId) return { ok: false, reason: 'invalid' };
  let opened: string | null;
  try {
    opened = await openSubjectReference(env, { tenantId, clientId }, reference);
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
  return opened ? { ok: true, userId: opened } : { ok: false, reason: 'invalid' };
}

/**
 * The signed claim a Token Exchange puts on a token whose subject token named a client or admin
 * principal: the exchanged token keeps the subject's sub but has another client_id, so the
 * evidence its issuance path signed would no longer hold. Only the authorization server writes it.
 */
export const SUBJECT_PRINCIPAL_CLAIM = 'authrim_subject_principal';

export type NonAccountPrincipalKind = 'client' | 'machine' | 'admin_agent';

const PRINCIPAL_SUBJECT_PREFIX: Record<NonAccountPrincipalKind, string> = {
  client: 'client:',
  machine: 'machine:',
  admin_agent: 'admin_user:',
};

/**
 * The client or admin principal a token names rather than a user, from what its issuance path
 * signed (a sub in the principal's namespace alone is not enough: an identity mapping chose the sub
 * of an ID token issued before mapped subs were refused):
 * - client credentials: sub `client:<its client_id>`;
 * - an admin machine: sub `machine:<its actor_id>`, actor_type machine;
 * - an admin agent delegation: sub `admin_user:<id>`, with its Agent Grant and actor mode;
 * - a Token Exchange of any of these: the subject-principal claim, matching the sub's namespace.
 * Only an access or refresh token (one with a token_use and a JWT ID) qualifies: an ID token is
 * always for a user, and a token recording a user's grant names an account. null: a user.
 */
export function nonAccountPrincipalKind(
  payload: Record<string, unknown>
): NonAccountPrincipalKind | null {
  if (tokenRecordsUserGrant(payload)) return null;
  if (typeof payload.token_use !== 'string') return null;
  // Every access and refresh token Authrim issues has a JWT ID; an ID token has none, and no
  // identity mapping output or custom claim may set one.
  if (typeof payload.jti !== 'string' || payload.jti.length === 0) return null;
  const sub = payload.sub;
  if (typeof sub !== 'string' || !isNonAccountSubject(sub)) return null;
  const claimed = payload[SUBJECT_PRINCIPAL_CLAIM];
  if (
    typeof claimed === 'string' &&
    Object.prototype.hasOwnProperty.call(PRINCIPAL_SUBJECT_PREFIX, claimed)
  ) {
    const kind = claimed as NonAccountPrincipalKind;
    return sub.startsWith(PRINCIPAL_SUBJECT_PREFIX[kind]) ? kind : null;
  }
  if (sub.startsWith('client:')) {
    return typeof payload.client_id === 'string' && sub === `client:${payload.client_id}`
      ? 'client'
      : null;
  }
  if (sub.startsWith('machine:')) {
    return payload.actor_type === 'machine' &&
      typeof payload.actor_id === 'string' &&
      sub === `machine:${payload.actor_id}`
      ? 'machine'
      : null;
  }
  return typeof payload.grant_id === 'string' &&
    payload.grant_id.length > 0 &&
    (payload.actor_mode === 'mode_a' || payload.actor_mode === 'mode_b')
    ? 'admin_agent'
    : null;
}

/** Whether a token names a client or admin principal rather than a user (see above). */
export function tokenNamesNonAccountPrincipal(payload: Record<string, unknown>): boolean {
  return nonAccountPrincipalKind(payload) !== null;
}

/**
 * Whether a token's subject is a user account, to hold the token to the account's state and
 * consent: every subject is, but a client or admin principal its issuance path signed as one. One
 * whose account cannot be found is then refused.
 */
export function tokenNamesAccountSubject(payload: Record<string, unknown>): boolean {
  return (
    typeof payload.sub === 'string' &&
    payload.sub.length > 0 &&
    !tokenNamesNonAccountPrincipal(payload)
  );
}

/**
 * The account an access or refresh token this server issued to `clientId` is for, read only after
 * the caller has verified its signature, issuer, audience and client. The sealed reference opens
 * for (tenant, client); a token without one carries the user's id as its sub, except for a
 * pairwise app (`requireReference`): its tokens always carry one, so one without is refused.
 */
export async function resolveIssuedTokenAccount(
  env: SubjectReferenceEnv,
  tenantId: string,
  clientId: string,
  payload: Record<string, unknown>,
  requireReference: boolean
): Promise<PresentedTokenAccount> {
  const sub = payload.sub;
  if (typeof sub !== 'string' || sub.length === 0) return { ok: false, reason: 'invalid' };
  const reference = payload[SUBJECT_REFERENCE_CLAIM];
  if (reference === undefined) {
    if (requireReference) return { ok: false, reason: 'invalid' };
    // An access or refresh token (a JWT ID, which no ID token has) names the account by its sub.
    const isIssuedToken = typeof payload.jti === 'string' && payload.jti.length > 0;
    return isIssuedToken || tokenSubjectAccountSource(payload) === 'sub'
      ? { ok: true, userId: sub }
      : { ok: false, reason: 'invalid' };
  }
  if (typeof reference !== 'string') return { ok: false, reason: 'invalid' };
  try {
    const opened = await openSubjectReference(env, { tenantId, clientId }, reference);
    return opened ? { ok: true, userId: opened } : { ok: false, reason: 'invalid' };
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
}

/**
 * Whether a token is a user's access or refresh token an app that is given pairwise subjects must
 * not accept: it carries no sealed account reference, so its sub is the user's id (issued before
 * tokens carried one). Client and admin principals, external subjects and elevation tokens have
 * their own rules and are not refused here.
 */
export function pairwiseTokenLacksReference(
  payload: Record<string, unknown>,
  client: { subject_type?: string } | null | undefined
): boolean {
  if (client?.subject_type !== 'pairwise') return false;
  if (payload[SUBJECT_REFERENCE_CLAIM] !== undefined) return false;
  // An access or refresh token: a token_use, or (an older token) the JWT ID no ID token has.
  const isIssuedToken =
    typeof payload.token_use === 'string' ||
    (typeof payload.jti === 'string' && payload.jti !== '');
  if (!isIssuedToken) return false;
  if (!tokenNamesAccountSubject(payload) || nonAccountPrincipalKind(payload) !== null) return false;
  if (payload[ACCESS_TOKEN_SUBJECT_ISSUER_CLAIM] !== undefined) return false;
  const elevation = payload.authrim_elevation;
  return typeof elevation !== 'object' || elevation === null;
}
