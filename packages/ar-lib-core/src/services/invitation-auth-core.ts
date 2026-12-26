import type { KVNamespace } from '@cloudflare/workers-types';
import type { DatabaseSource, PreparedStatement } from '../db';
import { ensureDatabaseAdapter } from '../db';
import {
  batchForLiveSubjects,
  LIVE_SUBJECT_EXISTS_SQL,
  SubjectRemovedError,
} from './account-lifecycle/live-subject-guard';
import { upsertGroupMembership } from './group-membership';
import { findTenantRole, type TenantRBACDatabases } from './tenant-rbac';
import { ROLE_TIER_BELOW_WILDCARD, roleTierCoversWildcards } from '../utils/permission-grammar';

export interface TenantInvitationRecord {
  id: string;
  token: string;
  tenant_id: string;
  invited_email: string | null;
  role_id: string | null;
  /** The group the invitation joins (migration 016); null or absent: none. */
  group_id?: string | null;
  max_uses: number;
  use_count: number;
  expires_at: number;
}

export interface RoleAssignmentResult {
  success: boolean;
  assignment_id?: string;
  error?: string;
}

export interface GroupMembershipResult {
  success: boolean;
  error?: string;
}

export interface InvitationAssignmentResults {
  roleAssignment?: RoleAssignmentResult;
  groupMembership?: GroupMembershipResult;
}

function getAdapter(db: DatabaseSource) {
  return ensureDatabaseAdapter(db, 'invitation-core');
}

/** The counters as numbers: a PostgreSQL driver returns a BIGINT column as a string. */
function invitationRecord(row: TenantInvitationRecord | null): TenantInvitationRecord | null {
  return (
    row && {
      ...row,
      max_uses: Number(row.max_uses),
      use_count: Number(row.use_count),
      expires_at: Number(row.expires_at),
    }
  );
}

export function hasRemainingInvitationUses(invitation: TenantInvitationRecord): boolean {
  return invitation.max_uses === -1 || invitation.use_count < invitation.max_uses;
}

export async function findActiveInvitationByToken(
  db: DatabaseSource,
  token: string,
  now: number = Math.floor(Date.now() / 1000)
): Promise<TenantInvitationRecord | null> {
  const adapter = getAdapter(db);

  return invitationRecord(
    await adapter.queryOne<TenantInvitationRecord>(
      `SELECT id, token, tenant_id, invited_email, role_id, group_id, max_uses, use_count, expires_at
     FROM tenant_invitations
     WHERE token = ? AND expires_at > ?`,
      [token, now]
    )
  );
}

export async function consumeInvitationUse(
  db: DatabaseSource,
  invitationId: string,
  tenantId: string,
  now: number = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  const adapter = getAdapter(db);
  const result = await adapter.execute(
    `UPDATE tenant_invitations
     SET use_count = use_count + 1, updated_at = ?
     WHERE id = ? AND tenant_id = ? AND expires_at > ? AND (max_uses = -1 OR use_count < max_uses)`,
    [now, invitationId, tenantId, now]
  );

  return result.rowsAffected > 0;
}

export type InvitationEmailVerificationPolicy = 'optional' | 'required';

/** The tenant's rule for an invitation that names an email, from its `authentication-methods`. */
export function invitationEmailVerificationPolicy(
  authenticationMethods: Record<string, unknown>
): InvitationEmailVerificationPolicy {
  return authenticationMethods['authentication-methods.invitation.email_verification'] ===
    'required'
    ? 'required'
    : 'optional';
}

/** How long a sign-up holds a reserved use before it is released (seconds). */
export const INVITATION_RESERVATION_TTL_SECONDS = 60 * 60;

export type InvitationReservationResult =
  | {
      /** `reserved`: this call took a use. `held`: the holder already had one (a restart). */
      status: 'reserved' | 'held';
      reservationId: string;
    }
  | { status: 'unavailable' };

/**
 * Names the sign-up that holds a use. A sign-up that gives an email is named by it, so the same
 * person restarting (a resent code, a new start after closing the passkey prompt) keeps the one
 * use; the email is hashed so the table holds no address.
 */
export async function invitationHolderForEmail(email: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(email.trim().toLowerCase())
  );
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0'));
  return `email:${hex.join('')}`;
}

/**
 * The first statement of every batch that moves `use_count`: a write of the invitation's row that
 * changes nothing, only to hold that row before the batch reads what decides the count.
 *
 * A PostgreSQL batch is one READ COMMITTED transaction, never retried by the adapter: each
 * statement reads a snapshot taken when it starts, and an UPDATE that waited for a locked row
 * re-checks only that row, not its subqueries on another table. Without this statement two
 * batches could each read the invitation (or a reservation) as it was before the other wrote. With
 * it the second batch waits here, and its later statements start after the first has committed. An
 * optimistic engine (Aurora DSQL: one REPEATABLE READ transaction) does not wait; it refuses one of
 * the two with a serialization failure. D1 has one writer, so nothing changes there.
 */
function holdInvitation(invitationId: string, tenantId: string): PreparedStatement {
  return {
    sql: 'UPDATE tenant_invitations SET use_count = use_count WHERE id = ? AND tenant_id = ?',
    params: [invitationId, tenantId],
  };
}

/**
 * Whether the database rolled a write back in favour of a concurrent one: a serialization failure
 * or a deadlock. Nothing of it was written, so it can be run again.
 */
function lostToConcurrentWrite(error: unknown): boolean {
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  return code === '40001' || code === '40P01';
}

/** How often a reservation is tried while concurrent sign-ups of the invitation win. */
const RESERVATION_ATTEMPTS = 3;

/**
 * Returns the uses of reservations that expired unapplied to the invitation, in one atomic batch
 * (the count and the deletion cannot part). The expired reservations are held like the invitation
 * (holdInvitation), so one that is applied or extended meanwhile is either not counted here or
 * finds itself gone.
 */
export async function releaseExpiredInvitationReservations(
  db: DatabaseSource,
  invitationId: string,
  tenantId: string,
  now: number = Math.floor(Date.now() / 1000)
): Promise<void> {
  const adapter = getAdapter(db);
  const expired = `FROM tenant_invitation_redemptions
     WHERE tenant_id = ? AND invitation_id = ? AND status = 'reserved' AND expires_at <= ?`;
  await adapter.batch([
    holdInvitation(invitationId, tenantId),
    {
      sql: `UPDATE tenant_invitation_redemptions SET updated_at = updated_at
       WHERE tenant_id = ? AND invitation_id = ? AND status = 'reserved' AND expires_at <= ?`,
      params: [tenantId, invitationId, now],
    },
    {
      sql: `UPDATE tenant_invitations
       SET use_count = CASE WHEN use_count > (SELECT COUNT(*) ${expired})
           THEN use_count - (SELECT COUNT(*) ${expired}) ELSE 0 END, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND EXISTS (SELECT 1 ${expired})`,
      params: [
        tenantId,
        invitationId,
        now,
        tenantId,
        invitationId,
        now,
        now,
        invitationId,
        tenantId,
        tenantId,
        invitationId,
        now,
      ],
    },
    { sql: `DELETE ${expired}`, params: [tenantId, invitationId, now] },
  ]);
}

/**
 * Reserves one use of an invitation for a sign-up when it starts. The reservation and the count
 * are written in one atomic batch, and only while the invitation is active with a use left. The
 * batch holds the invitation's row first (holdInvitation), so concurrent sign-ups take their turn
 * and cannot take more uses than it has; one the database rolls back in favour of another is tried
 * again, and after RESERVATION_ATTEMPTS the invitation is answered as unavailable. The use is counted only while the new
 * row is still 'pending' inside that batch, so a batch the adapter replays after it committed
 * counts nothing again. A holder that already has a use keeps it (and its expiry moves on)
 * instead of taking another.
 */
export async function reserveInvitationUse(
  db: DatabaseSource,
  input: {
    invitationId: string;
    tenantId: string;
    holder: string;
    now?: number;
    ttlSeconds?: number;
  }
): Promise<InvitationReservationResult> {
  for (let attempt = 1; attempt <= RESERVATION_ATTEMPTS; attempt += 1) {
    try {
      return await tryReserveInvitationUse(db, input);
    } catch (error) {
      if (!lostToConcurrentWrite(error)) throw error;
    }
  }
  return { status: 'unavailable' };
}

async function tryReserveInvitationUse(
  db: DatabaseSource,
  input: Parameters<typeof reserveInvitationUse>[1]
): Promise<InvitationReservationResult> {
  const adapter = getAdapter(db);
  const { invitationId, tenantId, holder } = input;
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const expiresAt = now + (input.ttlSeconds ?? INVITATION_RESERVATION_TTL_SECONDS);
  await releaseExpiredInvitationReservations(adapter, invitationId, tenantId, now);

  const reservationId = `inr_${crypto.randomUUID().replace(/-/g, '')}`;
  const [, inserted] = await adapter.batch([
    holdInvitation(invitationId, tenantId),
    {
      sql: `INSERT INTO tenant_invitation_redemptions
         (id, tenant_id, invitation_id, holder, status, user_id, expires_at, created_at, updated_at)
       SELECT ?, ?, ?, ?, 'pending', NULL, CAST(? AS BIGINT), CAST(? AS BIGINT), CAST(? AS BIGINT)
       WHERE NOT EXISTS (
           SELECT 1 FROM tenant_invitation_redemptions
           WHERE tenant_id = ? AND invitation_id = ? AND holder = ?)
         AND EXISTS (
           SELECT 1 FROM tenant_invitations
           WHERE id = ? AND tenant_id = ? AND expires_at > ? AND (max_uses = -1 OR use_count < max_uses))`,
      params: [
        reservationId,
        tenantId,
        invitationId,
        holder,
        expiresAt,
        now,
        now,
        tenantId,
        invitationId,
        holder,
        invitationId,
        tenantId,
        now,
      ],
    },
    {
      sql: `UPDATE tenant_invitations SET use_count = use_count + 1, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND EXISTS (
         SELECT 1 FROM tenant_invitation_redemptions
         WHERE id = ? AND tenant_id = ? AND status = 'pending')`,
      params: [now, invitationId, tenantId, reservationId, tenantId],
    },
    {
      sql: `UPDATE tenant_invitation_redemptions SET status = 'reserved'
       WHERE id = ? AND tenant_id = ? AND status = 'pending'`,
      params: [reservationId, tenantId],
    },
  ]);
  if ((inserted?.rowsAffected ?? 0) > 0) {
    return { status: 'reserved', reservationId };
  }

  const held = await adapter.queryOne<{ id: string; status: string }>(
    `SELECT id, status FROM tenant_invitation_redemptions
     WHERE tenant_id = ? AND invitation_id = ? AND holder = ?`,
    [tenantId, invitationId, holder]
  );
  if (!held) return { status: 'unavailable' };
  if (held.status === 'reserved') {
    await adapter.execute(
      `UPDATE tenant_invitation_redemptions
       SET expires_at = CASE WHEN expires_at < ? THEN ? ELSE expires_at END, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND status = 'reserved'`,
      [expiresAt, expiresAt, now, held.id, tenantId]
    );
  }
  return { status: 'held', reservationId: held.id };
}

export interface InvitationReservationRecord {
  id: string;
  status: 'pending' | 'reserved' | 'applied';
  user_id: string | null;
  expires_at: number;
}

/** The use a sign-up holds of an invitation, if it holds one (read only: reserves nothing). */
export async function findInvitationReservation(
  db: DatabaseSource,
  input: { invitationId: string; tenantId: string; holder: string }
): Promise<InvitationReservationRecord | null> {
  const adapter = getAdapter(db);
  const row = await adapter.queryOne<InvitationReservationRecord>(
    `SELECT id, status, user_id, expires_at FROM tenant_invitation_redemptions
     WHERE tenant_id = ? AND invitation_id = ? AND holder = ?`,
    [input.tenantId, input.invitationId, input.holder]
  );
  return row && { ...row, expires_at: Number(row.expires_at) };
}

/**
 * Binds a reserved use to the account its sign-up has just created, so it can only ever be
 * applied to that account. True when it is now bound to `userId` (also when it already was).
 */
export async function bindInvitationReservation(
  db: DatabaseSource,
  input: { reservationId: string; invitationId: string; tenantId: string; userId: string }
): Promise<boolean> {
  const adapter = getAdapter(db);
  const result = await adapter.execute(
    `UPDATE tenant_invitation_redemptions SET user_id = ?
     WHERE id = ? AND tenant_id = ? AND invitation_id = ? AND status = 'reserved'
       AND (user_id IS NULL OR user_id = ?)`,
    [input.userId, input.reservationId, input.tenantId, input.invitationId, input.userId]
  );
  return result.rowsAffected > 0;
}

/**
 * Whether the invitation has a use left once reservations that expired unapplied are counted as
 * returned (read only, for public reads such as validation and discovery: the uses themselves
 * are returned by the next reservation).
 */
export async function invitationHasUsesLeft(
  db: DatabaseSource,
  invitation: TenantInvitationRecord,
  now: number = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  if (hasRemainingInvitationUses(invitation)) return true;
  const adapter = getAdapter(db);
  const expired = await adapter.queryOne<{ count: number }>(
    `SELECT COUNT(*) AS count FROM tenant_invitation_redemptions
     WHERE tenant_id = ? AND invitation_id = ? AND status = 'reserved' AND expires_at <= ?`,
    [invitation.tenant_id, invitation.id, now]
  );
  return invitation.use_count - Number(expired?.count ?? 0) < invitation.max_uses;
}

/**
 * Marks a reserved use as applied to the account its sign-up created. True when the reservation
 * is now applied to `userId` (also when it already was); false when it is gone (released after
 * expiring, or its invitation was deleted), or is bound or applied to another account.
 */
export async function claimInvitationReservation(
  db: DatabaseSource,
  input: {
    reservationId: string;
    invitationId: string;
    tenantId: string;
    userId: string;
    now?: number;
  }
): Promise<boolean> {
  const adapter = getAdapter(db);
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const result = await adapter.execute(
    `UPDATE tenant_invitation_redemptions SET status = 'applied', user_id = ?, updated_at = ?
     WHERE id = ? AND tenant_id = ? AND invitation_id = ?
       AND ((status = 'reserved' AND (user_id IS NULL OR user_id = ?))
         OR (status = 'applied' AND user_id = ?))`,
    [
      input.userId,
      now,
      input.reservationId,
      input.tenantId,
      input.invitationId,
      input.userId,
      input.userId,
    ]
  );
  return result.rowsAffected > 0;
}

/**
 * Gives a reserved use back to the invitation (a sign-up that ended up signing in an existing
 * account instead). Atomic like the reservation; an applied use is never given back. The invitation
 * and the reservation are held first (holdInvitation), so two releases give back one use, and one
 * that meets the reservation being applied gives back none.
 */
export async function releaseInvitationReservation(
  db: DatabaseSource,
  input: { reservationId: string; invitationId: string; tenantId: string; now?: number }
): Promise<void> {
  const adapter = getAdapter(db);
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const { reservationId, invitationId, tenantId } = input;
  await adapter.batch([
    holdInvitation(invitationId, tenantId),
    {
      sql: `UPDATE tenant_invitation_redemptions SET updated_at = updated_at
       WHERE id = ? AND tenant_id = ? AND invitation_id = ? AND status = 'reserved'`,
      params: [reservationId, tenantId, invitationId],
    },
    {
      sql: `UPDATE tenant_invitations
       SET use_count = CASE WHEN use_count > 0 THEN use_count - 1 ELSE 0 END, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND EXISTS (
         SELECT 1 FROM tenant_invitation_redemptions
         WHERE id = ? AND tenant_id = ? AND invitation_id = ? AND status = 'reserved')`,
      params: [now, invitationId, tenantId, reservationId, tenantId, invitationId],
    },
    {
      sql: `DELETE FROM tenant_invitation_redemptions
       WHERE id = ? AND tenant_id = ? AND invitation_id = ? AND status = 'reserved'`,
      params: [reservationId, tenantId, invitationId],
    },
  ]);
}

/** Looks an invitation up by id, active or not (a reserved use outlives the invitation's expiry). */
export async function findInvitationById(
  db: DatabaseSource,
  invitationId: string,
  tenantId: string
): Promise<TenantInvitationRecord | null> {
  const adapter = getAdapter(db);
  return invitationRecord(
    await adapter.queryOne<TenantInvitationRecord>(
      `SELECT id, token, tenant_id, invited_email, role_id, group_id, max_uses, use_count, expires_at
     FROM tenant_invitations
     WHERE id = ? AND tenant_id = ?`,
      [invitationId, tenantId]
    )
  );
}

/**
 * Gives the user a tenant-wide role of its tenant. The role is a tenant setting (metadata
 * database); the assignment is the user's account data (account database).
 */
export async function assignTenantRoleToUser(
  dbs: TenantRBACDatabases,
  userId: string,
  roleId: string,
  tenantId: string
): Promise<RoleAssignmentResult> {
  const adapter = getAdapter(dbs.account);
  const assignmentId = `ra_${crypto.randomUUID().replace(/-/g, '')}`;
  const now = Math.floor(Date.now() / 1000);

  const roleCheck = await findTenantRole(dbs.metadata, tenantId, { id: roleId });
  if (!roleCheck) {
    return {
      success: false,
      error: 'Role not found',
    };
  }
  // A role below the tier its wildcards need is not given (roleTierCoversWildcards).
  if (!roleTierCoversWildcards(roleCheck)) {
    return { success: false, error: ROLE_TIER_BELOW_WILDCARD };
  }

  const existing = await adapter.queryOne<{ id: string }>(
    `SELECT id FROM role_assignments
     WHERE tenant_id = ? AND subject_id = ? AND role_id = ? AND scope_type = 'global' AND scope_target = ''`,
    [tenantId, userId, roleId]
  );
  if (existing) {
    return {
      success: true,
      assignment_id: existing.id,
      error: 'Already assigned',
    };
  }

  // K3: only for a live subject (S0 lock, then the insert gated on the subject's row); an absent,
  // deleting or deleted subject gets `SubjectRemovedError`.
  const [inserted] = await batchForLiveSubjects(
    adapter,
    tenantId,
    [userId],
    [
      {
        sql: `INSERT INTO role_assignments (id, tenant_id, subject_id, role_id, scope_type, scope_target, created_at, updated_at)
       SELECT ?, ?, ?, ?, 'global', '', CAST(? AS BIGINT), CAST(? AS BIGINT) WHERE ${LIVE_SUBJECT_EXISTS_SQL}`,
        params: [assignmentId, tenantId, userId, roleId, now, now, tenantId, userId],
      },
    ]
  );
  if ((inserted?.rowsAffected ?? 0) !== 1) throw new SubjectRemovedError();

  return {
    success: true,
    assignment_id: assignmentId,
  };
}

/**
 * Adds the user to the group an invitation names: a membership row on the user's account
 * database (`dbs.account`) with assignment_source 'invitation' and the invitation id as its
 * source_ref, so a second application of the same invitation finds the same row. A group that
 * is no longer active (stopped or deleted since the invitation was made) is not joined.
 */
export async function joinInvitationGroup(
  dbs: TenantRBACDatabases,
  params: {
    userId: string;
    tenantId: string;
    groupId: string;
    invitationId: string;
    cache?: KVNamespace;
  }
): Promise<GroupMembershipResult> {
  const group = await getAdapter(dbs.metadata).queryOne<{ id: string }>(
    `SELECT id FROM "groups" WHERE tenant_id = ? AND id = ? AND lifecycle_state = 'active'`,
    [params.tenantId, params.groupId]
  );
  if (!group) return { success: false, error: 'Group not active' };
  try {
    await upsertGroupMembership(
      dbs,
      params.tenantId,
      params.userId,
      { groupId: params.groupId, source: 'invitation', sourceRef: params.invitationId },
      params.cache
    );
  } catch (error) {
    // The group (or one above it) carries a role below its wildcard tier: not joined.
    if (error instanceof Error && error.message === ROLE_TIER_BELOW_WILDCARD) {
      return { success: false, error: ROLE_TIER_BELOW_WILDCARD };
    }
    throw error;
  }
  return { success: true };
}

/**
 * Gives the user the role and group an invitation names (each may be absent). The
 * group membership is written on the user's account database and the user's cached RBAC claims
 * are invalidated (`cache`, when bound).
 */
export async function applyInvitationAssignments(
  dbs: TenantRBACDatabases,
  params: {
    userId: string;
    tenantId: string;
    roleId?: string | null;
    groupId?: string | null;
    invitationId?: string;
    cache?: KVNamespace;
  }
): Promise<InvitationAssignmentResults> {
  const { userId, tenantId, roleId, groupId, invitationId } = params;
  const results: InvitationAssignmentResults = {};

  if (roleId) {
    results.roleAssignment = await assignTenantRoleToUser(dbs, userId, roleId, tenantId);
  }

  if (groupId) {
    results.groupMembership = invitationId
      ? await joinInvitationGroup(dbs, {
          userId,
          tenantId,
          groupId,
          invitationId,
          cache: params.cache,
        })
      : { success: false, error: 'Invitation id is required' };
  }

  return results;
}
