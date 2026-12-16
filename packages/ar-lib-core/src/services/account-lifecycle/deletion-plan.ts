/**
 * The account deletion's identifiers, persisted plan and the Core statements every runtime shares
 * (spec S6 PR 2a §2): the saga id X, its operations (acceptance `X`, finalize `X#deleted`), the
 * accept row (`account-routing-removal:X:accept`, the SQL saga marker), "holds X", the plan
 * stored under LIFECYCLE_DELETION_PLAN_KEY and the post-state `account.deleted` webhook.
 */
import type { PreparedStatement } from '../../db/adapter';
import type { CoreLifecycleCommitGate } from './core-store';
import { LIFECYCLE_DELETION_PLAN_KEY, type CoreLifecycleSnapshot } from './decide';

export type AccountDeletionKind = 'delete' | 'anonymize';

/** The audit action of a kind's acceptance (its one record in an activity view). */
export function accountDeletionAuditAction(kind: AccountDeletionKind) {
  return kind === 'anonymize' ? ('user.anonymized' as const) : ('user.deleted' as const);
}

/**
 * The audit action of a kind's finalize (the system's move to `deleted`), apart from the
 * acceptance's so an activity view shows the deletion once (audit-visibility.ts).
 */
export function accountDeletionFinalizeAuditAction(kind: AccountDeletionKind) {
  return kind === 'anonymize'
    ? ('user.anonymized.finalized' as const)
    : ('user.deleted.finalized' as const);
}

/**
 * What a deletion was asked to do, stored with its acceptance (decide.ts `deletionPlan`). Recovery
 * and every adopting caller run from this plan only.
 */
export interface AccountDeletionPlan {
  v: 1;
  kind: AccountDeletionKind;
  /** Where the request came from (`admin_user_delete`, `scim`, `legacy_deletion_resume`, …). */
  source: string;
  /** The lifecycle the account had when the deletion was accepted (null: unknown, legacy). */
  prestate: string | null;
  deletedBy: string;
  reason: string;
  tombstone: {
    /** The email's keyed fingerprint (prepareAccountTombstone), null when none is kept. */
    emailIndex: string | null;
    retentionDays: number;
    metadata: Record<string, unknown>;
  };
  audit: { action: 'user.deleted' | 'user.anonymized'; actorType: string; actorId: string };
  /** Accepted while the account's route was not yet published (U). */
  unpublished: boolean;
}

const PLAN_KEYS = [
  'v',
  'kind',
  'source',
  'prestate',
  'deletedBy',
  'reason',
  'tombstone',
  'audit',
  'unpublished',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The stored plan, or null when the account has none (or one this code cannot read). */
export function parseAccountDeletionPlan(value: unknown): AccountDeletionPlan | null {
  if (!isRecord(value)) return null;
  if (Object.keys(value).some((key) => !PLAN_KEYS.includes(key))) return null;
  const { tombstone, audit } = value;
  if (
    value.v !== 1 ||
    (value.kind !== 'delete' && value.kind !== 'anonymize') ||
    typeof value.source !== 'string' ||
    (value.prestate !== null && typeof value.prestate !== 'string') ||
    typeof value.deletedBy !== 'string' ||
    typeof value.reason !== 'string' ||
    typeof value.unpublished !== 'boolean' ||
    !isRecord(tombstone) ||
    (tombstone.emailIndex !== null && typeof tombstone.emailIndex !== 'string') ||
    typeof tombstone.retentionDays !== 'number' ||
    !Number.isSafeInteger(tombstone.retentionDays) ||
    tombstone.retentionDays < 0 ||
    !isRecord(tombstone.metadata) ||
    !isRecord(audit) ||
    (audit.action !== 'user.deleted' && audit.action !== 'user.anonymized') ||
    typeof audit.actorType !== 'string' ||
    typeof audit.actorId !== 'string'
  )
    return null;
  return value as unknown as AccountDeletionPlan;
}

export function storedAccountDeletionPlan(
  snapshot: Pick<CoreLifecycleSnapshot, 'metadata'>
): AccountDeletionPlan | null {
  return parseAccountDeletionPlan(snapshot.metadata[LIFECYCLE_DELETION_PLAN_KEY]);
}

function hex(value: ArrayBuffer): string {
  return Array.from(new Uint8Array(value), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(value: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
}

/** X: `account-delete:` + sha256(`account-delete\0tenant\0accountId`)[0:32]. */
export async function accountDeletionId(tenantId: string, accountId: string): Promise<string> {
  return `account-delete:${(await sha256Hex(`account-delete\0${tenantId}\0${accountId}`)).slice(0, 32)}`;
}

export function accountDeletionFinalizeOperationId(deletionId: string): string {
  return `${deletionId}#deleted`;
}

export function accountDeletionAcceptOperationId(deletionId: string): string {
  return `${deletionId}:accept`;
}

/** The outbox id of the accept row (the SQL saga marker). */
export function accountDeletionAcceptRowId(deletionId: string): string {
  return `account-routing-removal:${deletionId}:accept`;
}

/** The outbox id prefix of every removal row of the deletion (`…:X:` + accept, `i:<d32>`, legacy `<n>`). */
export function accountDeletionRowIdPrefix(deletionId: string): string {
  return `account-routing-removal:${deletionId}:`;
}

/** The finalize webhook's id: `evt_` + sha256(`account.deleted\0tenant\0X#deleted`)[0:32]. */
export async function accountDeletedWebhookId(
  tenantId: string,
  deletionId: string
): Promise<string> {
  return `evt_${(await sha256Hex(`account.deleted\0${tenantId}\0${accountDeletionFinalizeOperationId(deletionId)}`)).slice(0, 32)}`;
}

/** Holds X (TS): deleting or deleted under the deletion's own operation. Monotonic. */
export function holdsAccountDeletion(
  snapshot: Pick<CoreLifecycleSnapshot, 'lifecycleState' | 'operationId'>,
  deletionId: string
): boolean {
  return (
    (snapshot.lifecycleState === 'deleting' || snapshot.lifecycleState === 'deleted') &&
    (snapshot.operationId === deletionId ||
      snapshot.operationId === accountDeletionFinalizeOperationId(deletionId))
  );
}

/**
 * Holds X (SQL) on `identity_accounts` (alias `account`): deleting or deleted, and the accept row
 * exists. Both halves only ever become true, so a non-locking read of them is safe. Params:
 * tenant id, accept row id.
 */
export const HOLDS_ACCOUNT_DELETION_SQL = `account.lifecycle_state IN ('deleting', 'deleted')
  AND EXISTS (SELECT 1 FROM core_event_outbox marker
    WHERE marker.tenant_id = ? AND marker.id = ? AND marker.outbox_kind = 'account_routing'
      AND marker.subject_id = account.id AND marker.event_type = 'account_deleted')`;

/**
 * No legal hold stands on `identity_accounts` (unaliased, as the CAS statement reads it): the hold
 * authority columns are inactive and no active hold row exists.
 */
export const IDENTITY_ACCOUNT_NOT_HELD_SQL = `identity_accounts.legal_hold_state = 'inactive'
  AND identity_accounts.legal_hold_active = 0
  AND identity_accounts.active_legal_hold_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM legal_holds h
    WHERE h.tenant_id = identity_accounts.tenant_id AND h.subject_id = identity_accounts.id
      AND h.subject_type = 'account' AND h.state = 'active')`;

/** An unpublished account's creation is in flight: its publication succeeded or is leased now. */
export const ACCOUNT_CREATION_IN_FLIGHT_SQL = `EXISTS (SELECT 1 FROM core_event_outbox created
  WHERE created.tenant_id = identity_accounts.tenant_id
    AND created.outbox_kind = 'account_routing'
    AND created.subject_id = identity_accounts.id
    AND created.event_type = 'account_created'
    AND (created.status = 'succeeded'
      OR (created.status = 'leased'
        AND (created.lease_expires_at IS NULL OR created.lease_expires_at > ?))))`;

/** Published (P) or unpublished (U), or neither (not deletable), as the snapshot reads it. */
export function accountDeletionPublication(
  snapshot: Pick<CoreLifecycleSnapshot, 'directoryPublicationState'>
): 'published' | 'unpublished' | null {
  if (snapshot.directoryPublicationState === 'active') return 'published';
  if (
    snapshot.directoryPublicationState === 'pending' ||
    snapshot.directoryPublicationState === 'active_pending_directory'
  )
    return 'unpublished';
  return null;
}

/**
 * The finalize's `account.deleted` webhook, selected from the account row through the finalize
 * gate (G_D): it lands exactly when the move to `deleted` did. Its id is deterministic, so a replay
 * never adds a second event. Normal finalize: no ON CONFLICT and one row expected; reassert mode:
 * `ON CONFLICT (id) DO NOTHING` without a count (a restored, held row may exist).
 */
export function accountDeletedWebhookAfterFinalizeStatement(input: {
  id: string;
  tenantId: string;
  userId: string;
  gate: CoreLifecycleCommitGate;
  occurredAtMs: number;
  reassert?: boolean;
}): PreparedStatement {
  const payload = (registrationState: 'guest' | 'registered') =>
    JSON.stringify({
      user_id: input.userId,
      event_type: 'account.deleted',
      registration_state: registrationState,
      previous_registration_state: null,
      changed_field: null,
      occurred_at: input.occurredAtMs,
    });
  return {
    sql: `INSERT INTO core_event_outbox (
            id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
            status, attempt_count, next_attempt_at, payload_json, created_at, updated_at
          )
          SELECT CAST(? AS TEXT), tenant_id, 'account_webhook', 'account.webhook', 'account.deleted',
                 'user', user_id, 'pending', 0, 0,
                 CASE WHEN registration_state = 'guest' THEN CAST(? AS TEXT) ELSE CAST(? AS TEXT) END,
                 CAST(? AS BIGINT), CAST(? AS BIGINT)
            FROM ${input.gate.table}
           WHERE ${input.gate.where} AND account_type = 'user' AND user_id = ?${
             input.reassert ? '\n          ON CONFLICT (id) DO NOTHING' : ''
           }`,
    params: [
      input.id,
      payload('guest'),
      payload('registered'),
      input.occurredAtMs,
      input.occurredAtMs,
      ...input.gate.params,
      input.userId,
    ],
    ...(input.reassert ? {} : { expectedRowsAffected: 1 }),
  };
}
