import { afterEach, describe, expect, it } from 'vitest';
import type { PreparedStatement } from '../../db/adapter';
import type { StatementConsentAtomicCapability } from '../../db/statement-consent-atomic';
import { sqliteAdapter } from '../../repositories/__tests__/sqlite-core-schema';
import {
  STATEMENT_CONSENT_TENANT_GUARD_KEY,
  applyStatementConsentTransition,
  prepareStatementConsentTransition,
  statementConsentGuardCorrelationId,
  statementConsentGuardKey,
  statementConsentHistoryId,
  type StatementConsentRawHistory,
  type StatementConsentRawRecord,
  type StatementConsentTransition,
} from '../statement-consent-transitions';

interface ConsentFixtureDatabase {
  exec(sql: string): void;
  close(): void;
  function(name: string, callback: (value: unknown) => number): void;
}

function isConsentFixtureDatabase(value: unknown): value is ConsentFixtureDatabase {
  return (
    typeof value === 'object' &&
    value !== null &&
    'exec' in value &&
    typeof value.exec === 'function' &&
    'close' in value &&
    typeof value.close === 'function' &&
    'function' in value &&
    typeof value.function === 'function'
  );
}

function consolidatedFixture() {
  const fixture = sqliteAdapter('core');
  const db: unknown = fixture.db;
  if (!isConsentFixtureDatabase(db)) throw new Error('actual_sqlite_fixture_methods_missing');
  db.exec('PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=OFF;');
  const capability: StatementConsentAtomicCapability = {
    dialect: 'd1',
    readOperation: (sql, params) =>
      fixture.adapter.queryOne<unknown>(sql, params, { consistencyClass: 'primary_required' }),
    async executeStatementConsentBatch(statements) {
      await fixture.adapter.batch([...statements]);
    },
  };
  async function seed(tenant = 'tenant-a', mode: 'disabled' | 'enforced' = 'enforced') {
    await fixture.adapter.execute(
      `INSERT INTO consent_statements(id,tenant_id,slug,created_at,updated_at) VALUES(?,?,?,?,?)`,
      [`statement-${tenant}`, tenant, `statement-${tenant}`, 1, 1]
    );
    await fixture.adapter.execute(
      `INSERT INTO consent_statement_versions(id,tenant_id,statement_id,version,effective_at,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`,
      [`version-${tenant}`, tenant, `statement-${tenant}`, '20261025', 1, 'active', 1, 1]
    );
    const correlationId = statementConsentGuardCorrelationId(
      `account-${tenant}`,
      'physical-source',
      'epoch-source'
    );
    const valueJson = JSON.stringify({
      account_id: `account-${tenant}`,
      physical_id: 'physical-source',
      restore_epoch: 'epoch-source',
    });
    for (const stateKey of [
      STATEMENT_CONSENT_TENANT_GUARD_KEY,
      statementConsentGuardKey(`statement-${tenant}`),
    ]) {
      await fixture.adapter.execute(
        `INSERT INTO core_coordination_state
           (scope_id, namespace, state_key, status, epoch_or_version, fencing_token,
            correlation_id, value_json, created_at, updated_at)
         VALUES (?, 'schema_metadata', ?, ?, 0, 0, ?, ?, 1, 1)`,
        [tenant, stateKey, mode, correlationId, valueJson]
      );
    }
  }
  async function rows(
    table:
      | 'user_consent_records'
      | 'core_audit_events'
      | 'idempotency_records'
      | 'core_coordination_state'
  ) {
    if (table === 'user_consent_records') {
      return fixture.adapter.query<Record<string, unknown>>(
        `SELECT * FROM user_consent_records WHERE record_kind = 'statement' ORDER BY tenant_id, id`
      );
    }
    if (table === 'core_audit_events') {
      return fixture.adapter.query<Record<string, unknown>>(
        `SELECT * FROM core_audit_events WHERE event_category = 'consent_item' ORDER BY tenant_id, created_at, id`
      );
    }
    if (table === 'idempotency_records') {
      return fixture.adapter.query<Record<string, unknown>>(
        `SELECT * FROM idempotency_records WHERE scope = 'statement_consent' ORDER BY tenant_id, idempotency_key`
      );
    }
    return fixture.adapter.query<Record<string, unknown>>(
      `SELECT * FROM core_coordination_state WHERE namespace = 'schema_metadata' ORDER BY scope_id, state_key`
    );
  }
  return { ...fixture, db, capability, seed, rows, close: () => db.close() };
}

function transitionInput(
  tenant = 'tenant-a',
  operationId = 'a'.repeat(64),
  now = Date.now()
): StatementConsentTransition {
  const after: StatementConsentRawRecord = {
    id: `record-${tenant}`,
    tenant_id: tenant,
    user_id: `user-${tenant}`,
    statement_id: `statement-${tenant}`,
    version_id: `version-${tenant}`,
    version: '20261025',
    status: 'granted',
    granted_at: now,
    withdrawn_at: null,
    expires_at: null,
    client_id: 'client',
    ip_address_hash: 'hashed-ip-marker',
    user_agent: 'ua-marker',
    receipt_id: null,
    created_at: now,
    updated_at: now,
    retain_until: null,
    consent_settings_snapshot_at: now,
    record_retention_days_snapshot: 0,
    reconsent_interval_days_snapshot: null,
    content_hash: 'b'.repeat(64),
  };
  const history: StatementConsentRawHistory = {
    id: statementConsentHistoryId(tenant, operationId),
    tenant_id: tenant,
    user_id: after.user_id,
    statement_id: after.statement_id,
    action: 'granted',
    version_before: null,
    version_after: after.version,
    status_before: null,
    status_after: 'granted',
    ip_address_hash: after.ip_address_hash,
    user_agent: after.user_agent,
    client_id: after.client_id,
    metadata_json: null,
    created_at: now,
    version_id_before: null,
    version_id_after: after.version_id,
    granted_at: now,
    withdrawn_at: null,
    expires_at: null,
    retain_until: null,
    consent_settings_snapshot_at: now,
    record_retention_days_snapshot: 0,
    reconsent_interval_days_snapshot: null,
    content_hash_after: after.content_hash,
  };
  return {
    definition: {
      tenant_id: tenant,
      statement_id: after.statement_id,
      version_id: after.version_id,
      version: after.version,
      content_hash: after.content_hash,
      definition_generation: 0,
      is_active: 1,
      version_status: 'active',
    },
    operationId,
    actor: { id: `user-${tenant}`, type: 'user' },
    owner: {
      tenantId: tenant,
      userId: after.user_id,
      accountId: `account-${tenant}`,
      statementId: after.statement_id,
      physicalId: 'physical-source',
      restoreEpoch: 'epoch-source',
    },
    expected: {
      revision: 0,
      withdrawalGeneration: 0,
      definitionGeneration: 0,
      closedGeneration: 0,
    },
    action: 'grant',
    issuedAt: now - 5_000,
    expiresAt: now + 60_000,
    effectAt: now,
    before: null,
    after,
    history,
    noop: false,
  };
}

function copyStatement(statement: PreparedStatement): PreparedStatement {
  return { sql: statement.sql, params: statement.params ? [...statement.params] : undefined };
}

const open: ReturnType<typeof consolidatedFixture>[] = [];
afterEach(() => {
  for (const fixture of open.splice(0)) fixture.close();
});
async function setup() {
  const fixture = consolidatedFixture();
  open.push(fixture);
  await fixture.seed();
  return fixture;
}

const DATABASE_NOW = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
async function databaseNow(f: ReturnType<typeof consolidatedFixture>): Promise<number> {
  const row = await f.adapter.queryOne<{ now_ms: number }>(`SELECT ${DATABASE_NOW} AS now_ms`);
  if (!row || !Number.isSafeInteger(row.now_ms) || row.now_ms < 0)
    throw new Error('fixture_database_clock_invalid');
  return row.now_ms;
}

async function tenantState(f: ReturnType<typeof consolidatedFixture>, tenant: string) {
  return {
    consent_statements: await f.adapter.query<Record<string, unknown>>(
      `SELECT * FROM consent_statements WHERE tenant_id = ? ORDER BY id`,
      [tenant]
    ),
    consent_statement_versions: await f.adapter.query<Record<string, unknown>>(
      `SELECT * FROM consent_statement_versions WHERE tenant_id = ? ORDER BY id`,
      [tenant]
    ),
    user_consent_records: await f.adapter.query<Record<string, unknown>>(
      `SELECT * FROM user_consent_records WHERE tenant_id = ? AND record_kind = 'statement' ORDER BY id`,
      [tenant]
    ),
    core_audit_events: await f.adapter.query<Record<string, unknown>>(
      `SELECT * FROM core_audit_events WHERE tenant_id = ? AND event_category = 'consent_item' ORDER BY id`,
      [tenant]
    ),
    core_coordination_state: await f.adapter.query<Record<string, unknown>>(
      `SELECT * FROM core_coordination_state WHERE scope_id = ? AND namespace = 'schema_metadata' ORDER BY state_key`,
      [tenant]
    ),
    idempotency_records: await f.adapter.query<Record<string, unknown>>(
      `SELECT * FROM idempotency_records WHERE tenant_id = ? AND scope = 'statement_consent' ORDER BY idempotency_key`,
      [tenant]
    ),
  };
}

describe('statement consent consolidated trigger-free atomic transitions (real SQLite/FK ON)', () => {
  it('admits a metadata snapshot without definition rows in the account database', async () => {
    const f = await setup();
    await f.adapter.execute('DELETE FROM consent_statement_versions');
    await f.adapter.execute('DELETE FROM consent_statements');
    expect(await applyStatementConsentTransition(f.capability, transitionInput())).toMatchObject({
      outcome: 'applied',
      revision: 1,
    });
  });

  it('applies one record/history/revision, recovers transport loss, and does not retain UA/IP in receipt', async () => {
    const f = await setup();
    const input = transitionInput();
    let loseResponse = true;
    const cap = {
      ...f.capability,
      async executeStatementConsentBatch(
        statements: Parameters<typeof f.capability.executeStatementConsentBatch>[0]
      ) {
        await f.capability.executeStatementConsentBatch(statements);
        if (loseResponse) {
          loseResponse = false;
          throw new Error('lost-response');
        }
      },
    };
    expect(await applyStatementConsentTransition(cap, input)).toEqual({
      outcome: 'applied',
      revision: 1,
      withdrawalGeneration: 0,
    });
    expect(await applyStatementConsentTransition(cap, input)).toEqual({
      outcome: 'applied',
      revision: 1,
      withdrawalGeneration: 0,
    });
    expect(await f.rows('user_consent_records')).toHaveLength(1);
    expect(await f.rows('core_audit_events')).toHaveLength(1);
    const receipt = await f.rows('idempotency_records');
    expect(receipt).toHaveLength(1);
    expect(receipt[0]).toMatchObject({ status: 'applied', response_body: null });
    expect(JSON.stringify(receipt)).not.toContain('ua-marker');
    expect(JSON.stringify(receipt)).not.toContain('hashed-ip-marker');
  });

  it.each(['history', 'record'] as const)(
    'rolls every effect back via CHECK invariant if the %s statement is omitted',
    async (omitted) => {
      const f = await setup();
      const { statements } = await prepareStatementConsentTransition(
        f.capability,
        transitionInput()
      );
      const index =
        omitted === 'history'
          ? statements.findIndex((s) => s.sql.startsWith('INSERT INTO core_audit_events'))
          : statements.findIndex((s) => s.sql.startsWith('INSERT INTO user_consent_records'));
      expect(index).toBeGreaterThanOrEqual(0);
      await expect(
        f.capability.executeStatementConsentBatch(statements.filter((_s, i) => i !== index))
      ).rejects.toThrow(/CHECK/i);
      expect(await f.rows('user_consent_records')).toEqual([]);
      expect(await f.rows('core_audit_events')).toEqual([]);
      expect(await f.rows('idempotency_records')).toEqual([]);
    }
  );

  it('fails closed if an executing receipt is never finalized', async () => {
    const f = await setup();
    const input = transitionInput();
    const { statements } = await prepareStatementConsentTransition(f.capability, input);
    await f.adapter.execute(statements[0].sql, statements[0].params);
    await expect(applyStatementConsentTransition(f.capability, input)).rejects.toThrow(
      'statement_consent_result_unknown'
    );
    expect(await f.rows('user_consent_records')).toEqual([]);
    expect(await f.rows('core_audit_events')).toEqual([]);
  });

  it('blocks transitions when restore_target or placement_capture boundary is fenced', async () => {
    const f = await setup();
    await f.adapter.execute(
      `INSERT INTO core_snapshot_boundaries
         (tenant_id, boundary_kind, boundary_id, state, boundary_clock, exclusive_lock_key, created_at, updated_at)
       VALUES ('tenant-a', 'restore_target', 'restore-1', 'loading', 1, 'restore_target', 1, 1)`
    );
    expect(await applyStatementConsentTransition(f.capability, transitionInput())).toEqual({
      outcome: 'rejected',
    });
    expect(await f.rows('user_consent_records')).toEqual([]);
    expect(await f.rows('core_audit_events')).toEqual([]);
  });

  it('records a no-op without advancing generation or adding history', async () => {
    const f = await setup();
    const first = transitionInput();
    await applyStatementConsentTransition(f.capability, first);
    const next = transitionInput('tenant-a', 'b'.repeat(64));
    next.expected.revision = 1;
    next.before = structuredClone(first.after);
    next.after = structuredClone(first.after);
    next.noop = true;
    next.history = null;
    expect(await applyStatementConsentTransition(f.capability, next)).toEqual({
      outcome: 'noop',
      revision: 1,
      withdrawalGeneration: 0,
    });
    expect(await f.rows('core_audit_events')).toHaveLength(1);
  });

  it('checks fixed expiry again inside the atomic batch, not only at preparation', async () => {
    const f = await setup();
    const input = transitionInput();
    let clock = input.effectAt;
    const clockDb = f.db;
    let clockCalls = 0;
    clockDb.function('julianday', (argument: unknown) => {
      if (argument !== 'now') throw new Error('fixture_unexpected_clock_argument');
      clockCalls++;
      return clock / 86_400_000 + 2_440_587.5;
    });
    const admittedNow = await databaseNow(f);
    expect(clockCalls).toBe(1);
    expect(admittedNow).toBeGreaterThanOrEqual(input.issuedAt);
    expect(admittedNow).toBeLessThanOrEqual(input.expiresAt);
    clockDb.function('consent_advance_clock', () => {
      clock = input.expiresAt + 2_000;
      return 1;
    });
    const plan = await prepareStatementConsentTransition(f.capability, input);
    await expect(
      f.capability.executeStatementConsentBatch([
        plan.statements[0],
        { sql: 'SELECT consent_advance_clock()' },
        ...plan.statements.slice(1),
      ])
    ).rejects.toThrow(/CHECK/i);
    expect(await databaseNow(f)).toBeGreaterThan(input.expiresAt);
    expect(clockCalls).toBeGreaterThan(1);
    expect(await f.rows('idempotency_records')).toEqual([]);
    expect(await f.rows('user_consent_records')).toEqual([]);
    expect(await f.rows('core_audit_events')).toEqual([]);
  });

  it('requires prior-history retention effects and keeps a future updated_at from moving backward', async () => {
    const f = await setup();
    const first = transitionInput();
    first.after.updated_at += 86_400_000;
    first.after.retain_until = first.effectAt + 1_000;
    if (!first.history) throw new Error('fixture');
    first.history.retain_until = first.after.retain_until;
    await applyStatementConsentTransition(f.capability, first);
    const withdrawal = transitionInput('tenant-a', 'b'.repeat(64));
    withdrawal.action = 'withdraw';
    withdrawal.before = structuredClone(first.after);
    withdrawal.expected.revision = 1;
    withdrawal.after = {
      ...first.after,
      status: 'withdrawn',
      withdrawn_at: withdrawal.effectAt,
      retain_until: withdrawal.effectAt + 2_000,
    };
    if (!withdrawal.history) throw new Error('fixture');
    Object.assign(withdrawal.history, {
      action: 'withdrawn',
      status_before: 'granted',
      status_after: 'withdrawn',
      version_before: first.after.version,
      version_id_before: first.after.version_id,
      withdrawn_at: withdrawal.after.withdrawn_at,
      granted_at: withdrawal.after.granted_at,
      retain_until: withdrawal.after.retain_until,
      consent_settings_snapshot_at: withdrawal.after.consent_settings_snapshot_at,
    });
    const plan = await prepareStatementConsentTransition(f.capability, withdrawal);
    const retention = plan.statements.findIndex((s) =>
      s.sql.startsWith('UPDATE core_audit_events')
    );
    expect(retention).toBeGreaterThan(0);
    await expect(
      f.capability.executeStatementConsentBatch(
        plan.statements.filter((_s, index) => index !== retention)
      )
    ).rejects.toThrow(/CHECK/i);
    expect((await f.rows('user_consent_records'))[0]).toMatchObject({
      status: 'granted',
      updated_at: first.after.updated_at,
    });
    expect(await applyStatementConsentTransition(f.capability, withdrawal)).toMatchObject({
      outcome: 'applied',
      revision: 2,
      withdrawalGeneration: 1,
    });
    expect((await f.rows('user_consent_records'))[0]?.updated_at).toBe(first.after.updated_at);
    const histories = await f.rows('core_audit_events');
    expect(histories).toHaveLength(2);
    expect(histories.every((row) => row.retention_until === withdrawal.after.retain_until)).toBe(
      true
    );
  });

  it.each([
    'revision',
    'withdrawal',
    'definition',
    'closed',
    'tenant',
    'account',
    'physical',
    'epoch',
    'expired',
    'future',
  ] as const)(
    'records rejected, with no grant, for stale or invalid %s evidence',
    async (change) => {
      const f = await setup();
      const observedNow = await databaseNow(f);
      const input = transitionInput(
        'tenant-a',
        'a'.repeat(64),
        change === 'expired' ? observedNow - 700_000 : Date.now()
      );
      const before = await tenantState(f, 'tenant-a');
      if (change === 'revision') input.expected.revision = 1;
      if (change === 'withdrawal') input.expected.withdrawalGeneration = 1;
      if (change === 'definition') input.expected.definitionGeneration = 1;
      if (change === 'closed') input.expected.closedGeneration = 1;
      if (change === 'tenant') {
        input.owner.tenantId = 'other';
        input.after.tenant_id = 'other';
        if (input.history) {
          input.history.tenant_id = 'other';
          input.history.id = statementConsentHistoryId('other', input.operationId);
        }
      }
      if (change === 'account') input.owner.accountId = 'other';
      if (change === 'physical') input.owner.physicalId = 'other';
      if (change === 'epoch') input.owner.restoreEpoch = 'other';
      if (change === 'expired') expect(await databaseNow(f)).toBeGreaterThan(input.expiresAt);
      if (change === 'future') {
        input.issuedAt += 700_000;
        input.expiresAt += 1_400_000;
        input.effectAt = input.issuedAt;
      }
      expect((await applyStatementConsentTransition(f.capability, input)).outcome).toBe('rejected');
      expect(await f.rows('user_consent_records')).toEqual([]);
      expect(await f.rows('core_audit_events')).toEqual([]);
      const after = await tenantState(f, 'tenant-a');
      for (const table of Object.keys(before) as Array<keyof typeof before>) {
        if (table !== 'idempotency_records') expect(after[table]).toEqual(before[table]);
      }
      const receipts = await f.rows('idempotency_records');
      expect(receipts).toHaveLength(1);
      expect(receipts[0]).toMatchObject({
        tenant_id: input.owner.tenantId,
        idempotency_key: input.operationId,
        status: 'rejected',
      });
      expect((await applyStatementConsentTransition(f.capability, input)).outcome).toBe('rejected');
      expect(await f.rows('idempotency_records')).toEqual(receipts);
      expect(await tenantState(f, 'tenant-a')).toEqual(after);
    }
  );

  it('keeps tenant B and refuses same op with a changed payload or a new physical route', async () => {
    const f = await setup();
    await f.seed('tenant-b');
    const a = transitionInput();
    const b = transitionInput('tenant-b');
    expect(a.operationId).toBe(b.operationId);
    expect(await applyStatementConsentTransition(f.capability, a)).toEqual({
      outcome: 'applied',
      revision: 1,
      withdrawalGeneration: 0,
    });
    expect(await applyStatementConsentTransition(f.capability, b)).toEqual({
      outcome: 'applied',
      revision: 1,
      withdrawalGeneration: 0,
    });
    expect(a.history?.id).not.toBe(b.history?.id);
    const beforeB = await tenantState(f, 'tenant-b');
    const beforeA = await tenantState(f, 'tenant-a');
    expect(beforeB.user_consent_records).toHaveLength(1);
    expect(beforeB.core_audit_events).toHaveLength(1);
    expect(beforeB.idempotency_records[0]).toMatchObject({
      tenant_id: 'tenant-b',
      status: 'applied',
    });
    const replay = structuredClone(a);
    replay.after.client_id = 'different';
    if (replay.history) replay.history.client_id = 'different';
    await expect(applyStatementConsentTransition(f.capability, replay)).rejects.toThrow(/conflict/);
    expect(await tenantState(f, 'tenant-b')).toEqual(beforeB);
    expect(await tenantState(f, 'tenant-a')).toEqual(beforeA);
    const rerouted = structuredClone(a);
    rerouted.owner.physicalId = 'replacement';
    await expect(applyStatementConsentTransition(f.capability, rerouted)).rejects.toThrow(
      /conflict/
    );
    expect(await tenantState(f, 'tenant-b')).toEqual(beforeB);
    expect(await tenantState(f, 'tenant-a')).toEqual(beforeA);
    expect(await applyStatementConsentTransition(f.capability, b)).toEqual({
      outcome: 'applied',
      revision: 1,
      withdrawalGeneration: 0,
    });
    expect(await tenantState(f, 'tenant-b')).toEqual(beforeB);
    expect(await f.rows('user_consent_records')).toHaveLength(2);
    expect(await f.rows('core_audit_events')).toHaveLength(2);
  });

  it('binds global history IDs to tenant+op and rejects a foreign tenant history ID before any write', async () => {
    const f = await setup();
    await f.seed('tenant-b');
    const a = transitionInput();
    const b = transitionInput('tenant-b');
    expect(statementConsentHistoryId('tenant:a', a.operationId)).not.toBe(
      statementConsentHistoryId('tenant:a:b', a.operationId)
    );
    const beforeA = await tenantState(f, 'tenant-a');
    const beforeB = await tenantState(f, 'tenant-b');
    if (!a.history || !b.history) throw new Error('fixture_history_missing');
    b.history.id = a.history.id;
    await expect(applyStatementConsentTransition(f.capability, b)).rejects.toThrow(
      'statement_consent_transition_invalid'
    );
    expect(await tenantState(f, 'tenant-a')).toEqual(beforeA);
    expect(await tenantState(f, 'tenant-b')).toEqual(beforeB);

    // Also verify database-level finalize invariant rejects a mismatched history ID in core_audit_events.
    const valid = transitionInput('tenant-b');
    const plan = await prepareStatementConsentTransition(f.capability, valid);
    const changed = plan.statements.map(copyStatement);
    const auditInsert = changed.find((statement) =>
      statement.sql.startsWith('INSERT INTO core_audit_events')
    );
    if (!auditInsert?.params) throw new Error('fixture_audit_insert_missing');
    auditInsert.params[0] = a.history.id;
    await expect(f.capability.executeStatementConsentBatch(changed)).rejects.toThrow(/CHECK/i);
    expect(await tenantState(f, 'tenant-a')).toEqual(beforeA);
    expect(await tenantState(f, 'tenant-b')).toEqual(beforeB);
  });

  it('retains withdrawal generation and refuses an old grant after withdrawal', async () => {
    const f = await setup();
    const first = transitionInput();
    await applyStatementConsentTransition(f.capability, first);
    const withdrawal = transitionInput('tenant-a', 'b'.repeat(64));
    withdrawal.action = 'withdraw';
    withdrawal.before = structuredClone(first.after);
    withdrawal.expected.revision = 1;
    withdrawal.after = {
      ...first.after,
      status: 'withdrawn',
      withdrawn_at: withdrawal.effectAt,
      updated_at: Math.max(withdrawal.effectAt, first.after.updated_at),
    };
    if (!withdrawal.history) throw new Error('fixture');
    Object.assign(withdrawal.history, {
      action: 'withdrawn',
      status_before: 'granted',
      status_after: 'withdrawn',
      version_before: first.after.version,
      version_id_before: first.after.version_id,
      withdrawn_at: withdrawal.effectAt,
      granted_at: withdrawal.after.granted_at,
      consent_settings_snapshot_at: withdrawal.after.consent_settings_snapshot_at,
    });
    expect(await applyStatementConsentTransition(f.capability, withdrawal)).toMatchObject({
      outcome: 'applied',
      revision: 2,
      withdrawalGeneration: 1,
    });
    const stale = transitionInput('tenant-a', 'c'.repeat(64));
    expect((await applyStatementConsentTransition(f.capability, stale)).outcome).toBe('rejected');
    expect((await f.rows('user_consent_records'))[0]?.status).toBe('withdrawn');
    expect(await f.rows('core_audit_events')).toHaveLength(2);
  });
});
