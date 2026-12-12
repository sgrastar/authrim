import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createD1Adapter } from '../../db/adapters/d1-adapter';
import { createStatementConsentD1Capability } from '../../db/statement-consent-atomic';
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

type LocalD1 = D1Database;
type LocalStatement = D1PreparedStatement;
type LocalSession = D1DatabaseSession;

interface MiniflareLike {
  getD1Database(bindingName: string, workerName?: string): Promise<D1Database>;
  dispose(): Promise<void>;
}

interface MiniflareModule {
  Miniflare: new (options: Record<string, unknown>) => MiniflareLike;
  convertV4MiniflareOptions: (options: Record<string, unknown>) => Record<string, unknown>;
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

async function durableState(db: LocalD1) {
  const tables = [
    ['idempotency_records', 'tenant_id, idempotency_key'],
    ['user_consent_records', 'tenant_id, id'],
    ['core_audit_events', 'tenant_id, id'],
    ['core_coordination_state', 'scope_id, namespace, state_key'],
  ] as const;
  return Promise.all(
    tables.map(async ([table, order]) => ({
      table,
      rows: (
        await db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all<Record<string, unknown>>()
      ).results,
    }))
  );
}

function expectOneCommittedTransition(
  state: Awaited<ReturnType<typeof durableState>>,
  before: Awaited<ReturnType<typeof durableState>>,
  input: ReturnType<typeof transitionInput>
) {
  const rows = (table: string) => state.find((entry) => entry.table === table)?.rows;
  expect(rows('idempotency_records')).toHaveLength(1);
  expect(rows('idempotency_records')?.[0]).toMatchObject({
    tenant_id: input.owner.tenantId,
    idempotency_key: input.operationId,
    scope: 'statement_consent',
    status: 'applied',
    response_body: null,
  });
  expect(rows('user_consent_records')).toHaveLength(1);
  expect(rows('user_consent_records')?.[0]).toMatchObject({
    id: input.after.id,
    status: 'granted',
    revision: 1,
    withdrawal_generation: 0,
  });
  expect(rows('core_audit_events')).toHaveLength(1);
  expect(rows('core_audit_events')?.[0]).toMatchObject({
    id: input.history?.id,
    event_category: 'consent_item',
    event_type: 'granted',
  });
  expect(rows('core_coordination_state')).toEqual(
    before.find((entry) => entry.table === 'core_coordination_state')?.rows
  );
}

const disposals: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of disposals.splice(0)) await dispose();
});

async function binding() {
  const require = createRequire(import.meta.url);
  const entry = require.resolve('miniflare', { paths: [require.resolve('wrangler')] });
  const { Miniflare, convertV4MiniflareOptions } = (await import(
    pathToFileURL(entry).href
  )) as MiniflareModule;
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      name: 'consent-local',
      modules: true,
      script: 'export default {fetch(){return new Response("local-test")}}',
      compatibilityDate: '2026-07-08',
      host: '127.0.0.1',
      cf: false,
      d1Databases: ['CONSENT'],
    })
  );
  disposals.push(() => mf.dispose());
  const db: LocalD1 = await mf.getD1Database('CONSENT', 'consent-local');
  const host = sqliteAdapter('core');
  try {
    const schema = await host.adapter.query<{ sql: string }>(
      `SELECT sql FROM sqlite_schema
        WHERE sql IS NOT NULL
          AND tbl_name IN (
            'consent_statements',
            'consent_statement_versions',
            'user_consent_records',
            'idempotency_records',
            'core_audit_events',
            'core_coordination_state',
            'core_snapshot_boundaries'
          )
        ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name`
    );
    for (const row of schema) await db.prepare(row.sql).run();
  } finally {
    host.db.close();
  }

  const tenant = 'tenant-a';
  await db
    .prepare(
      `INSERT INTO consent_statements(id,tenant_id,slug,created_at,updated_at) VALUES(?,?,?,?,?)`
    )
    .bind(`statement-${tenant}`, tenant, `statement-${tenant}`, 1, 1)
    .run();
  await db
    .prepare(
      `INSERT INTO consent_statement_versions(id,tenant_id,statement_id,version,effective_at,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`
    )
    .bind(`version-${tenant}`, tenant, `statement-${tenant}`, '20261025', 1, 'active', 1, 1)
    .run();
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
    await db
      .prepare(
        `INSERT INTO core_coordination_state
           (scope_id, namespace, state_key, status, epoch_or_version, fencing_token,
            correlation_id, value_json, created_at, updated_at)
         VALUES (?, 'schema_metadata', ?, 'enforced', 0, 0, ?, ?, 1, 1)`
      )
      .bind(tenant, stateKey, correlationId, valueJson)
      .run();
  }

  const sessionConstraints: (string | undefined)[] = [];
  const transport = {
    prepared: [] as string[],
    runs: [] as string[],
    batches: [] as string[][],
    failures: [] as Array<{ method: 'run' | 'batch'; message: string }>,
  };
  const statements = new WeakMap<LocalStatement, { raw: LocalStatement; sql: string }>();
  const failure = (method: 'run' | 'batch', error: unknown) => {
    transport.failures.push({
      method,
      message: error instanceof Error ? error.message : String(error),
    });
  };
  function observeStatement(raw: LocalStatement, sql: string): LocalStatement {
    const observed: LocalStatement = {
      bind: (...values) => observeStatement(raw.bind(...values), sql),
      first: raw.first.bind(raw),
      all: raw.all.bind(raw),
      raw: raw.raw.bind(raw),
      async run<T = Record<string, unknown>>() {
        transport.runs.push(sql);
        try {
          return await raw.run<T>();
        } catch (error) {
          failure('run', error);
          throw error;
        }
      },
    };
    statements.set(observed, { raw, sql });
    return observed;
  }
  async function observeBatch<T>(owner: Pick<LocalD1, 'batch'>, wrapped: LocalStatement[]) {
    const originals = wrapped.map((statement) => {
      const original = statements.get(statement);
      if (!original) throw new Error('local_d1_observer_statement_missing');
      return original;
    });
    transport.batches.push(originals.map((statement) => statement.sql));
    try {
      return await owner.batch<T>(originals.map((statement) => statement.raw));
    } catch (error) {
      failure('batch', error);
      throw error;
    }
  }
  function observeSession(session: LocalSession): LocalSession {
    return {
      prepare(sql) {
        transport.prepared.push(sql);
        return observeStatement(session.prepare(sql), sql);
      },
      batch: <T = unknown>(wrapped: LocalStatement[]) => observeBatch<T>(session, wrapped),
      getBookmark: () => session.getBookmark(),
    };
  }
  const observed: LocalD1 = {
    prepare(sql) {
      transport.prepared.push(sql);
      return observeStatement(db.prepare(sql), sql);
    },
    batch: <T = unknown>(wrapped: LocalStatement[]) => observeBatch<T>(db, wrapped),
    exec: (sql) => db.exec(sql),
    dump: () => db.dump(),
    withSession(constraint) {
      sessionConstraints.push(constraint);
      if (typeof db.withSession !== 'function')
        throw new Error('local_d1_sessions_backend_unproven');
      return observeSession(db.withSession(constraint));
    },
  };
  const adapter = createD1Adapter(observed, 'consent-test', { retryConfig: { maxRetries: 0 } });
  const cap = createStatementConsentD1Capability(adapter);
  return { db, adapter, cap, sessionConstraints, transport };
}

describe('local Miniflare real D1 prepared/bind/batch transport (no remote)', () => {
  it('uses first-primary for both committed receipt reads and for read-only replay', async () => {
    const { cap, sessionConstraints } = await binding();
    const input = transitionInput();
    expect(await applyStatementConsentTransition(cap, input)).toMatchObject({
      outcome: 'applied',
      revision: 1,
    });
    expect(sessionConstraints).toEqual(['first-primary', 'first-primary']);
    sessionConstraints.length = 0;
    expect(await applyStatementConsentTransition(cap, input)).toMatchObject({
      outcome: 'applied',
      revision: 1,
    });
    expect(sessionConstraints).toEqual(['first-primary']);
  });

  it('rejects a missing effect statement via CHECK invariant at the D1 batch transaction boundary', async () => {
    const { db, cap, transport } = await binding();
    const input = transitionInput();
    const plan = await prepareStatementConsentTransition(cap, input);
    const before = await durableState(db);
    const missingAudit = plan.statements.filter(
      (s) => !s.sql.startsWith('INSERT INTO core_audit_events')
    );
    await expect(cap.executeStatementConsentBatch(missingAudit)).rejects.toThrow();
    expect(transport.batches).toEqual([missingAudit.map((statement) => statement.sql)]);
    expect(transport.failures).toHaveLength(1);
    expect(transport.failures[0].method).toBe('batch');
    expect(transport.failures[0].message).toMatch(/CHECK constraint failed/i);
    expect(await durableState(db)).toEqual(before);
    expect((await db.prepare('SELECT * FROM idempotency_records').all()).results).toEqual([]);
    expect((await db.prepare('SELECT * FROM user_consent_records').all()).results).toEqual([]);
    expect(await applyStatementConsentTransition(cap, input)).toEqual({
      outcome: 'applied',
      revision: 1,
      withdrawalGeneration: 0,
    });
    const committed = await durableState(db);
    expectOneCommittedTransition(committed, before, input);
    expect(transport.batches).toHaveLength(2);
    expect(await applyStatementConsentTransition(cap, input)).toEqual({
      outcome: 'applied',
      revision: 1,
      withdrawalGeneration: 0,
    });
    expect(await durableState(db)).toEqual(committed);
    expect(transport.batches).toHaveLength(2);
  });

  it('rolls back a middle SQL failure in D1 batch, then applies and replays once', async () => {
    const { db, adapter, cap, transport } = await binding();
    const input = transitionInput();
    const plan = await prepareStatementConsentTransition(cap, input);
    const before = await durableState(db);
    await expect(
      cap.executeStatementConsentBatch([
        ...plan.statements.slice(0, 2),
        { sql: 'SELECT * FROM nonexistent_statement_consent_fault' },
        ...plan.statements.slice(2),
      ])
    ).rejects.toThrow();
    expect(transport.batches).toHaveLength(1);
    expect(transport.batches[0]).toEqual([
      ...plan.statements.slice(0, 2).map((statement) => statement.sql),
      'SELECT * FROM nonexistent_statement_consent_fault',
      ...plan.statements.slice(2).map((statement) => statement.sql),
    ]);
    expect(transport.failures).toHaveLength(1);
    expect(transport.failures[0].method).toBe('batch');
    expect(transport.failures[0].message).toMatch(
      /no such table: nonexistent_statement_consent_fault/i
    );
    expect(await durableState(db)).toEqual(before);
    expect(await applyStatementConsentTransition(cap, input)).toMatchObject({
      outcome: 'applied',
      revision: 1,
    });
    const committed = await durableState(db);
    expectOneCommittedTransition(committed, before, input);
    expect(transport.batches).toHaveLength(2);
    expect(await applyStatementConsentTransition(cap, input)).toMatchObject({
      outcome: 'applied',
      revision: 1,
    });
    expect(await durableState(db)).toEqual(committed);
    expect(transport.batches).toHaveLength(2);
    expect(
      await adapter.queryOne(
        "SELECT COUNT(*) AS n FROM core_audit_events WHERE event_category = 'consent_item'"
      )
    ).toEqual({
      n: 1,
    });
  });
});
