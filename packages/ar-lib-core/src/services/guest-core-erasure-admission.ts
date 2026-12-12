import type { DatabaseAdapter } from '../db/adapter';
import { assertGuestErasureBackend } from './guest-erasure-backend';

const PRIMARY = { consistencyClass: 'primary_required' } as const;
const unavailable = (): never => {
  throw new Error('guest_core_admission_unavailable');
};

const CONSOLIDATED_CORE_TABLES = [
  'passkeys',
  'totp_credentials',
  'identity_accounts',
  'identity_subjects',
  'guest_accounts',
  'core_event_outbox',
  'legal_holds',
  'core_coordination_state',
] as const;

const CONSOLIDATED_COLUMN_PROBES = [
  'SELECT tenant_id, user_id, account_id, phase, primary_device_id, primary_resume_credential_hash, devices_json, upgrades_json, deletion_operation_id, deletion_route_json, deletion_started_at_ms, deleted_at, revision FROM guest_accounts LIMIT 0',
  'SELECT id, tenant_id, outbox_kind, topic, subject_type, subject_id, operation_id, status, payload_json, metadata_json, completed_at FROM core_event_outbox LIMIT 0',
  'SELECT id, tenant_id, user_id, lifecycle_state, legal_hold_active, legal_hold_state, active_legal_hold_id, legal_hold_generation, account_route_generation FROM identity_accounts LIMIT 0',
  'SELECT id, tenant_id, subject_type, subject_id, state FROM legal_holds LIMIT 0',
  'SELECT scope_id, namespace, state_key, epoch_or_version FROM core_coordination_state LIMIT 0',
  'SELECT id, tenant_id, user_id FROM passkeys LIMIT 0',
  'SELECT id, tenant_id, user_id, backup_codes_json, version FROM totp_credentials LIMIT 0',
] as const;

async function assertPgPhysicalContext(db: DatabaseAdapter): Promise<void> {
  if (db.getType() !== 'postgres') return;
  const names = CONSOLIDATED_CORE_TABLES.map((name) => `'${name}'`).join(',');
  try {
    const row = await db.queryOne<{ valid: number | string }>(
      `SELECT CASE
        WHEN current_schema() = 'public'
          AND current_setting('session_replication_role') = 'origin'
          AND bool_and(COALESCE(to_regclass(name) = to_regclass('public.' || name), 0 = 1))
        THEN 1 ELSE 0
       END AS valid
       FROM unnest(ARRAY[${names}]) names(name)`,
      [],
      PRIMARY
    );
    if (Number(row?.valid) !== 1) unavailable();
  } catch {
    unavailable();
  }
}

async function assertSchema(db: DatabaseAdapter): Promise<void> {
  try {
    for (const sql of CONSOLIDATED_COLUMN_PROBES) {
      await db.query(sql, [], PRIMARY);
    }
  } catch {
    unavailable();
  }
}

/** Fresh verified physical connection only; share schema work for one bounded invocation, never globally. */
export function createGuestCoreErasureAdmissionGuard(db: DatabaseAdapter): () => Promise<void> {
  let schema: Promise<void> | undefined;
  return async () => {
    assertGuestErasureBackend(db);
    await assertPgPhysicalContext(db);
    schema ??= assertSchema(db);
    await schema;
    let epoch: { epoch_or_version: number | string } | null = null;
    try {
      epoch = await db.queryOne<{ epoch_or_version: number | string }>(
        `SELECT epoch_or_version FROM core_coordination_state
         WHERE scope_id = '__shard__' AND namespace = 'guest_mutation_epoch' AND state_key = 'singleton'`,
        [],
        PRIMARY
      );
    } catch {
      unavailable();
    }
    if (
      !epoch ||
      !Number.isSafeInteger(Number(epoch.epoch_or_version)) ||
      Number(epoch.epoch_or_version) < 0
    )
      unavailable();
  };
}

export async function assertGuestCoreErasureAdmission(db: DatabaseAdapter): Promise<void> {
  await createGuestCoreErasureAdmissionGuard(db)();
}
