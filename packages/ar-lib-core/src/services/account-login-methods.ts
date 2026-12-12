/**
 * The ways an account can still sign in, so self-service removal of one (a passkey, a TOTP
 * authenticator, a linked external account) never leaves the user locked out.
 *
 * A method counts only where the tenant lets it sign in and sign-in can find the account with it:
 * a passkey while passkey login is on (the switch every passkey sign-in path enforces) and its
 * credential route reaches the account; a verified email while email-code login is on and a TOTP
 * authenticator while TOTP login is on, both only when the account's email route reaches it; and
 * a linked external account while its provider is enabled and its route reaches the account.
 */

import type { Env } from '../types/env';
import type { DatabaseAdapter } from '../db/adapter';
import { chunkForBoundParameters, sqlPlaceholders } from '../db/bound-parameters';
import type {
  ConsumeChallengeRequest,
  StoreChallengeRequest,
} from '../durable-objects/ChallengeStore';
import { CanonicalRuntimeUserStore } from '../repositories/identity/canonical-runtime-user-store';
import { getChallengeStoreForLease } from '../utils/challenge-sharding';
import { resolveAuthCorePersistenceAdapterFromEnv } from './auth-core-persistence-context';
import { passkeyCredentialLookupSubject } from './account-provisioning';
import { layerTenantSettingsDocument } from './effective-settings';
import { resolveAccountDataContextByIdentifier } from './runtime-data-context';

const AUTHENTICATION_METHODS_CATEGORY = 'authentication-methods';

export type BuiltInAuthenticationMethod = 'passkey' | 'email_otp' | 'totp';
export type AuthenticationMethodUsage = 'login' | 'signup' | 'reauth' | 'account_link';

function normalizeBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
  }
  return fallback;
}

/** A method's switch where a tenant sets none: passkeys on, the others off. */
function defaultAuthenticationMethodEnabled(method: BuiltInAuthenticationMethod): boolean {
  return method === 'passkey';
}

function authenticationMethodSettingKey(
  method: BuiltInAuthenticationMethod,
  usage: AuthenticationMethodUsage
): string {
  return usage === 'account_link'
    ? `authentication-methods.${method}.account_link_enabled`
    : `authentication-methods.${method}.${usage}_enabled`;
}

/**
 * Whether the tenant lets `method` be used for `usage`: the usage's own switch, else the method's
 * switch, else the method's default. Unreadable settings give the default, except when `strict`:
 * then a damaged document (empty, blank, not JSON, not an object) throws.
 */
export async function isAuthenticationMethodUsageAvailable(
  env: Pick<Env, 'SETTINGS'>,
  tenantId: string,
  method: BuiltInAuthenticationMethod,
  usage: AuthenticationMethodUsage,
  options: { strict?: boolean } = {}
): Promise<boolean> {
  const methodDefault = defaultAuthenticationMethodEnabled(method);
  try {
    const raw = await env.SETTINGS?.get(
      `settings:tenant:${tenantId}:${AUTHENTICATION_METHODS_CATEGORY}`
    );
    // Only a missing document means "nothing set". When strict, an empty, blank or otherwise
    // damaged one (not JSON, or JSON that is not an object) is refused rather than read as the
    // method's default; when not strict it still reads as the default.
    let stored: Record<string, unknown> = {};
    if (options.strict ? raw !== null && raw !== undefined : raw) {
      const settings = JSON.parse(raw as string) as unknown;
      if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
        if (options.strict) throw new Error('authentication_methods_settings_invalid');
        return methodDefault;
      }
      stored = settings as Record<string, unknown>;
    }
    // The platform's Default methods under the tenant's (default-profile-layer.ts).
    const values = await layerTenantSettingsDocument(env, AUTHENTICATION_METHODS_CATEGORY, stored);
    const legacyEnabled = normalizeBoolean(
      values[`authentication-methods.${method}.enabled`],
      methodDefault
    );
    return normalizeBoolean(values[authenticationMethodSettingKey(method, usage)], legacyEnabled);
  } catch (error) {
    // A decision that removes something (strict) must not rest on a default it fell back to.
    if (options.strict) throw error;
    return methodDefault;
  }
}

/** How a tenant lets one external provider (an OIDC/OAuth provider or a SAML IdP) re-authenticate. */
export interface ExternalProviderReauthPolicy {
  /** The provider's re-authentication switch (on unless the tenant turned it off). */
  reauthEnabled: boolean;
  /**
   * Accept a new login the provider could not date (an ID token without auth_time) on the strength
   * of having asked for one (prompt=login). Off unless the tenant turns it on: weaker evidence.
   */
  acceptWithoutAuthTime: boolean;
}

/** Where a provider's saved usage is found: its stable id, and the ids an older entry used. */
export interface ExternalProviderUsageKey {
  /** The provider's stable id (the bridge provider id, or a SAML IdP's id). */
  providerId: string;
  /** Ids an entry without a providerId may carry (a slug, `saml:<id>`). */
  ids: readonly string[];
}

function strictBoolean(value: unknown, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
  }
  throw new Error('external_provider_usage_invalid');
}

/**
 * The entry saved for one provider in `authentication-methods.external_provider_usage`, or null
 * where there is none (nothing saved, or none for this provider). An entry naming a providerId
 * applies only to that provider (a slug can be renamed or reused); an older entry without one is
 * matched by id. Read strictly: settings that cannot be read or understood throw.
 *
 * `unsetWhenBlank`: an empty or null value counts as nothing saved (every screen that lists the
 * providers reads it that way) instead of as a value not understood.
 */
async function readExternalProviderUsageEntry(
  env: Pick<Env, 'SETTINGS'>,
  tenantId: string,
  key: ExternalProviderUsageKey,
  options: { unsetWhenBlank: boolean }
): Promise<Record<string, unknown> | null> {
  if (!key.providerId) throw new Error('external_provider_key_invalid');
  const raw = await env.SETTINGS?.get(
    `settings:tenant:${tenantId}:${AUTHENTICATION_METHODS_CATEGORY}`
  );
  if (!raw) return null;
  const settings = JSON.parse(raw) as unknown;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new Error('authentication_methods_settings_invalid');
  }
  return findExternalProviderUsageEntry(settings as Record<string, unknown>, key, options);
}

/**
 * `readExternalProviderUsageEntry` over a tenant's `authentication-methods` document already
 * read and parsed (for a caller that checks several providers against one read).
 */
export function findExternalProviderUsageEntry(
  settings: Record<string, unknown>,
  key: ExternalProviderUsageKey,
  options: { unsetWhenBlank: boolean }
): Record<string, unknown> | null {
  const entries = externalProviderUsageEntries(settings, key, options);
  if (!entries) return null;
  return (
    entries.find((item) => item.providerId === key.providerId) ??
    entries.find((item) => usesLegacyId(item, key)) ??
    null
  );
}

/** An entry without a providerId, naming the provider by an id it once had (a slug). */
function usesLegacyId(item: Record<string, unknown>, key: ExternalProviderUsageKey): boolean {
  return (
    (item.providerId === undefined || item.providerId === null || item.providerId === '') &&
    typeof item.id === 'string' &&
    key.ids.includes(item.id)
  );
}

/** The object entries of the saved usage list, or null where none is saved. Throws if not understood. */
function externalProviderUsageEntries(
  settings: Record<string, unknown>,
  key: ExternalProviderUsageKey,
  options: { unsetWhenBlank: boolean }
): Record<string, unknown>[] | null {
  if (!key.providerId) throw new Error('external_provider_key_invalid');
  const usageValue = settings['authentication-methods.external_provider_usage'];
  if (usageValue === undefined) return null;
  if (
    options.unsetWhenBlank &&
    (usageValue === null || (typeof usageValue === 'string' && usageValue.trim() === ''))
  ) {
    return null;
  }
  if (usageValue === null || usageValue === '') throw new Error('external_provider_usage_invalid');
  const usage = typeof usageValue === 'string' ? (JSON.parse(usageValue) as unknown) : usageValue;
  if (!Array.isArray(usage)) throw new Error('external_provider_usage_invalid');
  return usage.filter(
    (item): item is Record<string, unknown> =>
      Boolean(item) && typeof item === 'object' && !Array.isArray(item)
  );
}

/**
 * The sign-up switch of every saved entry that applies to the provider (by its providerId, or an
 * older entry's id), each read strictly. The bridge uses the first of them; a screen may use
 * another. A caller that predicts the bridge compares them: entries that disagree leave the
 * answer unclear.
 */
export function externalProviderSignupSwitches(
  settings: Record<string, unknown>,
  key: ExternalProviderUsageKey
): boolean[] {
  const entries = externalProviderUsageEntries(settings, key, { unsetWhenBlank: true }) ?? [];
  return entries
    .filter((item) => item.providerId === key.providerId || usesLegacyId(item, key))
    .map((item) => strictBoolean(item.signupEnabled, true));
}

/**
 * The re-authentication policy saved for an external provider in
 * `authentication-methods.external_provider_usage`. A provider with no saved entry keeps the
 * defaults the admin pages show. Read strictly: settings that cannot be read or understood throw
 * rather than allowing a re-authentication.
 */
export async function readExternalProviderReauthPolicy(
  env: Pick<Env, 'SETTINGS'>,
  tenantId: string,
  key: ExternalProviderUsageKey
): Promise<ExternalProviderReauthPolicy> {
  const defaults: ExternalProviderReauthPolicy = {
    reauthEnabled: true,
    acceptWithoutAuthTime: false,
  };
  const entry = await readExternalProviderUsageEntry(env, tenantId, key, {
    unsetWhenBlank: false,
  });
  if (!entry) return defaults;
  return {
    reauthEnabled: strictBoolean(entry.reauthEnabled, defaults.reauthEnabled),
    acceptWithoutAuthTime: strictBoolean(
      entry.reauthAcceptWithoutAuthTime,
      defaults.acceptWithoutAuthTime
    ),
  };
}

/** Whether the tenant lets one external provider sign people in and create their accounts. */
export interface ExternalProviderUsagePolicy {
  /** The provider's sign-in switch (on unless the tenant turned it off). */
  loginEnabled: boolean;
  /** The provider's sign-up switch: a first sign-in may create the account (on unless turned off). */
  signupEnabled: boolean;
}

/**
 * The sign-in and sign-up switches saved for an external provider in
 * `authentication-methods.external_provider_usage`: the same entry, matched the same way, and the
 * same defaults the login screen and the admin pages show (a provider with no saved entry, or an
 * entry that leaves a switch out, is on). Only a switch saved as off turns the provider off. Read
 * strictly: settings that cannot be read, or a switch that is neither a boolean nor the text
 * "true"/"false" (accepted as the screens accept it), throw rather than guess; only a blank
 * value is taken for nothing saved, as every screen that lists the providers does.
 */
export async function readExternalProviderUsagePolicy(
  env: Pick<Env, 'SETTINGS'>,
  tenantId: string,
  key: ExternalProviderUsageKey
): Promise<ExternalProviderUsagePolicy> {
  const entry = await readExternalProviderUsageEntry(env, tenantId, key, {
    unsetWhenBlank: true,
  });
  return usagePolicyOfEntry(entry);
}

/** `readExternalProviderUsagePolicy` over a tenant's `authentication-methods` document already read. */
export function externalProviderUsagePolicyFrom(
  settings: Record<string, unknown>,
  key: ExternalProviderUsageKey
): ExternalProviderUsagePolicy {
  return usagePolicyOfEntry(
    findExternalProviderUsageEntry(settings, key, { unsetWhenBlank: true })
  );
}

function usagePolicyOfEntry(entry: Record<string, unknown> | null): ExternalProviderUsagePolicy {
  if (!entry) return { loginEnabled: true, signupEnabled: true };
  return {
    loginEnabled: strictBoolean(entry.loginEnabled, true),
    signupEnabled: strictBoolean(entry.signupEnabled, true),
  };
}

/** The sign-in method being removed, which does not count as remaining. */
export type LoginMethodRemoval =
  | { kind: 'passkey'; id: string }
  | { kind: 'totp'; id: string }
  | { kind: 'linked_identity'; id: string };

export interface RemainingLoginMethodInput {
  tenantId: string;
  userId: string;
  /** The account's Core database (passkeys, TOTP authenticators, user status). */
  coreAdapter: DatabaseAdapter;
  /** The account's PII database (email, linked identities). */
  piiAdapter: DatabaseAdapter;
  removing: LoginMethodRemoval;
}

/** A way the account could sign in, and whether it actually can (checked lazily, once). */
interface Candidate {
  kind: LoginMethodRemoval['kind'] | 'email';
  id: string;
  usable: () => Promise<boolean>;
}

/** At most this many routes are checked per method kind; one usable method is enough. */
const MAX_ROUTE_CHECKS = 10;

async function candidates(env: Env, input: RemainingLoginMethodInput): Promise<Candidate[]> {
  const { tenantId, userId, coreAdapter, piiAdapter } = input;
  const reaches = (
    indexKind: 'email_exact' | 'external_subject',
    identifier: string | { issuer: string; subject: string }
  ) => routeReachesAccount(env, tenantId, userId, indexKind, identifier);
  // Read strictly: an unreadable setting stops the removal rather than deciding it.
  const [passkeyLogin, totpLogin, emailLogin] = await Promise.all([
    isAuthenticationMethodUsageAvailable(env, tenantId, 'passkey', 'login', { strict: true }),
    isAuthenticationMethodUsageAvailable(env, tenantId, 'totp', 'login', { strict: true }),
    isAuthenticationMethodUsageAvailable(env, tenantId, 'email_otp', 'login', { strict: true }),
  ]);
  const list: Candidate[] = [];

  // A passkey signs in through its credential's directory route.
  const passkeys = await coreAdapter.query<{
    id: string;
    rp_id: string | null;
    credential_id: string;
  }>(`SELECT id, rp_id, credential_id FROM passkeys WHERE tenant_id = ? AND user_id = ?`, [
    tenantId,
    userId,
  ]);
  for (const passkey of passkeys) {
    list.push({
      kind: 'passkey',
      id: passkey.id,
      usable: async () => {
        if (!passkeyLogin || !passkey.rp_id) return false;
        let subject: { issuer: string; subject: string };
        try {
          subject = passkeyCredentialLookupSubject({
            rpId: passkey.rp_id,
            credentialId: passkey.credential_id,
          });
        } catch {
          return false;
        }
        return reaches('external_subject', subject);
      },
    });
  }

  // TOTP and email-code sign-in find the account by its email address (the email route).
  let emailReach: Promise<{ reachable: boolean; verified: boolean }> | null = null;
  const email = () =>
    (emailReach ??= (async () => {
      const users = new CanonicalRuntimeUserStore({ coreAdapter, piiAdapter, tenantId });
      const user = await users.findById(userId);
      const address = user?.email ?? null;
      return {
        reachable: address !== null && (await reaches('email_exact', address)),
        verified: user?.email_verified === 1,
      };
    })());
  list.push({
    kind: 'email',
    id: 'email',
    usable: async () => {
      if (!emailLogin) return false;
      const { reachable, verified } = await email();
      return reachable && verified;
    },
  });
  const totp = await coreAdapter.query<{ id: string }>(
    `SELECT id FROM totp_credentials WHERE tenant_id = ? AND user_id = ? AND status = 'active'`,
    [tenantId, userId]
  );
  for (const credential of totp) {
    list.push({
      kind: 'totp',
      id: credential.id,
      usable: async () => totpLogin && (await email()).reachable,
    });
  }

  // A linked account signs in while its provider is enabled, through its directory route.
  const linked = await piiAdapter.query<{
    id: string;
    provider_id: string;
    provider_user_id: string;
  }>(
    `SELECT id, provider_id, provider_user_id FROM linked_identities
      WHERE tenant_id = ? AND user_id = ? AND provisioning_state = 'active'`,
    [tenantId, userId]
  );
  let enabledProviders: Promise<Set<string>> | null = null;
  const providersEnabled = () =>
    (enabledProviders ??= (async () => {
      const providerIds = [...new Set(linked.map((row) => row.provider_id))];
      if (providerIds.length === 0) return new Set<string>();
      const providers = await resolveAuthCorePersistenceAdapterFromEnv(
        env,
        'account-login-methods:providers',
        { tenantId }
      );
      const enabled = new Set<string>();
      for (const chunk of chunkForBoundParameters(providerIds, 1)) {
        const rows = await providers.query<{ id: string }>(
          `SELECT id FROM external_identity_providers
            WHERE tenant_id = ? AND provider_category = 'upstream' AND enabled = 1 AND id IN (${sqlPlaceholders(chunk.length)})`,
          [tenantId, ...chunk]
        );
        for (const row of rows) enabled.add(row.id);
      }
      return enabled;
    })());
  for (const row of linked) {
    list.push({
      kind: 'linked_identity',
      id: row.id,
      usable: async () =>
        (await providersEnabled()).has(row.provider_id) &&
        (await reaches('external_subject', {
          issuer: row.provider_id,
          subject: row.provider_user_id,
        })),
    });
  }
  return list;
}

/**
 * Whether the account keeps a way to sign in once `removing` is gone: another method the tenant
 * lets sign in and that sign-in can find this account with. Store and directory failures throw: a
 * removal that cannot be checked must not go ahead.
 */
export async function hasRemainingLoginMethod(
  env: Env,
  input: RemainingLoginMethodInput
): Promise<boolean> {
  const checked: Record<string, number> = {};
  for (const candidate of await candidates(env, input)) {
    if (candidate.kind === input.removing.kind && candidate.id === input.removing.id) continue;
    checked[candidate.kind] = (checked[candidate.kind] ?? 0) + 1;
    if (checked[candidate.kind] > MAX_ROUTE_CHECKS) continue;
    if (await candidate.usable()) return true;
  }
  return false;
}

/**
 * Whether removing `removing` leaves the account able to sign in as well as before: either the
 * method could not sign in anyway (its login is off, or sign-in cannot find the account with it),
 * or another usable method remains.
 */
export async function isLoginMethodRemovalSafe(
  env: Env,
  input: RemainingLoginMethodInput
): Promise<boolean> {
  const all = await candidates(env, input);
  const target = all.find(
    (candidate) => candidate.kind === input.removing.kind && candidate.id === input.removing.id
  );
  if (!target || !(await target.usable())) return true;
  return hasRemainingLoginMethod(env, input);
}

/** Whether sign-in by this identifier (its directory route) reaches this account. */
async function routeReachesAccount(
  env: Env,
  tenantId: string,
  userId: string,
  indexKind: 'email_exact' | 'external_subject',
  identifier: string | { issuer: string; subject: string }
): Promise<boolean> {
  try {
    const route = await resolveAccountDataContextByIdentifier(env, {
      tenantId,
      indexKind,
      identifier,
    });
    return route.legacyUserId === userId;
  } catch (error) {
    if (error instanceof Error && error.message === 'account_data_route_not_found') return false;
    throw error;
  }
}

/** Another removal of this account's sign-in methods is running; retry shortly. */
export class LoginMethodRemovalInProgressError extends Error {
  constructor() {
    super('login_method_removal_in_progress');
    this.name = 'LoginMethodRemovalInProgressError';
  }
}

/** The challenge store calls the lease makes (the stub is untyped). */
interface LeaseStore {
  claimChallengeRpc(request: StoreChallengeRequest): Promise<{ claimed: boolean }>;
  isClaimHeldRpc(request: {
    id: string;
    tenantId: string;
    challenge: string;
    minRemainingMs: number;
  }): Promise<{ held: boolean }>;
  consumeChallengeRpc(request: ConsumeChallengeRequest): Promise<unknown>;
}

/** Longest a removal may hold the account's lease (it is released as soon as it finishes). */
const LOGIN_METHOD_REMOVAL_LEASE_SECONDS = 120;
/**
 * The lease must outlast the write it guards by at least this much: twice the longest single
 * database operation (D1's 30 s), so only a request stalled far beyond that can write unguarded.
 */
const LOGIN_METHOD_REMOVAL_WRITE_MARGIN_MS = 60_000;

/**
 * Throws LoginMethodRemovalInProgressError unless the account's removal lease is still held by
 * `owner` with time to spare. For the service that performs a removal on another's behalf (it
 * checks right before its own write).
 */
export async function assertLoginMethodRemovalLeaseHeld(
  env: Env,
  tenantId: string,
  userId: string,
  owner: string
): Promise<void> {
  const id = `login-method-removal:${userId}`;
  const store = getChallengeStoreForLease(env, id, tenantId) as LeaseStore;
  const { held } = await store.isClaimHeldRpc({
    id,
    tenantId,
    challenge: owner,
    minRemainingMs: LOGIN_METHOD_REMOVAL_WRITE_MARGIN_MS,
  });
  if (!held) throw new LoginMethodRemovalInProgressError();
}

/** What a removal holds while it runs. */
export interface LoginMethodRemovalLease {
  /** The lease's owner token, for a service that removes on this removal's behalf. */
  owner: string;
  /**
   * Throws LoginMethodRemovalInProgressError unless the lease is still this removal's with time to
   * spare. Call it right before the write that removes the method: a removal that outlived its
   * lease (a stalled request) must not remove anything after another removal has checked.
   */
  assertHeld(): Promise<void>;
}

/**
 * Runs `removal` (the remaining-method check and the removal itself) while no other removal of the
 * account's sign-in methods runs, so two removals cannot each count the other's method as the one
 * that remains. The sign-in methods live in different databases, so no single transaction covers
 * them; a lease in the challenge store does. Throws LoginMethodRemovalInProgressError when another
 * removal holds it.
 *
 * Keep slow work (reading the request, calls to other services) outside `removal` where it can be,
 * and call `lease.assertHeld()` right before the removing write.
 */
export async function withLoginMethodRemovalLock<T>(
  env: Env,
  tenantId: string,
  userId: string,
  removal: (lease: LoginMethodRemovalLease) => Promise<T>
): Promise<T> {
  const id = `login-method-removal:${userId}`;
  const owner = crypto.randomUUID();
  const store = getChallengeStoreForLease(env, id, tenantId) as LeaseStore;
  const { claimed } = await store.claimChallengeRpc({
    id,
    tenantId,
    type: 'login_method_removal_lock',
    userId,
    challenge: owner,
    ttl: LOGIN_METHOD_REMOVAL_LEASE_SECONDS,
  });
  if (!claimed) throw new LoginMethodRemovalInProgressError();
  const lease: LoginMethodRemovalLease = {
    owner,
    assertHeld: () => assertLoginMethodRemovalLeaseHeld(env, tenantId, userId, owner),
  };
  try {
    return await removal(lease);
  } finally {
    // Release only our own lease (a lapsed one may already belong to the next removal).
    await store
      .consumeChallengeRpc({
        id,
        tenantId,
        type: 'login_method_removal_lock',
        challenge: owner,
      })
      .catch(() => undefined);
  }
}
