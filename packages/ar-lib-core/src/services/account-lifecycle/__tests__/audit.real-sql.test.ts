// @ts-expect-error node:sqlite is available in the required runtime but this package omits Node types.
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { readCurrentStreamSql } from '../../../../../../test/helpers/migration-source.mjs';
import { renderPortableMigrationSql } from '../../../migrations/sql-portability';
import type { DatabaseAdapter, PreparedStatement } from '../../../db/adapter';
import type { AccountAuthenticationSnapshot } from '../../../durable-objects/SessionRevocationStore';
import { adoptCoreLifecycle } from '../adopt';
import {
  ACCOUNT_LIFECYCLE_AUDIT_UNAVAILABLE,
  ACCOUNT_LIFECYCLE_INTENT_SETTLE_AFTER_MS,
  accountLifecycleAuditStore,
  accountLifecycleIntentId,
  beginAccountLifecycleAudit,
  hasUnsettledAccountLifecycleIntents,
  parseAccountLifecycleIntentId,
  reconcileAccountLifecycleIntents,
  reconciledOutcomeAction,
  ACCOUNT_LIFECYCLE_INTENT_IN_FLIGHT_MS,
  sweepAccountLifecycleIntents,
  systemLifecycleAuditActor,
  type AccountLifecycleAudit,
} from '../audit';
import { createMemoryAccountLifecycleAuditStore } from '../audit-memory';
import { accountDeletionFinalizeAuditAction } from '../deletion-plan';
import { lifecycleCommitGate, readCoreLifecycleSnapshot } from '../core-store';
import { transitionAccountLifecycleOnCore, type AccountAuthStateFollower } from '../service';
import { admitByAccountLifecycle, createCoreAccountLifecycleGateReader } from '../gate-reader';

/** Request times in request order (each call asks after the one before). */
let requestClock = Date.now();
const nextRequestedAt = () => (requestClock += 1);

interface Sqlite {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): { changes: number | bigint };
  };
  close(): void;
}

const CORE_MIGRATIONS = new URL('../../../../../../migrations/core/d1/', import.meta.url);
const ADMIN_MIGRATIONS = new URL('../../../../../../migrations/admin/d1/', import.meta.url);
const open: Sqlite[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

// Every Core migration runs once for the file (some 600 KB of SQL: about a second on an idle
// machine, several on a loaded CI runner, hence the explicit timeout); each `core()` then opens
// its own copy of the migrated database file instead of running them again.
let dir: string;
let migratedCore: Uint8Array;
let copies = 0;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'account-lifecycle-audit-'));
  const path = join(dir, 'template.sqlite');
  const db = new DatabaseSync(path) as Sqlite;
  try {
    for (const sql of readCurrentStreamSql(CORE_MIGRATIONS))
      db.exec(renderPortableMigrationSql(sql, 'sqlite'));
  } finally {
    // Closed before it is read: the file is then the whole database (no journal beside it).
    db.close();
  }
  migratedCore = readFileSync(path);
}, 120_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function core(lifecycle = 'active', metadataJson: string | null = null) {
  const path = join(dir, `core-${(copies += 1)}.sqlite`);
  writeFileSync(path, migratedCore);
  const db = new DatabaseSync(path) as Sqlite;
  open.push(db);
  db.exec('PRAGMA foreign_keys = ON');
  db.prepare(
    `INSERT INTO identity_subjects (id, tenant_id, subject_type, lifecycle_state, created_at, updated_at)
     VALUES ('subject-1', 'default', 'person', ?, 1, 1)`
  ).run(lifecycle);
  db.prepare(
    `INSERT INTO identity_accounts (id, tenant_id, account_type, lifecycle_state, user_id,
       primary_subject_id, directory_publication_state, metadata_json, created_at, updated_at)
     VALUES ('account:user-1', 'default', 'user', ?, 'user-1', 'subject-1', 'active', ?, 1, 1)`
  ).run(lifecycle, metadataJson);
  const values = (params: unknown[] = []) => params.map((v) => (v === undefined ? null : v));
  let failNextBatch = false;
  // One-shot hooks around the next batch (a concurrent request's reconcile, say).
  let hooks: { before?: () => Promise<void>; after?: () => Promise<void> } = {};
  const adapter = {
    query: async (sql: string, params?: unknown[]) => db.prepare(sql).all(...values(params)),
    queryOne: async (sql: string, params?: unknown[]) =>
      db.prepare(sql).get(...values(params)) ?? null,
    execute: async (sql: string, params?: unknown[]) => ({
      success: true,
      rowsAffected: Number(db.prepare(sql).run(...values(params)).changes),
    }),
    batch: async (statements: PreparedStatement[]) => {
      const { before, after } = hooks;
      hooks = {};
      if (before) await before();
      if (after) {
        const results = await adapter.batch(statements);
        await after();
        return results;
      }
      if (failNextBatch) {
        failNextBatch = false;
        throw new Error('network_lost_before_commit');
      }
      db.exec('BEGIN');
      try {
        const results = statements.map((statement) => ({
          success: true,
          rowsAffected: Number(db.prepare(statement.sql).run(...values(statement.params)).changes),
        }));
        statements.forEach((statement, index) => {
          if (
            statement.expectedRowsAffected !== undefined &&
            results[index].rowsAffected !== statement.expectedRowsAffected
          )
            throw new Error('database_batch_rows_affected_mismatch');
        });
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    transaction: async () => {
      throw new Error('unused');
    },
    isHealthy: async () => ({ healthy: true, latencyMs: 0 }),
    close: async () => undefined,
    getType: () => 'sqlite',
  } as unknown as DatabaseAdapter;
  const account = () =>
    db.prepare(`SELECT lifecycle_state AS state FROM identity_accounts`).get() as {
      state: string;
    };
  const markers = () =>
    db
      .prepare(
        `SELECT status, expires_at FROM idempotency_records WHERE method = 'INTERNAL_ACCOUNT_LIFECYCLE_WRITE'`
      )
      .all() as Array<{ status: string; expires_at: number }>;
  return {
    adapter,
    account,
    markers,
    failNextBatch: () => {
      failNextBatch = true;
    },
    onNextBatch: (next: { before?: () => Promise<void>; after?: () => Promise<void> }) => {
      hooks = next;
    },
  };
}

function follower() {
  let state: AccountAuthenticationSnapshot = {
    revokedAfterMs: null,
    lastLoginAtMs: null,
    lifecycle: 'active',
    lifecycleVersionMs: 1,
    lifecycleOperationId: null,
  };
  const adopted: string[] = [];
  const authState: AccountAuthStateFollower = {
    async adopt(input) {
      adopted.push(input.lifecycle);
      const next = adoptCoreLifecycle(state, input);
      if (next) state = next;
      return { state, endedSessionIds: [] };
    },
  };
  return { authState, adopted, current: () => state };
}

const TENANT = 'default';
const USER = 'user-1';

function auditWith(store = createMemoryAccountLifecycleAuditStore()) {
  const audit: AccountLifecycleAudit = {
    store,
    action: 'user.suspended',
    actor: systemLifecycleAuditActor('test'),
    metadata: { reason_code: 'policy_violation' },
  };
  return { store, audit };
}

const outcomes = (store: ReturnType<typeof createMemoryAccountLifecycleAuditStore>) =>
  [...store.records.values()].filter((row) => row.id!.startsWith('account-lifecycle-outcome:'));
const intents = (store: ReturnType<typeof createMemoryAccountLifecycleAuditStore>) =>
  [...store.records.values()].filter((row) => row.id!.startsWith('account-lifecycle-intent:'));

describe('account lifecycle audit', () => {
  it('applies a denial a legacy state skipped as stale before committing a resume', async () => {
    const db = core(
      'suspended',
      '{"status":"suspended","lifecycle_version_ms":1000,"lifecycle_operation_id":"op-s"}'
    );
    // A legacy writer left the state active ahead of Core, with an operation, never revoked.
    let state: AccountAuthenticationSnapshot = {
      revokedAfterMs: null,
      lastLoginAtMs: 500,
      lifecycle: 'active',
      lifecycleVersionMs: 9_000,
      lifecycleOperationId: 'legacy-op',
    };
    const authState: AccountAuthStateFollower = {
      async adopt(input) {
        const next = adoptCoreLifecycle(state, input);
        if (next) state = next;
        return { state, endedSessionIds: [] };
      },
    };
    const { audit } = auditWith();
    await transitionAccountLifecycleOnCore(
      { core: db.adapter, authState },
      {
        tenantId: TENANT,
        userId: USER,
        lifecycleState: 'active',
        status: 'active',
        operationId: 'op-r',
        requestedVersionMs: nextRequestedAt(),
        audit,
      }
    );
    expect(state.lifecycle).toBe('active');
    // Every session from before the suspension stays revoked.
    expect(state.revokedAfterMs).toBeGreaterThanOrEqual(1_000);
  });

  it('never forces an old denial over a resume completed meanwhile', async () => {
    const db = core(
      'suspended',
      '{"status":"suspended","lifecycle_version_ms":100,"lifecycle_operation_id":"op-s"}'
    );
    let state: AccountAuthenticationSnapshot = {
      revokedAfterMs: 100,
      lastLoginAtMs: null,
      lifecycle: 'suspended',
      lifecycleVersionMs: 100,
      lifecycleOperationId: 'op-s',
    };
    const applied: string[] = [];
    let resumedMeanwhile = false;
    const authState: AccountAuthStateFollower = {
      async adopt(input) {
        if (!resumedMeanwhile) {
          // B resumes (Core and state at 200) after A read S = suspended@100.
          resumedMeanwhile = true;
          await db.adapter.execute(
            `UPDATE identity_accounts SET lifecycle_state = 'active',
               metadata_json = '{"status":"active","lifecycle_version_ms":200,"lifecycle_operation_id":"op-b"}'`,
            []
          );
          await db.adapter.execute(`UPDATE identity_subjects SET lifecycle_state = 'active'`, []);
          state = {
            ...state,
            lifecycle: 'active',
            lifecycleVersionMs: 200,
            lifecycleOperationId: 'op-b',
          };
        }
        const next = adoptCoreLifecycle(state, input);
        if (next) {
          state = next;
          applied.push(`${next.lifecycle}@${next.lifecycleVersionMs}`);
        }
        return { state, endedSessionIds: [] };
      },
    };
    const { audit } = auditWith();
    const result = await transitionAccountLifecycleOnCore(
      { core: db.adapter, authState },
      {
        tenantId: TENANT,
        userId: USER,
        lifecycleState: 'active',
        status: 'active',
        operationId: 'op-a',
        // Asked for before B's resume (recorded at 200): ordered already, so it only converges.
        requestedVersionMs: 150,
        audit,
        convergeOnTarget: true,
      }
    );
    expect(result.outcome).toBe('already_applied');
    expect(applied).toEqual([]);
    expect(state).toMatchObject({ lifecycle: 'active', lifecycleVersionMs: 200 });
  });

  it('leaves the ended sessions to the service when the gate checks between CAS and follower', async () => {
    const db = core();
    const gate = createCoreAccountLifecycleGateReader({ resolveCore: async () => db.adapter });
    let state: AccountAuthenticationSnapshot = {
      revokedAfterMs: null,
      lastLoginAtMs: 50,
      lifecycle: 'active',
      lifecycleVersionMs: 1,
      lifecycleOperationId: null,
    };
    const verdicts: string[] = [];
    const authState: AccountAuthStateFollower = {
      async adopt(input) {
        if (input.lifecycle === 'suspended') {
          // Core committed the suspension; a sign-in check runs before the follower lands.
          verdicts.push(
            await admitByAccountLifecycle({
              gate,
              tenantId: TENANT,
              userId: USER,
              authDenies: async () => state.lifecycle !== 'active',
            })
          );
        }
        const next = adoptCoreLifecycle(state, input);
        if (!next) return { state, endedSessionIds: [] };
        const ended = next.lifecycle !== 'active' && state.lifecycle === 'active' ? ['s1'] : [];
        state = next;
        return { state, endedSessionIds: ended };
      },
    };
    const { audit } = auditWith();
    const result = await transitionAccountLifecycleOnCore(
      { core: db.adapter, authState },
      {
        tenantId: TENANT,
        userId: USER,
        lifecycleState: 'suspended',
        status: 'suspended',
        operationId: 'op-s',
        requestedVersionMs: nextRequestedAt(),
        audit,
      }
    );
    expect(verdicts).toEqual(['deny_core']);
    expect(result.endedSessionIds).toEqual(['s1']);
  });

  it('reports sessions a settle ended even when a later step throws', async () => {
    const db = core(
      'suspended',
      '{"status":"suspended","lifecycle_version_ms":100,"lifecycle_operation_id":"op-s"}'
    );
    const authState: AccountAuthStateFollower = {
      async adopt(input) {
        return {
          state: {
            revokedAfterMs: input.versionMs,
            lastLoginAtMs: null,
            lifecycle: input.lifecycle,
            lifecycleVersionMs: input.versionMs,
            lifecycleOperationId: input.operationId,
          },
          endedSessionIds: ['session-before-suspension'],
        };
      },
    };
    const reported: string[] = [];
    const { audit } = auditWith();
    await expect(
      transitionAccountLifecycleOnCore(
        { core: db.adapter, authState },
        {
          tenantId: TENANT,
          userId: USER,
          lifecycleState: 'locked',
          status: 'locked',
          operationId: 'op-l',
          requestedVersionMs: nextRequestedAt(),
          audit,
          coCommit: () => {
            throw new Error('later_step_failed');
          },
          onSessionsEnded: (ids) => reported.push(...ids),
        }
      )
    ).rejects.toThrow('later_step_failed');
    expect(reported).toEqual(['session-before-suspension']);
  });

  it('does not converge when the request changes a deadline: the new one is stored', async () => {
    const db = core(
      'suspended',
      '{"status":"suspended","suspended_until":10,"lifecycle_version_ms":100,"lifecycle_operation_id":"op-s"}'
    );
    const { audit } = auditWith();
    const result = await transitionAccountLifecycleOnCore(
      { core: db.adapter, authState: follower().authState },
      {
        tenantId: TENANT,
        userId: USER,
        lifecycleState: 'suspended',
        status: 'suspended',
        metadataPatch: { suspended_until: 20 },
        operationId: 'op-s2',
        requestedVersionMs: nextRequestedAt(),
        audit,
        convergeOnTarget: true,
      }
    );
    expect(result.outcome).toBe('taken');
    const row = await db.adapter.queryOne<{ metadata_json: string }>(
      'SELECT metadata_json FROM identity_accounts',
      []
    );
    expect((JSON.parse(row!.metadata_json) as { suspended_until: number }).suspended_until).toBe(
      20
    );
  });

  it('does not converge while the subject is still restricted', async () => {
    const db = core('active', '{"status":"active"}');
    await db.adapter.execute(`UPDATE identity_subjects SET lifecycle_state = 'suspended'`, []);
    const { audit } = auditWith();
    const result = await transitionAccountLifecycleOnCore(
      { core: db.adapter, authState: follower().authState },
      {
        tenantId: TENANT,
        userId: USER,
        lifecycleState: 'active',
        status: 'active',
        operationId: 'op-a',
        requestedVersionMs: nextRequestedAt(),
        audit,
        convergeOnTarget: true,
      }
    );
    expect(result.outcome).toBe('taken');
    const subject = await db.adapter.queryOne<{ lifecycle_state: string }>(
      'SELECT lifecycle_state FROM identity_subjects',
      []
    );
    expect(subject?.lifecycle_state).toBe('active');
  });

  it('co-commits account.updated and moves the status back on resume', async () => {
    const db = core();
    const { audit } = auditWith();
    const deps = { core: db.adapter, authState: follower().authState };
    const base = { tenantId: TENANT, userId: USER, audit };
    await transitionAccountLifecycleOnCore(deps, {
      ...base,
      lifecycleState: 'suspended',
      status: 'suspended',
      operationId: 'op-s',
      requestedVersionMs: nextRequestedAt(),
    });
    await transitionAccountLifecycleOnCore(deps, {
      ...base,
      lifecycleState: 'active',
      status: 'active',
      operationId: 'op-r',
      requestedVersionMs: nextRequestedAt(),
    });
    const raw = db.adapter;
    const row = (await raw.queryOne<{ metadata_json: string }>(
      'SELECT metadata_json FROM identity_accounts'
    ))!;
    expect((JSON.parse(row.metadata_json) as { status: string }).status).toBe('active');
    const events = await raw.query<{ event_type: string; subject_id: string }>(
      `SELECT event_type, subject_id FROM core_event_outbox WHERE outbox_kind = 'account_webhook'`
    );
    expect(events).toEqual([
      { event_type: 'account.updated', subject_id: USER },
      { event_type: 'account.updated', subject_id: USER },
    ]);
  });

  it('co-commits the marker with the change and records intent and success outcome', async () => {
    const db = core();
    const { store, audit } = auditWith();
    const result = await transitionAccountLifecycleOnCore(
      { core: db.adapter, authState: follower().authState },
      {
        tenantId: TENANT,
        userId: USER,
        lifecycleState: 'suspended',
        status: 'suspended',
        operationId: 'op-1',
        requestedVersionMs: nextRequestedAt(),
        audit,
      }
    );
    expect(result.outcome).toBe('taken');
    expect(db.account().state).toBe('suspended');
    expect(intents(store).map((row) => row.action)).toEqual(['user.suspended.requested']);
    expect(outcomes(store).map((row) => [row.action, row.result])).toEqual([
      ['user.suspended', 'success'],
    ]);
    // Acknowledged: no longer unsettled.
    expect(db.markers()).toHaveLength(1);
    expect(db.markers()[0].status).toBe('completed');
    expect(db.markers()[0].expires_at).toBeLessThan(Number.MAX_SAFE_INTEGER);
  });

  it('refuses the change when the intent cannot be recorded (fail closed)', async () => {
    const db = core();
    const { store, audit } = auditWith();
    store.failCommits(true);
    await expect(
      transitionAccountLifecycleOnCore(
        { core: db.adapter, authState: follower().authState },
        {
          tenantId: TENANT,
          userId: USER,
          lifecycleState: 'suspended',
          status: 'suspended',
          operationId: 'op-1',
          requestedVersionMs: nextRequestedAt(),
          audit,
        }
      )
    ).rejects.toThrow(ACCOUNT_LIFECYCLE_AUDIT_UNAVAILABLE);
    expect(db.account().state).toBe('active');
    expect(db.markers()).toHaveLength(0);
  });

  it('refuses a change without the Admin database binding', async () => {
    const db = core();
    const audit: AccountLifecycleAudit = {
      store: accountLifecycleAuditStore({}),
      action: 'user.suspended',
      actor: systemLifecycleAuditActor('test'),
    };
    await expect(
      transitionAccountLifecycleOnCore(
        { core: db.adapter, authState: follower().authState },
        {
          tenantId: TENANT,
          userId: USER,
          lifecycleState: 'suspended',
          status: 'suspended',
          operationId: 'op-0',
          requestedVersionMs: nextRequestedAt(),
          audit,
        }
      )
    ).rejects.toThrow(ACCOUNT_LIFECYCLE_AUDIT_UNAVAILABLE);
    expect(db.account().state).toBe('active');
  });

  it('converges when Core already holds the target: settles the follower, records success', async () => {
    const db = core(
      'suspended',
      JSON.stringify({ status: 'suspended', lifecycle_requested_at_ms: 500 })
    );
    const f = follower();
    const { store, audit } = auditWith();
    const result = await transitionAccountLifecycleOnCore(
      { core: db.adapter, authState: f.authState },
      {
        tenantId: TENANT,
        userId: USER,
        lifecycleState: 'suspended',
        status: 'suspended',
        operationId: 'op-2',
        // No later than the recorded request (500): nothing to order, so no write.
        requestedVersionMs: 400,
        audit,
        convergeOnTarget: true,
      }
    );
    expect(result.outcome).toBe('already_applied');
    expect(f.current().lifecycle).toBe('suspended');
    const [outcome] = outcomes(store);
    expect(outcome.result).toBe('success');
    expect(outcome.metadata).toMatchObject({ already_in_requested_state: true });
    // Nothing written in Core but its own marker (gated on the snapshot it verified).
    expect(db.markers().map((row) => row.status)).toEqual(['completed']);
  });

  it('records a healthy same-operation retry (no converge) as a successful replay, kept by reconciliation', async () => {
    const db = core();
    const f = follower();
    const { store, audit } = auditWith();
    const input = {
      tenantId: TENANT,
      userId: USER,
      lifecycleState: 'suspended',
      status: 'suspended',
      operationId: 'bulk:op',
      requestedVersionMs: nextRequestedAt(),
      audit,
    };
    expect(
      (await transitionAccountLifecycleOnCore({ core: db.adapter, authState: f.authState }, input))
        .outcome
    ).toBe('taken');
    // The bulk job retries the same operation.
    expect(
      (await transitionAccountLifecycleOnCore({ core: db.adapter, authState: f.authState }, input))
        .outcome
    ).toBe('already_applied');
    const results = outcomes(store);
    expect(results.map((row) => row.result)).toEqual(['success', 'success']);
    expect(results[1].metadata).toMatchObject({
      replay_of_operation: 'bulk:op',
      lifecycle_outcome: 'already_applied',
    });
    expect(
      results.some((row) => (row.metadata as Record<string, unknown>).reason === 'not_applied')
    ).toBe(false);
    // The retry committed its own marker; reconciliation finds both outcomes and changes nothing.
    expect(
      db
        .markers()
        .map((row) => row.status)
        .sort()
    ).toEqual(['completed', 'completed']);
    const again = await reconcileAccountLifecycleIntents({
      store,
      core: db.adapter,
      tenantId: TENANT,
      userId: USER,
    });
    expect(again.settled).toBe(0);
    expect(outcomes(store).map((row) => row.result)).toEqual(['success', 'success']);
  });

  describe('a transition whose intent another request meets before its CAS', () => {
    const suspendA = (audit: AccountLifecycleAudit) => ({
      tenantId: TENANT,
      userId: USER,
      lifecycleState: 'suspended',
      status: 'suspended',
      operationId: 'op-a',
      requestedVersionMs: nextRequestedAt(),
      audit,
    });

    it("B's begin leaves A's young intent alone, and A commits", async () => {
      const db = core(
        'active',
        JSON.stringify({ status: 'active', lifecycle_requested_at_ms: 1_000 })
      );
      const f = follower();
      const { store, audit } = auditWith();
      let b: string | undefined;
      db.onNextBatch({
        before: async () => {
          // B: an old job (asked at 500), superseded, started while A is before its CAS.
          b = (
            await transitionAccountLifecycleOnCore(
              { core: db.adapter, authState: f.authState },
              {
                tenantId: TENANT,
                userId: USER,
                lifecycleState: 'active',
                status: 'active',
                operationId: 'old-job',
                requestedVersionMs: 500,
                audit,
              }
            )
          ).outcome;
        },
      });
      const a = await transitionAccountLifecycleOnCore(
        { core: db.adapter, authState: f.authState },
        suspendA(audit)
      );
      expect(b).toBe('superseded');
      expect(a.outcome).toBe('taken');
      expect(db.account().state).toBe('suspended');
      // Two intents, one outcome each: B not applied, A applied (never fenced by B).
      expect(intents(store)).toHaveLength(2);
      const results = outcomes(store);
      expect(results.map((row) => row.result).sort()).toEqual(['failure', 'success']);
      expect(results.some((row) => (row.metadata as Record<string, unknown>).reconciled)).toBe(
        false
      );
    });

    it('fenced past the bound before its CAS: retries under a new intent, audit consistent', async () => {
      const db = core();
      const f = follower();
      const { store, audit } = auditWith();
      db.onNextBatch({
        before: async () => {
          // A reconcile that sees A's intent as older than the in-flight bound fences it.
          await reconcileAccountLifecycleIntents({
            store,
            core: db.adapter,
            tenantId: TENANT,
            userId: USER,
            now: Date.now() + ACCOUNT_LIFECYCLE_INTENT_IN_FLIGHT_MS + 1,
            olderThanMs: ACCOUNT_LIFECYCLE_INTENT_IN_FLIGHT_MS,
          });
        },
      });
      const a = await transitionAccountLifecycleOnCore(
        { core: db.adapter, authState: f.authState },
        suspendA(audit)
      );
      expect(a.outcome).toBe('taken');
      expect(db.account().state).toBe('suspended');
      expect(f.current().lifecycle).toBe('suspended');
      expect(intents(store)).toHaveLength(2);
      const results = outcomes(store).map((row) => ({
        result: row.result,
        meta: row.metadata as Record<string, unknown>,
      }));
      expect(results.map((row) => row.result)).toEqual(['failure', 'success']);
      expect(results[0].meta).toMatchObject({ reason: 'not_applied', reconciled: true });
      expect(
        db
          .markers()
          .map((row) => row.status)
          .sort()
      ).toEqual(['completed', 'rejected']);
    });
  });

  describe('a replay stalled between its verification and its outcome', () => {
    const replayInput = (audit: AccountLifecycleAudit, requestedVersionMs: number) => ({
      tenantId: TENANT,
      userId: USER,
      lifecycleState: 'suspended',
      status: 'suspended',
      operationId: 'bulk:op',
      requestedVersionMs,
      audit,
    });

    it('fence first: that intent is not applied, and the call verifies again under a new intent', async () => {
      const db = core();
      const f = follower();
      const { store, audit } = auditWith();
      const input = replayInput(audit, nextRequestedAt());
      await transitionAccountLifecycleOnCore({ core: db.adapter, authState: f.authState }, input);
      // Another request's reconcile fences the retry's intent before its marker.
      db.onNextBatch({
        before: async () => {
          await reconcileAccountLifecycleIntents({
            store,
            core: db.adapter,
            tenantId: TENANT,
            userId: USER,
          });
        },
      });
      const retry = await transitionAccountLifecycleOnCore(
        { core: db.adapter, authState: f.authState },
        input
      );
      expect(retry.outcome).toBe('already_applied');
      const byIntent = outcomes(store).map((row) => ({
        result: row.result,
        meta: row.metadata as Record<string, unknown>,
      }));
      // First call: success. Fenced intent: failure (never a success the audit contradicts).
      // The new intent: a replay whose marker landed: success, matching the API result.
      expect(byIntent.map((row) => row.result)).toEqual(['success', 'failure', 'success']);
      expect(byIntent[1].meta).toMatchObject({ reason: 'not_applied', reconciled: true });
      expect(byIntent[2].meta).toMatchObject({ replay_of_operation: 'bulk:op' });
      expect(intents(store)).toHaveLength(3);
      expect(
        db
          .markers()
          .map((row) => row.status)
          .sort()
      ).toEqual(['completed', 'completed', 'rejected']);
    });

    it('marker first: a reconcile reading it settles success, agreeing with the call', async () => {
      const db = core();
      const f = follower();
      const { store, audit } = auditWith();
      const input = replayInput(audit, nextRequestedAt());
      await transitionAccountLifecycleOnCore({ core: db.adapter, authState: f.authState }, input);
      db.onNextBatch({
        after: async () => {
          await reconcileAccountLifecycleIntents({
            store,
            core: db.adapter,
            tenantId: TENANT,
            userId: USER,
          });
        },
      });
      const retry = await transitionAccountLifecycleOnCore(
        { core: db.adapter, authState: f.authState },
        input
      );
      expect(retry.outcome).toBe('already_applied');
      expect(outcomes(store).map((row) => row.result)).toEqual(['success', 'success']);
      expect(intents(store)).toHaveLength(2);
    });
  });

  it('records a failure when the batch was lost before commit (the fence keeps it final)', async () => {
    const db = core();
    const { store, audit } = auditWith();
    db.failNextBatch();
    await expect(
      transitionAccountLifecycleOnCore(
        { core: db.adapter, authState: follower().authState },
        {
          tenantId: TENANT,
          userId: USER,
          lifecycleState: 'suspended',
          status: 'suspended',
          operationId: 'op-3',
          requestedVersionMs: nextRequestedAt(),
          audit,
        }
      )
    ).rejects.toThrow('network_lost_before_commit');
    expect(db.account().state).toBe('active');
    expect(outcomes(store).map((row) => row.result)).toEqual(['failure']);
    expect(db.markers().map((row) => row.status)).toEqual(['rejected']);
  });

  it('settles an intent left without an outcome against the account Core', async () => {
    const db = core();
    const { store, audit } = auditWith();
    // A request that committed its change and marker, then ended before its outcome.
    const run = await beginAccountLifecycleAudit({
      audit,
      core: db.adapter,
      tenantId: TENANT,
      userId: USER,
      operationId: 'op-4',
    });
    const snapshot = (await readCoreLifecycleSnapshot(db.adapter, {
      tenantId: TENANT,
      userId: USER,
    }))!;
    const metadataJson = JSON.stringify({ status: 'suspended' });
    await db.adapter.execute(
      `UPDATE identity_accounts SET lifecycle_state = 'suspended', metadata_json = ?`,
      [metadataJson]
    );
    const gate = lifecycleCommitGate(snapshot, {
      kind: 'write',
      lifecycleState: 'suspended',
      metadataJson,
      versionMs: 5,
    });
    await db.adapter.execute(run.coCommit(gate).sql, [...run.coCommit(gate).params]);
    expect(outcomes(store)).toHaveLength(0);

    const settled = await reconcileAccountLifecycleIntents({
      store,
      core: db.adapter,
      tenantId: TENANT,
      userId: USER,
    });
    expect(settled.settled).toBe(1);
    expect(outcomes(store).map((row) => row.result)).toEqual(['success']);
    // Settled once only.
    expect(
      (
        await reconcileAccountLifecycleIntents({
          store,
          core: db.adapter,
          tenantId: TENANT,
          userId: USER,
        })
      ).settled
    ).toBe(0);
  });

  describe("a deletion's finalize (its own audit action since the activity view split)", () => {
    const FINALIZE_OP = 'account-delete:0123456789abcdef0123456789abcdef#deleted';
    const finalizeAudit = (
      action: AccountLifecycleAudit['action'],
      store = createMemoryAccountLifecycleAuditStore()
    ) => ({
      store,
      audit: {
        store,
        action,
        actor: systemLifecycleAuditActor('account-deletion-recovery'),
        metadata: { deletion_kind: 'delete' },
      } satisfies AccountLifecycleAudit,
    });

    it('co-commits its marker and records intent and outcome under the finalize action', async () => {
      const db = core('deleting');
      const { store, audit } = finalizeAudit(accountDeletionFinalizeAuditAction('delete'));
      const result = await transitionAccountLifecycleOnCore(
        { core: db.adapter, authState: follower().authState },
        {
          tenantId: TENANT,
          userId: USER,
          lifecycleState: 'deleted',
          status: 'deleted',
          operationId: FINALIZE_OP,
          requestedVersionMs: nextRequestedAt(),
          accountOnly: true,
          audit,
        }
      );
      expect(result.outcome).toBe('taken');
      expect(db.account().state).toBe('deleted');
      expect(intents(store).map((row) => row.action)).toEqual(['user.deleted.finalized.requested']);
      expect(outcomes(store).map((row) => [row.action, row.result])).toEqual([
        ['user.deleted.finalized', 'success'],
      ]);
      expect(outcomes(store)[0].metadata).toMatchObject({ lifecycle_operation_id: FINALIZE_OP });
      expect(db.markers().map((row) => row.status)).toEqual(['completed']);
    });

    it.each([
      ['written by the previous code (`user.deleted`)', 'user.deleted' as const],
      ['written now (`user.deleted.finalized`)', 'user.deleted.finalized' as const],
    ])('settles a finalize intent %s left without an outcome', async (_label, action) => {
      const db = core('deleting');
      const { store, audit } = finalizeAudit(action);
      // The finalize committed its change and marker, then ended before its outcome.
      const run = await beginAccountLifecycleAudit({
        audit,
        core: db.adapter,
        tenantId: TENANT,
        userId: USER,
        operationId: FINALIZE_OP,
      });
      expect(intents(store).map((row) => row.action)).toEqual([`${action}.requested`]);
      const snapshot = await readCoreLifecycleSnapshot(db.adapter, {
        tenantId: TENANT,
        userId: USER,
      });
      if (!snapshot) throw new Error('account_missing');
      const metadataJson = JSON.stringify({ status: 'deleted' });
      await db.adapter.execute(
        `UPDATE identity_accounts SET lifecycle_state = 'deleted', metadata_json = ?`,
        [metadataJson]
      );
      const gate = lifecycleCommitGate(snapshot, {
        kind: 'write',
        lifecycleState: 'deleted',
        metadataJson,
        versionMs: 5,
      });
      await db.adapter.execute(run.coCommit(gate).sql, [...run.coCommit(gate).params]);
      const settle = () =>
        reconcileAccountLifecycleIntents({
          store,
          core: db.adapter,
          tenantId: TENANT,
          userId: USER,
        });
      expect((await settle()).settled).toBe(1);
      // Under the intent's own action: a finalize's stays hidden as its own outcome would be.
      expect(outcomes(store).map((row) => [row.action, row.result])).toEqual([[action, 'success']]);
      expect((await settle()).settled).toBe(0);
    });
  });

  it('sweeps old intents, each against its own account Core', async () => {
    const db = core();
    let clock = 1_000_000;
    const store = createMemoryAccountLifecycleAuditStore(() => clock);
    const { audit } = auditWith(store);
    await beginAccountLifecycleAudit({
      audit,
      core: db.adapter,
      tenantId: TENANT,
      userId: USER,
      operationId: 'op-5',
      now: () => clock,
    });
    const resolved: string[] = [];
    const resolveCore = async (tenantId: string, userId: string) => {
      resolved.push(`${tenantId}/${userId}`);
      return db.adapter;
    };
    // Too young: left for the request that may still run.
    expect((await sweepAccountLifecycleIntents({ store, resolveCore, now: clock })).settled).toBe(
      0
    );
    clock += ACCOUNT_LIFECYCLE_INTENT_SETTLE_AFTER_MS + 1;
    expect((await sweepAccountLifecycleIntents({ store, resolveCore, now: clock })).settled).toBe(
      1
    );
    expect(resolved).toEqual([`${TENANT}/${USER}`]);
    expect(outcomes(store).map((row) => row.result)).toEqual(['failure']);
  });

  it('pages the sweep past intents it cannot settle, from the saved position', async () => {
    const db = core();
    let clock = 1_000_000;
    const store = createMemoryAccountLifecycleAuditStore(() => clock);
    const { audit } = auditWith(store);
    // Three accounts (an account's own new intent settles its older ones first).
    for (const user of ['user-a', 'user-b', 'user-c']) {
      await beginAccountLifecycleAudit({
        audit,
        core: db.adapter,
        tenantId: TENANT,
        userId: user,
        operationId: `op-${user}`,
        now: () => clock,
      });
    }
    clock += ACCOUNT_LIFECYCLE_INTENT_SETTLE_AFTER_MS + 1;
    const ids = intents(store)
      .map((row) => row.id!)
      .sort();
    // The first intent in ID order always fails to resolve (its Core is down).
    const resolveCore = async () => {
      if (calls++ === 0) throw new Error('core_down');
      return db.adapter;
    };
    let calls = 0;
    const page1 = await sweepAccountLifecycleIntents({ store, resolveCore, now: clock, limit: 2 });
    expect(page1).toEqual({ settled: 1, failed: 1, next: ids[1] });
    const page2 = await sweepAccountLifecycleIntents({
      store,
      resolveCore,
      now: clock,
      limit: 2,
      after: page1.next,
    });
    expect(page2).toEqual({ settled: 1, failed: 0, next: null });
    expect(outcomes(store)).toHaveLength(2);
  });

  it('parses intent IDs whose user ID contains separators, and refuses malformed ones', () => {
    const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const id = accountLifecycleIntentId('scim:user:42', uuid);
    expect(parseAccountLifecycleIntentId(id)).toEqual({ userId: 'scim:user:42', uuid });
    expect(parseAccountLifecycleIntentId('account-lifecycle-intent:x')).toBeNull();
    expect(() => accountLifecycleIntentId('bad user', uuid)).toThrow();
  });
});

describe("a reconciled outcome keeps its intent's action", () => {
  /**
   * A request that wrote its intent and then either committed its change with its marker (and
   * ended before its outcome) or never reached Core: the intent is left without an outcome.
   */
  async function leftWithoutOutcome(
    db: ReturnType<typeof core>,
    audit: AccountLifecycleAudit,
    input: { committed: boolean; lifecycle: string; operationId: string }
  ) {
    const run = await beginAccountLifecycleAudit({
      audit,
      core: db.adapter,
      tenantId: TENANT,
      userId: USER,
      operationId: input.operationId,
    });
    if (!input.committed) return run;
    const snapshot = await readCoreLifecycleSnapshot(db.adapter, {
      tenantId: TENANT,
      userId: USER,
    });
    if (!snapshot) throw new Error('account_missing');
    const metadataJson = JSON.stringify({ status: input.lifecycle });
    await db.adapter.execute(
      `UPDATE identity_accounts SET lifecycle_state = ?, metadata_json = ?`,
      [input.lifecycle, metadataJson]
    );
    const gate = lifecycleCommitGate(snapshot, {
      kind: 'write',
      lifecycleState: input.lifecycle,
      metadataJson,
      versionMs: 5,
    });
    await db.adapter.execute(run.coCommit(gate).sql, [...run.coCommit(gate).params]);
    return run;
  }

  const settle = (db: ReturnType<typeof core>, store: AccountLifecycleAudit['store']) =>
    reconcileAccountLifecycleIntents({ store, core: db.adapter, tenantId: TENANT, userId: USER });

  /** The memory store, listing its intents without their action (as the Admin database does). */
  function withoutListedAction(store: ReturnType<typeof createMemoryAccountLifecycleAuditStore>) {
    const pending = store.pendingIntents.bind(store);
    return {
      ...store,
      commit: store.commit.bind(store),
      exists: store.exists.bind(store),
      pendingIntents: async (input: Parameters<typeof store.pendingIntents>[0]) =>
        (await pending(input)).map(({ id, tenant_id }) => ({ id, tenant_id })),
    };
  }

  it.each([
    ['committed', true, 'success'],
    ['fenced', false, 'failure'],
  ] as const)('from the listed intent (%s)', async (_label, committed, result) => {
    const db = core();
    const { store, audit } = auditWith();
    await leftWithoutOutcome(db, audit, {
      committed,
      lifecycle: 'suspended',
      operationId: 'op-r1',
    });
    expect((await settle(db, store)).settled).toBe(1);
    expect(outcomes(store).map((row) => [row.action, row.result])).toEqual([
      ['user.suspended', result],
    ]);
    expect(outcomes(store)[0].metadata).toMatchObject({ reconciled: true });
  });

  it("from the account's Core marker when the store lists no action (the Admin database)", async () => {
    const db = core('deleting');
    const memory = createMemoryAccountLifecycleAuditStore();
    const store = withoutListedAction(memory);
    const audit: AccountLifecycleAudit = {
      store,
      action: accountDeletionFinalizeAuditAction('delete'),
      actor: systemLifecycleAuditActor('account-deletion-recovery'),
    };
    await leftWithoutOutcome(db, audit, {
      committed: true,
      lifecycle: 'deleted',
      operationId: 'account-delete:0123456789abcdef0123456789abcdef#deleted',
    });
    expect((await settle(db, store)).settled).toBe(1);
    expect(outcomes(memory).map((row) => [row.action, row.result])).toEqual([
      ['user.deleted.finalized', 'success'],
    ]);
  });

  it('falls back to user.lifecycle_changed when nothing names the action', async () => {
    const db = core();
    const memory = createMemoryAccountLifecycleAuditStore();
    const store = withoutListedAction(memory);
    // Fenced (no marker) and listed without an action: an old store or row.
    await leftWithoutOutcome(
      db,
      { ...auditWith(memory).audit, store },
      { committed: false, lifecycle: 'suspended', operationId: 'op-r2' }
    );
    expect((await settle(db, store)).settled).toBe(1);
    expect(outcomes(memory).map((row) => [row.action, row.result])).toEqual([
      ['user.lifecycle_changed', 'failure'],
    ]);
  });

  it('reads the action only from a known `<action>.requested`; two sources that differ name none', () => {
    expect(reconciledOutcomeAction({ intentAction: 'user.locked.requested' })).toBe('user.locked');
    expect(reconciledOutcomeAction({ markerAction: 'user.activated' })).toBe('user.activated');
    expect(
      reconciledOutcomeAction({
        intentAction: 'user.deleted.finalized.requested',
        markerAction: 'user.deleted.finalized',
      })
    ).toBe('user.deleted.finalized');
    for (const intentAction of [
      'user.locked',
      'user.unknown.requested',
      'audit.receipt',
      '.requested',
      null,
      undefined,
    ])
      expect(reconciledOutcomeAction({ intentAction })).toBe('user.lifecycle_changed');
    // An unknown listed action leaves the marker's.
    expect(
      reconciledOutcomeAction({
        intentAction: 'user.unknown.requested',
        markerAction: 'user.locked',
      })
    ).toBe('user.locked');
    expect(
      reconciledOutcomeAction({
        intentAction: 'user.locked.requested',
        markerAction: 'user.deleted',
      })
    ).toBe('user.lifecycle_changed');
  });

  /** The Admin database (D1 migrations) behind the production store, read-only. */
  function adminDatabase() {
    const admin = new DatabaseSync(':memory:') as Sqlite;
    open.push(admin);
    for (const sql of readCurrentStreamSql(ADMIN_MIGRATIONS))
      admin.exec(renderPortableMigrationSql(sql, 'sqlite'));
    const values = (params: unknown[] = []) => params.map((v) => (v === undefined ? null : v));
    const adapter = {
      query: async (sql: string, params?: unknown[]) => admin.prepare(sql).all(...values(params)),
      queryOne: async (sql: string, params?: unknown[]) =>
        admin.prepare(sql).get(...values(params)) ?? null,
      execute: async () => {
        throw new Error('unused');
      },
      batch: async () => {
        throw new Error('unused');
      },
      transaction: async () => {
        throw new Error('unused');
      },
      isHealthy: async () => ({ healthy: true, latencyMs: 0 }),
      close: async () => undefined,
      getType: () => 'sqlite',
    } as unknown as DatabaseAdapter;
    return { admin, adapter };
  }
  /** An intent's receipt and its log store record (its plaintext header names the action). */
  function storedIntent(
    admin: Sqlite,
    intentId: string,
    input: { action: string; recordHmac?: string }
  ) {
    const hmac = 'a'.repeat(64);
    admin
      .prepare(
        `INSERT INTO admin_audit_log (id, tenant_id, event_kind, action, result, receipt_hmac, created_at)
         VALUES (?, ?, 'receipt', 'audit.receipt', 'recorded', ?, 1000)`
      )
      .run(intentId, TENANT, hmac);
    const recordHmac = input.recordHmac ?? hmac;
    admin
      .prepare(
        `INSERT INTO log_iceberg_records (id, record_kind, tenant_id, tenant_key, source_dataset,
           event_id, state, event_at, payload_hmac, header_json, created_at)
         VALUES (?, 'record', ?, 'tk', 'admin.admin_audit_log', ?, 'staged', 1000, ?, ?, 1000)`
      )
      .run(
        `rec-${intentId}`,
        TENANT,
        intentId,
        recordHmac,
        JSON.stringify({
          event_id: intentId,
          source_dataset: 'admin.admin_audit_log',
          event_at: 1000,
          payload_hmac: recordHmac,
          action: input.action,
          result: 'pending',
        })
      );
  }
  const allIntents = {
    from: 'account-lifecycle-intent:',
    to: 'account-lifecycle-intent;',
    before: 2000,
    limit: 20,
  };

  it("lists the intent's action from its log store record; a fenced update settles as user.updated", async () => {
    const { admin, adapter } = adminDatabase();
    const intentId = accountLifecycleIntentId(USER, '0f8fad5b-d9cb-469f-a165-70867728950e');
    storedIntent(admin, intentId, { action: 'user.updated.requested' });
    const store = accountLifecycleAuditStore({ DB_ADMIN: adapter });
    expect(await store.pendingIntents(allIntents)).toEqual([
      { id: intentId, tenant_id: TENANT, action: 'user.updated.requested' },
    ]);
    // Settled from Core with no marker (fenced before its Core unit): the update's own action,
    // a failure whose every phase after Core was not attempted.
    const committed: Parameters<AccountLifecycleAudit['store']['commit']>[0][] = [];
    const settling: AccountLifecycleAudit['store'] = {
      pendingIntents: (input) => store.pendingIntents(input),
      commit: async (row) => {
        committed.push(row);
      },
      exists: async () => false,
    };
    const db = core();
    await reconcileAccountLifecycleIntents({
      store: settling,
      core: db.adapter,
      tenantId: TENANT,
      userId: USER,
    });
    expect(committed.map((row) => [row.action, row.result])).toEqual([['user.updated', 'failure']]);
    expect(committed[0].metadata).toMatchObject({
      reconciled: true,
      phases: {
        core: 'not_applied',
        pii: 'not_attempted',
        references: 'not_attempted',
        copies: 'not_attempted',
      },
    });
  });

  it('lists no action for a record that is not the one the receipt names', async () => {
    const { admin, adapter } = adminDatabase();
    const intentId = accountLifecycleIntentId(USER, '0f8fad5b-d9cb-469f-a165-70867728950e');
    storedIntent(admin, intentId, { action: 'user.updated.requested', recordHmac: 'b'.repeat(64) });
    const store = accountLifecycleAuditStore({ DB_ADMIN: adapter });
    expect(await store.pendingIntents(allIntents)).toEqual([
      { id: intentId, tenant_id: TENANT, action: null },
    ]);
  });

  it('the Admin database store lists its intents (receipts) over real SQL, with no action', async () => {
    const { admin, adapter } = adminDatabase();
    const intentId = accountLifecycleIntentId(USER, '0f8fad5b-d9cb-469f-a165-70867728950e');
    // The receipt adminAuditReceiptStatement writes for the intent's record.
    admin
      .prepare(
        `INSERT INTO admin_audit_log (id, tenant_id, event_kind, action, result, receipt_hmac, created_at)
         VALUES (?, ?, 'receipt', 'audit.receipt', 'recorded', ?, 1000)`
      )
      .run(intentId, TENANT, 'a'.repeat(64));
    const store = accountLifecycleAuditStore({ DB_ADMIN: adapter });
    const listed = await store.pendingIntents({
      from: 'account-lifecycle-intent:',
      to: 'account-lifecycle-intent;',
      before: 2000,
      limit: 20,
    });
    // Without its log store record here (a log store elsewhere): no action.
    expect(listed).toEqual([{ id: intentId, tenant_id: TENANT, action: null }]);
    // So a reconciled outcome's action comes from the marker (above), never `audit.receipt`.
    expect(reconciledOutcomeAction({ intentAction: listed[0].action })).toBe(
      'user.lifecycle_changed'
    );
  });
});

describe('hasUnsettledAccountLifecycleIntents', () => {
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const intent = (userId: string, n: number, tenantId = 'tenant-a') => ({
    id: accountLifecycleIntentId(userId, uuid(n)),
    tenant_id: tenantId,
    action: 'user.deleted.requested',
    result: 'success' as const,
  });

  it("answers by the account's own intents left without an outcome, in its own tenant", async () => {
    const store = createMemoryAccountLifecycleAuditStore(() => 1_000);
    const ask = (userId: string) =>
      hasUnsettledAccountLifecycleIntents({ store, tenantId: 'tenant-a', userId });
    expect(await ask('user-a')).toBe(false);
    await store.commit(intent('user-a', 1));
    // Another account (even one whose ID starts with this one's) and another tenant do not count.
    await store.commit(intent('user-ab', 2));
    await store.commit(intent('user-b', 3, 'tenant-b'));
    expect(await ask('user-a')).toBe(true);
    expect(await ask('user-b')).toBe(false);
    await store.commit({
      ...intent('user-a', 1),
      id: `account-lifecycle-outcome:user-a:${uuid(1)}`,
      action: 'user.deleted',
    });
    expect(await ask('user-a')).toBe(false);
  });

  it('answers a full page as unsettled, and throws when the store cannot answer', async () => {
    const store = createMemoryAccountLifecycleAuditStore(() => 1_000);
    for (let n = 0; n < 20; n++) await store.commit(intent('user-a', n, 'tenant-b'));
    await expect(
      hasUnsettledAccountLifecycleIntents({ store, tenantId: 'tenant-a', userId: 'user-a' })
    ).resolves.toBe(true);
    await expect(
      hasUnsettledAccountLifecycleIntents({
        store: { ...store, pendingIntents: () => Promise.reject(new Error('down')) },
        tenantId: 'tenant-a',
        userId: 'user-a',
      })
    ).rejects.toThrow('down');
  });
});
