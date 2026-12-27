/**
 * Admin step-up: which admin operations need fresh evidence (L1, L2) or a second admin (L3), and
 * the single-use receipts that let an L2 or L3 operation through.
 *
 * - L0: a valid session. Every operation not in the catalog below, and the catalog's operations
 *   that ask for more only once a tenant uses L3 (`ADMIN_STEP_UP_APPROVER_PROTECTING`).
 * - L1: a passkey verified within the fresh-auth window (sign-in or in-session re-authentication).
 * - L2: a fresh passkey and a fresh, independent second factor. Proven by a receipt bound to the
 *   admin, the session, the home and target tenants, the level and the server-built operation
 *   hash, used once.
 * - L3: everything L2 needs, and one other admin's approval of this exact operation. The approval
 *   is redeemed when the receipt is issued and recorded in it. No operation is L3 by itself: a
 *   tenant raises one to it.
 *
 * The catalog is the floor: a tenant may raise an operation (`security.admin_step_up_overrides`)
 * but never lower it. Only a human admin session can meet L1 or above; machine and agent callers
 * are refused for those operations.
 *
 * An L2 or L3 request first leaves a requirement (`createAdminStepUpRequirement`). The receipt is issued
 * against it once the session's evidence is fresh, by consuming it: concurrent issuance yields one
 * receipt. Evidence that is not yet fresh leaves the requirement in place, so the admin can
 * re-authenticate and ask again.
 */

import type { Env } from '../types/env';
import type { AdminAuthContext } from '../types/admin';
import type {
  Challenge,
  ChallengeType,
  StoreChallengeRequest,
} from '../durable-objects/ChallengeStore';
import { arrayBufferToBase64Url, generateSecureRandomString } from '../utils/crypto';
import { getChallengeStoreByChallengeId } from '../utils/challenge-sharding';

export type AdminStepUpLevel = 'L0' | 'L1' | 'L2' | 'L3';

/** The order of the levels: the one table every comparison uses. */
export const ADMIN_STEP_UP_LEVEL_RANK: Readonly<Record<AdminStepUpLevel, number>> = {
  L0: 0,
  L1: 1,
  L2: 2,
  L3: 3,
};

/** The higher of two levels. */
export function maxAdminStepUpLevel<T extends AdminStepUpLevel>(a: T, b: T): T {
  return ADMIN_STEP_UP_LEVEL_RANK[b] > ADMIN_STEP_UP_LEVEL_RANK[a] ? b : a;
}

/** The tenant setting holding an operation → level map that raises the catalog. */
export const ADMIN_STEP_UP_OVERRIDES_KEY = 'security.admin_step_up_overrides';

/** How long a verified factor counts as fresh, and how long a receipt may live at most. */
export const ADMIN_STEP_UP_EVIDENCE_WINDOW_MS = 5 * 60 * 1000;
export const ADMIN_STEP_UP_REQUIREMENT_TTL_SECONDS = 5 * 60;
export const ADMIN_STEP_UP_RECEIPT_TTL_SECONDS = 2 * 60;

/** The request header that carries an L2 or L3 receipt. */
export const ADMIN_STEP_UP_RECEIPT_HEADER = 'authrim-step-up-receipt';

const REQUIREMENT_TYPE: ChallengeType = 'admin_step_up_requirement';
const RECEIPT_TYPE: ChallengeType = 'admin_step_up_receipt';
const REQUIREMENT_PREFIX = 'asr_';
const RECEIPT_PREFIX = 'asp_';
const ID_PATTERN = /^as[rp]_[A-Za-z0-9_-]{32,64}$/u;

/**
 * The operations that need more than a session, at their lowest level. Operations not listed are
 * L0; a route that is not wired to the gate is not protected whatever is listed here. None is L3:
 * a second admin's approval is asked for only where a tenant chose it. One listed at L0 needs no
 * step-up until the tenant raises it or uses L3 (`ADMIN_STEP_UP_APPROVER_PROTECTING`).
 */
export const ADMIN_STEP_UP_OPERATIONS = {
  'client.secret.rotate': 'L1',
  'client.trust.activate': 'L2',
  'client.trust.disable': 'L1',
  'sessions.revoke_all': 'L1',
  'admin.passkey.add': 'L1',
  'tenant.delete': 'L2',
  'admin.role.grant': 'L2',
  'admin.role.revoke': 'L2',
  'signing_key.rotate': 'L2',
  'federation.trust.update': 'L2',
  'federation.trust.activate': 'L2',
  'federation.trust.disable': 'L1',
  'dr.restore': 'L2',
  'tenant.jurisdiction.update': 'L2',
  'webhook.destination.update': 'L2',
  'admin.second_factor.add': 'L2',
  'admin.second_factor.remove': 'L2',
  'audit.retention.shorten': 'L2',
  'admin_step_up.policy.relax': 'L2',
  'admin.grace.extend': 'L2',
  'admin.recovery.settings.update': 'L2',
  'admin_credential.revoke': 'L2',
  // Changing which wallet types may authenticate for credential issuance, or the roots they are
  // trusted through.
  'wallet_allowlist.update': 'L2',
  // Turning end-user identity credential issuance on or off (off revokes), who may receive it and
  // the key protection it demands; and the pre-authorized (`/vci`) issuance switch.
  'end_user_issuance.update': 'L2',
  'pre_authorized_issuance.update': 'L2',
  // Revoking every end-user credential issued to one wallet type.
  'end_user_credentials.revoke_by_wallet': 'L2',
  // Running a dead-lettered credential revocation event again, and re-evaluating every end-user
  // credential of the tenant (after a restore): both can revoke credentials in bulk.
  'end_user_credentials.requeue_event': 'L2',
  'end_user_credentials.reevaluate': 'L2',
  'machine.permission.grant': 'L2',
  'admin.email.update': 'L2',
  // Taking away what lets an admin sign in, or part of what a role gives its holders.
  'admin.account.suspend': 'L0',
  'admin.account.delete': 'L0',
  // Removing permissions from a role, changing its level or parent, or deleting it.
  'admin.role.update': 'L0',
  // Ending a direct role assignment sooner, or narrowing it from every tenant to one.
  'admin.role_assignment.shorten': 'L0',
  // Publishing a logging policy settles where logs go and, by replacing the routing rules for the
  // scopes it covers, which retention applies.
  'logging.policy.publish': 'L2',
  // Exporting logs with their sensitive detail or payload.
  'log.sensitive.export': 'L2',
  // Turning on the platform switch that lets a machine principal receive an admin invitation's
  // enrollment code in the API response instead of by e-mail.
  'admin_invitation.code_handoff.enable': 'L2',
  // Taking a tenant off the platform's list of tenants an all-tenants machine scope does not
  // include (`machine_access.all_scope_excluded_tenants`), or emptying the list.
  'machine_access.excluded_tenants.relax': 'L2',
  // Naming a protected tenant (one a machine's all-tenants scope does not include) in a machine
  // principal's or credential's tenant scope, and creating or changing a platform principal.
  'machine.protected_grant': 'L2',
  // Issuing an end user's passkey enrolment link (the link lets whoever holds it add a passkey to
  // the account), and the variant that adds a passkey to a user who already has one.
  'user.passkey_enrolment.issue': 'L1',
  'user.passkey_enrolment.issue_additional': 'L2',
  'user.passkey_enrolment.revoke': 'L1',
  // Creating a tenant backup: the file holds the whole tenant.
  'tenant.backup.export': 'L1',
  // Approving another admin's L3 operation. Never L3 itself (`adminStepUpL3Allowed`).
  'admin_step_up.approval.decide': 'L2',
} as const satisfies Record<string, Exclude<AdminStepUpLevel, 'L3'>>;

/**
 * Operations that can take away another admin's ability to approve, or relax the rule that asks
 * for one. Without them L3 could be undone alone: with no approver left, or with L3 turned off, an
 * operation needs only L2. So while a tenant uses L3 for any operation, these are L3 as well;
 * otherwise they keep their own level. Judged on the stored overrides, so the change that removes
 * the last L3 still needs L3 itself.
 */
export const ADMIN_STEP_UP_APPROVER_PROTECTING: ReadonlySet<AdminStepUpOperation> = new Set([
  'admin.account.suspend',
  'admin.account.delete',
  'admin.role.revoke',
  'admin.role.update',
  'admin.role_assignment.shorten',
  'admin_step_up.policy.relax',
]);

/**
 * Operations the platform's enforcement switch (`security.admin_step_up_enforced`) never turns
 * off: turning it off is itself one of them, and the second-factor operations were protected
 * before the switch existed.
 */
export const ADMIN_STEP_UP_ALWAYS_ENFORCED: ReadonlySet<AdminStepUpOperation> = new Set([
  'admin_step_up.policy.relax',
  // The roots a wallet is trusted through: never switched off, never exempt for a machine.
  'wallet_allowlist.update',
  'end_user_issuance.update',
  'pre_authorized_issuance.update',
  'end_user_credentials.revoke_by_wallet',
  'end_user_credentials.requeue_event',
  'end_user_credentials.reevaluate',
  'admin.second_factor.add',
  'admin.second_factor.remove',
  // A machine can never switch the code handoff on, exemption or not.
  'admin_invitation.code_handoff.enable',
  // A machine can never lift the protection of a tenant, exemption or not.
  'machine_access.excluded_tenants.relax',
  // Never switched off, never exempt: these grants are made by a signed-in platform admin only.
  'machine.protected_grant',
  // The link is a bearer credential for adding a passkey to an account: a machine can never
  // issue or revoke one on enforcement being off or on an exemption.
  'user.passkey_enrolment.issue',
  'user.passkey_enrolment.issue_additional',
  'user.passkey_enrolment.revoke',
  // The second admin's evidence is what L3 rests on: never switched off, never a machine's.
  'admin_step_up.approval.decide',
]);

/** The platform setting that turns route enforcement on (default) or, during a migration, off. */
export const ADMIN_STEP_UP_ENFORCED_KEY = 'security.admin_step_up_enforced';

/** The platform setting that lets admins present Keyring through the browser's DC API. */
export const ADMIN_KEYRING_DC_API_KEY = 'security.admin_keyring_dc_api';

// =============================================================================
// Admin sign-in methods
// =============================================================================

/** The platform setting that lists the ways an administrator can sign in to the console. */
export const ADMIN_SIGN_IN_METHODS_KEY = 'security.admin_sign_in_methods';

/**
 * A way to sign in to the console:
 * - `passkey`: the admin passkey (WebAuthn), always available.
 * - `vc`: a presentation of the admin credential from a wallet (HAIP). Opt-in while it is being
 *   built out; off, the console shows no wallet button and the wallet sign-in endpoints refuse.
 */
export type AdminSignInMethod = 'passkey' | 'vc';

export const ADMIN_SIGN_IN_METHODS: readonly AdminSignInMethod[] = ['passkey', 'vc'];

/** What the deployment allows until the platform says otherwise. */
export const DEFAULT_ADMIN_SIGN_IN_METHODS: readonly AdminSignInMethod[] = ['passkey'];

function isAdminSignInMethod(value: unknown): value is AdminSignInMethod {
  return value === 'passkey' || value === 'vc';
}

/**
 * The problem with a value for `security.admin_sign_in_methods`, or null: a list of known
 * methods without duplicates that always includes `passkey`, so the platform can never turn the
 * last way in off.
 */
export function adminSignInMethodsProblem(value: unknown): string | null {
  const key = ADMIN_SIGN_IN_METHODS_KEY;
  if (!Array.isArray(value)) return `${key} must be a list of sign-in methods`;
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isAdminSignInMethod(entry)) {
      return `${key}: unknown method ${typeof entry === 'string' ? entry : typeof entry}`;
    }
    if (seen.has(entry)) return `${key}: ${entry} is listed twice`;
    seen.add(entry);
  }
  if (!seen.has('passkey')) return `${key} must include passkey`;
  return null;
}

/**
 * The methods the platform allows. A value that is not a valid list is read as the default
 * (passkey only): an unreadable list never opens a way in.
 */
export function resolveAdminSignInMethods(value: unknown): ReadonlySet<AdminSignInMethod> {
  if (adminSignInMethodsProblem(value) !== null) {
    return new Set(DEFAULT_ADMIN_SIGN_IN_METHODS);
  }
  return new Set(value as AdminSignInMethod[]);
}

// =============================================================================
// Allowed second-factor kinds
// =============================================================================

/** The tenant setting that lists which kinds of second factor satisfy L2 in that tenant. */
export const ADMIN_SECOND_FACTOR_ALLOWED_KINDS_KEY = 'security.admin_second_factor_allowed_kinds';

/**
 * How strong a second factor is, as a tenant names it in the allowed list:
 * - `hardware`: a device-bound security key, or the holder key of a Keyring credential.
 * - `totp`: a code from an authenticator app. Independent of the passkey, but a person can be
 *   tricked into typing it, and a copy of its secret works anywhere.
 * A synced passkey is no kind: it is refused outright, not a strength a tenant can allow.
 */
export type AdminSecondFactorStrength = 'hardware' | 'totp';

export const ADMIN_SECOND_FACTOR_STRENGTHS: readonly AdminSecondFactorStrength[] = [
  'hardware',
  'totp',
];

/** What a tenant allows until it says otherwise. */
export const DEFAULT_ADMIN_SECOND_FACTOR_ALLOWED_KINDS: readonly AdminSecondFactorStrength[] = [
  'hardware',
];

/** The strength of a stored second-factor kind, or null for a kind this code does not know. */
export function adminSecondFactorStrength(kind: string): AdminSecondFactorStrength | null {
  switch (kind) {
    case 'webauthn_credential':
    case 'keyring_holder_key':
      return 'hardware';
    case 'totp':
      return 'totp';
    default:
      return null;
  }
}

function isSecondFactorStrength(value: unknown): value is AdminSecondFactorStrength {
  return value === 'hardware' || value === 'totp';
}

/**
 * The problem with a value for `security.admin_second_factor_allowed_kinds`, or null: a list of
 * known strengths without duplicates that always includes `hardware`, so a tenant cannot lock
 * every admin out of L2 by emptying it.
 */
export function adminSecondFactorAllowedKindsProblem(value: unknown): string | null {
  const key = ADMIN_SECOND_FACTOR_ALLOWED_KINDS_KEY;
  if (!Array.isArray(value)) return `${key} must be a list of second-factor kinds`;
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isSecondFactorStrength(entry)) {
      return `${key}: unknown kind ${typeof entry === 'string' ? entry : typeof entry}`;
    }
    if (seen.has(entry)) return `${key}: ${entry} is listed twice`;
    seen.add(entry);
  }
  if (!seen.has('hardware')) return `${key} must include hardware`;
  return null;
}

/**
 * The strengths a tenant allows. A value that is not a valid list is read as the default
 * (hardware only): an unreadable list never widens what is accepted.
 */
export function resolveAdminSecondFactorAllowedKinds(
  value: unknown
): ReadonlySet<AdminSecondFactorStrength> {
  if (adminSecondFactorAllowedKindsProblem(value) !== null) {
    return new Set(DEFAULT_ADMIN_SECOND_FACTOR_ALLOWED_KINDS);
  }
  return new Set(value as AdminSecondFactorStrength[]);
}

/** Whether a second factor of this stored kind satisfies L2 under the allowed strengths. */
export function isAdminSecondFactorKindAllowed(
  kind: string,
  allowed: ReadonlySet<AdminSecondFactorStrength>
): boolean {
  const strength = adminSecondFactorStrength(kind);
  return strength !== null && allowed.has(strength);
}

/** The stored second-factor kinds that count under the allowed strengths. */
export function adminSecondFactorKindsAllowedBy(
  allowed: ReadonlySet<AdminSecondFactorStrength>
): string[] {
  const kinds: string[] = [];
  if (allowed.has('hardware')) kinds.push('webauthn_credential', 'keyring_holder_key');
  if (allowed.has('totp')) kinds.push('totp');
  return kinds;
}

/** Whether `after` allows a strength that `before` did not (a change that weakens the policy). */
export function widensAdminSecondFactorKinds(before: unknown, after: unknown): boolean {
  const was = resolveAdminSecondFactorAllowedKinds(before);
  const now = resolveAdminSecondFactorAllowedKinds(after);
  for (const strength of now) if (!was.has(strength)) return true;
  return false;
}

/**
 * The permission that lets a machine principal perform one operation without a human step-up.
 * Held by exact name only: no wildcard (`*`, `admin:*`) carries it.
 */
export function adminStepUpExemptPermission(operation: AdminStepUpOperation): string {
  return `admin:step_up_exempt:${operation}`;
}

export type AdminStepUpOperation = keyof typeof ADMIN_STEP_UP_OPERATIONS;

export function isAdminStepUpOperation(value: string): value is AdminStepUpOperation {
  return Object.prototype.hasOwnProperty.call(ADMIN_STEP_UP_OPERATIONS, value);
}

/**
 * Whether a tenant may raise the operation to L3. Not the approval itself: approving would then
 * need an approval of its own, without end.
 */
export function adminStepUpL3Allowed(operation: AdminStepUpOperation): boolean {
  return operation !== 'admin_step_up.approval.decide';
}

function isRaisableLevel(value: unknown): value is 'L1' | 'L2' | 'L3' {
  return value === 'L1' || value === 'L2' || value === 'L3';
}

/**
 * The problem with a value for `security.admin_step_up_overrides`, or null: an object of known
 * operations to L1, L2 or L3, none below the operation's own level and none at L3 where that is
 * not allowed.
 */
export function adminStepUpOverridesProblem(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return `${ADMIN_STEP_UP_OVERRIDES_KEY} must be an object of operation to L1, L2 or L3`;
  }
  for (const [operation, level] of Object.entries(value)) {
    if (!isAdminStepUpOperation(operation)) {
      return `${ADMIN_STEP_UP_OVERRIDES_KEY}: unknown operation ${operation}`;
    }
    if (!isRaisableLevel(level)) {
      return `${ADMIN_STEP_UP_OVERRIDES_KEY}: ${operation} must be L1, L2 or L3`;
    }
    if (level === 'L3' && !adminStepUpL3Allowed(operation)) {
      return `${ADMIN_STEP_UP_OVERRIDES_KEY}: ${operation} cannot be raised to L3`;
    }
    if (
      ADMIN_STEP_UP_LEVEL_RANK[level] <
      ADMIN_STEP_UP_LEVEL_RANK[ADMIN_STEP_UP_OPERATIONS[operation]]
    ) {
      return `${ADMIN_STEP_UP_OVERRIDES_KEY}: ${operation} cannot be lowered below ${ADMIN_STEP_UP_OPERATIONS[operation]}`;
    }
  }
  return null;
}

/**
 * The operation's own level: the catalog's, raised by the tenant's override when that is higher.
 * Anything unreadable in the overrides is ignored (it can only raise, never lower), and a stored
 * L3 counts as L2 where L3 is not allowed.
 */
function ownAdminStepUpLevel(
  operation: AdminStepUpOperation,
  overrides: unknown
): AdminStepUpLevel {
  const floor = ADMIN_STEP_UP_OPERATIONS[operation];
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return floor;
  const entries = new Map<string, unknown>(Object.entries(overrides));
  const raised = entries.get(operation);
  // The old trust operation protected containment too. A missing new override inherits that
  // tenant decision; an explicit new override can deliberately choose the new catalog floor.
  const inherited =
    (operation === 'federation.trust.activate' || operation === 'federation.trust.disable') &&
    !isRaisableLevel(raised)
      ? entries.get('federation.trust.update')
      : undefined;
  const requested = isRaisableLevel(raised) ? raised : inherited;
  if (!isRaisableLevel(requested)) return floor;
  const capped = requested === 'L3' && !adminStepUpL3Allowed(operation) ? 'L2' : requested;
  return maxAdminStepUpLevel<AdminStepUpLevel>(floor, capped);
}

/** Whether the overrides raise any operation to L3. */
export function adminStepUpUsesL3(overrides: unknown): boolean {
  return (Object.keys(ADMIN_STEP_UP_OPERATIONS) as AdminStepUpOperation[]).some(
    (operation) => ownAdminStepUpLevel(operation, overrides) === 'L3'
  );
}

/**
 * The level an operation needs: its own (the catalog's, raised by the tenant's override), or L3
 * when it could take away an approver or relax the policy, and the tenant uses L3 for anything
 * (`ADMIN_STEP_UP_APPROVER_PROTECTING`). `affectsOnlyOperator` leaves that second rule out, for an
 * operation that is known to touch nobody but the admin performing it.
 */
export function resolveAdminStepUpLevel(
  operation: AdminStepUpOperation,
  overrides?: unknown,
  options: { affectsOnlyOperator?: boolean } = {}
): AdminStepUpLevel {
  const own = ownAdminStepUpLevel(operation, overrides);
  return !options.affectsOnlyOperator &&
    ADMIN_STEP_UP_APPROVER_PROTECTING.has(operation) &&
    adminStepUpUsesL3(overrides)
    ? 'L3'
    : own;
}

// =============================================================================
// L3 settings
// =============================================================================

/** The tenant setting that lists the roles whose operations L3 applies to (`*`: every role). */
export const ADMIN_STEP_UP_L3_APPLIES_TO_ROLES_KEY = 'security.admin_step_up_l3_applies_to_roles';
/** The tenant setting that also applies L3 to the admins of the tenant's highest rank. */
export const ADMIN_STEP_UP_L3_INCLUDE_TOP_RANK_KEY = 'security.admin_step_up_l3_include_top_rank';
/** The tenant setting that says which rank may approve: a higher one only, or an equal one too. */
export const ADMIN_STEP_UP_L3_APPROVER_RANK_KEY = 'security.admin_step_up_l3_approver_rank';
/** The tenant setting that says where approvers come from: the tenant or the operator's groups. */
export const ADMIN_STEP_UP_L3_APPROVER_SCOPE_KEY = 'security.admin_step_up_l3_approver_scope';
/** How long an approval request stays open. */
export const ADMIN_STEP_UP_L3_REQUEST_TTL_KEY = 'security.admin_step_up_l3_request_ttl_seconds';
/** How long after the approval the operator may still use it. */
export const ADMIN_STEP_UP_L3_USE_WINDOW_KEY =
  'security.admin_step_up_l3_approval_use_window_seconds';
/** How many approval requests one operator may have open in a tenant. */
export const ADMIN_STEP_UP_L3_MAX_OPEN_REQUESTS_KEY = 'security.admin_step_up_l3_max_open_requests';

const ADMIN_STEP_UP_L3_MAX_ROLES = 50;

/**
 * The problem with a value for `security.admin_step_up_l3_applies_to_roles`, or null: a list of
 * at most 50 role names (or `*` for every role) without duplicates.
 */
export function adminStepUpL3AppliesToRolesProblem(value: unknown): string | null {
  const key = ADMIN_STEP_UP_L3_APPLIES_TO_ROLES_KEY;
  if (!Array.isArray(value)) return `${key} must be a list of role names`;
  if (value.length > ADMIN_STEP_UP_L3_MAX_ROLES) {
    return `${key} must list at most ${ADMIN_STEP_UP_L3_MAX_ROLES} roles`;
  }
  const seen = new Set<string>();
  for (const entry of value as unknown[]) {
    if (typeof entry !== 'string' || entry === '' || entry.trim() !== entry) {
      return `${key}: every entry must be a role name or *`;
    }
    if (seen.has(entry)) return `${key}: ${entry} is listed twice`;
    seen.add(entry);
  }
  return null;
}

// =============================================================================
// Operation hash
// =============================================================================

export type AdminStepUpApprovalSummary = Record<string, string | number | boolean>;

export interface AdminStepUpOperationDescriptor {
  operation: AdminStepUpOperation;
  /** The tenant the operation acts on. */
  targetTenantId: string;
  /** The resources it acts on; order and duplicates do not matter. */
  targetIds?: string[];
  /** What it does to them (the request's effective parameters). */
  params?: Record<string, unknown>;
  /** The version of the resource it was built against, when the resource has one. */
  resourceVersion?: string | number;
  /**
   * Other catalog operations this same request also performs (e.g. a destination change that
   * also shortens retention). The request needs the highest level among all of them, and a
   * machine principal needs the exemption for each, so one exempt operation cannot carry another.
   */
  alsoCovers?: AdminStepUpOperation[];
  /**
   * The only admin the operation can take anything from, when that is certain. Not part of the
   * hash (name them in `targetIds` too). When it is the operator, the operation is not raised to
   * L3 for protecting approvers.
   */
  onlyAffectsAdminId?: string;
  /**
   * What an approver is shown about the operation (L3). Not part of the hash: derive it from
   * values that are, so it cannot describe anything but the operation being approved. Without it
   * the approver is shown `targetIds`. A function is called only when an approval is needed, for a
   * summary that takes reads of its own.
   */
  approvalSummary?: AdminStepUpApprovalSummary | (() => Promise<AdminStepUpApprovalSummary>);
}

/** The most characters of one value an approver is shown, before the count of what is left out. */
export const ADMIN_STEP_UP_DISPLAY_VALUE_MAX_LENGTH = 200;

/**
 * A list as one value of `approvalSummary`. Items that do not fit are counted (`a, b (+3)`), so a
 * cut list never passes for the whole.
 */
export function adminStepUpDisplayList(items: readonly string[], separator = ', '): string {
  let text = '';
  let shown = 0;
  for (const item of items) {
    const next = shown === 0 ? item : `${text}${separator}${item}`;
    if (next.length > ADMIN_STEP_UP_DISPLAY_VALUE_MAX_LENGTH) break;
    text = next;
    shown += 1;
  }
  if (shown === 0 && items.length > 0) {
    text = `${items[0].slice(0, ADMIN_STEP_UP_DISPLAY_VALUE_MAX_LENGTH)}…`;
    shown = 1;
  }
  const rest = items.length - shown;
  return rest > 0 ? `${text} (+${rest})` : text;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    // No prototype, so a `__proto__` key is kept as data like any other.
    const sorted = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) sorted[key] = canonicalize(entry);
    }
    return sorted;
  }
  return value;
}

/**
 * The hash a receipt is bound to, built by the server from what the operation will do: key order
 * in the parameters and the order of the target IDs do not change it; any value does.
 */
export async function createAdminStepUpOperationHash(
  descriptor: AdminStepUpOperationDescriptor
): Promise<string> {
  const canonical = JSON.stringify(
    canonicalize({
      v: 1,
      operation: descriptor.operation,
      target_tenant_id: descriptor.targetTenantId,
      target_ids: [...new Set(descriptor.targetIds ?? [])].sort(),
      params: descriptor.params ?? {},
      resource_version: descriptor.resourceVersion ?? null,
      // Present only when used, so descriptors without it hash as before.
      ...(descriptor.alsoCovers && descriptor.alsoCovers.length > 0
        ? { also_covers: [...new Set(descriptor.alsoCovers)].sort() }
        : {}),
    })
  );
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return arrayBufferToBase64Url(digest);
}

// =============================================================================
// Evidence
// =============================================================================

export type AdminStepUpFactor = 'passkey' | 'second_factor';

export interface AdminStepUpEvidence {
  /** Factors that are missing or no longer fresh for the level. */
  missing: AdminStepUpFactor[];
  /** When the evidence stops being fresh enough for the level (ms), when it is satisfied. */
  freshUntil?: number;
}

/** A human admin session, the only caller that can meet L1 or above. */
export function isAdminStepUpHumanSession(
  auth: AdminAuthContext
): auth is AdminAuthContext & { sessionId: string } {
  return (
    auth.authMethod === 'session' &&
    (!auth.actorType || auth.actorType === 'human') &&
    typeof auth.sessionId === 'string' &&
    auth.sessionId.length > 0
  );
}

function freshUntil(verifiedAt: number | undefined, now: number): number | null {
  if (typeof verifiedAt !== 'number' || verifiedAt > now) return null;
  const until = verifiedAt + ADMIN_STEP_UP_EVIDENCE_WINDOW_MS;
  return until > now ? until : null;
}

/** Until when (ms) each factor the session verified stays fresh, or null when it is not fresh. */
export interface AdminStepUpFreshness {
  passkeyFreshUntil: number | null;
  secondFactorFreshUntil: number | null;
}

/** How fresh the session's passkey and second factor are now. */
export function describeAdminStepUpFreshness(
  auth: AdminAuthContext,
  now: number
): AdminStepUpFreshness {
  return {
    passkeyFreshUntil:
      auth.mfaVerified === true ? freshUntil(auth.authenticationTimeMs, now) : null,
    secondFactorFreshUntil: auth.secondFactorId
      ? freshUntil(auth.secondFactorVerifiedAtMs, now)
      : null,
  };
}

/**
 * Which factors a human session still needs for a level. L1 needs a fresh passkey; L2 also needs
 * a fresh registered second factor, and L3 asks the same of the operator as L2 (the approval is
 * redeemed apart from it). The evidence holds until the older of the two goes stale.
 */
export function evaluateAdminStepUpEvidence(
  auth: AdminAuthContext,
  level: Exclude<AdminStepUpLevel, 'L0'>,
  now: number
): AdminStepUpEvidence {
  const { passkeyFreshUntil: passkeyUntil, secondFactorFreshUntil: secondFactorUntil } =
    describeAdminStepUpFreshness(auth, now);
  const missing: AdminStepUpFactor[] = [];
  if (passkeyUntil === null) missing.push('passkey');
  let until = passkeyUntil;
  if (level !== 'L1') {
    if (secondFactorUntil === null) missing.push('second_factor');
    else if (until !== null) until = Math.min(until, secondFactorUntil);
  }
  return missing.length === 0 && until !== null ? { missing, freshUntil: until } : { missing };
}

// =============================================================================
// Requirements and receipts
// =============================================================================

/** The approval an L3 receipt was issued on, kept in the receipt for the record of its use. */
export interface AdminStepUpApprovalUse {
  requestId: string;
  approverId: string;
  /** `escalation`: the approver ranks higher than the operator; `peer`: they rank the same. */
  form: 'escalation' | 'peer';
  /** How the approver proved who they are. */
  method: string;
}

export interface AdminStepUpBinding {
  adminUserId: string;
  sessionId: string;
  /** The session's own tenant, where the requirement and receipt are kept. */
  homeTenantId: string;
  targetTenantId: string;
  level: Exclude<AdminStepUpLevel, 'L0'>;
  operation: AdminStepUpOperation;
  operationHash: string;
  /** Set on an L3 receipt only, by its issuance. Carried, not compared. */
  approval?: AdminStepUpApprovalUse;
  /** What an approver is shown about the operation. Carried, not compared. */
  display?: Record<string, string | number | boolean>;
  /**
   * The other operations the same request performs (L3). Carried, not compared: the operation
   * hash covers them.
   */
  alsoCovers?: AdminStepUpOperation[];
}

interface StoredBinding extends AdminStepUpBinding {
  version: 1;
}

export class AdminStepUpError extends Error {
  constructor(
    readonly code:
      | 'step_up_required'
      | 'invalid_step_up'
      | 'step_up_evidence_required'
      | 'step_up_unavailable'
      | 'step_up_approval_required'
      | 'step_up_approval_stale'
      | 'step_up_approval_not_required',
    message: string,
    readonly missing?: AdminStepUpFactor[]
  ) {
    super(message);
    this.name = 'AdminStepUpError';
  }
}

interface StepUpChallengeStore {
  storeChallengeRpc(request: StoreChallengeRequest): Promise<unknown>;
  getChallengeRpc(id: string): Promise<Challenge | null>;
  consumeChallengeRpc(request: {
    id: string;
    tenantId: string;
    type: ChallengeType;
  }): Promise<{ metadata?: Record<string, unknown> }>;
}

async function store(env: Env, id: string, tenantId: string): Promise<StepUpChallengeStore> {
  const stub: unknown = await getChallengeStoreByChallengeId(env, id, tenantId);
  return stub as StepUpChallengeStore;
}

function newId(prefix: string): string {
  return `${prefix}${generateSecureRandomString(32)}`;
}

function isApprovalUse(value: unknown): value is AdminStepUpApprovalUse {
  if (!value || typeof value !== 'object') return false;
  const approval = value as Record<string, unknown>;
  return (
    typeof approval.requestId === 'string' &&
    approval.requestId.length > 0 &&
    typeof approval.approverId === 'string' &&
    approval.approverId.length > 0 &&
    (approval.form === 'escalation' || approval.form === 'peer') &&
    typeof approval.method === 'string' &&
    approval.method.length > 0
  );
}

function isDisplay(value: unknown): value is Record<string, string | number | boolean> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value).every((entry) => ['string', 'number', 'boolean'].includes(typeof entry))
  );
}

function isOperationList(value: unknown): value is AdminStepUpOperation[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === 'string' && isAdminStepUpOperation(entry))
  );
}

function isStoredBinding(value: unknown): value is StoredBinding {
  if (!value || typeof value !== 'object') return false;
  const binding = value as Record<string, unknown>;
  return (
    binding.version === 1 &&
    typeof binding.adminUserId === 'string' &&
    typeof binding.sessionId === 'string' &&
    typeof binding.homeTenantId === 'string' &&
    typeof binding.targetTenantId === 'string' &&
    (binding.level === 'L1' || binding.level === 'L2' || binding.level === 'L3') &&
    typeof binding.operation === 'string' &&
    typeof binding.operationHash === 'string' &&
    (binding.approval === undefined || isApprovalUse(binding.approval)) &&
    (binding.display === undefined || isDisplay(binding.display)) &&
    (binding.alsoCovers === undefined || isOperationList(binding.alsoCovers))
  );
}

function sameBinding(a: AdminStepUpBinding, b: AdminStepUpBinding): boolean {
  return (
    a.adminUserId === b.adminUserId &&
    a.sessionId === b.sessionId &&
    a.homeTenantId === b.homeTenantId &&
    a.targetTenantId === b.targetTenantId &&
    a.level === b.level &&
    a.operation === b.operation &&
    a.operationHash === b.operationHash
  );
}

/** The binding's own fields. An approval is left out: only issuance adds one, once redeemed. */
function plainBindingOf(binding: AdminStepUpBinding): AdminStepUpBinding {
  return {
    adminUserId: binding.adminUserId,
    sessionId: binding.sessionId,
    homeTenantId: binding.homeTenantId,
    targetTenantId: binding.targetTenantId,
    level: binding.level,
    operation: binding.operation,
    operationHash: binding.operationHash,
    ...(binding.display ? { display: { ...binding.display } } : {}),
    ...(binding.alsoCovers ? { alsoCovers: [...binding.alsoCovers] } : {}),
  };
}

/** Leave a requirement for an operation that was refused for want of a receipt. */
export async function createAdminStepUpRequirement(
  env: Env,
  binding: AdminStepUpBinding,
  now: number = Date.now()
): Promise<{ stepUpId: string; expiresAt: number }> {
  const stepUpId = newId(REQUIREMENT_PREFIX);
  await (
    await store(env, stepUpId, binding.homeTenantId)
  ).storeChallengeRpc({
    id: stepUpId,
    tenantId: binding.homeTenantId,
    type: REQUIREMENT_TYPE,
    userId: binding.adminUserId,
    challenge: stepUpId,
    ttl: ADMIN_STEP_UP_REQUIREMENT_TTL_SECONDS,
    metadata: { version: 1, ...plainBindingOf(binding) },
  });
  return { stepUpId, expiresAt: now + ADMIN_STEP_UP_REQUIREMENT_TTL_SECONDS * 1000 };
}

export interface IssueAdminStepUpReceiptInput {
  stepUpId: string;
  auth: AdminAuthContext;
  /**
   * Whether the session's second factor is still registered and not revoked, checked at issuance
   * for L2 and L3 (the session row was read before this request's work began). The binding says
   * which tenant the receipt is for, so the check can also hold the factor's kind to that
   * tenant's allowed second-factor kinds.
   */
  isSecondFactorActive?: (
    adminUserId: string,
    secondFactorId: string,
    binding: AdminStepUpBinding
  ) => Promise<boolean>;
  /**
   * Spend the other admin's approval of this exact operation, for an L3 requirement (never called
   * for another level). Must be single-use and throw when there is nothing to spend. Called once
   * the evidence is complete and before the requirement is consumed, so missing evidence never
   * costs an approval and a missing approval never costs the requirement.
   */
  redeemApproval?: (binding: AdminStepUpBinding) => Promise<AdminStepUpApprovalUse>;
  now?: number;
}

export interface PeekAdminStepUpRequirementInput {
  stepUpId: string;
  auth: AdminAuthContext;
  now?: number;
}

/** The open requirement left for this admin's session, unconsumed, or `invalid_step_up`. */
async function readRequirement(
  env: Env,
  stepUpId: string,
  auth: AdminAuthContext,
  now: number
): Promise<{
  challenges: StepUpChallengeStore;
  homeTenantId: string;
  binding: AdminStepUpBinding;
}> {
  const homeTenantId = auth.sessionTenantId;
  if (
    !ID_PATTERN.test(stepUpId) ||
    !stepUpId.startsWith(REQUIREMENT_PREFIX) ||
    !isAdminStepUpHumanSession(auth) ||
    !homeTenantId
  ) {
    throw new AdminStepUpError('invalid_step_up', 'Step-up request was not found');
  }

  const requirementStore = await store(env, stepUpId, homeTenantId);
  const stored = await requirementStore.getChallengeRpc(stepUpId);
  if (
    !stored ||
    stored.type !== REQUIREMENT_TYPE ||
    stored.tenantId !== homeTenantId ||
    stored.consumed ||
    stored.expiresAt <= now ||
    !isStoredBinding(stored.metadata) ||
    stored.metadata.adminUserId !== auth.userId ||
    stored.metadata.sessionId !== auth.sessionId ||
    stored.metadata.homeTenantId !== homeTenantId
  ) {
    throw new AdminStepUpError('invalid_step_up', 'Step-up request was not found');
  }
  return { challenges: requirementStore, homeTenantId, binding: plainBindingOf(stored.metadata) };
}

/**
 * What a requirement left for this admin's session is for, without consuming it. The same checks
 * as issuance, except the evidence: whoever acts on it checks that.
 */
export async function peekAdminStepUpRequirement(
  env: Env,
  input: PeekAdminStepUpRequirementInput
): Promise<AdminStepUpBinding> {
  const { binding } = await readRequirement(
    env,
    input.stepUpId,
    input.auth,
    input.now ?? Date.now()
  );
  return binding;
}

/**
 * Issue the receipt for a requirement left for this admin's session, once the session's evidence
 * meets the requirement's level and, for L3, the approval is redeemed. The requirement is
 * consumed by the one issuance that succeeds.
 */
export async function issueAdminStepUpReceipt(
  env: Env,
  input: IssueAdminStepUpReceiptInput
): Promise<{
  receipt: string;
  expiresAt: number;
  level: AdminStepUpBinding['level'];
  binding: AdminStepUpBinding;
}> {
  const now = input.now ?? Date.now();
  const auth = input.auth;
  const {
    challenges: requirementStore,
    homeTenantId,
    binding,
  } = await readRequirement(env, input.stepUpId, auth, now);

  const evidence = evaluateAdminStepUpEvidence(auth, binding.level, now);
  if (evidence.missing.length > 0 || evidence.freshUntil === undefined) {
    throw new AdminStepUpError(
      'step_up_evidence_required',
      'Fresh evidence is required for this step-up',
      evidence.missing
    );
  }
  if (binding.level !== 'L1') {
    const factorId = auth.secondFactorId;
    if (!factorId || !input.isSecondFactorActive) {
      throw new AdminStepUpError('step_up_evidence_required', 'Second factor is required', [
        'second_factor',
      ]);
    }
    if (!(await input.isSecondFactorActive(auth.userId, factorId, plainBindingOf(binding)))) {
      throw new AdminStepUpError('step_up_evidence_required', 'Second factor was revoked', [
        'second_factor',
      ]);
    }
  }

  let approval: AdminStepUpApprovalUse | undefined;
  if (binding.level === 'L3') {
    const redeemed = await input.redeemApproval?.(plainBindingOf(binding));
    // The operator is never their own second person, whatever the caller redeemed.
    if (!isApprovalUse(redeemed) || redeemed.approverId === auth.userId) {
      throw new AdminStepUpError(
        'step_up_approval_required',
        'Another admin must approve this operation'
      );
    }
    approval = {
      requestId: redeemed.requestId,
      approverId: redeemed.approverId,
      form: redeemed.form,
      method: redeemed.method,
    };
  }
  const receiptBinding: AdminStepUpBinding = {
    ...plainBindingOf(binding),
    ...(approval ? { approval } : {}),
  };

  try {
    await requirementStore.consumeChallengeRpc({
      id: input.stepUpId,
      tenantId: homeTenantId,
      type: REQUIREMENT_TYPE,
    });
  } catch {
    throw new AdminStepUpError('invalid_step_up', 'Step-up request was already used');
  }

  // Never outlasts the evidence it was issued on.
  const expiresAt = Math.min(now + ADMIN_STEP_UP_RECEIPT_TTL_SECONDS * 1000, evidence.freshUntil);
  const receipt = newId(RECEIPT_PREFIX);
  await (
    await store(env, receipt, homeTenantId)
  ).storeChallengeRpc({
    id: receipt,
    tenantId: homeTenantId,
    type: RECEIPT_TYPE,
    userId: auth.userId,
    challenge: receipt,
    ttl: ADMIN_STEP_UP_RECEIPT_TTL_SECONDS,
    notAfterMs: expiresAt,
    metadata: { version: 1, ...receiptBinding },
  });
  return { receipt, expiresAt, level: binding.level, binding: receiptBinding };
}

/**
 * Use a receipt for the operation it was issued for. It is consumed first, so a receipt
 * presented for anything else is spent as well. Returns what it was issued for, with the approval
 * behind an L3 receipt.
 */
export async function consumeAdminStepUpReceipt(
  env: Env,
  receipt: string,
  expected: AdminStepUpBinding
): Promise<AdminStepUpBinding> {
  if (!ID_PATTERN.test(receipt) || !receipt.startsWith(RECEIPT_PREFIX)) {
    throw new AdminStepUpError('step_up_required', 'Step-up receipt is invalid');
  }
  let metadata: Record<string, unknown> | undefined;
  try {
    ({ metadata } = await (
      await store(env, receipt, expected.homeTenantId)
    ).consumeChallengeRpc({
      id: receipt,
      tenantId: expected.homeTenantId,
      type: RECEIPT_TYPE,
    }));
  } catch {
    throw new AdminStepUpError('step_up_required', 'Step-up receipt is invalid or already used');
  }
  if (!isStoredBinding(metadata) || !sameBinding(metadata, expected)) {
    throw new AdminStepUpError('step_up_required', 'Step-up receipt does not match this operation');
  }
  // An L3 receipt stands for an approval: one that names none proves nothing.
  if (metadata.level === 'L3' && !metadata.approval) {
    throw new AdminStepUpError('step_up_required', 'Step-up receipt has no approval');
  }
  const { version: _version, ...binding } = metadata;
  return binding;
}
