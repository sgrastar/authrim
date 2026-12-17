/**
 * The Core side of an account lifecycle transition over DatabaseAdapter, in SQL both D1 and
 * PostgreSQL run alike: read one snapshot (primary), then one batch whose first statement is a
 * compare-and-set on the raw row read (lifecycle_state and the exact metadata_json text, or
 * IS NULL), and whose other statements only take effect when that one did (each gated by EXISTS
 * on the new lifecycle and the new metadata text, which carries this transition's own version and
 * operation, so no other write can match it).
 */
import type { DatabaseAdapter, PreparedStatement } from '../../db/adapter';
import { SUBJECT_UPDATED_AT_FORWARD_SQL } from '../identity-assurance';
import { nextAccountWebhookTimestampMs } from '../../repositories/identity/canonical-identity';
import {
  parseAccountMetadata,
  recordedLifecycleOperation,
  recordedLifecycleVersion,
  type CoreDeletionColumns,
  type CoreLifecycleSnapshot,
} from './decide';

interface SnapshotRow {
  id: string;
  user_id: string;
  lifecycle_state: string;
  metadata_json: string | null;
  primary_subject_id: string | null;
  directory_publication_state: string | null;
  subject_lifecycle_state: string | null;
  registration_state: string | null;
}

interface DeletionColumnsRow {
  account_type: string;
  account_route_generation: number | string;
  deleted_at: number | string | null;
  held: number | string;
  guest_deleting: number | string;
}

/**
 * The deletion's extra columns (hold, guest phase, route generation), selected in the same read
 * as the snapshot. Only a deletion asks for them: every other transition keeps its SQL as it is.
 */
const DELETION_COLUMNS_SQL = `,
            a.account_type AS account_type,
            a.account_route_generation AS account_route_generation,
            a.deleted_at AS deleted_at,
            CASE WHEN a.legal_hold_state = 'inactive' AND a.legal_hold_active = 0
                       AND a.active_legal_hold_id IS NULL
                       AND NOT EXISTS (SELECT 1 FROM legal_holds h
                         WHERE h.tenant_id = a.tenant_id AND h.subject_id = a.id
                           AND h.subject_type = 'account' AND h.state = 'active')
                 THEN 0 ELSE 1 END AS held,
            CASE WHEN EXISTS (SELECT 1 FROM guest_accounts g
                   WHERE g.tenant_id = a.tenant_id AND g.user_id = a.user_id
                     AND g.phase = 'deleting')
                 THEN 1 ELSE 0 END AS guest_deleting`;

/**
 * The account's lifecycle snapshot. The deletion's hold and route columns are read only with
 * `deletion: true`, so the read every other caller makes is the same statement as before.
 */
export async function readCoreLifecycleSnapshot(
  adapter: DatabaseAdapter,
  input: { tenantId: string; userId: string; expectedAccountId?: string },
  options: { deletion?: boolean } = {}
): Promise<CoreLifecycleSnapshot | null> {
  const row = await adapter.queryOne<SnapshotRow & Partial<DeletionColumnsRow>>(
    `SELECT a.id AS id, a.user_id AS user_id, a.lifecycle_state AS lifecycle_state,
            a.metadata_json AS metadata_json, a.primary_subject_id AS primary_subject_id,
            a.directory_publication_state AS directory_publication_state,
            a.registration_state AS registration_state,
            s.lifecycle_state AS subject_lifecycle_state${options.deletion ? DELETION_COLUMNS_SQL : ''}
       FROM identity_accounts a
       LEFT JOIN identity_subjects s ON s.id = a.primary_subject_id AND s.tenant_id = a.tenant_id
      WHERE a.user_id = ? AND a.tenant_id = ?${input.expectedAccountId === undefined ? '' : ' AND a.id = ?'}
      LIMIT 1`,
    [
      input.userId,
      input.tenantId,
      ...(input.expectedAccountId === undefined ? [] : [input.expectedAccountId]),
    ],
    { consistencyClass: 'primary_required' }
  );
  if (!row) return null;
  const metadata = parseAccountMetadata(row.metadata_json);
  return {
    tenantId: input.tenantId,
    accountId: row.id,
    userId: row.user_id,
    lifecycleState: row.lifecycle_state,
    metadataJson: row.metadata_json,
    primarySubjectId: row.primary_subject_id,
    subjectLifecycleState: row.subject_lifecycle_state,
    directoryPublicationState: row.directory_publication_state,
    registrationState: row.registration_state,
    metadata,
    versionMs: recordedLifecycleVersion(metadata),
    operationId: recordedLifecycleOperation(metadata),
    ...(options.deletion ? { deletion: deletionColumns(row) } : {}),
  };
}

function deletionColumns(row: Partial<DeletionColumnsRow>): CoreDeletionColumns {
  const generation = Number(row.account_route_generation);
  if (typeof row.account_type !== 'string' || !Number.isSafeInteger(generation))
    throw new Error('account_deletion_snapshot_invalid');
  const deletedAt =
    row.deleted_at === null || row.deleted_at === undefined ? null : Number(row.deleted_at);
  return {
    accountType: row.account_type,
    accountRouteGeneration: generation,
    deletedAt: deletedAt !== null && Number.isSafeInteger(deletedAt) ? deletedAt : null,
    held: Number(row.held) !== 0,
    guestDeleting: Number(row.guest_deleting) !== 0,
  };
}

/** An extra condition on the CAS statement (a deletion's acceptance predicate). */
export interface LifecycleCasPredicate {
  /** SQL over `identity_accounts` (unqualified columns), joined to the CAS WHERE with AND. */
  sql: string;
  params: readonly unknown[];
}

/**
 * Where a statement co-committed with the transition reads its gate: it must select from `table`
 * with this WHERE (it matches exactly when the CAS applied). A lifecycle transition gates on
 * `identity_accounts`; a passkey enrolment link write gates on its own `core_coordination_state`
 * row.
 */
export interface CoreLifecycleCommitGate {
  table: 'identity_accounts' | 'core_coordination_state';
  where: string;
  params: readonly unknown[];
}

export function lifecycleCommitGate(
  snapshot: CoreLifecycleSnapshot,
  next: { lifecycleState: string; metadataJson: string }
): CoreLifecycleCommitGate {
  return {
    table: 'identity_accounts',
    where: 'id = ? AND tenant_id = ? AND lifecycle_state = ? AND metadata_json = ?',
    params: [snapshot.accountId, snapshot.tenantId, next.lifecycleState, next.metadataJson],
  };
}

/**
 * The gate for a statement that must land only while Core still holds snapshot S as it was read
 * (a replay's or a convergence's own marker: nothing else is written).
 */
export function lifecycleHoldGate(snapshot: CoreLifecycleSnapshot): CoreLifecycleCommitGate {
  return snapshot.metadataJson === null
    ? {
        table: 'identity_accounts',
        where: 'id = ? AND tenant_id = ? AND lifecycle_state = ? AND metadata_json IS NULL',
        params: [snapshot.accountId, snapshot.tenantId, snapshot.lifecycleState],
      }
    : lifecycleCommitGate(snapshot, {
        lifecycleState: snapshot.lifecycleState,
        metadataJson: snapshot.metadataJson,
      });
}

/** The transition's batch: account CAS, subject, then the co-committed statements. */
export function buildLifecycleCasStatements(
  snapshot: CoreLifecycleSnapshot,
  next: { lifecycleState: string; metadataJson: string; versionMs: number },
  coCommitted: readonly PreparedStatement[] = [],
  options: { accountOnly?: boolean; casPredicate?: LifecycleCasPredicate } = {}
): PreparedStatement[] {
  const metadataMatch =
    snapshot.metadataJson === null ? 'metadata_json IS NULL' : 'metadata_json = ?';
  const gate = lifecycleCommitGate(snapshot, next);
  const terminal = next.lifecycleState === 'deleting' || next.lifecycleState === 'deleted';
  return [
    {
      sql: `UPDATE identity_accounts
               SET lifecycle_state = ?, metadata_json = ?,
                   updated_at = CASE WHEN updated_at > ? THEN updated_at ELSE ? END
             WHERE id = ? AND tenant_id = ? AND user_id = ?
               AND lifecycle_state = ? AND ${metadataMatch}
               AND lifecycle_state <> 'deleted'${options.casPredicate ? `\n               AND (${options.casPredicate.sql})` : ''}`,
      params: [
        next.lifecycleState,
        next.metadataJson,
        next.versionMs,
        next.versionMs,
        snapshot.accountId,
        snapshot.tenantId,
        snapshot.userId,
        snapshot.lifecycleState,
        ...(snapshot.metadataJson === null ? [] : [snapshot.metadataJson]),
        ...(options.casPredicate?.params ?? []),
      ],
      expectedRowsAffected: 1,
    },
    ...(snapshot.primarySubjectId && !options.accountOnly
      ? [
          {
            sql: `UPDATE identity_subjects SET lifecycle_state = ?, ${SUBJECT_UPDATED_AT_FORWARD_SQL}
                   WHERE id = ? AND tenant_id = ?
                     AND ${terminal ? "lifecycle_state <> 'deleted'" : "lifecycle_state NOT IN ('deleting', 'deleted')"}
                     AND EXISTS (SELECT 1 FROM identity_accounts WHERE ${gate.where})`,
            params: [
              next.lifecycleState,
              next.versionMs,
              next.versionMs,
              snapshot.primarySubjectId,
              snapshot.tenantId,
              ...gate.params,
            ],
          },
        ]
      : []),
    ...accountUpdatedEvent(snapshot, next, gate),
    ...coCommitted,
  ];
}

/**
 * The `account.updated` webhook event of a transition that changes the lifecycle or the status,
 * co-committed (gated on the CAS) for a published user account, as the runtime writer emits it.
 */
function accountUpdatedEvent(
  snapshot: CoreLifecycleSnapshot,
  next: { lifecycleState: string; metadataJson: string },
  gate: CoreLifecycleCommitGate
): PreparedStatement[] {
  const nextStatus = (JSON.parse(next.metadataJson) as Record<string, unknown>).status;
  const changed =
    snapshot.lifecycleState !== next.lifecycleState || snapshot.metadata.status !== nextStatus;
  if (!changed || next.lifecycleState === 'deleting' || next.lifecycleState === 'deleted')
    return [];
  const occurredAt = nextAccountWebhookTimestampMs();
  return [
    {
      sql: `INSERT INTO core_event_outbox (
              id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
              status, attempt_count, next_attempt_at, payload_json, created_at, updated_at)
            SELECT CAST(? AS TEXT), CAST(? AS TEXT), 'account_webhook', 'account.webhook',
                   'account.updated', 'user', CAST(? AS TEXT), 'pending', 0, 0, CAST(? AS TEXT),
                   CAST(? AS BIGINT), CAST(? AS BIGINT)
              FROM ${gate.table}
             WHERE ${gate.where} AND account_type = 'user' AND directory_publication_state = 'active'
            ON CONFLICT (id) DO NOTHING`,
      params: [
        `evt_${crypto.randomUUID().replace(/-/g, '')}`,
        snapshot.tenantId,
        snapshot.userId,
        JSON.stringify({
          user_id: snapshot.userId,
          event_type: 'account.updated',
          registration_state: snapshot.registrationState ?? null,
          previous_registration_state: null,
          changed_field: 'account',
          occurred_at: occurredAt,
        }),
        occurredAt,
        occurredAt,
        ...gate.params,
      ],
    },
  ];
}

/** Whether a batch failed only because its CAS matched no row (a concurrent change). */
export function isLifecycleCasMiss(error: unknown): boolean {
  return error instanceof Error && error.message === 'database_batch_rows_affected_mismatch';
}
