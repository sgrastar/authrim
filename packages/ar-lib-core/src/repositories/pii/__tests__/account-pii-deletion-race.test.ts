import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { readCurrentStreamSql } from '../../../../../../test/helpers/migration-source.mjs';
import { renderPortableMigrationSql } from '../../../migrations/sql-portability';
import type { DatabaseAdapter, PreparedStatement } from '../../../db/adapter';
import {
  executeWithActiveAccountPiiAnchor,
  mutateAccountPiiRecord,
} from '../account-pii-record';
import { LinkedIdentityRepository } from '../linked-identity';
import { SubjectIdentifierRepository } from '../subject-identifier';
import { GuestUpgradeRepository } from '../../guest-upgrade';

function openSqliteFileConnection(dbFilePath: string) {
  const db = new DatabaseSync(dbFilePath);
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');

  const runStmt = (stmt: PreparedStatement) => {
    const res = db.prepare(stmt.sql).run(...((stmt.params ?? []) as SQLInputValue[]));
    const rowsAffected = Number(res.changes);
    if (stmt.expectedRowsAffected !== undefined && rowsAffected !== stmt.expectedRowsAffected) {
      throw new Error('database_batch_rows_affected_mismatch');
    }
    return { success: true, rowsAffected };
  };

  const adapter: DatabaseAdapter = {
    getType: () => 'd1',
    isHealthy: async () => ({ healthy: true, latencyMs: 0, type: 'd1' }),
    close: async () => db.close(),
    transaction: async () => {
      throw new Error('use batch');
    },
    query: async <T>(sql: string, params: unknown[] = []) =>
      db.prepare(sql).all(...(params as SQLInputValue[])) as T[],
    queryOne: async <T>(sql: string, params: unknown[] = []) =>
      ((db.prepare(sql).get(...(params as SQLInputValue[])) as T | undefined) ?? null),
    execute: async (sql: string, params: unknown[] = []) => runStmt({ sql, params }),
    batch: async (statements: PreparedStatement[]) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map(runStmt);
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };

  return { db, adapter };
}

describe('Dual-connection PII deletion race & composite FK protection (PRAGMA foreign_keys = ON)', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  function setupDualConnections() {
    const dir = mkdtempSync(path.join(tmpdir(), 'authrim-pii-race-'));
    const file = path.join(dir, 'pii.sqlite');
    const conn1 = openSqliteFileConnection(file);
    const migrationDir = path.resolve(__dirname, '../../../../../../migrations/pii/d1');
    for (const sql of readCurrentStreamSql(migrationDir)) {
      conn1.db.exec(renderPortableMigrationSql(sql, 'sqlite'));
    }
    conn1.db.exec('PRAGMA foreign_keys = ON');
    const conn2 = openSqliteFileConnection(file);

    cleanups.push(() => {
      try {
        conn1.db.close();
      } catch {
        // already closed
      }
      try {
        conn2.db.close();
      } catch {
        // already closed
      }
      rmSync(dir, { recursive: true, force: true });
    });

    expect(conn1.db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    expect(conn2.db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });

    return { conn1, conn2 };
  }

  it('enforces composite FKs on child tables and blocks all concurrent connection writes once erasing or deleted', async () => {
    const { conn1, conn2 } = setupDualConnections();
    const tenantId = 'tenant-race';
    const userId = 'user-race-1';
    const accountId = `account:${userId}`;

    // Raw child insert without parent anchor is rejected by active composite FK!
    expect(() =>
      conn2.db
        .prepare(
          `INSERT INTO linked_identities (
             id, tenant_id, account_id, user_id, provider_id, provider_user_id, linked_at
           ) VALUES ('orphan', ?, ?, ?, 'google', 'sub-1', 1)`
        )
        .run(tenantId, accountId, userId)
    ).toThrow(/FOREIGN KEY constraint failed/iu);

    // Connection 1 creates active PII record & child rows via repository helpers.
    await mutateAccountPiiRecord(conn1.adapter, {
      tenantId,
      userId,
      setFields: { email: 'initial@example.test' },
    });
    const linkedRepo2 = new LinkedIdentityRepository(conn2.adapter);
    await linkedRepo2.createLinkedIdentity({
      tenant_id: tenantId,
      user_id: userId,
      provider_id: 'google',
      provider_user_id: 'sub-1',
    });

    // Connection 1 transitions anchor row to 'erasing' (deletion begins).
    await conn1.adapter.execute(
      `UPDATE account_pii_records
          SET lifecycle_state = 'erasing', version = version + 1, updated_at = 200
        WHERE tenant_id = ? AND account_id = ? AND lifecycle_state = 'active'`,
      [tenantId, accountId]
    );

    // Connection 2 concurrently attempts writes across every PII write path -> all must fail closed!
    await expect(
      mutateAccountPiiRecord(conn2.adapter, {
        tenantId,
        userId,
        setFields: { email: 'late-update@example.test' },
      })
    ).rejects.toThrow();

    await expect(
      linkedRepo2.createLinkedIdentity({
        tenant_id: tenantId,
        user_id: userId,
        provider_id: 'github',
        provider_user_id: 'sub-2',
      })
    ).rejects.toThrow();

    const identifierRepo2 = new SubjectIdentifierRepository(conn2.adapter);
    await expect(
      identifierRepo2.createSubjectIdentifier({
        tenant_id: tenantId,
        subject_id: `subject:${userId}`,
        user_id: userId,
        identifier_type: 'email',
        identifier_value: 'late@example.test',
      })
    ).rejects.toThrow();

    await expect(
      executeWithActiveAccountPiiAnchor(conn2.adapter, { tenantId, userId }, [
        {
          sql: `INSERT INTO screen_responses (
                  id, tenant_id, account_id, user_id, screen_id, screen_key, answers_json, created_at, updated_at
                ) VALUES ('resp-1', ?, ?, ?, 'scr-1', 'profile', '{"ok":true}', 201, 201)`,
          params: [tenantId, accountId, userId],
        },
      ])
    ).rejects.toThrow();

    const guestUpgrade2 = new GuestUpgradeRepository(conn2.adapter, tenantId);
    await expect(
      guestUpgrade2.create({
        operationId: 'op-late',
        userId,
        clientId: 'client-1',
        sessionId: 'sess-1',
        requestTokenHash: 'a'.repeat(64),
        method: 'email',
        payloadJson: '{"email":"late@example.test"}',
        verifier: 'v'.repeat(64),
        now: 202,
        expiresAt: 800,
      })
    ).rejects.toThrow();

    // Verify zero late mutations leaked onto disk across either connection.
    expect(
      conn1.db
        .prepare('SELECT email, lifecycle_state FROM account_pii_records WHERE account_id = ?')
        .get(accountId)
    ).toEqual({
      email: 'initial@example.test',
      lifecycle_state: 'erasing',
    });
    expect(conn1.db.prepare('SELECT COUNT(*) AS n FROM linked_identities').get()).toEqual({ n: 1 });
    expect(conn1.db.prepare('SELECT COUNT(*) AS n FROM subject_identifiers').get()).toEqual({
      n: 0,
    });
    expect(conn1.db.prepare('SELECT COUNT(*) AS n FROM screen_responses').get()).toEqual({ n: 0 });
    expect(conn1.db.prepare('SELECT COUNT(*) AS n FROM pii_identity_operations').get()).toEqual({
      n: 0,
    });
  });

  it('blocks creating a fresh anchor row on connection 2 when connection 1 has recorded an erasure tombstone marker', async () => {
    const { conn1, conn2 } = setupDualConnections();
    const tenantId = 'tenant-race';
    const userId = 'restored-deleted-guest';
    const accountId = `account:${userId}`;

    conn1.db
      .prepare(
        `INSERT INTO pii_erasure_tombstones (
           tenant_id, erasure_kind, record_id, user_id, account_id,
           account_route_generation, erasure_state, revision, created_at, updated_at
         ) VALUES (?, 'guest_marker', ?, ?, ?, 1, 'deleted', 1, 100, 100)`
      )
      .run(tenantId, userId, userId, accountId);

    await expect(
      mutateAccountPiiRecord(conn2.adapter, {
        tenantId,
        userId,
        setFields: { email: 'resurrected@example.test' },
      })
    ).rejects.toThrow();

    expect(conn1.db.prepare('SELECT COUNT(*) AS n FROM account_pii_records').get()).toEqual({
      n: 0,
    });
  });
});
