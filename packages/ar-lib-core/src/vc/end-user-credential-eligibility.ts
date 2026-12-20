/**
 * Whether an end user may be issued the identity credential now (Phase 1A, A3c).
 *
 * The steps run in a fixed order and each refusal carries a stable `reason`:
 * setting, canonical account, roles, claims. Every dependency is explicit so the tenant metadata
 * database (setting and role definitions) and the account core database (accounts, subjects,
 * role assignments) can be two different databases, and the PII values come from a third.
 *
 * Failures to read are `retryable`: the answer is "not now", never "no". A refusal that is a
 * decision (unset, disabled, suspended, not in a role) is not.
 */
import type { DatabaseAdapter } from '../db/adapter';
import type { CanonicalRuntimeValueResolver } from '../repositories/identity/canonical-runtime-user-projection';
import { readAccountAuthenticationState } from '../services/session-revocation-store';
import { resolveSubjectRolesAndGroups, roleAssignmentHolds } from '../services/tenant-rbac';
import {
  IDENTITY_CREDENTIAL_CONFIGURATION_ID,
  MDL_CREDENTIAL_CONFIGURATION_ID_SETTING,
} from './credential-issuance-settings';
import {
  END_USER_ISSUANCE_DEFAULT_KEY_STORAGE,
  loadEndUserIssuanceSetting,
} from './credential-issuance-settings-store';
import { KEY_STORAGE_LEVELS, type KeyStorageLevel } from './key-attestation';
import {
  buildEndUserIdentityClaims,
  type EndUserIdentityClaimName,
  type EndUserIdentityClaims,
} from './end-user-identity-claims';

export type EndUserEligibilityReason =
  | 'eligible'
  | 'setting_unavailable'
  | 'setting_unset'
  | 'setting_disabled'
  | 'account_unavailable'
  | 'account_not_found'
  | 'account_not_end_user'
  | 'account_not_active'
  | 'registration_pending'
  | 'roles_incomplete'
  | 'role_not_allowed'
  | 'roles_unavailable'
  | 'claims_unavailable'
  | 'no_claims';

export interface EndUserCredentialEligibilityInput {
  /** For the account's Durable Object authentication state. */
  env: Parameters<typeof readAccountAuthenticationState>[0];
  tenantId: string;
  userId: string;
  /** Tenant metadata core database: the issuance setting and the role definitions. */
  metadataAdapter: DatabaseAdapter;
  /** Account core database: identity_accounts, subjects, role assignments, contacts. */
  accountCoreAdapter: DatabaseAdapter;
  /** The PII database; one of this or valueResolver. */
  piiAdapter?: DatabaseAdapter;
  valueResolver?: CanonicalRuntimeValueResolver;
  /** Seconds. */
  now?: number;
  /** For tests: replaces the Durable Object read. */
  readAuthenticationState?: typeof readAccountAuthenticationState;
}

export interface EndUserCredentialEligibility {
  eligible: boolean;
  reason: EndUserEligibilityReason;
  /** A refusal that came from not being able to read, so asking again later may succeed. */
  retryable: boolean;
  claims?: EndUserIdentityClaims;
  includedClaims?: EndUserIdentityClaimName[];
  /** The setting's revision whenever the setting was read. */
  policyRevision?: number;
  /** The setting's minimum key storage level, when the setting is enabled. */
  minimumKeyStorage?: KeyStorageLevel;
  /**
   * The account authentication state's lifecycle version (epoch ms) when the account was read as
   * active; null when its Durable Object holds no state yet. Orders a credential against a later
   * suspension. Set on an eligible result only.
   */
  accountLifecycleVersion?: number | null;
  /**
   * Seconds at which eligibility by role ends: the latest expiry among the qualifying
   * assignments, or null when one never expires or no role restriction applies.
   */
  roleDueAt: number | null;
}

interface CanonicalAccountRow {
  account_type: string;
  account_lifecycle_state: string;
  subject_lifecycle_state: string;
  directory_publication_state: string;
  registration_pending_flow: string | null;
  registration_pending_created_at: number | string | null;
  registration_pending_expires_at: number | string | null;
}

/** True when `actual` is at least as strong as `minimum`; an unknown level never satisfies. */
export function keyStorageLevelSatisfies(actual: string, minimum: string): boolean {
  const levels = KEY_STORAGE_LEVELS as readonly string[];
  const actualRank = levels.indexOf(actual);
  const minimumRank = levels.indexOf(minimum);
  return actualRank >= 0 && minimumRank >= 0 && actualRank >= minimumRank;
}

/**
 * The key storage level a holder key must be attested at for a configuration. The identity
 * credential follows the tenant's `minimumKeyStorage`; a level that is not one of the known ones,
 * or no setting at all, means the configuration's own default (the strongest level), never a
 * lower one. Every other configuration, the administrator credential included, keeps its static
 * level whatever the tenant setting says.
 */
export function resolveRequiredKeyStorage(
  configuration: { id: string; haipKeyAttestation: { requiredKeyStorage: KeyStorageLevel } },
  tenantSetting?: { minimumKeyStorage?: unknown } | null
): KeyStorageLevel {
  if (
    configuration.id !== IDENTITY_CREDENTIAL_CONFIGURATION_ID &&
    configuration.id !== MDL_CREDENTIAL_CONFIGURATION_ID_SETTING
  ) {
    return configuration.haipKeyAttestation.requiredKeyStorage;
  }
  const level = tenantSetting?.minimumKeyStorage;
  return typeof level === 'string' && (KEY_STORAGE_LEVELS as readonly string[]).includes(level)
    ? (level as KeyStorageLevel)
    : END_USER_ISSUANCE_DEFAULT_KEY_STORAGE;
}

function refuse(
  reason: EndUserEligibilityReason,
  retryable: boolean,
  extra: Partial<EndUserCredentialEligibility> = {}
): EndUserCredentialEligibility {
  return { eligible: false, reason, retryable, roleDueAt: null, ...extra };
}

export async function evaluateEndUserCredentialEligibility(
  input: EndUserCredentialEligibilityInput
): Promise<EndUserCredentialEligibility> {
  const nowSeconds = input.now ?? Math.floor(Date.now() / 1000);

  // 1. Setting
  let setting: Awaited<ReturnType<typeof loadEndUserIssuanceSetting>>;
  try {
    setting = await loadEndUserIssuanceSetting(input.metadataAdapter, input.tenantId);
  } catch {
    return refuse('setting_unavailable', true);
  }
  if (setting.state === 'unset') return refuse('setting_unset', false);
  const policy = { policyRevision: setting.revision };
  if (setting.state === 'disabled') return refuse('setting_disabled', false, policy);
  const { allowedRoleIds, minimumKeyStorage } = setting.document;
  const known = { ...policy, minimumKeyStorage };

  // 2. Canonical account
  let account: CanonicalAccountRow | null;
  try {
    account = await input.accountCoreAdapter.queryOne<CanonicalAccountRow>(
      `SELECT account.account_type AS account_type,
              account.lifecycle_state AS account_lifecycle_state,
              subject.lifecycle_state AS subject_lifecycle_state,
              account.directory_publication_state AS directory_publication_state,
              account.registration_pending_flow AS registration_pending_flow,
              account.registration_pending_created_at AS registration_pending_created_at,
              account.registration_pending_expires_at AS registration_pending_expires_at
         FROM identity_accounts account
         JOIN identity_subjects subject
           ON subject.id = account.primary_subject_id
          AND subject.tenant_id = account.tenant_id
        WHERE account.tenant_id = ?
          AND account.user_id = ?
        LIMIT 1`,
      [input.tenantId, input.userId]
    );
  } catch {
    return refuse('account_unavailable', true, known);
  }
  if (!account) return refuse('account_not_found', false, known);
  if (account.account_type !== 'user') return refuse('account_not_end_user', false, known);
  if (
    account.registration_pending_flow !== null ||
    account.registration_pending_created_at !== null ||
    account.registration_pending_expires_at !== null
  ) {
    return refuse('registration_pending', false, known);
  }
  if (
    account.account_lifecycle_state !== 'active' ||
    account.subject_lifecycle_state !== 'active' ||
    account.directory_publication_state !== 'active'
  ) {
    return refuse('account_not_active', false, known);
  }
  // A Durable Object that was never initialised (lifecycle null) is accepted: sign-in hydrates
  // it from these same canonical rows, which are active here, so it would read active. Any
  // lifecycle it does hold other than 'active' (suspended, locked, ...) denies.
  let accountLifecycleVersion: number | null = null;
  try {
    const readState = input.readAuthenticationState ?? readAccountAuthenticationState;
    const state = await readState(input.env, input.tenantId, input.userId);
    if (state.lifecycle !== null && state.lifecycle !== 'active') {
      return refuse('account_not_active', false, known);
    }
    const version = state.lifecycleVersionMs;
    accountLifecycleVersion =
      state.lifecycle !== null && typeof version === 'number' && Number.isSafeInteger(version)
        ? version
        : null;
  } catch {
    return refuse('account_unavailable', true, known);
  }

  // 3. Roles
  let roleDueAt: number | null = null;
  if (allowedRoleIds.length > 0) {
    let resolved: Awaited<ReturnType<typeof resolveSubjectRolesAndGroups>>;
    try {
      resolved = await resolveSubjectRolesAndGroups(
        { metadata: input.metadataAdapter, account: input.accountCoreAdapter },
        input.tenantId,
        input.userId,
        nowSeconds
      );
    } catch {
      return refuse('roles_unavailable', true, known);
    }
    // Roles that are not all known: the missing ones are unknown, so this is "not now".
    if (!resolved.rolesComplete) return refuse('roles_incomplete', true, known);
    const allowed = new Set(allowedRoleIds);
    const qualifying = resolved.roles.filter(
      ({ role, assignment }) =>
        allowed.has(role.id) &&
        roleAssignmentHolds(
          { scope: assignment.scope_type, scopeTarget: assignment.scope_target },
          { tenantId: input.tenantId }
        )
    );
    if (qualifying.length === 0) return refuse('role_not_allowed', false, known);
    const expiries = qualifying.map(({ assignment }) => assignment.expires_at);
    roleDueAt = expiries.some((value) => value === null) ? null : Math.max(...expiries.map(Number));
  }

  // 4. Claims
  let built: Awaited<ReturnType<typeof buildEndUserIdentityClaims>>;
  try {
    built = await buildEndUserIdentityClaims({
      accountCoreAdapter: input.accountCoreAdapter,
      piiAdapter: input.piiAdapter,
      valueResolver: input.valueResolver,
      tenantId: input.tenantId,
      userId: input.userId,
    });
  } catch {
    return refuse('claims_unavailable', true, { ...known, roleDueAt });
  }
  if (!built.found) return refuse('account_not_found', false, { ...known, roleDueAt });
  // The claims read sees the account again; a state change since step 2 is retried, not issued.
  if (!built.active || built.accountType !== 'user') {
    return refuse('account_unavailable', true, { ...known, roleDueAt });
  }
  if (built.includedClaims.length === 0) return refuse('no_claims', false, { ...known, roleDueAt });

  return {
    eligible: true,
    reason: 'eligible',
    retryable: false,
    claims: built.claims,
    includedClaims: built.includedClaims,
    accountLifecycleVersion,
    roleDueAt,
    ...known,
  };
}
