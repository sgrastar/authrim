/**
 * AccountLifecycleService over the real Core schema (every D1 migration, SQLite, FK on), with a
 * D1-like batch (statements run, then `expectedRowsAffected` is checked; nothing after a CAS miss
 * takes effect because every later statement is gated by EXISTS) and an in-memory authentication
 * state that follows the shared adopt rule. Crash points, the resume-overtaking-suspend
 * interleaving and authentication states ahead of Core are exercised here.
 */
import { testLifecycleAudit } from './helpers/test-lifecycle-audit';
import { afterEach, describe, expect, it } from 'vitest';
import {
  adoptCoreLifecycle,
  readCoreLifecycleSnapshot,
  settleAccountLifecycle,
  transitionAccountLifecycleOnCore,
  type AccountAuthenticationSnapshot,
  type AccountAuthStateFollower,
  type DatabaseAdapter,
  type PreparedStatement,
} from '@authrim/ar-lib-core';
import { openCoreStore } from './helpers/core-schema-sqlite';
import type { SQLiteDatabase } from './test-sqlite';

const TENANT = 'tenant-a';
const USER = 'user-a';
const dispose: Array<() => void> = [];
afterEach(() => {
  for (const close of dispose.splice(0)) close();
});

/** D1's batch: every statement runs, then a row-count assertion fails the call. */
function d1Like(adapter: DatabaseAdapter, hooks: { beforeBatch?: () => Promise<void> } = {}) {
  const wrapped: DatabaseAdapter = {
    ...adapter,
    async batch(statements: PreparedStatement[]) {
      await hooks.beforeBatch?.();
      const results = await adapter.batch(statements);
      statements.forEach((statement, index) => {
        if (
          statement.expectedRowsAffected !== undefined &&
          results[index]?.rowsAffected !== statement.expectedRowsAffected
        )
          throw new Error('database_batch_rows_affected_mismatch');
      });
      return results;
    },
  };
  return wrapped;
}

function seed(db: SQLiteDatabase, metadataJson: string | null = null, lifecycle = 'active') {
  db.prepare(
    "INSERT INTO identity_subjects(id,tenant_id,subject_type,lifecycle_state,created_at,updated_at) VALUES(?,?,'person',?,1,1)"
  ).run('subject-a', TENANT, lifecycle);
  db.prepare(
    "INSERT INTO identity_accounts(id,tenant_id,account_type,lifecycle_state,user_id,primary_subject_id,metadata_json,created_at,updated_at) VALUES(?,?,'user',?,?,?,?,1,1)"
  ).run(`account:${USER}`, TENANT, lifecycle, USER, 'subject-a', metadataJson);
  db.prepare(
    "UPDATE identity_accounts SET directory_publication_state = 'active' WHERE id = ?"
  ).run(`account:${USER}`);
}

function emptyState(): AccountAuthenticationSnapshot {
  return {
    revokedAfterMs: null,
    lastLoginAtMs: null,
    lifecycle: null,
    lifecycleVersionMs: null,
    lifecycleOperationId: null,
  };
}

/** The authentication state, following the shared adopt rule; can be told to crash. */
function authState(initial: AccountAuthenticationSnapshot = emptyState()) {
  const holder = { state: initial, calls: [] as string[], failNext: 0 };
  const follower: AccountAuthStateFollower = {
    async adopt(input) {
      holder.calls.push(`${input.lifecycle}@${input.versionMs}`);
      if (holder.failNext > 0) {
        holder.failNext -= 1;
        throw new Error('follower_crashed');
      }
      const next = adoptCoreLifecycle(holder.state, input);
      if (next) holder.state = next;
      return {
        state: holder.state,
        endedSessionIds: next && next.revokedAfterMs !== null ? ['s'] : [],
      };
    },
  };
  return { holder, follower };
}

function store(metadataJson: string | null = null, lifecycle = 'active') {
  const core = openCoreStore(TENANT);
  core.db.exec('PRAGMA foreign_keys=ON');
  dispose.push(() => core.db.close());
  seed(core.db, metadataJson, lifecycle);
  return core;
}

const account = (db: SQLiteDatabase) =>
  db
    .prepare(
      `SELECT a.lifecycle_state AS state, a.metadata_json AS metadata, s.lifecycle_state AS subject
         FROM identity_accounts a JOIN identity_subjects s ON s.id = a.primary_subject_id
        WHERE a.id = ?`
    )
    .get(`account:${USER}`) as { state: string; metadata: string | null; subject: string };

describe('AccountLifecycleService on the real Core schema', () => {
  it('a newer suspend over a held suspension records its time, so a stalled resume is superseded', async () => {
    const core = store();
    const { holder, follower } = authState();
    const suspend = (operationId: string, requestedVersionMs: number, at: number) =>
      transitionAccountLifecycleOnCore(
        { core: d1Like(core.adapter), authState: follower, now: () => at },
        {
          tenantId: TENANT,
          userId: USER,
          lifecycleState: 'suspended',
          status: 'suspended',
          operationId,
          requestedVersionMs,
          newRequest: true,
          audit: testLifecycleAudit(),
          convergeOnTarget: true,
        }
      );
    // T0: suspended.
    expect((await suspend('suspend-t0', 1_000, 1_000)).outcome).toBe('taken');
    // T2: the administrator suspends again while a resume asked at T1 is stalled. The state
    // already holds, but the newer request time is committed (audited CAS), not skipped.
    expect((await suspend('suspend-t2', 3_000, 3_500)).outcome).toBe('taken');
    expect(JSON.parse(account(core.db).metadata ?? '{}')).toMatchObject({
      lifecycle_requested_at_ms: 3_000,
      lifecycle_operation_id: 'suspend-t2',
    });
    // A retry of the T2 request (same operation) only converges.
    expect((await suspend('suspend-t2', 3_000, 4_000)).outcome).toBe('already_applied');
    // T1: the stalled resume finally runs.
    const resume = await transitionAccountLifecycleOnCore(
      { core: d1Like(core.adapter), authState: follower, now: () => 5_000 },
      {
        tenantId: TENANT,
        userId: USER,
        lifecycleState: 'active',
        status: 'active',
        operationId: 'resume-t1',
        requestedVersionMs: 2_000,
        newRequest: true,
        audit: testLifecycleAudit(),
        convergeOnTarget: true,
      }
    );
    expect(resume.outcome).toBe('superseded');
    expect(account(core.db)).toMatchObject({ state: 'suspended', subject: 'suspended' });
    expect(holder.state).toMatchObject({ lifecycle: 'suspended' });
  });

  it('a retry after the follower failed still converges (same operation, or a newer CAS)', async () => {
    const core = store();
    const { holder, follower } = authState();
    let fail = true;
    const flaky: AccountAuthStateFollower = {
      adopt: async (input) => {
        if (fail && input.lifecycle === 'suspended') throw new Error('follower_down');
        return follower.adopt(input);
      },
    };
    const input = {
      tenantId: TENANT,
      userId: USER,
      lifecycleState: 'suspended',
      status: 'suspended',
      operationId: 'suspend',
      requestedVersionMs: 1_000,
      newRequest: true,
      audit: testLifecycleAudit(),
      convergeOnTarget: true as const,
    };
    await expect(
      transitionAccountLifecycleOnCore(
        { core: d1Like(core.adapter), authState: flaky, now: () => 1_000 },
        input
      )
    ).rejects.toThrow('follower_down');
    expect(account(core.db).state).toBe('suspended');
    fail = false;
    // The same request retried: the same operation, settled without a new write.
    expect(
      (
        await transitionAccountLifecycleOnCore(
          { core: d1Like(core.adapter), authState: flaky, now: () => 2_000 },
          input
        )
      ).outcome
    ).toBe('already_applied');
    expect(holder.state).toMatchObject({ lifecycle: 'suspended' });
    // A newer request with another operation commits its time and stays suspended.
    expect(
      (
        await transitionAccountLifecycleOnCore(
          { core: d1Like(core.adapter), authState: flaky, now: () => 3_000 },
          { ...input, operationId: 'suspend-again', requestedVersionMs: 3_000 }
        )
      ).outcome
    ).toBe('taken');
    expect(holder.state).toMatchObject({ lifecycle: 'suspended' });
  });

  it('one SCIM request: the claims sync and then `active:false`, same request time, ends inactive', async () => {
    const core = store('{"status":"incomplete"}', 'incomplete');
    const { holder, follower } = authState();
    const deps = { core: d1Like(core.adapter), authState: follower };
    const requestedVersionMs = 1_000;
    // Required claims now complete: incomplete -> active (a provisioning stage change).
    const sync = await transitionAccountLifecycleOnCore(
      { ...deps, now: () => 1_000 },
      {
        tenantId: TENANT,
        userId: USER,
        lifecycleState: 'active',
        operationId: 'claims-sync',
        requestedVersionMs,
        newRequest: true,
        accountOnly: true,
        keepLifecycles: ['suspended', 'locked', 'deprovisioned', 'archived'],
        audit: testLifecycleAudit(),
      }
    );
    expect(sync.outcome).toBe('taken');
    // Then the same request's `active:false`: a tie is not superseded, the later one wins.
    const deactivate = await transitionAccountLifecycleOnCore(
      { ...deps, now: () => 1_001 },
      {
        tenantId: TENANT,
        userId: USER,
        lifecycleState: 'deprovisioned',
        status: 'inactive',
        operationId: 'scim-active-false',
        requestedVersionMs,
        audit: testLifecycleAudit(),
        convergeOnTarget: true,
      }
    );
    expect(deactivate.outcome).toBe('taken');
    expect(account(core.db)).toMatchObject({ state: 'deprovisioned', subject: 'deprovisioned' });
    expect(JSON.parse(account(core.db).metadata ?? '{}')).toMatchObject({ status: 'inactive' });
    expect(holder.state.lifecycle).not.toBe('active');
  });

  it('a delayed SCIM or import activation received before an admin suspension never lifts it', async () => {
    const core = store();
    const { holder, follower } = authState();
    // The administrator's suspension, received at 2_000, commits first.
    await transitionAccountLifecycleOnCore(
      { core: d1Like(core.adapter), authState: follower, now: () => 2_000 },
      {
        tenantId: TENANT,
        userId: USER,
        lifecycleState: 'suspended',
        status: 'suspended',
        operationId: 'admin-suspend',
        requestedVersionMs: 2_000,
        newRequest: true,
        audit: testLifecycleAudit(),
      }
    );
    // Then the activation received at 1_000 (a SCIM `active=true`, an import row) runs.
    const late = await transitionAccountLifecycleOnCore(
      { core: d1Like(core.adapter), authState: follower, now: () => 3_000 },
      {
        tenantId: TENANT,
        userId: USER,
        lifecycleState: 'active',
        status: 'active',
        operationId: 'scim-activate',
        requestedVersionMs: 1_000,
        audit: testLifecycleAudit(),
        convergeOnTarget: true,
      }
    );
    expect(late.outcome).toBe('superseded');
    expect(account(core.db)).toMatchObject({ state: 'suspended', subject: 'suspended' });
    expect(holder.state).toMatchObject({ lifecycle: 'suspended' });
  });

  it('commits a suspension over NULL metadata, with its subject, and the state follows', async () => {
    const core = store();
    const { holder, follower } = authState();
    const result = await transitionAccountLifecycleOnCore(
      { core: d1Like(core.adapter), authState: follower, now: () => 1_000 },
      {
        tenantId: TENANT,
        userId: USER,
        lifecycleState: 'suspended',
        status: 'suspended',
        operationId: 'op-s',
        requestedVersionMs: 1_000,
        audit: testLifecycleAudit(),
      }
    );
    expect(result.outcome).toBe('taken');
    expect(account(core.db)).toMatchObject({ state: 'suspended', subject: 'suspended' });
    expect(JSON.parse(account(core.db).metadata ?? '{}')).toEqual({
      status: 'suspended',
      lifecycle_version_ms: 1_000,
      lifecycle_operation_id: 'op-s',
      lifecycle_requested_at_ms: 1_000,
    });
    expect(holder.state).toMatchObject({ lifecycle: 'suspended', revokedAfterMs: 1_000 });
    // A retry of the same operation is applied already; nothing changes.
    const again = await transitionAccountLifecycleOnCore(
      { core: d1Like(core.adapter), authState: follower, now: () => 2_000 },
      {
        tenantId: TENANT,
        userId: USER,
        lifecycleState: 'suspended',
        status: 'suspended',
        operationId: 'op-s',
        requestedVersionMs: 2_000,
        audit: testLifecycleAudit(),
      }
    );
    expect(again.outcome).toBe('already_applied');
  });

  it('refuses metadata it cannot represent and leaves the row as it is', async () => {
    const core = store('{"n":12345678901234567890}');
    const { follower } = authState();
    await expect(
      transitionAccountLifecycleOnCore(
        { core: d1Like(core.adapter), authState: follower },
        {
          tenantId: TENANT,
          userId: USER,
          lifecycleState: 'locked',
          status: 'locked',
          operationId: 'op',
          requestedVersionMs: 1_000,
          audit: testLifecycleAudit(),
        }
      )
    ).rejects.toThrow('account_metadata_unrepresentable');
    expect(account(core.db).metadata).toBe('{"n":12345678901234567890}');
  });

  it('after a crash at each step, Core and the state converge on the next call', async () => {
    // Crash in the settle (step 2): nothing is written to Core.
    const core = store();
    const { holder, follower } = authState({
      ...emptyState(),
      lifecycle: 'active',
      lifecycleVersionMs: 1,
    });
    holder.failNext = 1;
    const deps = { core: d1Like(core.adapter), authState: follower, now: () => 5_000 };
    const suspend = {
      tenantId: TENANT,
      userId: USER,
      lifecycleState: 'suspended',
      status: 'suspended',
      operationId: 'op-s',
      requestedVersionMs: 5_000,
      audit: testLifecycleAudit(),
    };
    await expect(transitionAccountLifecycleOnCore(deps, suspend)).rejects.toThrow(
      'follower_crashed'
    );
    expect(account(core.db).state).toBe('active');
    // Crash after the CAS, before the follower (step 4): Core decided, the state lags.
    holder.calls.length = 0;
    let adopts = 0;
    const crashing: AccountAuthStateFollower = {
      adopt: async (input) => {
        adopts += 1;
        if (adopts === 2) throw new Error('follower_crashed');
        return follower.adopt(input);
      },
    };
    await expect(
      transitionAccountLifecycleOnCore({ ...deps, authState: crashing }, suspend)
    ).rejects.toThrow('follower_crashed');
    expect(account(core.db).state).toBe('suspended');
    expect(holder.state.lifecycle).toBe('active');
    // The retry (or any settle) brings the state up to Core, with the revocation.
    const retried = await transitionAccountLifecycleOnCore(deps, suspend);
    expect(retried.outcome).toBe('already_applied');
    expect(holder.state).toMatchObject({ lifecycle: 'suspended' });
    expect(holder.state.revokedAfterMs).toBeGreaterThanOrEqual(5_000);
  });

  it('a resume that read v1 cannot overtake a suspension whose follower crashed', async () => {
    const core = store();
    const { holder, follower } = authState({
      ...emptyState(),
      lifecycle: 'active',
      lifecycleVersionMs: 1,
      lastLoginAtMs: 1_500,
    });
    let clock = 1_000;
    const now = () => (clock += 1_000);
    // A suspends B's interleaving: A (resume) reads S = active, settles it, and before its CAS
    // B commits a suspension at v2 and crashes before following.
    let interleaved = false;
    const coreForA = d1Like(core.adapter, {
      beforeBatch: async () => {
        if (interleaved) return;
        interleaved = true;
        let adopts = 0;
        const crashing: AccountAuthStateFollower = {
          adopt: async (input) => {
            adopts += 1;
            if (adopts === 2) throw new Error('follower_crashed');
            return follower.adopt(input);
          },
        };
        await expect(
          transitionAccountLifecycleOnCore(
            { core: d1Like(core.adapter), authState: crashing, now },
            {
              tenantId: TENANT,
              userId: USER,
              lifecycleState: 'suspended',
              status: 'suspended',
              operationId: 'op-b',
              requestedVersionMs: 1_000,
              audit: testLifecycleAudit(),
            }
          )
        ).rejects.toThrow('follower_crashed');
      },
    });
    const suspendedAt = { version: 0 };
    const recording: AccountAuthStateFollower = {
      adopt: async (input) => {
        if (input.lifecycle === 'suspended') suspendedAt.version = input.versionMs;
        if (input.lifecycle === 'active' && suspendedAt.version > 0)
          // B's revocation reached the state before A's activation followed.
          expect(holder.state.revokedAfterMs).toBeGreaterThanOrEqual(suspendedAt.version);
        return follower.adopt(input);
      },
    };
    const result = await transitionAccountLifecycleOnCore(
      { core: coreForA, authState: recording, now },
      {
        tenantId: TENANT,
        userId: USER,
        lifecycleState: 'active',
        status: 'active',
        operationId: 'op-a',
        requestedVersionMs: 1_500,
        audit: testLifecycleAudit(),
      }
    );
    expect(result.outcome).toBe('taken');
    // A's CAS missed (B changed the row), A restarted from the read, settled B's v2 suspension
    // (revoking every session before it), and only then committed v3.
    expect(suspendedAt.version).toBeGreaterThan(0);
    expect(result.versionMs).toBeGreaterThan(suspendedAt.version);
    expect(holder.state.lifecycle).toBe('active');
    expect(holder.state.revokedAfterMs).toBeGreaterThanOrEqual(suspendedAt.version);
    expect(account(core.db).state).toBe('active');
  });

  it('a same-operation retry brings a legacy state stamped ahead to Core, never success unsettled', async () => {
    // Core: active@100 by op A. The legacy state: suspended@200 by op B (Core never held it).
    const core = store(
      '{"status":"active","lifecycle_version_ms":100,"lifecycle_operation_id":"op-a","lifecycle_requested_at_ms":100}'
    );
    const { holder, follower } = authState({
      ...emptyState(),
      lifecycle: 'suspended',
      lifecycleVersionMs: 200,
      lifecycleOperationId: 'op-b',
      revokedAfterMs: 200,
    });
    const retry = await transitionAccountLifecycleOnCore(
      { core: d1Like(core.adapter), authState: follower, now: () => 300 },
      {
        tenantId: TENANT,
        userId: USER,
        lifecycleState: 'active',
        status: 'active',
        operationId: 'op-a',
        requestedVersionMs: 100,
        audit: testLifecycleAudit(),
      }
    );
    expect(retry.outcome).toBe('already_applied');
    // Forced past the stale skip: the state follows Core.
    expect(holder.state).toMatchObject({ lifecycle: 'active', lifecycleVersionMs: 201 });
  });

  it('refuses when the state cannot be brought to Core, and keeps the terminal rule', async () => {
    const core = store(
      '{"status":"active","lifecycle_version_ms":100,"lifecycle_operation_id":"op-a"}'
    );
    const stuck: AccountAuthStateFollower = {
      adopt: async () => ({
        state: {
          ...emptyState(),
          lifecycle: 'suspended',
          lifecycleVersionMs: 200,
          lifecycleOperationId: 'op-b',
          revokedAfterMs: 200,
        },
        endedSessionIds: [],
      }),
    };
    const input = {
      tenantId: TENANT,
      userId: USER,
      lifecycleState: 'active',
      status: 'active',
      operationId: 'op-a',
      requestedVersionMs: 100,
      audit: testLifecycleAudit(),
    };
    await expect(
      transitionAccountLifecycleOnCore({ core: d1Like(core.adapter), authState: stuck }, input)
    ).rejects.toThrow('account_auth_state_unsettled');
    const { follower } = authState({
      ...emptyState(),
      lifecycle: 'deleting',
      lifecycleVersionMs: 50,
      lifecycleOperationId: 'del',
    });
    await expect(
      transitionAccountLifecycleOnCore({ core: d1Like(core.adapter), authState: follower }, input)
    ).rejects.toThrow('lifecycle_divergence_terminal');
  });

  it('starts from an authentication state ahead of Core and never goes backwards', async () => {
    // Activation-inflated: the state's version is far past Core's recorded one.
    const core = store(
      '{"status":"active","lifecycle_version_ms":100,"lifecycle_operation_id":"op-0"}'
    );
    const { holder, follower } = authState({
      ...emptyState(),
      lifecycle: 'active',
      lifecycleVersionMs: 9_000,
      lifecycleOperationId: 'directory.op',
    });
    const result = await transitionAccountLifecycleOnCore(
      { core: d1Like(core.adapter), authState: follower, now: () => 200 },
      {
        tenantId: TENANT,
        userId: USER,
        lifecycleState: 'locked',
        status: 'locked',
        operationId: 'op-l',
        requestedVersionMs: 200,
        audit: testLifecycleAudit(),
      }
    );
    expect(result.versionMs).toBe(9_001);
    expect(holder.state).toMatchObject({
      lifecycle: 'locked',
      lifecycleVersionMs: 9_001,
      revokedAfterMs: 9_001,
    });
  });

  it('settles an initialized suspension (operation null) by revoking before an activation', async () => {
    const core = store(null, 'suspended');
    const { holder, follower } = authState({
      ...emptyState(),
      lifecycle: 'suspended',
      lifecycleVersionMs: 50,
      lastLoginAtMs: 80,
    });
    const settled = await settleAccountLifecycle(
      { core: d1Like(core.adapter), authState: follower },
      { tenantId: TENANT, userId: USER }
    );
    // Past the last sign-in's bound (nextRevocationEpoch: the watermark 80 + 1), no clock term.
    expect(settled?.state).toMatchObject({ lifecycle: 'suspended', revokedAfterMs: 81 });
    expect(holder.state.lifecycleVersionMs).toBe(51);
  });

  it('gives up after repeated conflicts as account_status_contended', async () => {
    const core = store();
    const { follower } = authState();
    let n = 0;
    const racing = d1Like(core.adapter, {
      beforeBatch: async () => {
        n += 1;
        core.db
          .prepare('UPDATE identity_accounts SET metadata_json = ? WHERE id = ?')
          .run(
            `{"lifecycle_version_ms":${n},"lifecycle_operation_id":"other-${n}"}`,
            `account:${USER}`
          );
      },
    });
    await expect(
      transitionAccountLifecycleOnCore(
        { core: racing, authState: follower, now: () => 10 },
        {
          tenantId: TENANT,
          userId: USER,
          lifecycleState: 'locked',
          status: 'locked',
          operationId: 'op',
          requestedVersionMs: 10,
          audit: testLifecycleAudit(),
        }
      )
    ).rejects.toThrow('account_status_contended');
    expect(n).toBe(5);
  });

  it('commits co-committed statements only with the CAS', async () => {
    const core = store();
    const { follower } = authState();
    core.db.exec('CREATE TABLE probe (id TEXT PRIMARY KEY)');
    const racing = d1Like(core.adapter, {
      beforeBatch: async () => {
        const snap = await readCoreLifecycleSnapshot(core.adapter, {
          tenantId: TENANT,
          userId: USER,
        });
        if (snap?.operationId === null)
          core.db
            .prepare('UPDATE identity_accounts SET metadata_json = ? WHERE id = ?')
            .run('{"lifecycle_version_ms":1,"lifecycle_operation_id":"other"}', `account:${USER}`);
      },
    });
    await transitionAccountLifecycleOnCore(
      { core: racing, authState: follower, now: () => 10 },
      {
        tenantId: TENANT,
        userId: USER,
        lifecycleState: 'locked',
        status: 'locked',
        operationId: 'op-l',
        requestedVersionMs: 10,
        audit: testLifecycleAudit(),
        coCommit: (gate) => [
          {
            sql: `INSERT INTO probe (id) SELECT ? FROM ${gate.table} WHERE ${gate.where}`,
            params: ['marker', ...gate.params],
          },
        ],
      }
    );
    // The first attempt missed (its marker did not commit); the second committed one marker.
    expect(core.db.prepare('SELECT COUNT(*) AS n FROM probe').get()).toEqual({ n: 1 });
  });
});
