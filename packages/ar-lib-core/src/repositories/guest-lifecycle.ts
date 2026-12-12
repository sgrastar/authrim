import type { DatabaseAdapter, PreparedStatement } from '../db/adapter';
import {
  parseGuestDeletionReceiptV2,
  parseGuestPhysicalPinV2,
  guestErasureBoundaryId,
  guestDirectoryRemovalOperationPrefix,
  sameGuestRouteProjection,
} from '../services/guest-deletion-receipt';
export * from '../services/guest-deletion-receipt';
export * from '../services/guest-deletion-progress';
export * from '../services/guest-erasure-backend';
export * from '../services/guest-core-erasure-admission';
import { createGuestCoreErasureAdmissionGuard } from '../services/guest-core-erasure-admission';
import { assertGuestErasureBackend } from '../services/guest-erasure-backend';
import {
  parseGuestDeletionProgress,
  guestDeletionReceiptDigest,
  GUEST_DELETION_STAGES,
} from '../services/guest-deletion-progress';
import {
  validateAccountDirectoryRemovalPublication,
  accountDirectoryRemovalOutboxId,
  type AccountDirectoryRemovalPublication,
} from '../services/lookup-directory/publication';
import { getGuestDeletionDueAt, type GuestLifecyclePhase } from '../services/guest-lifecycle';
import { parseTotpBackupCodesJson } from './core/totp-credential';
import { nextAccountWebhookTimestampMs } from './identity/canonical-identity';
export { parseTotpBackupCodesJson };

export interface GuestDeviceEntry {
  id: string;
  resume_credential_hash: string;
  expires_at: number | null;
  created_at: number;
  last_used_at: number;
  is_active: 0 | 1;
}

export interface GuestAccountUpgradeEntry {
  id: string;
  guest_user_id: string;
  upgraded_user_id: string;
  upgrade_method: string;
  provider_id: string | null;
  preserve_sub: 0 | 1;
  upgraded_at: number;
  data_migrated: 0 | 1;
}

export interface GuestDeletionAuditPayload {
  actor_user_id: string;
  ip_address: string;
  user_agent: string;
  metadata_json: string;
}

export function serializeGuestDeletionAuditPayload(input: GuestDeletionAuditPayload): string {
  return JSON.stringify({
    actor_user_id: input.actor_user_id,
    ip_address: input.ip_address,
    user_agent: input.user_agent,
    metadata_json: input.metadata_json,
  });
}

export function parseGuestDeletionAuditPayload(
  payloadJson: string | null | undefined
): GuestDeletionAuditPayload | null {
  if (typeof payloadJson !== 'string' || !payloadJson) return null;
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.actor_user_id !== 'string' ||
      typeof record.ip_address !== 'string' ||
      typeof record.user_agent !== 'string' ||
      typeof record.metadata_json !== 'string'
    ) {
      return null;
    }
    return {
      actor_user_id: record.actor_user_id,
      ip_address: record.ip_address,
      user_agent: record.user_agent,
      metadata_json: record.metadata_json,
    };
  } catch {
    return null;
  }
}

export function parseGuestDevicesJson(
  devicesJson: string | null | undefined,
  fallback?: {
    primary_device_id?: string | null;
    primary_resume_credential_hash?: string | null;
    created_at?: number | string | null;
    updated_at?: number | string | null;
  }
): GuestDeviceEntry[] {
  const result: GuestDeviceEntry[] = [];
  if (typeof devicesJson === 'string' && devicesJson.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(devicesJson);
    } catch {
      throw new Error('guest_lifecycle_storage_invalid');
    }
    if (!Array.isArray(parsed)) {
      throw new Error('guest_lifecycle_storage_invalid');
    }
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new Error('guest_lifecycle_storage_invalid');
      }
      const entry = item as Record<string, unknown>;
      if (typeof entry.id !== 'string' || !entry.id) {
        throw new Error('guest_lifecycle_storage_invalid');
      }
      const hash =
        typeof entry.resume_credential_hash === 'string' ? entry.resume_credential_hash : '';
      const createdAt = lifecycleInteger(entry.created_at ?? 0, 0);
      const lastUsedAt = lifecycleInteger(entry.last_used_at ?? createdAt, 0);
      const expiresAt =
        entry.expires_at === null || entry.expires_at === undefined
          ? null
          : lifecycleInteger(entry.expires_at, 0);
      const activeRaw = entry.is_active;
      const isActive: 0 | 1 = activeRaw === 1 || activeRaw === true || activeRaw === '1' ? 1 : 0;
      result.push({
        id: entry.id,
        resume_credential_hash: hash,
        expires_at: expiresAt,
        created_at: createdAt,
        last_used_at: lastUsedAt,
        is_active: isActive,
      });
    }
  }
  if (
    result.length === 0 &&
    typeof fallback?.primary_device_id === 'string' &&
    fallback.primary_device_id &&
    typeof fallback.primary_resume_credential_hash === 'string' &&
    fallback.primary_resume_credential_hash
  ) {
    const createdAt =
      fallback.created_at !== null && fallback.created_at !== undefined
        ? lifecycleInteger(fallback.created_at, 0)
        : 0;
    const lastUsedAt =
      fallback.updated_at !== null && fallback.updated_at !== undefined
        ? lifecycleInteger(fallback.updated_at, 0)
        : createdAt;
    result.push({
      id: fallback.primary_device_id,
      resume_credential_hash: fallback.primary_resume_credential_hash,
      expires_at: null,
      created_at: createdAt,
      last_used_at: lastUsedAt,
      is_active: 1,
    });
  }
  return result;
}

export function derivePrimaryGuestDevice(devices: readonly GuestDeviceEntry[]): {
  primaryDeviceId: string | null;
  primaryResumeCredentialHash: string | null;
} {
  const active = devices.find((d) => d.is_active === 1 && d.resume_credential_hash.length > 0);
  if (active) {
    return {
      primaryDeviceId: active.id,
      primaryResumeCredentialHash: active.resume_credential_hash,
    };
  }
  return {
    primaryDeviceId: null,
    primaryResumeCredentialHash: null,
  };
}

export function parseGuestUpgradesJson(
  upgradesJson: string | null | undefined,
  fallback?: {
    user_id?: string;
    upgrade_operation_id?: string | null;
    upgraded_user_id?: string | null;
    upgrade_method?: string | null;
    upgrade_provider_id?: string | null;
    preserve_sub?: number | string | null;
    upgraded_at?: number | string | null;
    data_migrated?: number | string | null;
  }
): GuestAccountUpgradeEntry[] {
  const result: GuestAccountUpgradeEntry[] = [];
  if (typeof upgradesJson === 'string' && upgradesJson.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(upgradesJson);
    } catch {
      throw new Error('guest_lifecycle_storage_invalid');
    }
    if (!Array.isArray(parsed)) {
      throw new Error('guest_lifecycle_storage_invalid');
    }
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new Error('guest_lifecycle_storage_invalid');
      }
      const entry = item as Record<string, unknown>;
      if (
        typeof entry.id !== 'string' ||
        !entry.id ||
        typeof entry.guest_user_id !== 'string' ||
        typeof entry.upgraded_user_id !== 'string' ||
        typeof entry.upgrade_method !== 'string'
      ) {
        throw new Error('guest_lifecycle_storage_invalid');
      }
      result.push({
        id: entry.id,
        guest_user_id: entry.guest_user_id,
        upgraded_user_id: entry.upgraded_user_id,
        upgrade_method: entry.upgrade_method,
        provider_id: typeof entry.provider_id === 'string' ? entry.provider_id : null,
        preserve_sub:
          entry.preserve_sub === 0 || entry.preserve_sub === false || entry.preserve_sub === '0'
            ? 0
            : 1,
        upgraded_at: lifecycleInteger(entry.upgraded_at ?? 0, 0),
        data_migrated:
          entry.data_migrated === 1 || entry.data_migrated === true || entry.data_migrated === '1'
            ? 1
            : 0,
      });
    }
  }
  if (
    result.length === 0 &&
    typeof fallback?.user_id === 'string' &&
    fallback.user_id &&
    typeof fallback.upgraded_user_id === 'string' &&
    fallback.upgraded_user_id &&
    typeof fallback.upgrade_method === 'string' &&
    fallback.upgrade_method &&
    fallback.upgraded_at !== null &&
    fallback.upgraded_at !== undefined
  ) {
    result.push({
      id:
        typeof fallback.upgrade_operation_id === 'string' && fallback.upgrade_operation_id
          ? fallback.upgrade_operation_id
          : `upgrade:${fallback.user_id}`,
      guest_user_id: fallback.user_id,
      upgraded_user_id: fallback.upgraded_user_id,
      upgrade_method: fallback.upgrade_method,
      provider_id:
        typeof fallback.upgrade_provider_id === 'string' ? fallback.upgrade_provider_id : null,
      preserve_sub: Number(fallback.preserve_sub ?? 1) === 0 ? 0 : 1,
      upgraded_at: lifecycleInteger(fallback.upgraded_at, 0),
      data_migrated: Number(fallback.data_migrated ?? 0) === 1 ? 1 : 0,
    });
  }
  return result;
}

export interface GuestLifecycleRow {
  tenant_id: string;
  user_id: string;
  account_id?: string | null;
  client_id: string;
  phase: GuestLifecyclePhase;
  created_at: number;
  deletion_due_at: number | null;
  policy_version: string;
  retention_application_id: string | null;
  upgrade_hold_until: number | null;
  upgrade_operation_id: string | null;
  upgrade_admission_floor: number;
  upgraded_at: number | null;
  upgrade_finalized_at: number | null;
  upgraded_user_id?: string | null;
  upgrade_method?: string | null;
  upgrade_provider_id?: string | null;
  preserve_sub?: number;
  data_migrated?: number;
  primary_device_id?: string | null;
  primary_resume_credential_hash?: string | null;
  devices_json?: string;
  upgrades_json?: string;
  deletion_operation_id: string | null;
  deletion_route_json: string | null;
  deletion_started_at_ms: number | null;
  deleted_at: number | null;
  revision: number;
  updated_at: number;
}

function lifecycleInteger(value: unknown, minimum = 0): number {
  const parsed = typeof value === 'string' && /^[0-9]+$/u.test(value) ? Number(value) : value;
  if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed) || parsed < minimum)
    throw new Error('guest_lifecycle_storage_invalid');
  return parsed;
}
function normalizedLifecycle(row: GuestLifecycleRow): GuestLifecycleRow {
  const nullable = (value: unknown): number | null =>
    value === null || value === undefined ? null : lifecycleInteger(value);
  return {
    ...row,
    created_at: lifecycleInteger(row.created_at),
    deletion_due_at: nullable(row.deletion_due_at),
    upgrade_hold_until: nullable(row.upgrade_hold_until),
    upgrade_admission_floor: lifecycleInteger(row.upgrade_admission_floor),
    upgraded_at: nullable(row.upgraded_at),
    upgrade_finalized_at: nullable(row.upgrade_finalized_at),
    deletion_started_at_ms: nullable(row.deletion_started_at_ms),
    deleted_at: nullable(row.deleted_at),
    revision: lifecycleInteger(row.revision, 1),
    updated_at: lifecycleInteger(row.updated_at),
  };
}

const EPOCH_EXISTS_SQL = `EXISTS (
  SELECT 1 FROM core_coordination_state epoch
   WHERE epoch.scope_id = '__shard__'
     AND epoch.namespace = 'guest_mutation_epoch'
     AND epoch.state_key = 'singleton'
     AND epoch.epoch_or_version >= 0
)`;

function bumpGuestMutationEpochStatement(now: number): PreparedStatement {
  return {
    sql: `UPDATE core_coordination_state
             SET epoch_or_version = epoch_or_version + 1,
                 updated_at = CASE WHEN updated_at >= ? THEN updated_at + 1 ELSE ? END
           WHERE scope_id = '__shard__'
             AND namespace = 'guest_mutation_epoch'
             AND state_key = 'singleton'
             AND epoch_or_version >= 0`,
    params: [now, now],
  };
}

/** Each mutation is a single conditional statement or atomic batch, valid on D1 and PostgreSQL. */
export class GuestLifecycleRepository {
  private readonly assertErasureAdmission: () => Promise<void>;
  static parseDeletionRouteV2 = parseGuestDeletionReceiptV2;
  static parsePhysicalPinV2 = parseGuestPhysicalPinV2;
  constructor(
    private readonly db: DatabaseAdapter,
    private readonly tenantId: string
  ) {
    this.assertErasureAdmission = createGuestCoreErasureAdmissionGuard(db);
  }

  async get(userId: string): Promise<GuestLifecycleRow | null> {
    const row = await this.db.queryOne<GuestLifecycleRow>(
      'SELECT * FROM guest_accounts WHERE tenant_id = ? AND user_id = ?',
      [this.tenantId, userId],
      { consistencyClass: 'primary_required' }
    );
    return row ? normalizedLifecycle(row) : null;
  }

  async enroll(input: {
    userId: string;
    clientId: string;
    createdAt: number;
    deletionAfterDays: number | null;
    policyVersion: string;
  }): Promise<GuestLifecycleRow> {
    const dueAt = getGuestDeletionDueAt(input.createdAt, input.deletionAfterDays);
    // Existing enrollment is immutable here: login and policy edits never extend retention.
    await this.db.execute(
      `INSERT INTO guest_accounts
        (tenant_id, user_id, account_id, client_id, created_at, deletion_due_at, policy_version, updated_at)
       SELECT ?, ?, account.id, ?, ?, ?, ?, ?
         FROM identity_accounts account
        WHERE account.tenant_id = ? AND account.user_id = ?
          AND account.account_type = 'user'
          AND account.registration_state = 'guest'
          AND account.deleted_at IS NULL
       ON CONFLICT (tenant_id, user_id) DO NOTHING`,
      [
        this.tenantId,
        input.userId,
        input.clientId,
        input.createdAt,
        dueAt,
        input.policyVersion,
        input.createdAt,
        this.tenantId,
        input.userId,
      ]
    );
    const row = await this.get(input.userId);
    if (!row) throw new Error('guest_account_enrollment_failed');
    return row;
  }

  async acquireHold(
    userId: string,
    now: number,
    minutes: number
  ): Promise<GuestLifecycleRow | null> {
    if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 60)
      throw new Error('invalid_guest_hold_minutes');
    await this.db.execute(
      `UPDATE guest_accounts SET upgrade_hold_until = ?, revision = revision + 1, updated_at = ?
       WHERE tenant_id = ? AND user_id = ? AND phase = 'active' AND upgrade_hold_until IS NULL`,
      [now + minutes * 60, now, this.tenantId, userId]
    );
    const row = await this.get(userId);
    return row?.phase === 'active' ? row : null;
  }

  async beginUpgrade(
    userId: string,
    operationId: string,
    now: number,
    proofExpiresAt: number
  ): Promise<boolean> {
    const result = await this.db.execute(
      `UPDATE guest_accounts SET phase = 'upgrading', upgrade_operation_id = ?,
        revision = revision + 1, updated_at = ?
       WHERE tenant_id = ? AND user_id = ? AND phase = 'active'
       AND upgrade_admission_floor < ? AND ? > ?`,
      [operationId, now, this.tenantId, userId, proofExpiresAt, proofExpiresAt, now]
    );
    return result.rowsAffected === 1;
  }

  /** Permanently excludes an expired proof before its PII is erased, racing admission in core. */
  async fenceExpiredProof(
    userId: string,
    operationId: string,
    expiresAt: number,
    now: number
  ): Promise<boolean> {
    if (expiresAt > now) return false;
    await this.db.execute(
      `UPDATE guest_accounts SET upgrade_admission_floor = CASE
         WHEN upgrade_admission_floor < ? THEN ? ELSE upgrade_admission_floor END
       WHERE tenant_id = ? AND user_id = ? AND phase = 'active'`,
      [expiresAt, expiresAt, this.tenantId, userId]
    );
    const row = await this.get(userId);
    if (!row) return false;
    if (row.phase === 'active') return row.upgrade_admission_floor >= expiresAt;
    return (
      row.upgrade_operation_id !== operationId ||
      (row.phase === 'registered' && row.upgrade_finalized_at !== null)
    );
  }

  listProofCleanupCandidates(limit = 10): Promise<GuestLifecycleRow[]> {
    return this.db
      .query<GuestLifecycleRow>(
        `SELECT * FROM guest_accounts WHERE tenant_id = ? AND phase IN ('active', 'registered')
       ORDER BY updated_at, user_id LIMIT ?`,
        [this.tenantId, limit],
        { consistencyClass: 'primary_required' }
      )
      .then((rows) => rows.map(normalizedLifecycle));
  }

  async completeUpgrade(userId: string, operationId: string, now: number): Promise<boolean> {
    const webhookId = `evt_${crypto.randomUUID().replace(/-/g, '')}`;
    const webhookNowMs = nextAccountWebhookTimestampMs();
    const webhookPayload = JSON.stringify({
      event_type: 'account.registration.changed',
      registration_state: 'registered',
      previous_registration_state: 'guest',
      changed_field: 'registration_state',
      occurred_at: webhookNowMs,
    });
    const results = await this.db.batch([
      {
        sql: `INSERT INTO core_event_outbox (
                id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
                status, attempt_count, next_attempt_at, payload_json, created_at, updated_at
              )
              SELECT ?, account.tenant_id, 'account_webhook', 'account.webhook',
                     'account.registration.changed', 'user', account.user_id,
                     'pending', 0, 0, ?, ?, ?
                FROM identity_accounts account
               WHERE account.tenant_id = ? AND account.user_id = ?
                 AND account.account_type = 'user'
                 AND account.registration_state = 'guest'
                 AND account.directory_publication_state = 'active'
                 AND account.deleted_at IS NULL
                 AND account.lifecycle_state <> 'deleted'
                 AND EXISTS (
                   SELECT 1 FROM guest_accounts guest
                    WHERE guest.tenant_id = ? AND guest.user_id = ?
                      AND guest.phase = 'upgrading'
                      AND guest.upgrade_operation_id = ?
                 )
              ON CONFLICT (id) DO NOTHING`,
        params: [
          webhookId,
          webhookPayload,
          webhookNowMs,
          webhookNowMs,
          this.tenantId,
          userId,
          this.tenantId,
          userId,
          operationId,
        ],
      },
      {
        sql: `UPDATE identity_accounts SET registration_state = 'registered', updated_at = ?
          WHERE tenant_id = ? AND user_id = ? AND registration_state = 'guest'
          AND EXISTS (SELECT 1 FROM guest_accounts
            WHERE tenant_id = ? AND user_id = ? AND phase = 'upgrading'
              AND upgrade_operation_id = ?)`,
        params: [now, this.tenantId, userId, this.tenantId, userId, operationId],
      },
      {
        sql: `UPDATE guest_accounts SET phase = 'registered', deletion_due_at = NULL,
          upgraded_at = ?, revision = revision + 1, updated_at = ?
          WHERE tenant_id = ? AND user_id = ? AND phase = 'upgrading' AND upgrade_operation_id = ?
          AND EXISTS (SELECT 1 FROM identity_accounts WHERE tenant_id = ? AND user_id = ?
            AND registration_state = 'registered')`,
        params: [now, now, this.tenantId, userId, operationId, this.tenantId, userId],
      },
    ]);
    return results[2].rowsAffected === 1;
  }

  async acknowledgeUpgrade(userId: string, operationId: string, now: number): Promise<void> {
    await this.db.execute(
      `UPDATE guest_accounts SET upgrade_finalized_at = ?, updated_at = ?
      WHERE tenant_id = ? AND user_id = ? AND phase = 'registered' AND upgrade_operation_id = ? AND upgrade_finalized_at IS NULL`,
      [now, now, this.tenantId, userId, operationId]
    );
  }

  listUpgradeCandidates(limit = 20): Promise<GuestLifecycleRow[]> {
    return this.db
      .query<GuestLifecycleRow>(
        `SELECT * FROM guest_accounts WHERE tenant_id = ?
      AND (phase = 'upgrading' OR (phase = 'registered' AND upgrade_finalized_at IS NULL))
      ORDER BY updated_at, user_id LIMIT ?`,
        [this.tenantId, limit],
        { consistencyClass: 'primary_required' }
      )
      .then((rows) => rows.map(normalizedLifecycle));
  }

  async recordMaintenanceAttempt(userId: string, now: number): Promise<void> {
    await this.db.execute(
      `UPDATE guest_accounts SET updated_at = CASE WHEN updated_at >= ? THEN updated_at + 1 ELSE ? END
       WHERE tenant_id = ? AND user_id = ?`,
      [now, now, this.tenantId, userId]
    );
  }

  async admitDeletion(input: {
    userId: string;
    accountId: string;
    operationId: string;
    routeJson: string;
    expectedRevision: number;
    accountRouteGeneration: number;
    now: number;
    startedAtMs: number;
    origin: 'admin' | 'retention';
    task: {
      auditId: string;
      actorUserId: string;
      ipAddress: string;
      userAgent: string;
      metadataJson: string;
      createdAt: number;
    };
  }): Promise<GuestLifecycleRow | null> {
    assertGuestErasureBackend(this.db);
    await this.assertErasureAdmission();
    const receipt = parseGuestDeletionReceiptV2(input.routeJson, {
      tenantId: this.tenantId,
      userId: input.userId,
      accountId: input.accountId,
      operationId: input.operationId,
      acceptedOnly: true,
    });
    if (
      receipt.accountRouteGeneration !== input.accountRouteGeneration ||
      receipt.origin !== input.origin ||
      receipt.completionAuditId !== input.task.auditId ||
      !Number.isSafeInteger(input.expectedRevision) ||
      input.expectedRevision < 1 ||
      !Number.isSafeInteger(input.startedAtMs) ||
      input.startedAtMs < 1 ||
      !Number.isSafeInteger(input.now) ||
      input.now < 1 ||
      input.task.createdAt !== input.now ||
      !input.task.actorUserId ||
      input.task.actorUserId.length > 256 ||
      input.task.ipAddress.length > 512 ||
      input.task.userAgent.length > 1024 ||
      new TextEncoder().encode(input.task.metadataJson).length > 4096
    )
      throw new Error('guest_deletion_admission_invalid');
    const taskPayloadJson = serializeGuestDeletionAuditPayload({
      actor_user_id: input.task.actorUserId,
      ip_address: input.task.ipAddress,
      user_agent: input.task.userAgent,
      metadata_json: input.task.metadataJson,
    });
    let writeFailure: unknown;
    try {
      await this.db.batch([
        {
          sql: `UPDATE guest_accounts
            SET phase = 'deleting', deletion_operation_id = ?, deletion_route_json = ?,
                deletion_started_at_ms = ?, revision = revision + 1, updated_at = ?
            WHERE tenant_id = ? AND user_id = ? AND phase = 'active' AND revision = ?
              ${
                input.origin === 'retention'
                  ? `AND deletion_due_at IS NOT NULL AND deletion_due_at <= ?
                AND (upgrade_hold_until IS NULL OR upgrade_hold_until <= ?)`
                  : ''
              }
              AND ${EPOCH_EXISTS_SQL}
              AND EXISTS (SELECT 1 FROM identity_accounts account
                WHERE account.tenant_id = ? AND account.id = ? AND account.user_id = ?
                  AND account.account_type = 'user' AND account.registration_state = 'guest'
                  AND account.deleted_at IS NULL AND account.lifecycle_state = 'active'
                  AND account.account_route_generation = ?
                  AND account.legal_hold_state = 'inactive'
                  AND account.legal_hold_active = 0
                  AND account.active_legal_hold_id IS NULL)
              AND NOT EXISTS (SELECT 1 FROM legal_holds hold
                WHERE hold.tenant_id = ? AND hold.subject_type = 'account'
                  AND hold.subject_id = ? AND hold.state = 'active')`,
          params: [
            input.operationId,
            input.routeJson,
            input.startedAtMs,
            input.now,
            this.tenantId,
            input.userId,
            input.expectedRevision,
            ...(input.origin === 'retention' ? [input.now, input.now] : []),
            this.tenantId,
            input.accountId,
            input.userId,
            input.accountRouteGeneration,
            this.tenantId,
            input.accountId,
          ],
        },
        {
          sql: `INSERT INTO core_event_outbox (
            id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
            operation_id, status, attempt_count, next_attempt_at, payload_json, metadata_json,
            created_at, updated_at
          ) SELECT ?, ?, 'guest_deletion_audit', 'guest.deletion_audit', 'user.deleted',
                   'user', ?, ?, 'pending', 0, ?, ?, NULL, ?, ?
            WHERE EXISTS (SELECT 1 FROM guest_accounts
              WHERE tenant_id = ? AND user_id = ? AND phase = 'deleting'
                AND deletion_operation_id = ? AND deletion_route_json = ?
                AND deletion_started_at_ms = ?)
            ON CONFLICT (id) DO NOTHING`,
          params: [
            input.task.auditId,
            this.tenantId,
            input.userId,
            input.operationId,
            input.task.createdAt,
            taskPayloadJson,
            input.task.createdAt,
            input.task.createdAt,
            this.tenantId,
            input.userId,
            input.operationId,
            input.routeJson,
            input.startedAtMs,
          ],
        },
        bumpGuestMutationEpochStatement(input.now),
      ]);
    } catch (error) {
      writeFailure = error;
    }
    const row = await this.get(input.userId);
    if (
      !row ||
      row.phase !== 'deleting' ||
      row.deletion_operation_id !== input.operationId ||
      row.deletion_started_at_ms !== input.startedAtMs
    ) {
      if (writeFailure)
        throw new Error('guest_deletion_admission_unknown', { cause: writeFailure });
      return null;
    }
    const reflected = parseGuestDeletionReceiptV2(row.deletion_route_json, {
      tenantId: this.tenantId,
      userId: input.userId,
      accountId: input.accountId,
      operationId: input.operationId,
    });
    if (
      JSON.stringify({ ...reflected, execution: undefined }) !==
      JSON.stringify({ ...receipt, execution: undefined })
    )
      throw new Error('guest_deletion_admission_unknown');
    const task = await this.db.queryOne<{
      operation_id: string | null;
      subject_id: string | null;
      payload_json: string;
      created_at: number | string;
    }>(
      `SELECT operation_id, subject_id, payload_json, created_at
         FROM core_event_outbox
        WHERE tenant_id = ? AND id = ? AND outbox_kind = 'guest_deletion_audit'`,
      [this.tenantId, input.task.auditId],
      { consistencyClass: 'primary_required' }
    );
    const parsedTaskPayload = task ? parseGuestDeletionAuditPayload(task.payload_json) : null;
    if (
      !task ||
      !parsedTaskPayload ||
      task.operation_id !== input.operationId ||
      task.subject_id !== input.userId ||
      parsedTaskPayload.actor_user_id !== input.task.actorUserId ||
      parsedTaskPayload.ip_address !== input.task.ipAddress ||
      parsedTaskPayload.user_agent !== input.task.userAgent ||
      parsedTaskPayload.metadata_json !== input.task.metadataJson ||
      Number(task.created_at) !== input.task.createdAt
    ) {
      throw new Error('guest_deletion_admission_unknown', { cause: writeFailure });
    }
    return row;
  }

  /** Same-Core irreversible boundary, serialized with native hold creation's authority write. */
  async confirmErasureStart(input: {
    userId: string;
    accountId: string;
    operationId: string;
    expectedRevision: number;
    acceptedRouteJson: string;
    erasureStartedRouteJson: string;
    accountRouteGeneration: number;
    now: number;
  }): Promise<GuestLifecycleRow> {
    assertGuestErasureBackend(this.db);
    await this.assertErasureAdmission();
    const expected = {
      tenantId: this.tenantId,
      userId: input.userId,
      accountId: input.accountId,
      operationId: input.operationId,
    };
    const accepted = parseGuestDeletionReceiptV2(input.acceptedRouteJson, {
      ...expected,
      acceptedOnly: true,
    });
    const started = parseGuestDeletionReceiptV2(input.erasureStartedRouteJson, expected);
    if (
      started.execution.phase !== 'erasure_started' ||
      started.execution.boundaryId !== (await guestErasureBoundaryId(input.operationId)) ||
      accepted.accountRouteGeneration !== input.accountRouteGeneration ||
      JSON.stringify({ ...accepted, execution: undefined }) !==
        JSON.stringify({ ...started, execution: undefined }) ||
      !Number.isSafeInteger(input.now) ||
      input.now < 1 ||
      !Number.isSafeInteger(input.expectedRevision) ||
      input.expectedRevision < 1
    )
      throw new Error('guest_deletion_boundary_invalid');
    let writeFailure: unknown;
    const taskPredicate = `EXISTS (
      SELECT 1 FROM core_event_outbox task
       WHERE task.tenant_id = guest_accounts.tenant_id
         AND task.outbox_kind = 'guest_deletion_audit'
         AND task.subject_id = guest_accounts.user_id
         AND task.operation_id = guest_accounts.deletion_operation_id
         AND task.id = ?
         AND task.status IN ('pending', 'retry')
    )`;
    try {
      await this.db.batch([
        {
          sql: `UPDATE identity_accounts
                   SET updated_at = CASE WHEN updated_at >= ? THEN updated_at + 1 ELSE ? END
                 WHERE tenant_id = ? AND id = ?
                   AND legal_hold_state = 'inactive'
                   AND legal_hold_active = 0
                   AND active_legal_hold_id IS NULL
                   AND NOT EXISTS (
                     SELECT 1 FROM legal_holds hold
                      WHERE hold.tenant_id = ? AND hold.subject_id = ?
                        AND hold.subject_type = 'account' AND hold.state = 'active'
                   )`,
          params: [
            input.now,
            input.now,
            this.tenantId,
            input.accountId,
            this.tenantId,
            input.accountId,
          ],
        },
        {
          sql: `UPDATE guest_accounts SET deletion_route_json = ?, revision = revision + 1, updated_at = ?
            WHERE tenant_id = ? AND user_id = ? AND phase = 'deleting'
              AND deletion_operation_id = ? AND revision = ? AND deletion_route_json = ?
              AND ${EPOCH_EXISTS_SQL}
              AND ${taskPredicate}
              AND EXISTS (
                SELECT 1 FROM identity_accounts account
                 WHERE account.tenant_id = ? AND account.id = ? AND account.user_id = ?
                   AND account.account_type = 'user' AND account.registration_state = 'guest'
                   AND account.lifecycle_state = 'active' AND account.deleted_at IS NULL
                   AND account.account_route_generation = ?
                   AND account.legal_hold_state = 'inactive'
                   AND account.legal_hold_active = 0
                   AND account.active_legal_hold_id IS NULL
              )
              AND NOT EXISTS (
                SELECT 1 FROM legal_holds hold
                 WHERE hold.tenant_id = ? AND hold.subject_id = ?
                   AND hold.subject_type = 'account' AND hold.state = 'active'
              )`,
          params: [
            input.erasureStartedRouteJson,
            input.now,
            this.tenantId,
            input.userId,
            input.operationId,
            input.expectedRevision,
            input.acceptedRouteJson,
            accepted.completionAuditId,
            this.tenantId,
            input.accountId,
            input.userId,
            input.accountRouteGeneration,
            this.tenantId,
            input.accountId,
          ],
        },
        {
          sql: `UPDATE identity_accounts
                   SET lifecycle_state = 'deleting',
                       directory_publication_state = 'disabled',
                       deleted_at = COALESCE(deleted_at, ?),
                       updated_at = CASE WHEN updated_at >= ? THEN updated_at + 1 ELSE ? END
                 WHERE tenant_id = ? AND id = ? AND user_id = ?
                   AND account_type = 'user' AND registration_state = 'guest'
                   AND account_route_generation = ?
                   AND lifecycle_state = 'active' AND deleted_at IS NULL
                   AND legal_hold_state = 'inactive'
                   AND legal_hold_active = 0
                   AND active_legal_hold_id IS NULL
                   AND EXISTS (
                     SELECT 1 FROM guest_accounts guest
                      WHERE guest.tenant_id = identity_accounts.tenant_id
                        AND guest.user_id = identity_accounts.user_id
                        AND guest.phase = 'deleting'
                        AND guest.deletion_operation_id = ?
                        AND guest.deletion_route_json = ?
                   )
                   AND NOT EXISTS (
                     SELECT 1 FROM legal_holds hold
                      WHERE hold.tenant_id = identity_accounts.tenant_id
                        AND hold.subject_id = identity_accounts.id
                        AND hold.subject_type = 'account'
                        AND hold.state = 'active'
                   )`,
          params: [
            started.execution.erasureStartedAtMs,
            input.now,
            input.now,
            this.tenantId,
            input.accountId,
            input.userId,
            input.accountRouteGeneration,
            input.operationId,
            input.erasureStartedRouteJson,
          ],
        },
        bumpGuestMutationEpochStatement(input.now),
      ]);
    } catch (error) {
      writeFailure = error;
    }
    const row = await this.get(input.userId);
    if (!row || row.phase !== 'deleting' || row.deletion_operation_id !== input.operationId)
      throw new Error('guest_deletion_boundary_unknown', { cause: writeFailure });
    const reflected = parseGuestDeletionReceiptV2(row.deletion_route_json, expected);
    if (
      JSON.stringify({ ...reflected, execution: undefined }) !==
      JSON.stringify({ ...accepted, execution: undefined })
    )
      throw new Error('guest_deletion_boundary_unknown');
    // An unchanged accepted row authorizes no external effect, even after a successful-shaped response.
    if (reflected.execution.phase === 'accepted') return row;
    if (reflected.execution.boundaryId !== (await guestErasureBoundaryId(input.operationId)))
      throw new Error('guest_deletion_boundary_unknown');
    const owner = await this.db.queryOne<{ id: string }>(
      `SELECT account.id FROM identity_accounts account
        WHERE account.tenant_id = ? AND account.id = ? AND account.user_id = ?
          AND account.account_route_generation = ? AND account.account_type = 'user'
          AND account.registration_state = 'guest'
          AND account.lifecycle_state = 'deleting'
          AND account.legal_hold_state = 'inactive'
          AND account.legal_hold_active = 0
          AND account.active_legal_hold_id IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM legal_holds hold
             WHERE hold.tenant_id = account.tenant_id
               AND hold.subject_id = account.id
               AND hold.subject_type = 'account'
               AND hold.state = 'active'
          )`,
      [this.tenantId, input.accountId, input.userId, input.accountRouteGeneration],
      { consistencyClass: 'primary_required' }
    );
    const task = await this.db.queryOne<{ id: string }>(
      `SELECT id FROM core_event_outbox
        WHERE tenant_id = ? AND id = ? AND outbox_kind = 'guest_deletion_audit'
          AND subject_id = ? AND operation_id = ? AND status IN ('pending', 'retry')`,
      [this.tenantId, accepted.completionAuditId, input.userId, input.operationId],
      { consistencyClass: 'primary_required' }
    );
    if (
      !owner ||
      !task ||
      !reflected.execution.erasureStartedAtMs ||
      reflected.execution.erasureStartedAtMs <
        (row.deletion_started_at_ms ?? Number.MAX_SAFE_INTEGER)
    )
      throw new Error('guest_deletion_boundary_unknown', { cause: writeFailure });
    return row;
  }

  /** Nullable progress is execution state, never an independent authorization. */
  async readExecutionProgress(routeJson: string, userId: string): Promise<string | null> {
    const route = parseGuestDeletionReceiptV2(routeJson, { tenantId: this.tenantId, userId });
    const task = await this.db.queryOne<{ metadata_json: string | null }>(
      `SELECT metadata_json FROM core_event_outbox
        WHERE tenant_id = ? AND id = ? AND outbox_kind = 'guest_deletion_audit'
          AND subject_id = ? AND operation_id = ? AND status IN ('pending', 'retry')`,
      [this.tenantId, route.completionAuditId, userId, route.operationId],
      { consistencyClass: 'primary_required' }
    );
    if (!task) throw new Error('guest_deletion_source_unverified');
    if (task.metadata_json !== null) {
      const progress = parseGuestDeletionProgress(task.metadata_json);
      if (
        progress.corePermit !== null ||
        progress.receiptDigest !== (await guestDeletionReceiptDigest(route))
      )
        throw new Error('guest_deletion_progress_unverified');
    }
    return task.metadata_json;
  }

  private async executionCas(
    input: {
      routeJson: string;
      userId: string;
      expectedProgressJson: string | null;
      nextProgressJson: string;
    },
    transient = false
  ): Promise<PreparedStatement> {
    assertGuestErasureBackend(this.db);
    await this.assertErasureAdmission();
    const route = parseGuestDeletionReceiptV2(input.routeJson, {
      tenantId: this.tenantId,
      userId: input.userId,
    });
    if (
      route.execution.phase !== 'erasure_started' ||
      route.execution.boundaryId !== (await guestErasureBoundaryId(route.operationId))
    )
      throw new Error('guest_deletion_source_unverified');
    const next = parseGuestDeletionProgress(input.nextProgressJson),
      old =
        input.expectedProgressJson === null
          ? null
          : parseGuestDeletionProgress(input.expectedProgressJson);
    if (
      next.receiptDigest !== (await guestDeletionReceiptDigest(route)) ||
      (!transient && next.corePermit !== null) ||
      (!old &&
        (next.revision !== 1 ||
          next.stage !== 'capture_email' ||
          next.sourceOrdinal !== 0 ||
          next.cursor !== null ||
          next.highWater !== null ||
          next.preparedCount !== 0 ||
          next.confirmedCount !== 0)) ||
      (old &&
        (next.revision !== old.revision + 1 ||
          old.receiptDigest !== next.receiptDigest ||
          GUEST_DELETION_STAGES.indexOf(next.stage) < GUEST_DELETION_STAGES.indexOf(old.stage) ||
          GUEST_DELETION_STAGES.indexOf(next.stage) > GUEST_DELETION_STAGES.indexOf(old.stage) + 1))
    )
      throw new Error('guest_deletion_progress_invalid');
    const expectedClause =
      input.expectedProgressJson === null ? 'metadata_json IS NULL' : 'metadata_json = ?';
    return {
      sql: `UPDATE core_event_outbox
               SET metadata_json = ?
             WHERE tenant_id = ? AND id = ? AND outbox_kind = 'guest_deletion_audit'
               AND subject_id = ? AND operation_id = ?
               AND status IN ('pending', 'retry')
               AND ${expectedClause}
               AND ${EPOCH_EXISTS_SQL}
               AND EXISTS (
                 SELECT 1 FROM guest_accounts guest
                   JOIN identity_accounts account
                     ON account.tenant_id = guest.tenant_id AND account.user_id = guest.user_id
                  WHERE guest.tenant_id = core_event_outbox.tenant_id
                    AND guest.user_id = core_event_outbox.subject_id
                    AND guest.phase IN ('deleting', 'deleted')
                    AND guest.deletion_operation_id = core_event_outbox.operation_id
                    AND guest.deletion_route_json = ?
                    AND account.id = ?
                    AND account.account_route_generation = ?
                    AND account.account_type = 'user'
                    AND account.registration_state = 'guest'
                    AND account.lifecycle_state IN ('deleting', 'deleted')
                    AND account.legal_hold_state = 'inactive'
                    AND account.legal_hold_active = 0
                    AND account.active_legal_hold_id IS NULL
               )
               AND NOT EXISTS (
                 SELECT 1 FROM legal_holds hold
                  WHERE hold.tenant_id = ? AND hold.subject_id = ?
                    AND hold.subject_type = 'account' AND hold.state = 'active'
               )`,
      params: [
        input.nextProgressJson,
        this.tenantId,
        route.completionAuditId,
        input.userId,
        route.operationId,
        ...(input.expectedProgressJson === null ? [] : [input.expectedProgressJson]),
        input.routeJson,
        route.accountId,
        route.accountRouteGeneration,
        this.tenantId,
        route.accountId,
      ],
    };
  }

  private progressAssertion(
    routeJson: string,
    userId: string,
    nextProgressJson: string
  ): PreparedStatement {
    const route = parseGuestDeletionReceiptV2(routeJson, { tenantId: this.tenantId, userId });
    const condition = `${EPOCH_EXISTS_SQL} AND EXISTS (
      SELECT 1 FROM core_event_outbox task
       WHERE task.tenant_id = ?
         AND task.id = ?
         AND task.outbox_kind = 'guest_deletion_audit'
         AND task.subject_id = ?
         AND task.operation_id = ?
         AND task.metadata_json = ?
    )`;
    return {
      sql: `INSERT INTO core_coordination_state (
              scope_id, namespace, state_key, epoch_or_version, fencing_token, updated_at
            )
            SELECT '__shard__', 'guest_deletion_atomic_page_incomplete', 'singleton', 0, 0, 0
             WHERE NOT (${condition})`,
      params: [
        route.tenantId,
        route.completionAuditId,
        userId,
        route.operationId,
        nextProgressJson,
      ],
    };
  }

  /** Positive primary readback, including an acknowledged-or-lost committed CAS. */
  async compareAndSwapExecutionProgress(input: {
    routeJson: string;
    userId: string;
    expectedProgressJson: string | null;
    nextProgressJson: string;
  }): Promise<boolean> {
    if (
      input.expectedProgressJson !== null &&
      parseGuestDeletionProgress(input.expectedProgressJson).corePermit !== null
    )
      throw new Error('guest_deletion_progress_invalid');
    const statement = await this.executionCas(input);
    let failure: unknown;
    try {
      await this.db.execute(statement.sql, statement.params);
    } catch (error) {
      failure = error;
    }
    const reflected = await this.readExecutionProgress(input.routeJson, input.userId);
    if (reflected === input.nextProgressJson) return true;
    if (failure && reflected === input.expectedProgressJson)
      throw new Error('guest_deletion_progress_unknown', { cause: failure });
    return false;
  }

  /** Every insert keeps the old progress predicate until the final CAS in this atomic batch. */
  async prepareDirectoryRemovalPage(input: {
    routeJson: string;
    userId: string;
    expectedProgressJson: string;
    nextProgressJson: string;
    publications: readonly AccountDirectoryRemovalPublication[];
    now: number;
  }): Promise<boolean> {
    if (this.db.getType() === 'postgres') throw new Error('guest_deletion_backend_unsupported');
    const route = parseGuestDeletionReceiptV2(input.routeJson, {
      tenantId: this.tenantId,
      userId: input.userId,
    });
    const old = parseGuestDeletionProgress(input.expectedProgressJson),
      next = parseGuestDeletionProgress(input.nextProgressJson);
    if (
      !['capture_email', 'capture_linked', 'capture_passkeys', 'capture_resume'].includes(
        old.stage
      ) ||
      old.corePermit !== null ||
      input.publications.length < 1 ||
      input.publications.length > 8 ||
      !Number.isSafeInteger(input.now) ||
      input.now < 1 ||
      next.preparedCount !== old.preparedCount + input.publications.length
    )
      throw new Error('guest_directory_page_invalid');
    const prefix = await guestDirectoryRemovalOperationPrefix(route);
    const publications: AccountDirectoryRemovalPublication[] = [];
    for (const value of input.publications) {
      const publication = await validateAccountDirectoryRemovalPublication(value);
      if (
        publication.tenantId !== route.tenantId ||
        publication.accountId !== route.accountId ||
        publication.scope !== 'account' ||
        !publication.operationId.startsWith(prefix) ||
        !/^[a-f0-9]{32}$/u.test(publication.operationId.slice(prefix.length)) ||
        publication.idempotencyKey !== publication.operationId ||
        !sameGuestRouteProjection(publication.routeProjection, route.routeProjection) ||
        new TextEncoder().encode(JSON.stringify(publication)).length > 4096
      )
        throw new Error('guest_directory_page_invalid');
      if (publications.some((prior) => prior.operationId === publication.operationId))
        throw new Error('guest_directory_page_invalid');
      publications.push(publication);
    }
    const last = await this.executionCas(input);
    const statements: PreparedStatement[] = publications.map((publication) => ({
      sql: `INSERT INTO core_event_outbox (
              id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
              operation_id, route_generation, route_schema_version, hmac_key_generation,
              payload_json, status, attempt_count, created_at, updated_at
            )
            SELECT ?, ?, 'account_routing', 'account.routing', 'account_deleted', 'account', ?,
                   ?, ?, ?, ?, ?, 'prepared', 0, ?, ?
             WHERE EXISTS (
               SELECT 1 FROM core_event_outbox task
                 JOIN guest_accounts guest
                   ON guest.tenant_id = task.tenant_id AND guest.user_id = task.subject_id
                 JOIN identity_accounts account
                   ON account.tenant_id = guest.tenant_id AND account.user_id = guest.user_id
                WHERE task.tenant_id = ? AND task.id = ? AND task.outbox_kind = 'guest_deletion_audit'
                  AND task.subject_id = ? AND task.operation_id = ?
                  AND task.metadata_json = ?
                  AND guest.deletion_operation_id = task.operation_id
                  AND guest.deletion_route_json = ? AND guest.phase = 'deleting'
                  AND account.id = ? AND account.account_route_generation = ?
                  AND account.lifecycle_state = 'deleting'
                  AND account.legal_hold_state = 'inactive'
                  AND account.legal_hold_active = 0
                  AND account.active_legal_hold_id IS NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM legal_holds hold
                     WHERE hold.tenant_id = account.tenant_id
                       AND hold.subject_id = account.id
                       AND hold.subject_type = 'account'
                       AND hold.state = 'active'
                  )
             )
            ON CONFLICT (id) DO NOTHING`,
      params: [
        accountDirectoryRemovalOutboxId(publication.operationId),
        route.tenantId,
        route.accountId,
        publication.operationId,
        route.accountRouteGeneration,
        route.routeProjection.schemaVersion,
        Math.max(...publication.indexes.map((index) => index.hmacKeyGeneration)),
        JSON.stringify(publication),
        input.now,
        input.now,
        route.tenantId,
        route.completionAuditId,
        route.userId,
        route.operationId,
        input.expectedProgressJson,
        input.routeJson,
        route.accountId,
        route.accountRouteGeneration,
      ],
    }));
    for (const publication of publications) {
      last.sql += ` AND EXISTS (
        SELECT 1 FROM core_event_outbox publication
         WHERE publication.id = ?
           AND publication.tenant_id = ?
           AND publication.outbox_kind = 'account_routing'
           AND publication.subject_id = ?
           AND publication.payload_json = ?
           AND publication.event_type = 'account_deleted'
      )`;
      last.params = [
        ...(last.params ?? []),
        accountDirectoryRemovalOutboxId(publication.operationId),
        route.tenantId,
        route.accountId,
        JSON.stringify(publication),
      ];
    }
    let failure: unknown;
    try {
      await this.db.batch([
        ...statements,
        last,
        this.progressAssertion(input.routeJson, input.userId, input.nextProgressJson),
      ]);
    } catch (error) {
      failure = error;
    }
    const reflected = await this.readExecutionProgress(input.routeJson, input.userId);
    if (reflected !== input.nextProgressJson) {
      if (failure && reflected === input.expectedProgressJson)
        throw new Error('guest_directory_page_unknown', { cause: failure });
      return false;
    }
    const expected = new Map(
      publications.map((publication) => [
        accountDirectoryRemovalOutboxId(publication.operationId),
        JSON.stringify(publication),
      ])
    );
    const ids = [...expected.keys()];
    const rows = await this.db.query<{ id: string; payload_json: string }>(
      `SELECT id, payload_json
         FROM core_event_outbox
        WHERE tenant_id = ?
          AND outbox_kind = 'account_routing'
          AND subject_id = ?
          AND id IN (${ids.map(() => '?').join(',')})`,
      [route.tenantId, route.accountId, ...ids],
      { consistencyClass: 'primary_required' }
    );
    if (
      rows.length !== expected.size ||
      rows.some((row) => expected.get(row.id) !== row.payload_json)
    )
      throw new Error('guest_directory_page_unknown');
    return true;
  }

  /** A transient same-task permit is installed and cleared inside one atomic batch. */
  async drainCorePage(input: {
    routeJson: string;
    userId: string;
    expectedProgressJson: string;
    nextProgressJson: string;
    table: 'passkeys' | 'guest_devices' | 'totp_backup_codes' | 'totp_credentials';
    ids: string[];
  }): Promise<boolean> {
    if (
      input.table !== 'passkeys' &&
      input.table !== 'guest_devices' &&
      input.table !== 'totp_backup_codes' &&
      input.table !== 'totp_credentials'
    )
      throw new Error('guest_deletion_page_invalid');
    const route = parseGuestDeletionReceiptV2(input.routeJson, {
      tenantId: this.tenantId,
      userId: input.userId,
    });
    const old = parseGuestDeletionProgress(input.expectedProgressJson),
      next = parseGuestDeletionProgress(input.nextProgressJson);
    if (
      old.stage !== `drain_${input.table}` ||
      old.corePermit !== null ||
      next.corePermit !== null ||
      next.revision !== old.revision + 2
    )
      throw new Error('guest_deletion_progress_invalid');
    const permitted = parseGuestDeletionProgress(
      JSON.stringify({
        ...old,
        revision: old.revision + 1,
        corePermit: { table: input.table, ids: input.ids },
      })
    );
    const permitJson = JSON.stringify(permitted);
    const first = await this.executionCas({ ...input, nextProgressJson: permitJson }, true);
    const last = await this.executionCas({ ...input, expectedProgressJson: permitJson });
    const permitFence = `EXISTS (
      SELECT 1 FROM core_event_outbox task
       WHERE task.tenant_id = ?
         AND task.id = ?
         AND task.outbox_kind = 'guest_deletion_audit'
         AND task.subject_id = ?
         AND task.operation_id = ?
         AND task.metadata_json = ?
    )`;
    const permitFenceParams = [
      this.tenantId,
      route.completionAuditId,
      input.userId,
      route.operationId,
      permitJson,
    ];

    const effects: PreparedStatement[] = [];
    if (input.table === 'passkeys' || input.table === 'totp_credentials') {
      const marks = input.ids.map(() => '?').join(',');
      const extraClause = input.table === 'totp_credentials' ? " AND backup_codes_json = '[]'" : '';
      effects.push({
        sql: `DELETE FROM ${input.table}
               WHERE tenant_id = ? AND user_id = ? AND id IN (${marks})${extraClause}
                 AND ${permitFence}`,
        params: [this.tenantId, input.userId, ...input.ids, ...permitFenceParams],
      });
      last.sql += ` AND NOT EXISTS (
        SELECT 1 FROM ${input.table} remaining
         WHERE remaining.tenant_id = ? AND remaining.user_id = ? AND remaining.id IN (${marks})
      )`;
      last.params = [...(last.params ?? []), this.tenantId, input.userId, ...input.ids];
    } else if (input.table === 'guest_devices') {
      const current = await this.db.queryOne<{
        primary_device_id: string | null;
        primary_resume_credential_hash: string | null;
        devices_json: string;
        created_at: number | string;
        updated_at: number | string;
      }>(
        `SELECT primary_device_id, primary_resume_credential_hash, devices_json, created_at, updated_at
           FROM guest_accounts
          WHERE tenant_id = ? AND user_id = ?`,
        [this.tenantId, input.userId],
        { consistencyClass: 'primary_required' }
      );
      if (!current) throw new Error('guest_deletion_source_unverified');
      const devices = parseGuestDevicesJson(current.devices_json, current);
      const idSet = new Set(input.ids);
      const remaining = devices.filter((entry) => !idSet.has(entry.id));
      const nextDevicesJson = JSON.stringify(remaining);
      const { primaryDeviceId, primaryResumeCredentialHash } = derivePrimaryGuestDevice(remaining);
      const prevPrimaryClause =
        current.primary_device_id === null ? 'primary_device_id IS NULL' : 'primary_device_id = ?';
      const nextPrimaryClause =
        primaryDeviceId === null ? 'g.primary_device_id IS NULL' : 'g.primary_device_id = ?';
      effects.push({
        sql: `UPDATE guest_accounts
                 SET devices_json = ?,
                     primary_device_id = ?,
                     primary_resume_credential_hash = ?
               WHERE tenant_id = ? AND user_id = ?
                 AND devices_json = ?
                 AND ${prevPrimaryClause}
                 AND ${permitFence}`,
        params: [
          nextDevicesJson,
          primaryDeviceId,
          primaryResumeCredentialHash,
          this.tenantId,
          input.userId,
          current.devices_json,
          ...(current.primary_device_id === null ? [] : [current.primary_device_id]),
          ...permitFenceParams,
        ],
      });
      last.sql += ` AND EXISTS (
        SELECT 1 FROM guest_accounts g
         WHERE g.tenant_id = ? AND g.user_id = ?
           AND g.devices_json = ?
           AND ${nextPrimaryClause}
      )`;
      last.params = [
        ...(last.params ?? []),
        this.tenantId,
        input.userId,
        nextDevicesJson,
        ...(primaryDeviceId === null ? [] : [primaryDeviceId]),
      ];
    } else {
      // totp_backup_codes inside totp_credentials.backup_codes_json
      const credentials = await this.db.query<{
        id: string;
        backup_codes_json: string;
        version: number | string;
      }>(
        `SELECT id, backup_codes_json, version
           FROM totp_credentials
          WHERE tenant_id = ? AND user_id = ?
          ORDER BY id`,
        [this.tenantId, input.userId],
        { consistencyClass: 'primary_required' }
      );
      const idSet = new Set(input.ids);
      for (const cred of credentials) {
        const codes = parseTotpBackupCodesJson(cred.backup_codes_json);
        const remaining = codes.filter((entry) => !idSet.has(entry.id));
        if (remaining.length === codes.length) continue;
        const nextCodesJson = JSON.stringify(remaining);
        effects.push({
          sql: `UPDATE totp_credentials
                   SET backup_codes_json = ?,
                       version = version + 1
                 WHERE tenant_id = ? AND user_id = ? AND id = ?
                   AND version = ?
                   AND ${permitFence}`,
          params: [
            nextCodesJson,
            this.tenantId,
            input.userId,
            cred.id,
            Number(cred.version),
            ...permitFenceParams,
          ],
        });
        last.sql += ` AND EXISTS (
          SELECT 1 FROM totp_credentials tc
           WHERE tc.tenant_id = ? AND tc.user_id = ? AND tc.id = ?
             AND tc.backup_codes_json = ?
        )`;
        last.params = [...(last.params ?? []), this.tenantId, input.userId, cred.id, nextCodesJson];
      }
    }

    let failure: unknown;
    try {
      await this.db.batch([
        first,
        ...effects,
        last,
        this.progressAssertion(input.routeJson, input.userId, input.nextProgressJson),
      ]);
    } catch (error) {
      failure = error;
    }
    const reflected = await this.readExecutionProgress(input.routeJson, input.userId);
    if (reflected !== input.nextProgressJson) {
      if (failure && reflected === input.expectedProgressJson)
        throw new Error('guest_deletion_page_unknown', { cause: failure });
      return false;
    }
    if (input.table === 'passkeys' || input.table === 'totp_credentials') {
      const marks = input.ids.map(() => '?').join(',');
      const remaining = await this.db.queryOne<{ id: string }>(
        `SELECT id FROM ${input.table} WHERE tenant_id = ? AND user_id = ? AND id IN (${marks}) LIMIT 1`,
        [this.tenantId, input.userId, ...input.ids],
        { consistencyClass: 'primary_required' }
      );
      if (remaining) throw new Error('guest_deletion_page_unknown');
    } else if (input.table === 'guest_devices') {
      const current = await this.db.queryOne<{
        primary_device_id: string | null;
        primary_resume_credential_hash: string | null;
        devices_json: string;
        created_at: number | string;
        updated_at: number | string;
      }>(
        `SELECT primary_device_id, primary_resume_credential_hash, devices_json, created_at, updated_at
           FROM guest_accounts WHERE tenant_id = ? AND user_id = ?`,
        [this.tenantId, input.userId],
        { consistencyClass: 'primary_required' }
      );
      const idSet = new Set(input.ids);
      if (
        current &&
        parseGuestDevicesJson(current.devices_json, current).some((d) => idSet.has(d.id))
      )
        throw new Error('guest_deletion_page_unknown');
    } else {
      const credentials = await this.db.query<{ backup_codes_json: string }>(
        `SELECT backup_codes_json FROM totp_credentials WHERE tenant_id = ? AND user_id = ?`,
        [this.tenantId, input.userId],
        { consistencyClass: 'primary_required' }
      );
      const idSet = new Set(input.ids);
      for (const cred of credentials) {
        if (parseTotpBackupCodesJson(cred.backup_codes_json).some((c) => idSet.has(c.id))) {
          throw new Error('guest_deletion_page_unknown');
        }
      }
    }
    return true;
  }

  async markDirectoryRemovalPageReady(input: {
    routeJson: string;
    userId: string;
    expectedProgressJson: string;
    nextProgressJson: string;
    ids: string[];
    now: number;
  }): Promise<boolean> {
    if (this.db.getType() === 'postgres') throw new Error('guest_deletion_backend_unsupported');
    const route = parseGuestDeletionReceiptV2(input.routeJson, {
      tenantId: this.tenantId,
      userId: input.userId,
    });
    const old = parseGuestDeletionProgress(input.expectedProgressJson);
    const prefix = `account-routing-removal:${await guestDirectoryRemovalOperationPrefix(route)}`;
    if (
      old.stage !== 'directory_ready' ||
      parseGuestDeletionProgress(input.nextProgressJson).confirmedCount !==
        old.confirmedCount + input.ids.length ||
      old.corePermit !== null ||
      input.ids.length < 1 ||
      input.ids.length > 8 ||
      new Set(input.ids).size !== input.ids.length ||
      input.ids.some(
        (id) => !id.startsWith(prefix) || !/^[a-f0-9]{32}$/u.test(id.slice(prefix.length))
      )
    )
      throw new Error('guest_directory_page_invalid');
    const last = await this.executionCas(input);
    const marks = input.ids.map(() => '?').join(',');
    const effect: PreparedStatement = {
      sql: `UPDATE core_event_outbox
               SET status = 'pending', next_attempt_at = ?, updated_at = ?
             WHERE tenant_id = ?
               AND outbox_kind = 'account_routing'
               AND subject_id = ?
               AND id IN (${marks})
               AND event_type = 'account_deleted'
               AND status = 'prepared'
               AND EXISTS (
                 SELECT 1 FROM core_event_outbox task
                   JOIN guest_accounts guest
                     ON guest.tenant_id = task.tenant_id AND guest.user_id = task.subject_id
                  WHERE task.tenant_id = ? AND task.id = ? AND task.outbox_kind = 'guest_deletion_audit'
                    AND task.subject_id = ? AND task.operation_id = ?
                    AND task.metadata_json = ?
                    AND guest.phase = 'deleted'
                    AND guest.deletion_operation_id = task.operation_id
                    AND guest.deletion_route_json = ?
               )`,
      params: [
        input.now,
        input.now,
        route.tenantId,
        route.accountId,
        ...input.ids,
        route.tenantId,
        route.completionAuditId,
        route.userId,
        route.operationId,
        input.expectedProgressJson,
        input.routeJson,
      ],
    };
    last.sql += ` AND (
      SELECT COUNT(*) FROM core_event_outbox publication
       WHERE publication.tenant_id = ?
         AND publication.outbox_kind = 'account_routing'
         AND publication.subject_id = ?
         AND publication.id IN (${marks})
         AND publication.event_type = 'account_deleted'
         AND publication.status IN ('pending', 'leased', 'retry', 'succeeded')
    ) = ?`;
    last.params = [
      ...(last.params ?? []),
      route.tenantId,
      route.accountId,
      ...input.ids,
      input.ids.length,
    ];
    let failure: unknown;
    try {
      await this.db.batch([
        effect,
        last,
        this.progressAssertion(input.routeJson, input.userId, input.nextProgressJson),
      ]);
    } catch (error) {
      failure = error;
    }
    const reflected = await this.readExecutionProgress(input.routeJson, input.userId);
    if (reflected === input.nextProgressJson) return true;
    if (failure && reflected === input.expectedProgressJson)
      throw new Error('guest_directory_page_unknown', { cause: failure });
    return false;
  }

  /** One account/subject terminal transition; PII was drained separately and is never bulk-updated here. */
  async finishCoreErasure(input: {
    routeJson: string;
    userId: string;
    expectedProgressJson: string;
    nextProgressJson: string;
    now: number;
  }): Promise<boolean> {
    const route = parseGuestDeletionReceiptV2(input.routeJson, {
      tenantId: this.tenantId,
      userId: input.userId,
    });
    const old = parseGuestDeletionProgress(input.expectedProgressJson),
      next = parseGuestDeletionProgress(input.nextProgressJson);
    if (
      old.stage !== 'final_core' ||
      next.stage !== 'directory_ready' ||
      old.corePermit !== null ||
      next.corePermit !== null ||
      next.revision !== old.revision + 2 ||
      !Number.isSafeInteger(input.now) ||
      input.now < 1
    )
      throw new Error('guest_deletion_terminal_invalid');
    const permitted = parseGuestDeletionProgress(
      JSON.stringify({
        ...old,
        revision: old.revision + 1,
        corePermit: { table: 'identity_accounts', ids: [route.accountId] },
      })
    );
    const permitJson = JSON.stringify(permitted);
    const first = await this.executionCas({ ...input, nextProgressJson: permitJson }, true);
    const last = await this.executionCas({ ...input, expectedProgressJson: permitJson });
    const fence = `EXISTS (
      SELECT 1 FROM core_event_outbox task
       WHERE task.tenant_id = ?
         AND task.id = ?
         AND task.outbox_kind = 'guest_deletion_audit'
         AND task.subject_id = ?
         AND task.operation_id = ?
         AND task.metadata_json = ?
    )`;
    const fenceParams = [
      route.tenantId,
      route.completionAuditId,
      route.userId,
      route.operationId,
      permitJson,
    ];
    const emptyCore = [
      'NOT EXISTS (SELECT 1 FROM passkeys WHERE tenant_id = ? AND user_id = ?)',
      'NOT EXISTS (SELECT 1 FROM totp_credentials WHERE tenant_id = ? AND user_id = ?)',
      `EXISTS (
         SELECT 1 FROM guest_accounts g
          WHERE g.tenant_id = ? AND g.user_id = ?
            AND g.devices_json = '[]'
            AND g.primary_device_id IS NULL
            AND g.primary_resume_credential_hash IS NULL
       )`,
    ].join(' AND ');
    const emptyParams = [
      route.tenantId,
      route.userId,
      route.tenantId,
      route.userId,
      route.tenantId,
      route.userId,
    ];
    const webhookId = `evt_${crypto.randomUUID().replace(/-/g, '')}`;
    const webhookPayload = JSON.stringify({
      event_type: 'account.deleted',
      registration_state: 'guest',
      previous_registration_state: null,
      changed_field: null,
      occurred_at: input.now,
    });
    const statements: PreparedStatement[] = [
      first,
      {
        sql: `INSERT INTO core_event_outbox (
                id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
                status, attempt_count, next_attempt_at, payload_json, created_at, updated_at
              )
              SELECT ?, account.tenant_id, 'account_webhook', 'account.webhook', 'account.deleted',
                     'user', account.user_id, 'pending', 0, 0, ?, ?, ?
                FROM identity_accounts account
               WHERE account.tenant_id = ? AND account.id = ? AND account.user_id = ?
                 AND account.account_route_generation = ?
                 AND account.account_type = 'user'
                 AND account.lifecycle_state = 'deleting'
                 AND ${fence}
                 AND ${emptyCore}
              ON CONFLICT (id) DO NOTHING`,
        params: [
          webhookId,
          webhookPayload,
          input.now,
          input.now,
          route.tenantId,
          route.accountId,
          route.userId,
          route.accountRouteGeneration,
          ...fenceParams,
          ...emptyParams,
        ],
      },
      {
        sql: `UPDATE identity_accounts
                 SET lifecycle_state = 'deleted',
                     display_label = NULL,
                     metadata_json = NULL,
                     updated_at = CASE WHEN updated_at > ? THEN updated_at ELSE ? END
               WHERE tenant_id = ? AND id = ? AND user_id = ?
                 AND account_route_generation = ?
                 AND lifecycle_state = 'deleting'
                 AND ${fence}
                 AND ${emptyCore}`,
        params: [
          input.now,
          input.now,
          route.tenantId,
          route.accountId,
          route.userId,
          route.accountRouteGeneration,
          ...fenceParams,
          ...emptyParams,
        ],
      },
      {
        sql: `UPDATE identity_subjects
                 SET lifecycle_state = 'deleted',
                     updated_at = CASE WHEN updated_at > ? THEN updated_at ELSE ? END,
                     deleted_at = COALESCE(deleted_at, ?)
               WHERE tenant_id = ?
                 AND id IN (
                   SELECT primary_subject_id FROM identity_accounts
                    WHERE tenant_id = ? AND id = ? AND user_id = ? AND lifecycle_state = 'deleted'
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM identity_accounts other
                    WHERE other.tenant_id = identity_subjects.tenant_id
                      AND other.primary_subject_id = identity_subjects.id
                      AND other.id <> ?
                      AND other.lifecycle_state <> 'deleted'
                 )
                 AND ${fence}`,
        params: [
          input.now,
          input.now,
          input.now,
          route.tenantId,
          route.tenantId,
          route.accountId,
          route.userId,
          route.accountId,
          ...fenceParams,
        ],
      },
      {
        sql: `UPDATE guest_accounts
                 SET phase = 'deleted',
                     deleted_at = COALESCE(deleted_at, ?),
                     revision = revision + 1,
                     updated_at = ?
               WHERE tenant_id = ? AND user_id = ?
                 AND phase = 'deleting'
                 AND deletion_operation_id = ?
                 AND deletion_route_json = ?
                 AND ${fence}
                 AND ${emptyCore}
                 AND EXISTS (
                   SELECT 1 FROM identity_accounts
                    WHERE tenant_id = ? AND id = ? AND user_id = ?
                      AND account_route_generation = ?
                      AND lifecycle_state = 'deleted'
                 )`,
        params: [
          input.now,
          input.now,
          route.tenantId,
          route.userId,
          route.operationId,
          input.routeJson,
          ...fenceParams,
          ...emptyParams,
          route.tenantId,
          route.accountId,
          route.userId,
          route.accountRouteGeneration,
        ],
      },
      bumpGuestMutationEpochStatement(input.now),
    ];
    last.sql += ` AND EXISTS (
      SELECT 1 FROM guest_accounts terminal
       WHERE terminal.tenant_id = ? AND terminal.user_id = ?
         AND terminal.phase = 'deleted'
         AND terminal.deletion_operation_id = ?
         AND terminal.deletion_route_json = ?
    )`;
    last.params = [
      ...(last.params ?? []),
      route.tenantId,
      route.userId,
      route.operationId,
      input.routeJson,
    ];
    last.sql += ` AND EXISTS (
      SELECT 1 FROM identity_accounts owner
       WHERE owner.tenant_id = ? AND owner.id = ? AND owner.lifecycle_state = 'deleted'
         AND (
           owner.primary_subject_id IS NULL
           OR EXISTS (
             SELECT 1 FROM identity_subjects subject
              WHERE subject.tenant_id = owner.tenant_id
                AND subject.id = owner.primary_subject_id
                AND subject.lifecycle_state = 'deleted'
           )
           OR EXISTS (
             SELECT 1 FROM identity_subjects retained
               JOIN identity_accounts other
                 ON other.tenant_id = retained.tenant_id
                AND other.primary_subject_id = retained.id
              WHERE retained.tenant_id = owner.tenant_id
                AND retained.id = owner.primary_subject_id
                AND other.id <> owner.id
                AND other.lifecycle_state <> 'deleted'
           )
         )
    )`;
    last.params.push(route.tenantId, route.accountId);

    let failure: unknown;
    try {
      await this.db.batch([
        ...statements,
        last,
        this.progressAssertion(input.routeJson, input.userId, input.nextProgressJson),
      ]);
    } catch (error) {
      failure = error;
    }
    const reflected = await this.readExecutionProgress(input.routeJson, input.userId);
    if (reflected !== input.nextProgressJson) {
      if (failure && reflected === input.expectedProgressJson)
        throw new Error('guest_deletion_terminal_unknown', { cause: failure });
      return false;
    }
    const row = await this.get(input.userId);
    const owner = await this.db.queryOne<{ id: string }>(
      `SELECT id FROM identity_accounts
        WHERE tenant_id = ? AND id = ? AND user_id = ?
          AND account_route_generation = ?
          AND lifecycle_state = 'deleted'`,
      [route.tenantId, route.accountId, route.userId, route.accountRouteGeneration],
      { consistencyClass: 'primary_required' }
    );
    if (
      !row ||
      row.phase !== 'deleted' ||
      row.deletion_operation_id !== route.operationId ||
      row.deletion_route_json !== input.routeJson ||
      !row.deleted_at ||
      !owner
    )
      throw new Error('guest_deletion_terminal_unknown');
    return true;
  }

  async beginDeletion(
    userId: string,
    operationId: string,
    now: number,
    routeJson: string | null = null,
    startedAtMs = now * 1000
  ): Promise<boolean> {
    const result = await this.db.execute(
      `UPDATE guest_accounts SET phase = 'deleting', deletion_operation_id = ?, deletion_route_json = ?, deletion_started_at_ms = ?,
        revision = revision + 1, updated_at = ?
       WHERE tenant_id = ? AND user_id = ? AND phase = 'active'
        AND deletion_due_at IS NOT NULL AND deletion_due_at <= ?
        AND (upgrade_hold_until IS NULL OR upgrade_hold_until <= ?)`,
      [operationId, routeJson, startedAtMs, now, this.tenantId, userId, now, now]
    );
    return result.rowsAffected === 1;
  }

  /**
   * Claim an explicit administrator deletion without applying the retention deadline.
   * The caller must perform its legal-hold check before invoking this transition.
   */
  async beginAdministrativeDeletion(
    userId: string,
    operationId: string,
    now: number,
    routeJson: string,
    startedAtMs = now * 1000
  ): Promise<boolean> {
    if (!routeJson) throw new Error('guest_administrative_deletion_route_required');
    const result = await this.db.execute(
      `UPDATE guest_accounts SET phase = 'deleting', deletion_operation_id = ?,
        deletion_route_json = ?, deletion_started_at_ms = ?, revision = revision + 1,
        updated_at = ?
       WHERE tenant_id = ? AND user_id = ? AND phase = 'active'
       AND EXISTS (SELECT 1 FROM identity_accounts
         WHERE tenant_id = ? AND user_id = ? AND account_type = 'user'
           AND registration_state = 'guest' AND deleted_at IS NULL)`,
      [operationId, routeJson, startedAtMs, now, this.tenantId, userId, this.tenantId, userId]
    );
    return result.rowsAffected === 1;
  }

  async completeDeletion(userId: string, operationId: string, now: number): Promise<boolean> {
    const result = await this.db.execute(
      `UPDATE guest_accounts SET phase = 'deleted', deleted_at = ?,
        revision = revision + 1, updated_at = ?
       WHERE tenant_id = ? AND user_id = ? AND phase = 'deleting' AND deletion_operation_id = ?`,
      [now, now, this.tenantId, userId, operationId]
    );
    return result.rowsAffected === 1;
  }

  listDeletionCandidates(now: number, limit = 50): Promise<GuestLifecycleRow[]> {
    return this.db
      .query<GuestLifecycleRow>(
        `SELECT * FROM guest_accounts WHERE tenant_id = ? AND
        (phase = 'deleting' OR (phase = 'deleted' AND EXISTS (
          SELECT 1 FROM core_event_outbox task
           WHERE task.tenant_id = guest_accounts.tenant_id
             AND task.outbox_kind = 'guest_deletion_audit'
             AND task.subject_id = guest_accounts.user_id
             AND task.operation_id = guest_accounts.deletion_operation_id
             AND task.status IN ('pending', 'retry')
        )) OR (phase = 'active' AND deletion_due_at <= ?
         AND (upgrade_hold_until IS NULL OR upgrade_hold_until <= ?)))
       ORDER BY updated_at, user_id LIMIT ?`,
        [this.tenantId, now, now, limit],
        { consistencyClass: 'primary_required' }
      )
      .then((rows) => rows.map(normalizedLifecycle));
  }

  /** A preview records revisions; changed, promoted, or deleting accounts are skipped. */
  async applyRetention(
    userId: string,
    expectedRevision: number,
    days: number | null,
    policyVersion: string,
    now: number,
    applicationId: string | null = null
  ): Promise<boolean> {
    // Validate without trusting input to determine a SQL expression.
    getGuestDeletionDueAt(0, days);
    const webhookId = `evt_${crypto.randomUUID().replace(/-/g, '')}`;
    const webhookNowMs = nextAccountWebhookTimestampMs();
    const webhookPayload = JSON.stringify({
      event_type: 'account.updated',
      registration_state: 'guest',
      previous_registration_state: null,
      changed_field: 'account',
      occurred_at: webhookNowMs,
    });
    const results = await this.db.batch([
      {
        sql: `INSERT INTO core_event_outbox (
                id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
                status, attempt_count, next_attempt_at, payload_json, created_at, updated_at
              )
              SELECT ?, account.tenant_id, 'account_webhook', 'account.webhook', 'account.updated',
                     'user', account.user_id, 'pending', 0, 0, ?, ?, ?
                FROM identity_accounts account
                JOIN guest_accounts guest
                  ON guest.tenant_id = account.tenant_id AND guest.user_id = account.user_id
               WHERE guest.tenant_id = ? AND guest.user_id = ?
                 AND guest.phase = 'active' AND guest.revision = ?
                 AND account.account_type = 'user'
                 AND account.registration_state = 'guest'
                 AND account.directory_publication_state = 'active'
                 AND account.deleted_at IS NULL
                 AND account.lifecycle_state <> 'deleted'
              ON CONFLICT (id) DO NOTHING`,
        params: [
          webhookId,
          webhookPayload,
          webhookNowMs,
          webhookNowMs,
          this.tenantId,
          userId,
          expectedRevision,
        ],
      },
      {
        sql: `UPDATE guest_accounts SET deletion_due_at = ${days === null ? 'NULL' : 'created_at + ?'},
          policy_version = ?, retention_application_id = ?, revision = revision + 1, updated_at = ?
         WHERE tenant_id = ? AND user_id = ? AND phase = 'active' AND revision = ?`,
        params: [
          ...(days === null ? [] : [days * 86400]),
          policyVersion,
          applicationId,
          now,
          this.tenantId,
          userId,
          expectedRevision,
        ],
      },
    ]);
    return results[1].rowsAffected === 1;
  }
}
