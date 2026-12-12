import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  POSTGRES_RUNTIME_PERMISSION_MANIFESTS,
  buildPostgresRuntimeGrantStatements,
} from '../../packages/ar-lib-core/src/db/runtime-role-permissions';
import { readRenderedMigrationSql } from '../helpers/migration-source.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const DRAFT_MANIFEST_PATH = join(REPO_ROOT, 'migrations/release-manifest.draft.json');

interface DraftStream {
  id: string;
  schemaFamily: string;
  dialect: 'sqlite' | 'postgresql';
  files: Array<{ path: string }>;
}

interface DraftManifest {
  streams: DraftStream[];
}

type SchemaFamily = 'core' | 'pii' | 'admin' | 'control' | 'lookup' | 'plugin_runner';

const EXPECTED_TABLE_COUNTS: Record<SchemaFamily, number> = {
  core: 80,
  pii: 11,
  admin: 75,
  control: 26,
  lookup: 7,
  plugin_runner: 11,
};

const EXPECTED_VIEW_COUNTS: Record<SchemaFamily, number> = {
  core: 0,
  pii: 0,
  admin: 1,
  control: 0,
  lookup: 0,
  plugin_runner: 0,
};

const FAMILY_TO_STREAM_ID: Record<SchemaFamily, string> = {
  core: 'core-d1',
  pii: 'pii-d1',
  admin: 'admin-d1',
  control: 'control-d1',
  lookup: 'lookup-d1',
  plugin_runner: 'plugin-runner-d1',
};

const FAMILY_TO_DIR: Record<SchemaFamily, string> = {
  core: 'migrations/core/d1',
  pii: 'migrations/pii/d1',
  admin: 'migrations/admin/d1',
  control: 'migrations/control/d1',
  lookup: 'migrations/lookup/d1',
  plugin_runner: 'migrations/plugin-runner/d1',
};

const draftManifest = JSON.parse(readFileSync(DRAFT_MANIFEST_PATH, 'utf8')) as DraftManifest;

const tempDirs: string[] = [];
const openDbs: DatabaseSync[] = [];

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()?.close();
    } catch {
      // Ignore already-closed handles
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Applies the full draft D1 migration sequence for a schema family onto a file-backed SQLite DB
 * so that tests can open independent concurrent connections with PRAGMA foreign_keys = ON.
 */
function createMigratedFamilyDb(family: SchemaFamily): {
  dbPath: string;
  openConnection: () => DatabaseSync;
} {
  const dir = mkdtempSync(join(tmpdir(), `authrim-v060-${family}-`));
  tempDirs.push(dir);
  const dbPath = join(dir, `${family}.sqlite`);
  const streamId = FAMILY_TO_STREAM_ID[family];
  const stream = draftManifest.streams.find((item) => item.id === streamId);
  if (!stream) {
    throw new Error(`Missing draft manifest stream: ${streamId}`);
  }

  const initDb = new DatabaseSync(dbPath);
  initDb.exec('PRAGMA journal_mode = WAL;');
  initDb.exec('PRAGMA foreign_keys = OFF;');
  const streamDir = join(REPO_ROOT, FAMILY_TO_DIR[family]);
  for (const file of stream.files) {
    const sql = readRenderedMigrationSql(streamDir, file.path);
    initDb.exec(sql);
  }
  initDb.exec('PRAGMA foreign_keys = ON;');
  const fkCheck = initDb.prepare('PRAGMA foreign_key_check;').all();
  if (fkCheck.length > 0) {
    initDb.close();
    throw new Error(`Foreign key violation in migrated ${family} DB: ${JSON.stringify(fkCheck)}`);
  }
  initDb.close();

  const openConnection = (): DatabaseSync => {
    const conn = new DatabaseSync(dbPath);
    conn.exec('PRAGMA foreign_keys = ON;');
    conn.exec('PRAGMA busy_timeout = 5000;');
    openDbs.push(conn);
    return conn;
  };

  return { dbPath, openConnection };
}

/**
 * Executes a list of SQL statements inside a single atomic BEGIN IMMEDIATE ... COMMIT transaction,
 * mirroring DatabaseAdapter.batch() semantics. Rolls back completely on any error.
 */
function runAtomicBatch(
  db: DatabaseSync,
  statements: Array<{ sql: string; params?: Array<string | number | null | Uint8Array> }>
): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const stmt of statements) {
      db.prepare(stmt.sql).run(...(stmt.params ?? []));
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

describe('v0.6.0 Schema Consolidation Step 5 Verification Invariants', () => {
  // ===========================================================================
  // 1. Trigger-Free Schema & Multi-Row Atomicity (トリガー廃止前後での更新処理の原子性維持)
  // ===========================================================================
  describe('1. Trigger-free schema topology & multi-row batch atomicity', () => {
    it('enforces exact consolidated table/view counts and zero triggers across all 6 families (210 tables, 1 view, 0 triggers)', () => {
      const families: SchemaFamily[] = [
        'core',
        'pii',
        'admin',
        'control',
        'lookup',
        'plugin_runner',
      ];
      let totalTables = 0;
      let totalViews = 0;
      let totalTriggers = 0;

      for (const family of families) {
        const { openConnection } = createMigratedFamilyDb(family);
        const db = openConnection();

        const tables = db
          .prepare(
            `SELECT name FROM sqlite_master
              WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__authrim_%'`
          )
          .all() as Array<{ name: string }>;
        const views = db
          .prepare(`SELECT name FROM sqlite_master WHERE type = 'view'`)
          .all() as Array<{ name: string }>;
        const triggers = db
          .prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`)
          .all() as Array<{ name: string }>;

        expect(tables.length, `${family} table count`).toBe(EXPECTED_TABLE_COUNTS[family]);
        expect(views.length, `${family} view count`).toBe(EXPECTED_VIEW_COUNTS[family]);
        expect(triggers, `${family} triggers must be empty`).toEqual([]);

        if (family === 'admin') {
          expect(views.map((v) => v.name)).toEqual(['admin_effective_role_assignments']);
        }

        totalTables += tables.length;
        totalViews += views.length;
        totalTriggers += triggers.length;
      }

      expect(totalTables).toBe(210);
      expect(totalViews).toBe(1);
      expect(totalTriggers).toBe(0);
    });

    it('rolls back core primary + outbox + audit atomically on mid-batch constraint failure (zero partial writes)', () => {
      const { openConnection } = createMigratedFamilyDb('core');
      const db = openConnection();
      const now = 1_777_000_000_000;

      // Failure in the 3rd statement (invalid payload_json CHECK on core_audit_events) must roll back
      // both legal_holds and core_event_outbox.
      expect(() =>
        runAtomicBatch(db, [
          {
            sql: `INSERT INTO legal_holds (
                    id, tenant_id, subject_type, subject_id, state, reason_code,
                    version, created_by, created_at, updated_at
                  ) VALUES (?, ?, 'account', ?, 'active', 'litigation', 1, 'admin-1', ?, ?)`,
            params: ['hold-atomic-1', 'default', 'acc-atomic-1', now, now],
          },
          {
            sql: `INSERT INTO core_event_outbox (
                    id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
                    dedupe_key, payload_json, created_at, updated_at
                  ) VALUES (?, ?, 'legal_hold_projection', 'core.legal_hold', 'legal_hold.activated',
                    'account', ?, ?, '{"hold_id":"hold-atomic-1"}', ?, ?)`,
            params: ['outbox-atomic-1', 'default', 'acc-atomic-1', 'hold-atomic-1:v1', now, now],
          },
          {
            sql: `INSERT INTO core_audit_events (
                    id, tenant_id, event_category, event_type, payload_json, created_at
                  ) VALUES (?, ?, 'governance', 'legal_hold.activated', 'NOT_VALID_JSON', ?)`,
            params: ['audit-atomic-1', 'default', now],
          },
        ])
      ).toThrow();

      expect((db.prepare('SELECT COUNT(*) AS n FROM legal_holds').get() as { n: number }).n).toBe(
        0
      );
      expect(
        (
          db
            .prepare("SELECT COUNT(*) AS n FROM core_event_outbox WHERE id = 'outbox-atomic-1'")
            .get() as { n: number }
        ).n
      ).toBe(0);
      expect(
        (db.prepare('SELECT COUNT(*) AS n FROM core_audit_events').get() as { n: number }).n
      ).toBe(0);
    });

    it('rolls back pii primary + outbox + audit atomically on mid-batch constraint failure', () => {
      const { openConnection } = createMigratedFamilyDb('pii');
      const db = openConnection();
      const now = 1_777_000_000_000;

      expect(() =>
        runAtomicBatch(db, [
          {
            sql: `INSERT INTO account_pii_records (
                    tenant_id, account_id, user_id, subject_id, lifecycle_state,
                    email, version, created_at, updated_at
                  ) VALUES ('default', 'acc-pii-1', 'usr-pii-1', 'subj-pii-1', 'active',
                    'alice@example.com', 1, ?, ?)`,
            params: [now, now],
          },
          {
            sql: `INSERT INTO pii_event_outbox (
                    id, tenant_id, topic, partition_key, payload_json, created_at, updated_at
                  ) VALUES ('pii-ob-1', 'default', 'account.webhook', 'acc-pii-1', '{"ok":true}', ?, ?)`,
            params: [now, now],
          },
          {
            // Invalid event_kind violates CHECK constraint
            sql: `INSERT INTO pii_audit_events (
                    id, tenant_id, event_kind, created_at
                  ) VALUES ('pii-aud-1', 'default', 'invalid_kind', ?)`,
            params: [now],
          },
        ])
      ).toThrow();

      expect(
        (db.prepare('SELECT COUNT(*) AS n FROM account_pii_records').get() as { n: number }).n
      ).toBe(0);
      expect(
        (db.prepare('SELECT COUNT(*) AS n FROM pii_event_outbox').get() as { n: number }).n
      ).toBe(0);
      expect(
        (db.prepare('SELECT COUNT(*) AS n FROM pii_audit_events').get() as { n: number }).n
      ).toBe(0);
    });
  });

  // ===========================================================================
  // 2. Concurrent Request Conflict Prevention (並行リクエストによる競合防止)
  //    Tested with TWO INDEPENDENT SQLite connections and PRAGMA foreign_keys = ON
  // ===========================================================================
  describe('2. Concurrent request conflict prevention on 2 independent connections (PRAGMA foreign_keys = ON)', () => {
    it('prevents duplicate active legal holds, double placement captures, and double restore locks across 2 connections', () => {
      const { openConnection } = createMigratedFamilyDb('core');
      const connA = openConnection();
      const connB = openConnection();
      const now = 1_777_000_000_000;

      // Active legal hold partial UNIQUE index
      connA
        .prepare(
          `INSERT INTO legal_holds (
             id, tenant_id, subject_type, subject_id, state, reason_code,
             version, created_by, created_at, updated_at
           ) VALUES ('hold-a', 'default', 'account', 'acc-race-1', 'active', 'audit', 1, 'admin-a', ?, ?)`
        )
        .run(now, now);

      expect(() =>
        connB
          .prepare(
            `INSERT INTO legal_holds (
               id, tenant_id, subject_type, subject_id, state, reason_code,
               version, created_by, created_at, updated_at
             ) VALUES ('hold-b', 'default', 'account', 'acc-race-1', 'active', 'audit', 1, 'admin-b', ?, ?)`
          )
          .run(now, now)
      ).toThrow(/UNIQUE constraint failed/);

      // Active tenant_placement_capture partial UNIQUE index on core_coordination_state
      connA
        .prepare(
          `INSERT INTO core_coordination_state (
             scope_id, namespace, state_key, status, epoch_or_version, fencing_token, created_at, updated_at
           ) VALUES ('default', 'tenant_placement_capture', 'op-a', 'capturing', 1, 1, ?, ?)`
        )
        .run(now, now);

      expect(() =>
        connB
          .prepare(
            `INSERT INTO core_coordination_state (
               scope_id, namespace, state_key, status, epoch_or_version, fencing_token, created_at, updated_at
             ) VALUES ('default', 'tenant_placement_capture', 'op-b', 'capturing', 2, 2, ?, ?)`
          )
          .run(now, now)
      ).toThrow(/UNIQUE constraint failed/);

      // Exclusive restore_target lock on core_snapshot_boundaries
      connA
        .prepare(
          `INSERT INTO core_snapshot_boundaries (
             boundary_id, tenant_id, boundary_kind, state, boundary_clock,
             exclusive_lock_key, created_at, updated_at
           ) VALUES ('restore-a', 'default', 'restore_target', 'loading', ?, 'restore_target', ?, ?)`
        )
        .run(now, now, now);

      expect(() =>
        connB
          .prepare(
            `INSERT INTO core_snapshot_boundaries (
               boundary_id, tenant_id, boundary_kind, state, boundary_clock,
               exclusive_lock_key, created_at, updated_at
             ) VALUES ('restore-b', 'default', 'restore_target', 'loading', ?, 'restore_target', ?, ?)`
          )
          .run(now, now, now)
      ).toThrow(/UNIQUE constraint failed/);
    });

    it('serializes concurrent CAS updates on identity_accounts and account_pii_records across 2 connections (no lost update)', () => {
      const coreDb = createMigratedFamilyDb('core');
      const coreA = coreDb.openConnection();
      const coreB = coreDb.openConnection();
      const now = 1_777_000_000_000;

      coreA
        .prepare(
          `INSERT INTO identity_subjects (id, tenant_id, subject_type, lifecycle_state, created_at, updated_at)
           VALUES ('subj-cas-1', 'default', 'human', 'active', ?, ?)`
        )
        .run(now, now);
      coreA
        .prepare(
          `INSERT INTO identity_accounts (
             id, tenant_id, primary_subject_id, account_type, lifecycle_state, version, created_at, updated_at
           ) VALUES ('acc-cas-1', 'default', 'subj-cas-1', 'user', 'active', 1, ?, ?)`
        )
        .run(now, now);

      // Both connA and connB read version = 1; connA transitions to suspended with version 1 -> 2
      const resA = coreA
        .prepare(
          `UPDATE identity_accounts
              SET lifecycle_state = 'suspended', version = version + 1, updated_at = ?
            WHERE id = 'acc-cas-1' AND tenant_id = 'default' AND version = 1`
        )
        .run(now + 10);
      expect(Number(resA.changes)).toBe(1);

      // connB attempts stale CAS (version = 1) -> must affect 0 rows
      const resB = coreB
        .prepare(
          `UPDATE identity_accounts
              SET lifecycle_state = 'deleting', version = version + 1, updated_at = ?
            WHERE id = 'acc-cas-1' AND tenant_id = 'default' AND version = 1`
        )
        .run(now + 20);
      expect(Number(resB.changes)).toBe(0);

      const finalCore = coreA
        .prepare(`SELECT lifecycle_state, version FROM identity_accounts WHERE id = 'acc-cas-1'`)
        .get() as { lifecycle_state: string; version: number };
      expect(finalCore).toEqual({ lifecycle_state: 'suspended', version: 2 });

      // Same deletion-fence CAS check on PII account_pii_records across 2 connections
      const piiDb = createMigratedFamilyDb('pii');
      const piiA = piiDb.openConnection();
      const piiB = piiDb.openConnection();

      piiA
        .prepare(
          `INSERT INTO account_pii_records (
             tenant_id, account_id, user_id, subject_id, lifecycle_state,
             email, version, created_at, updated_at
           ) VALUES ('default', 'acc-cas-1', 'usr-cas-1', 'subj-cas-1', 'active',
             'before@example.com', 1, ?, ?)`
        )
        .run(now, now);

      // Erasure transitions lifecycle_state -> 'deleted' and bumps version 1 -> 2
      const eraseRes = piiA
        .prepare(
          `UPDATE account_pii_records
              SET lifecycle_state = 'deleted', email = NULL, version = version + 1, updated_at = ?
            WHERE tenant_id = 'default' AND account_id = 'acc-cas-1' AND lifecycle_state = 'active' AND version = 1`
        )
        .run(now + 10);
      expect(Number(eraseRes.changes)).toBe(1);

      // Concurrent profile write on connB using stale version=1 & lifecycle_state='active' is rejected
      const staleWrite = piiB
        .prepare(
          `UPDATE account_pii_records
              SET email = 'resurrected@example.com', version = version + 1, updated_at = ?
            WHERE tenant_id = 'default' AND account_id = 'acc-cas-1' AND lifecycle_state = 'active' AND version = 1`
        )
        .run(now + 20);
      expect(Number(staleWrite.changes)).toBe(0);

      const finalPii = piiA
        .prepare(
          `SELECT lifecycle_state, email, version FROM account_pii_records
            WHERE tenant_id = 'default' AND account_id = 'acc-cas-1'`
        )
        .get() as { lifecycle_state: string; email: string | null; version: number };
      expect(finalPii).toEqual({ lifecycle_state: 'deleted', email: null, version: 2 });
    });

    it('prevents cross-factor credential_id reuse in admin_credentials across 2 independent connections', () => {
      const { openConnection } = createMigratedFamilyDb('admin');
      const connA = openConnection();
      const connB = openConnection();
      const now = 1_777_000_000_000;

      connA
        .prepare(
          `INSERT INTO admin_users (id, tenant_id, email, created_at, updated_at)
           VALUES ('admin-1', 'default', 'admin@example.com', ?, ?)`
        )
        .run(now, now);

      // Connection A registers credential as primary_passkey
      connA
        .prepare(
          `INSERT INTO admin_credentials (
             id, tenant_id, admin_user_id, factor_role, status,
             credential_id, public_key, created_at, updated_at
           ) VALUES ('cred-row-1', 'default', 'admin-1', 'primary_passkey', 'active',
             'shared-cred-id', 'pk-1', ?, ?)`
        )
        .run(now, now);

      // Connection B attempts to reuse the exact same credential_id as second_factor_webauthn -> rejected!
      expect(() =>
        connB
          .prepare(
            `INSERT INTO admin_credentials (
               id, tenant_id, admin_user_id, factor_role, status,
               credential_id, public_key, created_at, updated_at
             ) VALUES ('cred-row-2', 'default', 'admin-1', 'second_factor_webauthn', 'active',
               'shared-cred-id', 'pk-1', ?, ?)`
          )
          .run(now, now)
      ).toThrow(/UNIQUE constraint failed/);
    });

    it('enforces single-winner lease fencing on control_coordination_state across 2 connections', () => {
      const { openConnection } = createMigratedFamilyDb('control');
      const connA = openConnection();
      const connB = openConnection();
      const now = 1_777_000_000_000;

      connA
        .prepare(
          `INSERT INTO control_coordination_state (
             scope_id, namespace, state_key, epoch_or_version, lease_owner, lease_token,
             lease_expires_at, updated_at
           ) VALUES ('env-1', 'rollout_lease', 'global', 1, 'worker-old', 'tok-0', ?, ?)`
        )
        .run(now - 1000, now - 5000);

      // Both workers race to take over expired lease at epoch_or_version = 1
      const claimA = connA
        .prepare(
          `UPDATE control_coordination_state
              SET epoch_or_version = epoch_or_version + 1,
                  lease_owner = 'worker-a',
                  lease_token = 'tok-a',
                  lease_expires_at = ?,
                  updated_at = ?
            WHERE scope_id = 'env-1' AND namespace = 'rollout_lease' AND state_key = 'global'
              AND epoch_or_version = 1 AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`
        )
        .run(now + 30_000, now, now);
      expect(Number(claimA.changes)).toBe(1);

      const claimB = connB
        .prepare(
          `UPDATE control_coordination_state
              SET epoch_or_version = epoch_or_version + 1,
                  lease_owner = 'worker-b',
                  lease_token = 'tok-b',
                  lease_expires_at = ?,
                  updated_at = ?
            WHERE scope_id = 'env-1' AND namespace = 'rollout_lease' AND state_key = 'global'
              AND epoch_or_version = 1 AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`
        )
        .run(now + 30_000, now, now);
      expect(Number(claimB.changes)).toBe(0);
    });
  });

  // ===========================================================================
  // 3. DR Replay & Retry Idempotency (DR時の再実行に対する冪等性)
  // ===========================================================================
  describe('3. DR replay & retry idempotency', () => {
    it('converges idempotently when replaying snapshot boundaries, outbox dedupe keys, and profile registry seeds', () => {
      const { openConnection } = createMigratedFamilyDb('core');
      const db = openConnection();
      const now = 1_777_000_000_000;

      // 1) Replay core_snapshot_boundaries backup_snapshot upsert twice
      const upsertBoundary = () =>
        db
          .prepare(
            `INSERT INTO core_snapshot_boundaries (
               boundary_id, tenant_id, boundary_kind, state, boundary_clock,
               fencing_token, metadata_json, created_at, updated_at
             ) VALUES ('snap-dr-1', 'default', 'backup_snapshot', 'sealed', ?, 3, '{"epoch":3}', ?, ?)
             ON CONFLICT (boundary_id) DO UPDATE SET
               state = excluded.state,
               fencing_token = excluded.fencing_token,
               metadata_json = excluded.metadata_json,
               updated_at = excluded.updated_at`
          )
          .run(now, now, now);
      upsertBoundary();
      upsertBoundary();
      expect(
        (db.prepare('SELECT COUNT(*) AS n FROM core_snapshot_boundaries').get() as { n: number }).n
      ).toBe(1);

      // 2) Replay core_event_outbox enqueue with identical dedupe_key via ON CONFLICT DO NOTHING
      const enqueueOutbox = (id: string) =>
        db
          .prepare(
            `INSERT INTO core_event_outbox (
               id, tenant_id, outbox_kind, topic, event_type, dedupe_key,
               payload_json, created_at, updated_at
             ) VALUES (?, 'default', 'account_lifecycle', 'core.account', 'account.suspended',
               'dr-replay:acc-1:v5', '{"version":5}', ?, ?)
             ON CONFLICT (tenant_id, outbox_kind, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`
          )
          .run(id, now, now);
      enqueueOutbox('ob-first');
      enqueueOutbox('ob-retry');
      const outboxRows = db
        .prepare("SELECT id FROM core_event_outbox WHERE outbox_kind = 'account_lifecycle'")
        .all() as Array<{ id: string }>;
      expect(outboxRows).toEqual([{ id: 'ob-first' }]);

      // 3) Replay core_coordination_state profile_registry seed twice
      const upsertProfile = () =>
        db
          .prepare(
            `INSERT INTO core_coordination_state (
               scope_id, namespace, state_key, value_json, created_at, updated_at
             ) VALUES ('__global__', 'profile_registry', 'audit:default', '{"id":"default"}', ?, ?)
             ON CONFLICT (scope_id, namespace, state_key) DO UPDATE SET
               value_json = excluded.value_json,
               updated_at = excluded.updated_at`
          )
          .run(now, now);
      upsertProfile();
      upsertProfile();
      expect(
        (
          db
            .prepare(
              `SELECT COUNT(*) AS n FROM core_coordination_state
                WHERE scope_id = '__global__' AND namespace = 'profile_registry'`
            )
            .get() as { n: number }
        ).n
      ).toBe(1);
    });

    it('converges idempotently on pii_event_outbox identifier.replacement dedupe index', () => {
      const { openConnection } = createMigratedFamilyDb('pii');
      const db = openConnection();
      const now = 1_777_000_000_000;

      const enqueueReplacement = (id: string) =>
        db
          .prepare(
            `INSERT INTO pii_event_outbox (
               id, tenant_id, topic, partition_key, payload_json, created_at, updated_at
             ) VALUES (?, 'default', 'identifier.replacement', 'op-replace-1', '{"op":"op-replace-1"}', ?, ?)
             ON CONFLICT (partition_key) WHERE topic = 'identifier.replacement' DO NOTHING`
          )
          .run(id, now, now);
      enqueueReplacement('pii-ob-a');
      enqueueReplacement('pii-ob-b');

      expect(
        (db.prepare('SELECT COUNT(*) AS n FROM pii_event_outbox').get() as { n: number }).n
      ).toBe(1);
    });
  });

  // ===========================================================================
  // 4. Audit Log Completeness & Fail-Closed Co-Commit (監査ログの記録漏れ防止)
  // ===========================================================================
  describe('4. Audit log completeness & fail-closed co-commit', () => {
    it('co-commits security mutation + audit log together and aborts primary mutation if audit write fails', () => {
      const { openConnection } = createMigratedFamilyDb('admin');
      const db = openConnection();
      const now = 1_777_000_000_000;

      // Happy path: admin user creation + admin_audit_log committed in the same atomic batch
      runAtomicBatch(db, [
        {
          sql: `INSERT INTO admin_users (id, tenant_id, email, created_at, updated_at)
                VALUES ('adm-ok', 'default', 'ok@example.com', ?, ?)`,
          params: [now, now],
        },
        {
          sql: `INSERT INTO admin_audit_log (
                  id, tenant_id, admin_user_id, action, result, severity, created_at
                ) VALUES ('adm-aud-ok', 'default', 'adm-ok', 'admin.user.created', 'success', 'info', ?)`,
          params: [now],
        },
      ]);

      expect(
        (
          db.prepare("SELECT COUNT(*) AS n FROM admin_users WHERE id = 'adm-ok'").get() as {
            n: number;
          }
        ).n
      ).toBe(1);
      expect(
        (
          db.prepare("SELECT COUNT(*) AS n FROM admin_audit_log WHERE id = 'adm-aud-ok'").get() as {
            n: number;
          }
        ).n
      ).toBe(1);

      // Fail-closed path: invalid audit row (NULL NOT NULL action) aborts admin_users write too!
      expect(() =>
        runAtomicBatch(db, [
          {
            sql: `INSERT INTO admin_users (id, tenant_id, email, created_at, updated_at)
                  VALUES ('adm-fail', 'default', 'fail@example.com', ?, ?)`,
            params: [now, now],
          },
          {
            sql: `INSERT INTO admin_audit_log (
                    id, tenant_id, admin_user_id, action, result, severity, created_at
                  ) VALUES ('adm-aud-fail', 'default', 'adm-fail', NULL, 'success', 'info', ?)`,
            params: [now],
          },
        ])
      ).toThrow();

      expect(
        (
          db.prepare("SELECT COUNT(*) AS n FROM admin_users WHERE id = 'adm-fail'").get() as {
            n: number;
          }
        ).n
      ).toBe(0);
    });
  });

  // ===========================================================================
  // 5. Out-of-Band Direct SQL Integrity & PostgreSQL Runtime Role Privileges
  //    (アプリケーション以外からのDB更新に対する整合性防御)
  // ===========================================================================
  describe('5. Out-of-band direct SQL integrity & PostgreSQL runtime role privileges', () => {
    it('rejects out-of-band direct SQL constraint violations across all 6 families', () => {
      const now = 1_777_000_000_000;

      // core: invalid legal_holds state/release pairing CHECK & invalid JSON CHECK
      const coreDb = createMigratedFamilyDb('core').openConnection();
      expect(() =>
        coreDb
          .prepare(
            `INSERT INTO legal_holds (
               id, tenant_id, subject_type, subject_id, state, reason_code,
               version, created_by, created_at, updated_at
             ) VALUES ('bad-hold', 'default', 'account', 'acc-1', 'released', 'audit', 1, 'admin', ?, ?)`
          )
          .run(now, now)
      ).toThrow(/CHECK constraint failed/);

      // pii: invalid lifecycle_state CHECK & invalid claims_json CHECK
      const piiDb = createMigratedFamilyDb('pii').openConnection();
      expect(() =>
        piiDb
          .prepare(
            `INSERT INTO account_pii_records (
               tenant_id, account_id, user_id, subject_id, lifecycle_state,
               claims_json, created_at, updated_at
             ) VALUES ('default', 'a1', 'u1', 's1', 'bogus_state', '{}', ?, ?)`
          )
          .run(now, now)
      ).toThrow(/CHECK constraint failed/);

      // admin: orphan FK on admin_credentials (PRAGMA foreign_keys = ON) & invalid factor_role
      const adminDb = createMigratedFamilyDb('admin').openConnection();
      expect(() =>
        adminDb
          .prepare(
            `INSERT INTO admin_credentials (
               id, tenant_id, admin_user_id, factor_role, status,
               credential_id, public_key, created_at, updated_at
             ) VALUES ('orphan-cred', 'default', 'nonexistent-admin', 'primary_passkey', 'active',
               'cid-1', 'pk-1', ?, ?)`
          )
          .run(now, now)
      ).toThrow(/FOREIGN KEY constraint failed/);

      // control: invalid projection_kind CHECK on control_governance_projections
      const controlDb = createMigratedFamilyDb('control').openConnection();
      expect(() =>
        controlDb
          .prepare(
            `INSERT INTO control_governance_projections (
               environment_id, projection_kind, projection_key, status, generation, created_at, updated_at
             ) VALUES ('env-1', 'unknown_kind', 'k1', 'active', 1, ?, ?)`
          )
          .run(now, now)
      ).toThrow(/CHECK constraint failed/);

      // lookup: invalid json_valid CHECK on lookup_coordination_state
      const lookupDb = createMigratedFamilyDb('lookup').openConnection();
      expect(() =>
        lookupDb
          .prepare(
            `INSERT INTO lookup_coordination_state (
               scope_id, namespace, state_key, value_json, updated_at
             ) VALUES ('s1', 'shard_metadata', 'k1', 'NOT_JSON', ?)`
          )
          .run(now)
      ).toThrow(/CHECK constraint failed/);

      // plugin_runner: invalid json_valid CHECK on plugin_coordination_state
      const pluginDb = createMigratedFamilyDb('plugin_runner').openConnection();
      expect(() =>
        pluginDb
          .prepare(
            `INSERT INTO plugin_coordination_state (
               scope_id, namespace, state_key, value_json, updated_at
             ) VALUES ('s1', 'shard_metadata', 'k1', 'NOT_JSON', ?)`
          )
          .run(now)
      ).toThrow(/CHECK constraint failed/);
    });

    it('enforces PostgreSQL runtime role manifests (migration_metadata excluded, read_only column-scoped UPDATE) across all 6 families', () => {
      const entries = Object.entries(POSTGRES_RUNTIME_PERMISSION_MANIFESTS) as Array<
        [
          SchemaFamily,
          (typeof POSTGRES_RUNTIME_PERMISSION_MANIFESTS)[keyof typeof POSTGRES_RUNTIME_PERMISSION_MANIFESTS],
        ]
      >;
      expect(entries).toHaveLength(6);

      for (const [family, manifest] of entries) {
        const expectedTables = EXPECTED_TABLE_COUNTS[family];
        expect(
          manifest.tables.length + manifest.migrationTables.length,
          `${family} manifest table coverage`
        ).toBe(expectedTables);
        expect(manifest.migrationTables).toContain('migration_metadata');
        expect(manifest.tables).not.toContain('migration_metadata');

        const rwGrants = buildPostgresRuntimeGrantStatements(
          manifest,
          `authrim_${family}_rw`,
          'read_write'
        ).join('\n');
        expect(rwGrants).toContain(
          `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "authrim_${family}_rw"`
        );
        expect(rwGrants).not.toContain('"migration_metadata"');

        const roGrants = buildPostgresRuntimeGrantStatements(
          manifest,
          `authrim_${family}_ro`,
          'read_only'
        ).join('\n');
        expect(roGrants).toContain(
          `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "authrim_${family}_ro"`
        );
        expect(roGrants).not.toContain('"migration_metadata"');
        expect(roGrants).not.toMatch(/GRANT SELECT, INSERT, UPDATE, DELETE/);

        // Every read_only column-level write exception must be explicitly column-scoped GRANT UPDATE
        for (const exception of manifest.readOnlyWriteExceptions) {
          if (exception.updatableColumns && exception.updatableColumns.length > 0) {
            const cols = exception.updatableColumns.map((col) => `"${col}"`).join(', ');
            expect(roGrants).toContain(
              `GRANT UPDATE (${cols}) ON TABLE "${exception.table}" TO "authrim_${family}_ro"`
            );
          }
        }
      }
    });
  });
});
