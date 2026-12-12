import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { createD1Adapter } from '../../db/adapters/d1-adapter';
import { GuestLifecycleRepository } from '../../repositories/guest-lifecycle';
import { sqliteAdapter } from '../../repositories/__tests__/sqlite-core-schema';
import { guestDeletionReceiptFixture } from './guest-deletion-receipt-fixture';
import { guestErasureBoundaryId, parseGuestDeletionReceiptV2 } from '../guest-deletion-receipt';
import {
  createGuestDeletionProgress,
  type GuestDeletionProgress,
} from '../guest-deletion-progress';
import { createAccountLegalHold } from '../../db/account-governance-mutations';
import type { PreparedStatement } from '../../db/adapter';

interface MiniflareLike {
  getD1Database(bindingName: string, workerName?: string): Promise<D1Database>;
  dispose(): Promise<void>;
}

interface MiniflareModule {
  Miniflare: new (options: Record<string, unknown>) => MiniflareLike;
  convertV4MiniflareOptions: (options: Record<string, unknown>) => Record<string, unknown>;
}

const disposals: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of disposals.splice(0)) await dispose();
});

async function fixture() {
  const require = createRequire(import.meta.url);
  const entry = require.resolve('miniflare', { paths: [require.resolve('wrangler')] });
  const { Miniflare, convertV4MiniflareOptions } = (await import(
    pathToFileURL(entry).href
  )) as MiniflareModule;
  const runtime = new Miniflare(
    convertV4MiniflareOptions({
      name: 'guest-core-native',
      modules: true,
      script: 'export default {fetch(){return new Response("local-only")}}',
      compatibilityDate: '2026-07-08',
      host: '127.0.0.1',
      cf: false,
      d1Databases: ['GUEST'],
    })
  );
  disposals.push(() => runtime.dispose());
  const db = await runtime.getD1Database('GUEST', 'guest-core-native');
  const host = sqliteAdapter();
  try {
    // Exact final migrated consolidated tables/indexes/constraints (0 views, 0 triggers).
    const rows = host.db
      .prepare(
        `SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL
      AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'view' THEN 1
        WHEN 'index' THEN 2 ELSE 3 END,name`
      )
      .all();
    const statements = rows.map((row) => {
      if (typeof row.sql !== 'string') throw new Error('native_schema_sql_missing');
      return row.sql;
    });
    for (let offset = 0; offset < statements.length; offset += 40)
      await db.batch(statements.slice(offset, offset + 40).map((sql) => db.prepare(sql)));
    await db
      .prepare(
        "INSERT INTO core_coordination_state(scope_id,namespace,state_key,status,epoch_or_version,fencing_token,value_json,created_at,updated_at) VALUES('__shard__','guest_mutation_epoch','singleton','active',0,0,'{}',0,0)"
      )
      .run();
  } finally {
    host.db.close();
  }
  const route = guestDeletionReceiptFixture();
  const adapter = createD1Adapter(db, 'guest-native');
  await adapter.execute(
    'INSERT INTO tenants(id,tenant_code,tenant_key,name,created_at,updated_at) VALUES(?,?,?,?,1,1)',
    [route.tenantId, route.tenantId, 'fixture-key', 'Fixture']
  );
  await adapter.execute(
    `INSERT INTO identity_accounts(id,tenant_id,account_type,lifecycle_state,user_id,
    registration_state,directory_publication_state,account_route_generation,created_at,updated_at)
    VALUES(?,?,'user','active',?,'guest','active',1,1,1)`,
    [route.accountId, route.tenantId, route.userId]
  );
  await adapter.execute(
    `INSERT INTO guest_accounts(tenant_id,user_id,client_id,created_at,
    deletion_due_at,policy_version,primary_device_id,primary_resume_credential_hash,devices_json,updated_at)
    VALUES(?,?,?,1,100,'policy:1','device-1',?,?,1)`,
    [
      route.tenantId,
      route.userId,
      'app',
      'ab'.repeat(32),
      JSON.stringify([
        {
          id: 'device-1',
          resume_credential_hash: 'ab'.repeat(32),
          expires_at: null,
          created_at: 1,
          last_used_at: 1,
          is_active: 1,
        },
      ]),
    ]
  );
  for (const id of ['key-1', 'key-2'])
    await adapter.execute(
      `INSERT INTO passkeys(id,tenant_id,user_id,
    credential_id,public_key,counter,created_at) VALUES(?,?,?,?,?,0,1)`,
      [id, route.tenantId, route.userId, id, 'fixture']
    );
  await adapter.execute(
    'INSERT INTO totp_credentials(id,tenant_id,user_id,secret_encrypted,backup_codes_json,created_at) VALUES(?,?,?,?,?,1)',
    [
      'totp-1',
      route.tenantId,
      route.userId,
      'fixture',
      JSON.stringify([
        {
          id: 'backup-1',
          code_hash: 'fixture-hash',
          code_prefix: 'fixture',
          created_at: 1,
          used_at: null,
        },
      ]),
    ]
  );
  const repository = new GuestLifecycleRepository(adapter, route.tenantId);
  await repository.admitDeletion({
    userId: route.userId,
    accountId: route.accountId,
    operationId: route.operationId,
    routeJson: JSON.stringify(route),
    expectedRevision: 1,
    accountRouteGeneration: 1,
    now: 2000,
    startedAtMs: 2000000,
    origin: 'admin',
    task: {
      auditId: route.completionAuditId,
      actorUserId: 'fixture-admin',
      ipAddress: 'fixture',
      userAgent: 'fixture',
      metadataJson: '{}',
      createdAt: 2000,
    },
  });
  const started = {
    ...route,
    execution: {
      phase: 'erasure_started' as const,
      boundaryId: await guestErasureBoundaryId(route.operationId),
      erasureStartedAtMs: 2000001,
    },
  };
  const start = () =>
    repository.confirmErasureStart({
      userId: route.userId,
      accountId: route.accountId,
      operationId: route.operationId,
      expectedRevision: 2,
      acceptedRouteJson: JSON.stringify(route),
      erasureStartedRouteJson: JSON.stringify(started),
      accountRouteGeneration: 1,
      now: 2001,
    });
  const hold = () =>
    createAccountLegalHold(adapter, {
      tenantId: route.tenantId,
      accountId: route.accountId,
      holdId: 'hold',
      eventId: 'hold-event',
      operationId: 'hold-event-op',
      actor: 'fixture-admin',
      reasonCode: 'support_case',
      caseReference: null,
      expiresAt: null,
      now: 2000,
    });
  return { db, adapter, repository, route, started, start, hold };
}

it('keeps a hold admitted before erasure through native D1 sessions and production repository SQL', async () => {
  const f = await fixture();
  await f.hold();
  expect((await f.start()).deletion_route_json).toBe(JSON.stringify(f.route));
  expect(
    (await f.adapter.query<{ id: string }>('SELECT id FROM passkeys ORDER BY id')).map((r) => r.id)
  ).toEqual(['key-1', 'key-2']);
  const progress = {
    ...(await createGuestDeletionProgress(f.started, [1])),
    stage: 'drain_passkeys' as const,
  };
  await expect(
    f.repository.drainCorePage({
      routeJson: JSON.stringify(f.route),
      userId: f.route.userId,
      expectedProgressJson: JSON.stringify(progress),
      nextProgressJson: JSON.stringify({
        ...progress,
        revision: progress.revision + 2,
        cursor: 'key-1',
        highWater: 'key-1',
      }),
      table: 'passkeys',
      ids: ['key-1'],
    })
  ).rejects.toThrow('guest_deletion_source_unverified');
  expect(await f.adapter.queryOne('SELECT lifecycle_state FROM identity_accounts')).toEqual({
    lifecycle_state: 'active',
  });
}, 60000);

it('production page repository uses native D1 atomic rollback and primary proof after a lost acknowledgement', async () => {
  const f = await fixture();
  await f.start();
  const routeJson = JSON.stringify(f.started);
  const route = parseGuestDeletionReceiptV2(routeJson, {
    tenantId: f.route.tenantId,
    userId: f.route.userId,
  });
  const progress = {
    ...(await createGuestDeletionProgress(route, [1])),
    stage: 'drain_passkeys' as const,
  };
  const oldJson = JSON.stringify(progress);
  const nextJson = JSON.stringify({
    ...progress,
    revision: progress.revision + 2,
    cursor: 'key-1',
    highWater: 'key-2',
  });
  await f.adapter.execute(
    "UPDATE core_event_outbox SET metadata_json=? WHERE outbox_kind='guest_deletion_audit'",
    [oldJson]
  );
  const input = {
    routeJson,
    userId: f.route.userId,
    expectedProgressJson: oldJson,
    nextProgressJson: nextJson,
    table: 'passkeys' as const,
    ids: ['key-1'],
  };
  const batch = f.adapter.batch.bind(f.adapter);
  f.adapter.batch = (statements: PreparedStatement[]) =>
    batch([
      ...statements.slice(0, 2),
      { sql: 'SELECT * FROM nonexistent_injected_fault_table' },
      ...statements.slice(2),
    ]);
  try {
    await expect(f.repository.drainCorePage(input)).rejects.toThrow('guest_deletion_page_unknown');
    expect(await f.adapter.query('SELECT id FROM passkeys ORDER BY id')).toEqual([
      { id: 'key-1' },
      { id: 'key-2' },
    ]);
    expect(
      await f.adapter.queryOne(
        "SELECT metadata_json FROM core_event_outbox WHERE outbox_kind='guest_deletion_audit'"
      )
    ).toEqual({ metadata_json: oldJson });
    f.adapter.batch = async (statements: PreparedStatement[]) => {
      await batch(statements);
      throw new Error('lost_ack');
    };
    expect(await f.repository.drainCorePage(input)).toBe(true);
    expect(await f.adapter.query('SELECT id FROM passkeys ORDER BY id')).toEqual([{ id: 'key-2' }]);
    expect(
      await f.adapter.queryOne(
        "SELECT metadata_json FROM core_event_outbox WHERE outbox_kind='guest_deletion_audit'"
      )
    ).toEqual({ metadata_json: nextJson });
  } finally {
    f.adapter.batch = batch;
  }
}, 60000);

it('native D1 fences late legal holds after confirmErasureStart and drains all consolidated sources to terminal deletion', async () => {
  const f = await fixture();
  await f.start();
  await f.hold();
  expect(await f.adapter.query("SELECT id FROM legal_holds WHERE state='active'")).toEqual([]);

  const routeJson = JSON.stringify(f.started);
  let current: GuestDeletionProgress = {
    ...(await createGuestDeletionProgress(f.started, [1])),
    stage: 'drain_guest_devices',
  };
  await f.adapter.execute(
    "UPDATE core_event_outbox SET metadata_json=? WHERE outbox_kind='guest_deletion_audit'",
    [JSON.stringify(current)]
  );

  for (const [table, ids] of [
    ['guest_devices', ['device-1']],
    ['passkeys', ['key-1', 'key-2']],
    ['totp_backup_codes', ['backup-1']],
    ['totp_credentials', ['totp-1']],
  ] as const) {
    const stageProgress: GuestDeletionProgress = {
      ...current,
      stage: `drain_${table}`,
    };
    await f.adapter.execute(
      "UPDATE core_event_outbox SET metadata_json=? WHERE outbox_kind='guest_deletion_audit'",
      [JSON.stringify(stageProgress)]
    );
    const next: GuestDeletionProgress = {
      ...stageProgress,
      revision: stageProgress.revision + 2,
      cursor: ids[ids.length - 1],
      highWater: ids[ids.length - 1],
    };
    expect(
      await f.repository.drainCorePage({
        routeJson,
        userId: f.route.userId,
        expectedProgressJson: JSON.stringify(stageProgress),
        nextProgressJson: JSON.stringify(next),
        table,
        ids: [...ids],
      })
    ).toBe(true);
    current = next;
  }

  const finalCore: GuestDeletionProgress = { ...current, stage: 'final_core' };
  await f.adapter.execute(
    "UPDATE core_event_outbox SET metadata_json=? WHERE outbox_kind='guest_deletion_audit'",
    [JSON.stringify(finalCore)]
  );
  const directoryReady: GuestDeletionProgress = {
    ...finalCore,
    revision: finalCore.revision + 2,
    stage: 'directory_ready',
  };
  expect(
    await f.repository.finishCoreErasure({
      routeJson,
      userId: f.route.userId,
      expectedProgressJson: JSON.stringify(finalCore),
      nextProgressJson: JSON.stringify(directoryReady),
      now: 2005,
    })
  ).toBe(true);
  expect((await f.repository.get(f.route.userId))?.phase).toBe('deleted');
  expect(await f.adapter.queryOne('SELECT lifecycle_state FROM identity_accounts')).toEqual({
    lifecycle_state: 'deleted',
  });
}, 60000);
