/**
 * Admin Second Factor Repository
 *
 * Second factors an admin registered for step-up (L2), in DB_ADMIN. They are separate from the
 * sign-in passkeys: a credential ID is never in both tables, which each insert checks in the same
 * statement. The conditions that must hold under concurrent requests (first enrollment only while
 * none is active, never revoking below the minimum) are part of the write itself.
 */

import type { DatabaseAdapter } from '../../db/adapter';
import { chunkForBoundParameters, sqlPlaceholders } from '../../db/bound-parameters';
import { generateId, getCurrentTimestamp } from '../base';

export type AdminSecondFactorKind = 'webauthn_credential' | 'keyring_holder_key' | 'totp';

/** Active factors that must remain; a removal that would go below this is refused. */
export const ADMIN_SECOND_FACTOR_MINIMUM = 1;

/**
 * How long after an admin's window starts (account creation, or the migration for accounts that
 * already existed) a first second factor can be registered with a fresh passkey alone.
 */
export const ADMIN_SECOND_FACTOR_ENROLLMENT_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

export interface AdminSecondFactor {
  id: string;
  admin_user_id: string;
  kind: AdminSecondFactorKind;
  credential_id: string | null;
  holder_jkt: string | null;
  public_key: string | null;
  counter: number;
  transports: string[] | null;
  aaguid: string | null;
  backup_eligible: boolean | null;
  backup_state: boolean | null;
  label: string | null;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

export interface AdminWebAuthnSecondFactorInput {
  admin_user_id: string;
  credential_id: string;
  public_key: string;
  counter: number;
  transports?: string[];
  aaguid?: string | null;
  backup_eligible: boolean;
  backup_state: boolean;
  label?: string | null;
}

/**
 * An active TOTP factor with what verifying a code needs. Kept apart from `AdminSecondFactor` so
 * the encrypted secret is never part of an object that is listed, logged or sent to a client.
 */
export interface AdminTotpSecret {
  factor: AdminSecondFactor;
  secret_encrypted: string;
  secret_key_version: number;
  /** The newest 30-second step a code was accepted for, or null if none was yet. */
  last_used_time_step: number | null;
}

export interface AdminTotpSecondFactorInput {
  admin_user_id: string;
  /** The secret, already encrypted. */
  secret_encrypted: string;
  secret_key_version: number;
  /** The step of the code that proved the admin holds the secret (it cannot be used again). */
  time_step: number;
  label?: string | null;
}

export type AdminSecondFactorInsertResult =
  | { inserted: true; factor: AdminSecondFactor }
  | {
      inserted: false;
      reason:
        | 'already_enrolled'
        | 'enrollment_closed'
        | 'credential_in_use'
        | 'kind_in_use'
        | 'approval_revoked'
        | 'session_ended';
    };

export type AdminSecondFactorRevokeResult =
  | { revoked: true }
  | { revoked: false; reason: 'not_found' | 'minimum_reached' };

const SECOND_FACTOR_ROLES_SQL =
  "factor_role IN ('second_factor_webauthn', 'second_factor_keyring', 'second_factor_totp')";

const ACTIVE_SECOND_FACTOR_SQL = `${SECOND_FACTOR_ROLES_SQL} AND status = 'active' AND revoked_at IS NULL`;

const ACTIVE_COUNT_SQL = `(SELECT COUNT(*) FROM admin_credentials
  WHERE admin_user_id = ? AND ${ACTIVE_SECOND_FACTOR_SQL})`;

/**
 * The condition for a first registration without L2 (`firstOnly`). Either the one-time window
 * after the account was created, while the admin has never had a factor (a revoked one counts),
 * or the re-enrolment window the last-resort recovery opened, while no factor is active (the
 * revoked ones stay). Params: firstOnly flag, admin, admin, grace length, now, admin, admin, now.
 */
const FIRST_ONLY_SQL = `(? = 0 OR (
  (NOT EXISTS (SELECT 1 FROM admin_credentials WHERE admin_user_id = ? AND ${SECOND_FACTOR_ROLES_SQL})
    AND EXISTS (
      SELECT 1 FROM admin_users
       WHERE id = ? AND COALESCE(second_factor_grace_started_at, created_at) + ? > ?
    ))
  OR (NOT EXISTS (
      SELECT 1 FROM admin_credentials WHERE admin_user_id = ? AND ${ACTIVE_SECOND_FACTOR_SQL}
    )
    AND EXISTS (
      SELECT 1 FROM admin_users WHERE id = ? AND second_factor_reenroll_until > ?
    ))
))`;

function kindToFactorRole(kind: string): string {
  if (kind === 'keyring_holder_key') return 'second_factor_keyring';
  if (kind === 'totp') return 'second_factor_totp';
  if (kind === 'webauthn_credential') return 'second_factor_webauthn';
  return kind;
}

function kindOf(value: unknown): AdminSecondFactorKind {
  if (value === 'second_factor_keyring' || value === 'keyring_holder_key') {
    return 'keyring_holder_key';
  }
  if (value === 'second_factor_totp' || value === 'totp') {
    return 'totp';
  }
  return 'webauthn_credential';
}

function firstOnlyParams(firstOnly: boolean, adminUserId: string, now: number): unknown[] {
  return [
    firstOnly ? 1 : 0,
    adminUserId,
    adminUserId,
    ADMIN_SECOND_FACTOR_ENROLLMENT_GRACE_MS,
    now,
    adminUserId,
    adminUserId,
    now,
  ];
}

/** When a session is named, it must still be the admin's and unexpired. */
const SESSION_ALIVE_SQL = `(CAST(? AS TEXT) IS NULL OR EXISTS (
  SELECT 1 FROM admin_sessions WHERE id = ? AND admin_user_id = ? AND expires_at > ?
))`;

function sessionAliveParams(
  sessionId: string | undefined,
  adminUserId: string,
  now: number
): unknown[] {
  return [sessionId ?? null, sessionId ?? null, adminUserId, now];
}

/**
 * Close the re-enrolment window once a factor was written (the INSERT before it in the same
 * batch): the window serves one registration. Params: admin, new factor id.
 */
const CONSUME_REENROLL_WINDOW_SQL = `UPDATE admin_users SET second_factor_reenroll_until = NULL
  WHERE id = ? AND second_factor_reenroll_until IS NOT NULL
    AND EXISTS (SELECT 1 FROM admin_credentials WHERE id = ? AND ${SECOND_FACTOR_ROLES_SQL})`;

/** What the last-resort recovery did to the admin's account. */
export interface AdminSecondFactorLastResortResult {
  revokedFactorIds: string[];
  endedSessions: number;
  cancelledRecoveryIds: string[];
  reenrollUntil: number;
}

export class AdminSecondFactorRepository {
  constructor(private readonly adapter: DatabaseAdapter) {}

  /** When the admin's one-time first-enrollment window closes, or null for an unknown admin. */
  async getEnrollmentGraceEndsAt(adminUserId: string): Promise<number | null> {
    const row = await this.adapter.queryOne<{
      created_at: number;
      second_factor_grace_started_at: number | null;
    }>('SELECT created_at, second_factor_grace_started_at FROM admin_users WHERE id = ?', [
      adminUserId,
    ]);
    if (!row) return null;
    const startedAt = row.second_factor_grace_started_at ?? row.created_at;
    return Number(startedAt) + ADMIN_SECOND_FACTOR_ENROLLMENT_GRACE_MS;
  }

  /**
   * Until when (ms) the re-enrolment window the last-resort recovery opened lasts, or null when
   * none is open (never opened, used, or for an unknown admin).
   */
  async getReenrollWindowEndsAt(adminUserId: string, now: number): Promise<number | null> {
    const row = await this.adapter.queryOne<{ second_factor_reenroll_until: number | null }>(
      'SELECT second_factor_reenroll_until FROM admin_users WHERE id = ?',
      [adminUserId]
    );
    const until = row?.second_factor_reenroll_until;
    return until !== null && until !== undefined && Number(until) > now ? Number(until) : null;
  }

  async listByUser(adminUserId: string): Promise<AdminSecondFactor[]> {
    const rows = await this.adapter.query<Record<string, unknown>>(
      `SELECT * FROM admin_credentials
        WHERE admin_user_id = ? AND ${SECOND_FACTOR_ROLES_SQL}
        ORDER BY created_at DESC`,
      [adminUserId]
    );
    return rows.map((row) => this.rowToFactor(row));
  }

  async listActiveByUser(adminUserId: string): Promise<AdminSecondFactor[]> {
    const rows = await this.adapter.query<Record<string, unknown>>(
      `SELECT * FROM admin_credentials
        WHERE admin_user_id = ? AND ${ACTIVE_SECOND_FACTOR_SQL}
        ORDER BY created_at DESC`,
      [adminUserId]
    );
    return rows.map((row) => this.rowToFactor(row));
  }

  /**
   * The kinds of active second factor each of these admins has. An admin with none is not in the
   * map.
   */
  async listActiveKindsByUsers(
    adminUserIds: readonly string[]
  ): Promise<Map<string, AdminSecondFactorKind[]>> {
    const kinds = new Map<string, AdminSecondFactorKind[]>();
    for (const ids of chunkForBoundParameters([...new Set(adminUserIds)])) {
      const rows = await this.adapter.query<{ admin_user_id: string; factor_role: string }>(
        `SELECT DISTINCT admin_user_id, factor_role FROM admin_credentials
          WHERE admin_user_id IN (${sqlPlaceholders(ids.length)}) AND ${ACTIVE_SECOND_FACTOR_SQL}`,
        ids
      );
      for (const row of rows) {
        const known = kinds.get(row.admin_user_id) ?? [];
        known.push(kindOf(row.factor_role));
        kinds.set(row.admin_user_id, known);
      }
    }
    return kinds;
  }

  async findActiveByCredentialId(credentialId: string): Promise<AdminSecondFactor | null> {
    const row = await this.adapter.queryOne<Record<string, unknown>>(
      `SELECT * FROM admin_credentials
        WHERE credential_id = ? AND factor_role = 'second_factor_webauthn'
          AND status = 'active' AND revoked_at IS NULL`,
      [credentialId]
    );
    return row ? this.rowToFactor(row) : null;
  }

  /** Whether the admin has ever registered a second factor (revoked ones included). */
  async hasEverEnrolled(adminUserId: string): Promise<boolean> {
    const row = await this.adapter.queryOne<{ found: number }>(
      `SELECT 1 AS found FROM admin_credentials
        WHERE admin_user_id = ? AND ${SECOND_FACTOR_ROLES_SQL} LIMIT 1`,
      [adminUserId]
    );
    return row !== null;
  }

  async isActive(adminUserId: string, id: string): Promise<boolean> {
    const row = await this.adapter.queryOne<{ id: string }>(
      `SELECT id FROM admin_credentials
        WHERE id = ? AND admin_user_id = ? AND ${ACTIVE_SECOND_FACTOR_SQL}`,
      [id, adminUserId]
    );
    return row !== null;
  }

  /**
   * Register a WebAuthn credential as a second factor. With `firstOnly`, the row is written only
   * while the admin has never had a factor (a revoked one counts: once another administrator
   * revokes the last key, a new one comes through recovery, not as a first enrollment again) and
   * their first-enrollment window is still open, or while none is active inside the re-enrolment
   * window the last-resort recovery opened. So two concurrent first enrollments register one and
   * a challenge issued before the window closed cannot be used after it. Any registration closes
   * the re-enrolment window in the same batch. A credential already registered as a sign-in passkey, or as any
   * second factor (revoked ones included), is refused.
   */
  async insertWebAuthn(
    input: AdminWebAuthnSecondFactorInput,
    options: {
      firstOnly: boolean;
      /** As for insertKeyringHolderKey: the approval is checked in the INSERT itself. */
      approvedBy?: { factorId: string; sessionId: string };
      /** As for insertKeyringHolderKey: the registering session must still be the admin's. */
      sessionId?: string;
      now?: number;
    }
  ): Promise<AdminSecondFactorInsertResult> {
    const id = generateId();
    const now = options.now ?? getCurrentTimestamp();
    const approval = options.approvedBy ?? null;
    const result = await this.insertConsumingWindow(
      input.admin_user_id,
      id,
      `INSERT INTO admin_credentials (
         id, tenant_id, admin_user_id, factor_role, status,
         credential_id, public_key, counter, transports_json, aaguid,
         backup_eligible, backup_state, device_name, created_at, updated_at
       )
       SELECT ?,
              COALESCE((SELECT tenant_id FROM admin_users WHERE id = ?), 'default'),
              ?, 'second_factor_webauthn', 'active',
              ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM admin_credentials WHERE credential_id = ?)
         AND (CAST(? AS TEXT) IS NULL OR (EXISTS (
           SELECT 1 FROM admin_credentials WHERE id = ? AND admin_user_id = ? AND ${ACTIVE_SECOND_FACTOR_SQL}
         ) AND EXISTS (
           SELECT 1 FROM admin_sessions WHERE id = ? AND admin_user_id = ? AND second_factor_id = ?
         )))
         AND ${FIRST_ONLY_SQL}
         AND ${SESSION_ALIVE_SQL}`,
      [
        id,
        input.admin_user_id,
        input.admin_user_id,
        input.credential_id,
        input.public_key,
        input.counter,
        input.transports && input.transports.length > 0 ? JSON.stringify(input.transports) : null,
        input.aaguid ?? null,
        input.backup_eligible ? 1 : 0,
        input.backup_state ? 1 : 0,
        input.label ?? null,
        now,
        now,
        input.credential_id,
        approval ? approval.factorId : null,
        approval?.factorId ?? null,
        input.admin_user_id,
        approval?.sessionId ?? null,
        input.admin_user_id,
        approval?.factorId ?? null,
        ...firstOnlyParams(options.firstOnly, input.admin_user_id, now),
        ...sessionAliveParams(options.sessionId, input.admin_user_id, now),
      ]
    );
    if (result.rowsAffected === 0) {
      const inUse = await this.adapter.queryOne<{ found: number }>(
        'SELECT 1 AS found FROM admin_credentials WHERE credential_id = ? LIMIT 1',
        [input.credential_id]
      );
      if (inUse) return { inserted: false, reason: 'credential_in_use' };
      if (approval) return { inserted: false, reason: 'approval_revoked' };
      if (
        options.sessionId &&
        !(await this.sessionAlive(input.admin_user_id, options.sessionId, now))
      )
        return { inserted: false, reason: 'session_ended' };
      const active = await this.listActiveByUser(input.admin_user_id);
      return {
        inserted: false,
        reason: active.length > 0 ? 'already_enrolled' : 'enrollment_closed',
      };
    }
    return {
      inserted: true,
      factor: {
        id,
        admin_user_id: input.admin_user_id,
        kind: 'webauthn_credential',
        credential_id: input.credential_id,
        holder_jkt: null,
        public_key: input.public_key,
        counter: input.counter,
        transports: input.transports && input.transports.length > 0 ? input.transports : null,
        aaguid: input.aaguid ?? null,
        backup_eligible: input.backup_eligible,
        backup_state: input.backup_state,
        label: input.label ?? null,
        created_at: now,
        last_used_at: null,
        revoked_at: null,
      },
    };
  }

  /**
   * Register the holder key of the admin's Keyring credential as a second factor, after a
   * presentation proved possession of it. `firstOnly` follows the same rules as for WebAuthn
   * keys. A holder key registered before (revoked ones included) is refused: revoked factors are
   * never brought back.
   */
  async insertKeyringHolderKey(
    input: { admin_user_id: string; holder_jkt: string; label?: string | null },
    options: {
      firstOnly: boolean;
      /**
       * The factor that approved the registration (the receipt's second factor) and the session
       * that verified it: the row is written only while that factor is still active and still
       * the session's evidence, in the same statement, so a revocation in between wins.
       */
      approvedBy?: { factorId: string; sessionId: string };
      /**
       * The session registering the key: the row is written only while it is still the admin's
       * and unexpired, so a registration in flight when the last-resort recovery ended every
       * session cannot use the window it opened.
       */
      sessionId?: string;
      now?: number;
    }
  ): Promise<AdminSecondFactorInsertResult> {
    const id = generateId();
    const now = options.now ?? getCurrentTimestamp();
    const approval = options.approvedBy ?? null;
    const result = await this.insertConsumingWindow(
      input.admin_user_id,
      id,
      `INSERT INTO admin_credentials (
         id, tenant_id, admin_user_id, factor_role, status,
         holder_jkt, device_name, created_at, updated_at
       )
       SELECT ?,
              COALESCE((SELECT tenant_id FROM admin_users WHERE id = ?), 'default'),
              ?, 'second_factor_keyring', 'active',
              ?, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM admin_credentials WHERE holder_jkt = ?)
         AND (CAST(? AS TEXT) IS NULL OR (EXISTS (
           SELECT 1 FROM admin_credentials WHERE id = ? AND admin_user_id = ? AND ${ACTIVE_SECOND_FACTOR_SQL}
         ) AND EXISTS (
           SELECT 1 FROM admin_sessions WHERE id = ? AND admin_user_id = ? AND second_factor_id = ?
         )))
         AND ${FIRST_ONLY_SQL}
         AND ${SESSION_ALIVE_SQL}`,
      [
        id,
        input.admin_user_id,
        input.admin_user_id,
        input.holder_jkt,
        input.label ?? null,
        now,
        now,
        input.holder_jkt,
        approval ? approval.factorId : null,
        approval?.factorId ?? null,
        input.admin_user_id,
        approval?.sessionId ?? null,
        input.admin_user_id,
        approval?.factorId ?? null,
        ...firstOnlyParams(options.firstOnly, input.admin_user_id, now),
        ...sessionAliveParams(options.sessionId, input.admin_user_id, now),
      ]
    );
    if (result.rowsAffected === 0) {
      const inUse = await this.adapter.queryOne<{ found: number }>(
        'SELECT 1 AS found FROM admin_credentials WHERE holder_jkt = ? LIMIT 1',
        [input.holder_jkt]
      );
      if (inUse) return { inserted: false, reason: 'credential_in_use' };
      if (approval) return { inserted: false, reason: 'approval_revoked' };
      if (
        options.sessionId &&
        !(await this.sessionAlive(input.admin_user_id, options.sessionId, now))
      )
        return { inserted: false, reason: 'session_ended' };
      const active = await this.listActiveByUser(input.admin_user_id);
      return {
        inserted: false,
        reason: active.length > 0 ? 'already_enrolled' : 'enrollment_closed',
      };
    }
    return {
      inserted: true,
      factor: {
        id,
        admin_user_id: input.admin_user_id,
        kind: 'keyring_holder_key',
        credential_id: null,
        holder_jkt: input.holder_jkt,
        public_key: null,
        counter: 0,
        transports: null,
        aaguid: null,
        backup_eligible: null,
        backup_state: null,
        label: input.label ?? null,
        created_at: now,
        last_used_at: null,
        revoked_at: null,
      },
    };
  }

  /**
   * Register an authenticator-app secret as a second factor, after a code from it was verified.
   * `firstOnly`, `approvedBy` and `sessionId` follow the same rules as for the other kinds. An
   * admin has at most one active TOTP factor: a second is refused (`kind_in_use`), so replacing
   * the secret means removing the old one first.
   */
  async insertTotp(
    input: AdminTotpSecondFactorInput,
    options: {
      firstOnly: boolean;
      approvedBy?: { factorId: string; sessionId: string };
      sessionId?: string;
      now?: number;
    }
  ): Promise<AdminSecondFactorInsertResult> {
    const id = generateId();
    const now = options.now ?? getCurrentTimestamp();
    const approval = options.approvedBy ?? null;
    const result = await this.insertConsumingWindow(
      input.admin_user_id,
      id,
      `INSERT INTO admin_credentials (
         id, tenant_id, admin_user_id, factor_role, status,
         totp_secret_encrypted, secret_key_version, last_used_time_step,
         device_name, created_at, updated_at, last_used_at
       )
       SELECT ?,
              COALESCE((SELECT tenant_id FROM admin_users WHERE id = ?), 'default'),
              ?, 'second_factor_totp', 'active',
              ?, ?, ?, ?, ?, ?, ?
       WHERE NOT EXISTS (
           SELECT 1 FROM admin_credentials
            WHERE admin_user_id = ? AND factor_role = 'second_factor_totp'
              AND status = 'active' AND revoked_at IS NULL
         )
         AND (CAST(? AS TEXT) IS NULL OR (EXISTS (
           SELECT 1 FROM admin_credentials WHERE id = ? AND admin_user_id = ? AND ${ACTIVE_SECOND_FACTOR_SQL}
         ) AND EXISTS (
           SELECT 1 FROM admin_sessions WHERE id = ? AND admin_user_id = ? AND second_factor_id = ?
         )))
         AND ${FIRST_ONLY_SQL}
         AND ${SESSION_ALIVE_SQL}`,
      [
        id,
        input.admin_user_id,
        input.admin_user_id,
        input.secret_encrypted,
        input.secret_key_version,
        input.time_step,
        input.label ?? null,
        now,
        now,
        now,
        input.admin_user_id,
        approval ? approval.factorId : null,
        approval?.factorId ?? null,
        input.admin_user_id,
        approval?.sessionId ?? null,
        input.admin_user_id,
        approval?.factorId ?? null,
        ...firstOnlyParams(options.firstOnly, input.admin_user_id, now),
        ...sessionAliveParams(options.sessionId, input.admin_user_id, now),
      ]
    );
    if (result.rowsAffected === 0) {
      const existing = await this.adapter.queryOne<{ found: number }>(
        `SELECT 1 AS found FROM admin_credentials
          WHERE admin_user_id = ? AND factor_role = 'second_factor_totp'
            AND status = 'active' AND revoked_at IS NULL LIMIT 1`,
        [input.admin_user_id]
      );
      if (existing) return { inserted: false, reason: 'kind_in_use' };
      if (approval) return { inserted: false, reason: 'approval_revoked' };
      if (
        options.sessionId &&
        !(await this.sessionAlive(input.admin_user_id, options.sessionId, now))
      )
        return { inserted: false, reason: 'session_ended' };
      const active = await this.listActiveByUser(input.admin_user_id);
      return {
        inserted: false,
        reason: active.length > 0 ? 'already_enrolled' : 'enrollment_closed',
      };
    }
    return {
      inserted: true,
      factor: {
        id,
        admin_user_id: input.admin_user_id,
        kind: 'totp',
        credential_id: null,
        holder_jkt: null,
        public_key: null,
        counter: 0,
        transports: null,
        aaguid: null,
        backup_eligible: null,
        backup_state: null,
        label: input.label ?? null,
        created_at: now,
        last_used_at: now,
        revoked_at: null,
      },
    };
  }

  /** The admin's active TOTP factors with their encrypted secrets, newest first. */
  async listActiveTotpSecrets(adminUserId: string): Promise<AdminTotpSecret[]> {
    const rows = await this.adapter.query<Record<string, unknown>>(
      `SELECT * FROM admin_credentials
        WHERE admin_user_id = ? AND factor_role = 'second_factor_totp'
          AND status = 'active' AND revoked_at IS NULL
          AND totp_secret_encrypted IS NOT NULL AND secret_key_version IS NOT NULL
        ORDER BY created_at DESC`,
      [adminUserId]
    );
    return rows.map((row) => ({
      factor: this.rowToFactor(row),
      secret_encrypted: String(row.totp_secret_encrypted),
      secret_key_version: Number(row.secret_key_version),
      last_used_time_step:
        row.last_used_time_step !== null && row.last_used_time_step !== undefined
          ? Number(row.last_used_time_step)
          : null,
    }));
  }

  /**
   * Record a verified TOTP code: the step it was for and the time. The row is updated only while
   * no code for this step or a later one was accepted and the factor is still active, so one code
   * verifies once even when two requests carry it at the same moment.
   *
   * @returns False when the code was already used (or the factor was revoked)
   */
  async recordTotpUse(id: string, use: { timeStep: number; usedAt: number }): Promise<boolean> {
    const result = await this.adapter.execute(
      `UPDATE admin_credentials
          SET last_used_time_step = ?, last_used_at = ?, updated_at = ?
        WHERE id = ? AND factor_role = 'second_factor_totp'
          AND status = 'active' AND revoked_at IS NULL
          AND (last_used_time_step IS NULL OR last_used_time_step < ?)`,
      [use.timeStep, use.usedAt, use.usedAt, id, use.timeStep]
    );
    return result.rowsAffected > 0;
  }

  /** The admin's factor when it is active (its kind tells which policy strength it counts as). */
  async findActive(adminUserId: string, id: string): Promise<AdminSecondFactor | null> {
    const row = await this.adapter.queryOne<Record<string, unknown>>(
      `SELECT * FROM admin_credentials
        WHERE id = ? AND admin_user_id = ? AND ${ACTIVE_SECOND_FACTOR_SQL}`,
      [id, adminUserId]
    );
    return row ? this.rowToFactor(row) : null;
  }

  /** The admin's active Keyring factor with this holder key, or null. */
  async findActiveKeyringFactor(
    adminUserId: string,
    holderJkt: string
  ): Promise<AdminSecondFactor | null> {
    const row = await this.adapter.queryOne<Record<string, unknown>>(
      `SELECT * FROM admin_credentials
        WHERE admin_user_id = ? AND holder_jkt = ? AND factor_role = 'second_factor_keyring'
          AND status = 'active' AND revoked_at IS NULL`,
      [adminUserId, holderJkt]
    );
    return row ? this.rowToFactor(row) : null;
  }

  /**
   * Revoke the admin's Keyring factor with this holder key, when its credential was revoked: the
   * key can no longer be presented, and evidence it gave sessions (and receipts resting on it)
   * must stop counting at once. Not bound by the minimum, like an administrator's revocation.
   */
  async revokeKeyringHolderKey(adminUserId: string, holderJkt: string): Promise<boolean> {
    const factor = await this.findActiveKeyringFactor(adminUserId, holderJkt);
    if (!factor) return false;
    return this.revokeByAdmin(adminUserId, factor.id);
  }

  /**
   * The last-resort recovery (Cloudflare authority, through the setup tool): revoke every active
   * factor of the admin (the rows stay, so none can be registered again), end all their sessions
   * (with them every step-up requirement, receipt and Keyring presentation bound to a session),
   * cancel any open recovery request (it would otherwise replace the factor registered next), and
   * open the re-enrolment window until `reenrollUntil`. One batch: all of it or none.
   */
  async revokeAllForLastResort(
    adminUserId: string,
    input: { reenrollUntil: number; actorId: string; now?: number }
  ): Promise<AdminSecondFactorLastResortResult> {
    const now = input.now ?? getCurrentTimestamp();
    const [, , sessions] = await this.adapter.batch([
      {
        sql: 'UPDATE admin_users SET second_factor_reenroll_until = ?, updated_at = ? WHERE id = ?',
        params: [input.reenrollUntil, now, adminUserId],
      },
      {
        sql: `UPDATE admin_credentials SET status = 'revoked', revoked_at = ?, updated_at = ?
          WHERE admin_user_id = ? AND ${ACTIVE_SECOND_FACTOR_SQL}`,
        params: [now, now, adminUserId],
      },
      {
        sql: 'DELETE FROM admin_sessions WHERE admin_user_id = ?',
        params: [adminUserId],
      },
      {
        sql: `UPDATE admin_second_factor_recoveries
          SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?, cancel_reason = 'last_resort'
          WHERE admin_user_id = ? AND status = 'pending'`,
        params: [now, input.actorId, adminUserId],
      },
    ]);
    const revoked = await this.adapter.query<{ id: string }>(
      `SELECT id FROM admin_credentials
        WHERE admin_user_id = ? AND ${SECOND_FACTOR_ROLES_SQL}
          AND status = 'revoked' AND revoked_at = ?
        ORDER BY id`,
      [adminUserId, now]
    );
    const cancelled = await this.adapter.query<{ id: string }>(
      `SELECT id FROM admin_second_factor_recoveries
        WHERE admin_user_id = ? AND status = 'cancelled' AND cancel_reason = 'last_resort'
          AND cancelled_at = ? ORDER BY id`,
      [adminUserId, now]
    );
    return {
      revokedFactorIds: revoked.map((row) => String(row.id)),
      endedSessions: sessions?.rowsAffected ?? 0,
      cancelledRecoveryIds: cancelled.map((row) => String(row.id)),
      reenrollUntil: input.reenrollUntil,
    };
  }

  /** Mark a factor used now (Keyring factors have no counter). */
  async touch(id: string, usedAt: number): Promise<boolean> {
    const result = await this.adapter.execute(
      `UPDATE admin_credentials SET last_used_at = ?, updated_at = ?
        WHERE id = ? AND ${ACTIVE_SECOND_FACTOR_SQL}`,
      [usedAt, usedAt, id]
    );
    return result.rowsAffected > 0;
  }

  /**
   * Record a verified use: the new signature counter, the backup state and the time. The row is
   * updated only if its counter is still the one the assertion was verified against and the
   * factor is still active, so two concurrent uses cannot move the counter backwards.
   *
   * @returns False when another use or a revocation got there first
   */
  async recordUse(
    id: string,
    use: { expectedCounter: number; counter: number; backupState: boolean; usedAt: number }
  ): Promise<boolean> {
    const result = await this.adapter.execute(
      `UPDATE admin_credentials
          SET counter = ?, backup_state = ?, last_used_at = ?, updated_at = ?
        WHERE id = ? AND factor_role = 'second_factor_webauthn'
          AND status = 'active' AND revoked_at IS NULL AND counter = ?`,
      [use.counter, use.backupState ? 1 : 0, use.usedAt, use.usedAt, id, use.expectedCounter]
    );
    return result.rowsAffected > 0;
  }

  /**
   * Revoke one of the admin's factors unless that would leave fewer than the minimum active.
   * The count is checked in the same statement, so concurrent removals cannot both pass it.
   * Sessions that verified the factor lose that evidence in the same batch.
   */
  async revoke(
    adminUserId: string,
    id: string,
    options: { countedKinds?: readonly string[] } = {}
  ): Promise<AdminSecondFactorRevokeResult> {
    const now = getCurrentTimestamp();
    // The minimum counts every active factor, or with `countedKinds` only those of kinds that
    // still satisfy L2 under the tenant's policy: a factor of a kind the tenant no longer allows
    // may always be removed, but the last one that counts may not (it would leave no way to L2).
    const countedRoles = options.countedKinds?.map(kindToFactorRole);
    const marks = (countedRoles ?? []).map(() => '?').join(', ');
    const minimumSql =
      countedRoles === undefined
        ? `AND ${ACTIVE_COUNT_SQL} > ?`
        : countedRoles.length === 0
          ? ''
          : `AND (factor_role NOT IN (${marks}) OR (SELECT COUNT(*) FROM admin_credentials
              WHERE admin_user_id = ? AND status = 'active' AND revoked_at IS NULL AND factor_role IN (${marks})) > ?)`;
    const minimumParams =
      countedRoles === undefined
        ? [adminUserId, ADMIN_SECOND_FACTOR_MINIMUM]
        : countedRoles.length === 0
          ? []
          : [...countedRoles, adminUserId, ...countedRoles, ADMIN_SECOND_FACTOR_MINIMUM];
    const [revoke] = await this.adapter.batch([
      {
        sql: `UPDATE admin_credentials SET status = 'revoked', revoked_at = ?, updated_at = ?
          WHERE id = ? AND admin_user_id = ? AND ${ACTIVE_SECOND_FACTOR_SQL}
            ${minimumSql}`,
        params: [now, now, id, adminUserId, ...minimumParams],
      },
      {
        // Narrowed by admin so the admin_user_id index is used rather than a table scan.
        sql: `UPDATE admin_sessions SET second_factor_id = NULL, second_factor_verified_at = NULL
          WHERE admin_user_id = ? AND second_factor_id = ?
            AND EXISTS (
              SELECT 1 FROM admin_credentials
               WHERE id = ? AND status = 'revoked' AND revoked_at IS NOT NULL
            )`,
        params: [adminUserId, id, id],
      },
    ]);
    if (revoke && revoke.rowsAffected > 0) {
      return { revoked: true };
    }
    const active = await this.isActive(adminUserId, id);
    return { revoked: false, reason: active ? 'minimum_reached' : 'not_found' };
  }

  /**
   * Revoke one of an admin's factors on another administrator's decision (a lost or compromised
   * key). Not held to the minimum: an admin left with none recovers through the waiting period.
   * Sessions that verified the factor lose that evidence in the same batch.
   *
   * @returns False when the factor is not the admin's or was revoked already
   */
  async revokeByAdmin(adminUserId: string, id: string): Promise<boolean> {
    const now = getCurrentTimestamp();
    const [revoke] = await this.adapter.batch([
      {
        sql: `UPDATE admin_credentials SET status = 'revoked', revoked_at = ?, updated_at = ?
          WHERE id = ? AND admin_user_id = ? AND ${ACTIVE_SECOND_FACTOR_SQL}`,
        params: [now, now, id, adminUserId],
      },
      {
        sql: `UPDATE admin_sessions SET second_factor_id = NULL, second_factor_verified_at = NULL
          WHERE admin_user_id = ? AND second_factor_id = ?
            AND EXISTS (
              SELECT 1 FROM admin_credentials
               WHERE id = ? AND status = 'revoked' AND revoked_at IS NOT NULL
            )`,
        params: [adminUserId, id, id],
      },
    ]);
    return (revoke?.rowsAffected ?? 0) > 0;
  }

  /**
   * Run a factor INSERT and, in the same batch, close the admin's re-enrolment window if the row
   * was written: whichever way a factor is registered, the window does not outlive it.
   */
  private async insertConsumingWindow(
    adminUserId: string,
    factorId: string,
    sql: string,
    params: unknown[]
  ): Promise<{ rowsAffected: number }> {
    const [insert] = await this.adapter.batch([
      { sql, params },
      { sql: CONSUME_REENROLL_WINDOW_SQL, params: [adminUserId, factorId] },
    ]);
    return { rowsAffected: insert?.rowsAffected ?? 0 };
  }

  private async sessionAlive(adminUserId: string, sessionId: string, now: number) {
    const row = await this.adapter.queryOne<{ id: string }>(
      'SELECT id FROM admin_sessions WHERE id = ? AND admin_user_id = ? AND expires_at > ?',
      [sessionId, adminUserId, now]
    );
    return row !== null;
  }

  private rowToFactor(row: Record<string, unknown>): AdminSecondFactor {
    const flag = (value: unknown): boolean | null =>
      value === null || value === undefined ? null : Number(value) === 1;
    let transports: string[] | null = null;
    if (typeof row.transports_json === 'string') {
      try {
        const parsed: unknown = JSON.parse(row.transports_json);
        transports = Array.isArray(parsed)
          ? parsed.filter((item): item is string => typeof item === 'string')
          : null;
      } catch {
        transports = null;
      }
    }
    return {
      id: String(row.id),
      admin_user_id: String(row.admin_user_id),
      kind: kindOf(row.factor_role ?? row.kind),
      credential_id: typeof row.credential_id === 'string' ? row.credential_id : null,
      holder_jkt: typeof row.holder_jkt === 'string' ? row.holder_jkt : null,
      public_key: typeof row.public_key === 'string' ? row.public_key : null,
      counter: Number(row.counter ?? 0),
      transports,
      aaguid: typeof row.aaguid === 'string' ? row.aaguid : null,
      backup_eligible: flag(row.backup_eligible),
      backup_state: flag(row.backup_state),
      label:
        typeof row.device_name === 'string'
          ? row.device_name
          : typeof row.label === 'string'
            ? row.label
            : null,
      created_at: Number(row.created_at),
      last_used_at:
        row.last_used_at !== null && row.last_used_at !== undefined
          ? Number(row.last_used_at)
          : null,
      revoked_at:
        row.revoked_at !== null && row.revoked_at !== undefined ? Number(row.revoked_at) : null,
    };
  }
}
