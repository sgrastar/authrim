/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-non-null-assertion */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '../../db/adapter';
import { PostgresAdapter } from '../../db/adapters/postgres-adapter';
import {
  createGuestPiiErasurePort,
  GUEST_PII_ERASURE_PAGE_SIZE,
  GUEST_PII_ERASURE_TABLES,
  listGuestPiiDeletionMarkers,
} from '../guest-pii-erasure';
import { closeFixtures, fixture } from './guest-pii-erasure-fixture';

afterEach(closeFixtures);

// ---------------------------------------------------------------------------
// Postgres profile: 1:1 parity with SQLite/D1 (7 erasure tables, 0 triggers).
// ---------------------------------------------------------------------------
const PG_TABLES = [...GUEST_PII_ERASURE_TABLES];
const PG_COLUMNS: Record<string, string> = {
  linked_identities:
    'id:text:NO,tenant_id:text:NO,account_id:text:NO,user_id:text:NO,provider_id:text:NO,provider_user_id:text:NO,provider_email:text:YES,provider_name:text:YES,email_verified:int8:NO,provisioning_state:text:NO,access_token_encrypted:text:YES,refresh_token_encrypted:text:YES,token_expires_at:int8:YES,raw_attributes:text:YES,raw_claims:text:YES,profile_data:text:YES,linked_at:int8:NO,last_used_at:int8:YES,last_login_at:int8:YES,updated_at:int8:YES',
  subject_identifiers:
    'id:text:NO,tenant_id:text:NO,account_id:text:NO,user_id:text:NO,subject_id:text:NO,identifier_kind:text:NO,identifier_type:text:NO,identifier_value:text:NO,is_primary:int8:NO,verified_at:int8:YES,verification_method:text:YES,destination_type:text:NO,destination_id:text:NO,client_id:text:YES,sector_identifier:text:YES,identifier_value_hash:text:YES,identifier_storage_ref:text:YES,lifecycle_state:text:NO,created_at:int8:NO,updated_at:int8:NO',
  account_pii_records:
    'tenant_id:text:NO,account_id:text:NO,user_id:text:NO,subject_id:text:NO,lifecycle_state:text:NO,email:text:YES,phone_number:text:YES,preferred_username:text:YES,display_name:text:YES,claims_json:text:NO,custom_attributes_json:text:NO,webhook_snapshot_json:text:YES,version:int8:NO,created_at:int8:NO,updated_at:int8:NO',
  pii_identity_operations:
    'operation_id:text:NO,tenant_id:text:NO,operation_kind:text:NO,account_id:text:NO,user_id:text:NO,state:text:NO,identifier_kind:text:YES,authority:text:YES,operation_mode:text:YES,idempotency_key_sha256:text:YES,request_fingerprint_sha256:text:YES,challenge_id:text:YES,outbox_id:text:YES,client_id:text:YES,initiating_session_ref:text:YES,value_sha256:text:YES,issuer_sha256:text:YES,subject_sha256:text:YES,challenge_verifier:text:YES,raw_payload_json:text:YES,projections_json:text:YES,raw_values_erased_at:int8:YES,attempt_count:int8:NO,attempt_limit:int8:YES,next_attempt_at:int8:YES,expires_at:int8:YES,consumed_at:int8:YES,recent_reauth_verified_at:int8:YES,authoritative_switched_at:int8:YES,completed_at:int8:YES,lease_owner:text:YES,lease_expires_at:int8:YES,fencing_token:int8:NO,error_code:text:YES,created_at:int8:NO,updated_at:int8:NO',
  pii_audit_events:
    'id:text:NO,tenant_id:text:NO,event_kind:text:NO,account_id:text:YES,user_id:text:YES,anonymized_user_id:text:YES,operation_id:text:YES,change_type:text:YES,affected_fields_json:text:YES,values_catalog_ref:text:YES,values_encrypted:text:YES,encryption_key_id:text:YES,encryption_iv:text:YES,actor_user_id:text:YES,actor_type:text:YES,request_id:text:YES,legal_basis:text:YES,consent_reference:text:YES,retention_until:int8:YES,old_value_json:text:YES,new_value_json:text:YES,old_value_sha256:text:YES,new_value_sha256:text:YES,normalization_version:int8:YES,authority_evidence_json:text:YES,verification_evidence_json:text:YES,raw_values_erased_at:int8:YES,created_at:int8:NO',
  pii_event_outbox:
    'id:text:NO,tenant_id:text:NO,topic:text:NO,partition_key:text:NO,sequence_no:int8:YES,payload_json:text:NO,status:text:NO,attempt_count:int8:NO,next_attempt_at:int8:NO,lock_owner:text:YES,lock_expires_at:int8:YES,last_error:text:YES,delivered_at:int8:YES,created_at:int8:NO,updated_at:int8:NO',
  pii_erasure_tombstones:
    'tenant_id:text:NO,erasure_kind:text:NO,record_id:text:NO,user_id:text:NO,account_id:text:YES,anonymized_user_id:text:YES,email_blind_index:text:YES,deleted_at:int8:YES,deleted_by:text:YES,deletion_reason:text:YES,retention_until:int8:YES,deletion_metadata_json:text:YES,erasure_state:text:YES,account_route_generation:int8:YES,revision:int8:NO,operation_id:text:YES,boundary_id:text:YES,source_started_at_ms:int8:YES,permit_table:text:YES,permit_keys_json:text:YES,created_at:int8:NO,updated_at:int8:NO',
};
const PG_PK: Record<string, string> = {
  linked_identities: 'id',
  subject_identifiers: 'id',
  account_pii_records: 'tenant_id,account_id',
  pii_identity_operations: 'operation_id',
  pii_audit_events: 'id',
  pii_event_outbox: 'id',
  pii_erasure_tombstones: 'tenant_id,erasure_kind,record_id',
};
const ALLOWED_EXTRA_TABLES = [
  'migration_metadata',
  'pii_coordination_state',
  'pii_snapshot_boundaries',
  'screen_responses',
  'authrim_migrations',
  'schema_migrations',
  'tenant_database_migration_state',
];

interface Catalog {
  valid: boolean | null;
  tables: string[];
  columns: Record<string, string>;
  pks: Record<string, string>;
  triggers: Array<{ name: string }>;
}

const goodCatalog = (): Catalog => ({
  valid: true,
  tables: [...PG_TABLES, 'pii_coordination_state'],
  columns: { ...PG_COLUMNS },
  pks: { ...PG_PK },
  triggers: [],
});

function pgPort(catalog: Catalog, receiptPin: any) {
  const db = Object.create(PostgresAdapter.prototype);
  db.getType = () => 'postgres';
  db.queryOne = vi.fn(async (sql: string) => {
    if (sql.includes("namespace='guest_mutation_epoch'")) return { epoch_or_version: 1 };
    if (sql.includes('bool_and')) return catalog.valid === null ? null : { valid: catalog.valid };
    return null;
  });
  db.query = vi.fn(async (sql: string) => {
    if (sql.includes('information_schema.tables'))
      return catalog.tables.map((table_name) => ({ table_name }));
    if (sql.includes('information_schema.columns'))
      return Object.entries(catalog.columns).map(([table_name, columns]) => ({
        table_name,
        columns,
      }));
    if (sql.includes('pg_index'))
      return Object.entries(catalog.pks).map(([table_name, key_columns]) => ({
        table_name,
        key_columns,
      }));
    if (sql.includes('pg_trigger')) return catalog.triggers;
    return [];
  });
  return { db, port: createGuestPiiErasurePort(db as DatabaseAdapter, receiptPin) };
}

async function pgTables(mutate: (catalog: Catalog) => void) {
  const f = await fixture();
  const catalog = goodCatalog();
  mutate(catalog);
  return pgPort(catalog, f.receipt.piiPin).port.tables();
}

describe('Postgres physical profile', () => {
  it('accepts the closed trigger-free 1:1 profile and lists all seven PII erasure tables', async () => {
    await expect(pgTables(() => undefined)).resolves.toEqual(PG_TABLES);
  });

  it('checks the connection schema, session role and every table with the primary class', async () => {
    const f = await fixture();
    const { db, port } = pgPort(goodCatalog(), f.receipt.piiPin);
    await port.tables();
    const call = db.queryOne.mock.calls.find((c: any[]) => c[0].includes('bool_and'))!;
    expect(call[0]).toContain("current_schema()='public'");
    expect(call[0]).toContain("current_setting('session_replication_role')='origin'");
    for (const table of [...PG_TABLES, 'pii_coordination_state'])
      expect(call[0]).toContain(`'${table}'`);
    expect(call[2]).toEqual({ consistencyClass: 'primary_required' });
    for (const c of db.query.mock.calls)
      expect(c[2]).toEqual({ consistencyClass: 'primary_required' });
    for (const c of [...db.queryOne.mock.calls, ...db.query.mock.calls]) expect(c[1]).toEqual([]);
  });

  it.each([false, null])('rejects an unverified schema (valid=%s)', async (valid) => {
    await expect(pgTables((c) => (c.valid = valid))).rejects.toThrow('schema_unsupported');
  });

  it('accepts every consolidated PII and installation bookkeeping table that coexists with the profile', async () => {
    for (const extra of ALLOWED_EXTRA_TABLES) {
      await expect(
        pgTables((c) => {
          c.tables.push(extra);
        }),
        extra
      ).resolves.toEqual(PG_TABLES);
    }
  });

  it('rejects an unknown or retired table and a missing profile table', async () => {
    await expect(pgTables((c) => c.tables.push('unexpected'))).rejects.toThrow(
      'schema_unsupported'
    );
    await expect(pgTables((c) => c.tables.push('identity_sensitive_values'))).rejects.toThrow(
      'schema_unsupported'
    );
    for (const table of PG_TABLES)
      await expect(
        pgTables((c) => {
          c.tables = c.tables.filter((name) => name !== table);
        }),
        table
      ).rejects.toThrow('schema_unsupported');
  });

  it.each(PG_TABLES)('rejects a drifted, empty or missing column profile of %s', async (table) => {
    await expect(
      pgTables((c) => (c.columns[table] = `${PG_COLUMNS[table]},extra:text:YES`))
    ).rejects.toThrow('schema_unsupported');
    await expect(pgTables((c) => (c.columns[table] = ''))).rejects.toThrow('schema_unsupported');
    await expect(pgTables((c) => delete c.columns[table])).rejects.toThrow('schema_unsupported');
    const other = PG_TABLES.find((name) => name !== table)!;
    await expect(
      pgTables((c) => {
        delete c.columns[table];
        c.columns[other] = PG_COLUMNS[table];
      })
    ).rejects.toThrow('schema_unsupported');
  });

  it.each(PG_TABLES)('rejects a wrong or missing primary key of %s', async (table) => {
    await expect(pgTables((c) => (c.pks[table] = 'other'))).rejects.toThrow('schema_unsupported');
    await expect(pgTables((c) => delete c.pks[table])).rejects.toThrow('schema_unsupported');
    const other = PG_TABLES.find((name) => name !== table)!;
    await expect(
      pgTables((c) => {
        delete c.pks[table];
        c.pks[other] = PG_PK[table];
      })
    ).rejects.toThrow('schema_unsupported');
  });

  it('rejects any trigger installed in the public schema (zero-trigger policy)', async () => {
    await expect(
      pgTables((c) => {
        c.triggers = [{ name: 'trg_guest_pii_linked_identities' }];
      })
    ).rejects.toThrow('schema_unsupported');
  });

  it('builds the port only on d1 or a real PostgresAdapter', async () => {
    const f = await fixture();
    const fake = (type: string) => ({ ...f.adapter, getType: () => type });
    expect(() => createGuestPiiErasurePort(fake('postgres'), f.receipt.piiPin)).toThrow(
      'backend_unsupported'
    );
    expect(() => createGuestPiiErasurePort(fake('sqlite'), f.receipt.piiPin)).toThrow(
      'backend_unsupported'
    );
    expect(() => createGuestPiiErasurePort(fake('d1'), f.receipt.piiPin)).not.toThrow();
  });
});

describe('integer and id validation', () => {
  it.each([
    ['0', 0],
    ['7', 7],
    ['12', 12],
    [3, 3],
  ])('reads the epoch %j', async (revision, expected) => {
    const f = await fixture();
    const adapter = {
      ...f.adapter,
      queryOne: async (sql: string, ...rest: unknown[]) =>
        sql.includes("namespace='guest_mutation_epoch'")
          ? { epoch_or_version: revision }
          : (f.adapter as any).queryOne(sql, ...rest),
    } as unknown as DatabaseAdapter;
    const page = await listGuestPiiDeletionMarkers(adapter, {
      tenantId: f.receipt.tenantId,
      authorize: async () => undefined,
    });
    expect(page.epochRevision).toBe(expected);
  });

  it.each(['01', '1a', ' 1', '1.5', '-1', '', 'x1', '1 ', -1, 1.5, Number.NaN, null, undefined])(
    'rejects the epoch revision %j',
    async (revision) => {
      const f = await fixture();
      const adapter = {
        ...f.adapter,
        queryOne: async () => ({ epoch_or_version: revision }),
      } as unknown as DatabaseAdapter;
      const port = createGuestPiiErasurePort(adapter, f.receipt.piiPin);
      await expect(port.tables()).rejects.toThrow('guest_pii_erasure_revision_invalid');
    }
  );

  it('rejects a missing epoch row as an unsupported schema', async () => {
    const f = await fixture();
    const adapter = { ...f.adapter, queryOne: async () => null } as unknown as DatabaseAdapter;
    await expect(createGuestPiiErasurePort(adapter, f.receipt.piiPin).tables()).rejects.toThrow(
      'guest_pii_erasure_schema_unsupported'
    );
  });

  it('accepts spaces and printable characters in identities but not control characters or overlong values', async () => {
    const f = await fixture();
    await expect(f.port.get({ ...f.receipt, tenantId: 'tenant with space' })).resolves.toBeNull();
    for (const bad of ['', 'a\u0000b', 'a\u001fb', 'a\u007fb', 'x'.repeat(257)])
      for (const field of ['tenantId', 'userId', 'operationId'] as const)
        await expect(
          f.port.get({ ...f.receipt, [field]: bad }),
          `${field}:${bad.length}`
        ).rejects.toThrow('identity_invalid');
    await expect(f.port.get({ ...f.receipt, accountId: 'x'.repeat(513) })).rejects.toThrow(
      'identity_invalid'
    );
    await expect(f.port.get({ ...f.receipt, accountId: 'x'.repeat(512) })).resolves.toBeNull();
    await expect(f.port.get({ ...f.receipt, userId: 'あ'.repeat(86) })).rejects.toThrow(
      'identity_invalid'
    );
  });

  it('requires numeric generation and start time of at least 1', async () => {
    const f = await fixture();
    for (const [field, value] of [
      ['accountRouteGeneration', '1'],
      ['sourceStartedAtMs', '1'],
    ] as const)
      await expect(f.port.get({ ...f.receipt, [field]: value as any })).rejects.toThrow(
        'source_receipt_invalid'
      );
    for (const field of ['accountRouteGeneration', 'sourceStartedAtMs'] as const)
      for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 2])
        await expect(f.port.get({ ...f.receipt, [field]: value })).rejects.toThrow(
          'guest_pii_erasure_revision_invalid'
        );
  });
});

// ---------------------------------------------------------------------------
// D1/SQLite profile (trigger-free)
// ---------------------------------------------------------------------------
describe('SQLite trigger-free physical verification', () => {
  it.each([...GUEST_PII_ERASURE_TABLES, 'pii_coordination_state'])(
    'rejects a missing %s table',
    async (tableName) => {
      const f = await fixture();
      f.db.exec('PRAGMA foreign_keys = OFF');
      f.db.exec(`DROP TABLE ${tableName}`);
      await expect(f.port.tables()).rejects.toThrow('schema_unsupported');
    }
  );

  it('rejects any trigger installed in sqlite_master', async () => {
    const f = await fixture();
    f.db.exec(
      'CREATE TRIGGER decoy_trigger BEFORE INSERT ON linked_identities BEGIN SELECT 1; END'
    );
    await expect(f.port.tables()).rejects.toThrow('schema_unsupported');
  });
});

function noopBatch(f: Awaited<ReturnType<typeof fixture>>, results?: (n: number) => unknown[]) {
  const adapter = {
    ...f.adapter,
    batch: async (statements: unknown[]) =>
      results ? results(statements.length) : statements.map(() => ({ success: true })),
  } as unknown as DatabaseAdapter;
  return createGuestPiiErasurePort(adapter, f.receipt.piiPin);
}
const prepared = (f: Awaited<ReturnType<typeof fixture>>) =>
  ({ ...f.receipt, preparedComplete: true }) as any;

describe('start', () => {
  it('rethrows a failed insert when nothing was committed', async () => {
    const f = await fixture();
    const adapter = {
      ...f.adapter,
      batch: async () => {
        throw new Error('boom');
      },
    } as unknown as DatabaseAdapter;
    await expect(
      createGuestPiiErasurePort(adapter, f.receipt.piiPin).start(f.receipt)
    ).rejects.toThrow('boom');
  });

  it('does not trust an acknowledged batch that left no marker', async () => {
    const f = await fixture();
    await expect(noopBatch(f).start(f.receipt)).rejects.toThrow('start_unconfirmed');
  });

  it('inserts the exact receipt as an erasing marker at revision 1', async () => {
    const f = await fixture();
    expect(await f.port.start(f.receipt)).toEqual({
      schema_version: 1,
      tenant_id: f.receipt.tenantId,
      user_id: f.receipt.userId,
      account_id: f.receipt.accountId,
      account_route_generation: f.receipt.accountRouteGeneration,
      state: 'erasing',
      revision: 1,
      operation_id: f.receipt.operationId,
      boundary_id: f.receipt.boundaryId,
      source_started_at_ms: f.receipt.sourceStartedAtMs,
      permit_table: null,
      permit_keys_json: null,
    });
  });

  it('refuses a second marker for the same account id under another user, and vice versa', async () => {
    const f = await fixture();
    await f.port.start(f.receipt);
    const otherUser = { ...f.receipt, userId: 'other-user' };
    await expect(f.port.start(otherUser)).rejects.toThrow();
    const otherAccount = { ...f.receipt, accountId: 'other-account' };
    await expect(f.port.start(otherAccount)).rejects.toThrow('marker_identity_conflict');
    const foreign = { ...f.receipt, tenantId: 'foreign', userId: 'u2', accountId: 'account:u2' };
    expect(await f.port.start(foreign)).toMatchObject({ tenant_id: 'foreign', state: 'erasing' });
  });
});

describe('listPage', () => {
  async function paged(n = 20) {
    const f = await fixture();
    f.insert('account_pii_records', f.rows.account_pii_records);
    f.insert('account_pii_records', {
      ...f.rows.account_pii_records,
      tenant_id: 'foreign',
    });
    f.insert('account_pii_records', {
      ...f.rows.account_pii_records,
      account_id: 'account:someone-else',
      user_id: 'someone-else',
    });
    for (let i = 0; i < n; i++)
      f.insert('subject_identifiers', {
        ...f.rows.subject_identifiers,
        id: `p${String(i).padStart(2, '0')}`,
        identifier_kind: 'pairwise',
        identifier_type: 'pairwise',
        identifier_value: `s${i}`,
        sector_identifier: `sector-${i}`,
      });
    // rows of another owner are never listed
    f.insert('subject_identifiers', {
      ...f.rows.subject_identifiers,
      id: 'zz-foreign',
      tenant_id: 'foreign',
      identifier_kind: 'pairwise',
      identifier_type: 'pairwise',
      identifier_value: 'sf',
      sector_identifier: 'sf',
    });
    f.insert('subject_identifiers', {
      ...f.rows.subject_identifiers,
      id: 'zz-other-user',
      account_id: 'account:someone-else',
      user_id: 'someone-else',
      identifier_kind: 'pairwise',
      identifier_type: 'pairwise',
      identifier_value: 'so',
      sector_identifier: 'so',
    });
    await f.port.start(f.receipt);
    return f;
  }
  const table = 'subject_identifiers' as const;

  it('pages in key order with a cursor, a frozen high water and the owner filter', async () => {
    const f = await paged();
    const first = await f.port.listPage(f.receipt, { table });
    expect(first.keys).toEqual(
      Array.from({ length: 16 }, (_, i) => `p${String(i).padStart(2, '0')}`)
    );
    expect(first.highWater).toBe('p19');
    expect(first.nextCursor).toBe('p15');
    const second = await f.port.listPage(f.receipt, {
      table,
      cursor: first.nextCursor,
      highWater: first.highWater,
    });
    expect(second).toEqual({
      keys: ['p16', 'p17', 'p18', 'p19'],
      nextCursor: null,
      highWater: 'p19',
    });
  });

  it('honours a smaller limit and an explicit high water', async () => {
    const f = await paged();
    const page = await f.port.listPage(f.receipt, { table, limit: 3, highWater: 'p05' });
    expect(page).toEqual({ keys: ['p00', 'p01', 'p02'], nextCursor: 'p02', highWater: 'p05' });
    const exact = await f.port.listPage(f.receipt, { table, limit: 6, highWater: 'p05' });
    expect(exact.keys).toHaveLength(6);
    expect(exact.nextCursor).toBeNull();
    const one = await f.port.listPage(f.receipt, {
      table,
      limit: 1,
      cursor: 'p04',
      highWater: 'p05',
    });
    expect(one).toEqual({ keys: ['p05'], nextCursor: null, highWater: 'p05' });
  });

  it('returns an empty page for an explicit null high water and for a table without rows', async () => {
    const f = await paged();
    expect(await f.port.listPage(f.receipt, { table, highWater: null })).toEqual({
      keys: [],
      nextCursor: null,
      highWater: null,
    });
    expect(await f.port.listPage(f.receipt, { table: 'linked_identities' })).toEqual({
      keys: [],
      nextCursor: null,
      highWater: null,
    });
    expect(
      await f.port.listPage(f.receipt, { table, cursor: null, highWater: 'p03' })
    ).toMatchObject({
      keys: ['p00', 'p01', 'p02', 'p03'],
    });
  });

  it('rejects an unknown table, an over-sized or non-positive limit and a cursor beyond the high water', async () => {
    const f = await paged();
    await expect(f.port.listPage(f.receipt, { table: 'users' as any })).rejects.toThrow(
      'table_unsupported'
    );
    await expect(
      f.port.listPage(f.receipt, { table, limit: GUEST_PII_ERASURE_PAGE_SIZE + 1 })
    ).rejects.toThrow('page_budget_exceeded');
    for (const limit of [0, -1, 1.5])
      await expect(f.port.listPage(f.receipt, { table, limit })).rejects.toThrow(
        'revision_invalid'
      );
    await expect(
      f.port.listPage(f.receipt, { table, limit: GUEST_PII_ERASURE_PAGE_SIZE })
    ).resolves.toBeDefined();
    await expect(
      f.port.listPage(f.receipt, { table, cursor: 'p20', highWater: 'p19' })
    ).rejects.toThrow('cursor_invalid');
    await expect(
      f.port.listPage(f.receipt, { table, cursor: 'p19', highWater: 'p19' })
    ).resolves.toMatchObject({ keys: [] });
    await expect(f.port.listPage(f.receipt, { table, cursor: '' })).rejects.toThrow(
      'identity_invalid'
    );
    await expect(f.port.listPage(f.receipt, { table, highWater: '' })).rejects.toThrow(
      'identity_invalid'
    );
  });

  it('requires an erasing marker', async () => {
    const f = await fixture();
    await expect(f.port.listPage(f.receipt, { table })).rejects.toThrow('revision_conflict');
  });
});

describe('drainPage and complete', () => {
  it('rejects malformed pages before touching the data', async () => {
    const f = await fixture(true);
    const marker = await f.port.start(f.receipt);
    const drain = (page: any, receipt: any = prepared(f)) => f.port.drainPage(receipt, page);
    const base = {
      table: 'linked_identities',
      keys: ['linked'],
      expectedRevision: marker.revision,
    };
    await expect(drain({ ...base, table: 'users' })).rejects.toThrow('table_unsupported');
    await expect(drain({ ...base, keys: [] })).rejects.toThrow('page_budget_exceeded');
    await expect(
      drain({
        ...base,
        keys: Array.from({ length: GUEST_PII_ERASURE_PAGE_SIZE + 1 }, (_, i) => `k${i}`),
      })
    ).rejects.toThrow('page_budget_exceeded');
    await expect(drain({ ...base, keys: ['a', 'a'] })).rejects.toThrow('page_budget_exceeded');
    await expect(drain({ ...base, keys: [''] })).rejects.toThrow('identity_invalid');
    await expect(drain({ ...base, expectedRevision: marker.revision + 1 })).rejects.toThrow(
      'revision_conflict'
    );
    await expect(drain({ ...base, expectedRevision: 0 })).rejects.toThrow('revision_invalid');
    await expect(drain(base, { ...f.receipt, preparedComplete: false })).rejects.toThrow(
      'capture_unconfirmed'
    );
    const max = Array.from({ length: GUEST_PII_ERASURE_PAGE_SIZE }, (_, i) => `k${i}`);
    await expect(drain({ ...base, keys: max })).resolves.toBeDefined();
    expect(f.db.prepare('SELECT provider_email FROM linked_identities').get()).toEqual({
      provider_email: expect.any(String),
    });
  });

  it('does not trust an acknowledged batch that did not advance the revision', async () => {
    const f = await fixture(true);
    const marker = await f.port.start(f.receipt);
    await expect(
      noopBatch(f).drainPage(prepared(f), {
        table: 'linked_identities',
        keys: ['linked'],
        expectedRevision: marker.revision,
      })
    ).rejects.toThrow('page_unconfirmed');
  });

  it('treats a short or failed batch result as unconfirmed', async () => {
    const f = await fixture(true);
    const marker = await f.port.start(f.receipt);
    const page = {
      table: 'linked_identities' as const,
      keys: ['linked'],
      expectedRevision: marker.revision,
    };
    await expect(
      noopBatch(f, (n) => Array.from({ length: n - 1 }, () => ({ success: true }))).drainPage(
        prepared(f),
        page
      )
    ).rejects.toThrow('batch_unconfirmed');
    await expect(
      noopBatch(f, (n) => Array.from({ length: n }, (_, i) => ({ success: i !== 2 }))).drainPage(
        prepared(f),
        page
      )
    ).rejects.toThrow('batch_unconfirmed');
    await expect(
      noopBatch(f, (n) => Array.from({ length: n + 1 }, () => ({ success: true }))).drainPage(
        prepared(f),
        page
      )
    ).rejects.toThrow('batch_unconfirmed');
  });

  it('completes only when every owner table is erased, and reports an unconfirmed completion', async () => {
    const f = await fixture(true);
    let marker = await f.port.start(f.receipt);
    const done = { ...f.receipt, preparedComplete: true, coreCompleted: true } as any;
    for (const table of GUEST_PII_ERASURE_TABLES.filter((t) => t !== 'linked_identities')) {
      const page = await f.port.listPage(f.receipt, { table });
      marker = await f.port.drainPage(prepared(f), {
        table,
        keys: page.keys,
        expectedRevision: marker.revision,
      });
    }
    await expect(f.port.complete(done, { expectedRevision: marker.revision })).rejects.toThrow();
    expect((await f.port.get(f.receipt))?.state).toBe('erasing');
    const page = await f.port.listPage(f.receipt, { table: 'linked_identities' });
    marker = await f.port.drainPage(prepared(f), {
      table: 'linked_identities',
      keys: page.keys,
      expectedRevision: marker.revision,
    });
    await expect(
      noopBatch(f).complete(done, { expectedRevision: marker.revision })
    ).rejects.toThrow('completion_unconfirmed');
    await expect(
      f.port.complete({ ...done, coreCompleted: false }, { expectedRevision: marker.revision })
    ).rejects.toThrow('completion_unconfirmed');
    await expect(
      f.port.complete({ ...done, preparedComplete: false }, { expectedRevision: marker.revision })
    ).rejects.toThrow('completion_unconfirmed');
    await expect(f.port.complete(done, { expectedRevision: marker.revision + 1 })).rejects.toThrow(
      'revision_conflict'
    );
    expect((await f.port.complete(done, { expectedRevision: marker.revision })).state).toBe(
      'deleted'
    );
    expect((await f.port.complete(done, { expectedRevision: 999 })).state).toBe('deleted');
  });
});

describe('drain outcome per table', () => {
  it('keeps the rows that carry lifecycle state in their erased form and deletes the others', async () => {
    const f = await fixture(true);
    // Also seed guest_upgrade, identifier_challenge, and external_unlink variants in pii_identity_operations
    f.insert('pii_identity_operations', {
      operation_id: 'upgrade',
      tenant_id: f.receipt.tenantId,
      operation_kind: 'guest_upgrade',
      account_id: f.receipt.accountId,
      user_id: f.receipt.userId,
      state: 'pending',
      client_id: 'client',
      initiating_session_ref: 'session',
      raw_payload_json: '{"secret":true}',
      challenge_verifier: 'b'.repeat(64),
      projections_json: '{}',
      expires_at: 100,
      created_at: 1,
      updated_at: 1,
    });
    f.insert('pii_identity_operations', {
      operation_id: 'challenge',
      tenant_id: f.receipt.tenantId,
      operation_kind: 'identifier_challenge',
      account_id: f.receipt.accountId,
      user_id: f.receipt.userId,
      state: 'pending',
      identifier_kind: 'email_exact',
      raw_payload_json: '"secret@example.invalid"',
      value_sha256: 'a'.repeat(64),
      challenge_verifier: 'b'.repeat(64),
      attempt_limit: 5,
      expires_at: 100,
      initiating_session_ref: 'session',
      recent_reauth_verified_at: 1,
      created_at: 1,
      updated_at: 1,
    });
    f.insert('pii_identity_operations', {
      operation_id: 'unlink',
      tenant_id: f.receipt.tenantId,
      operation_kind: 'external_unlink',
      account_id: f.receipt.accountId,
      user_id: f.receipt.userId,
      state: 'pending',
      issuer_sha256: 'a'.repeat(64),
      subject_sha256: 'b'.repeat(64),
      raw_payload_json: '{"issuer":"issuer","subject":"subject"}',
      projections_json: '{}',
      created_at: 1,
      updated_at: 1,
    });

    let marker = await f.port.start(f.receipt);
    for (const table of GUEST_PII_ERASURE_TABLES) {
      const page = await f.port.listPage(f.receipt, { table });
      marker = await f.port.drainPage(prepared(f), {
        table,
        keys: page.keys,
        expectedRevision: marker.revision,
      });
    }
    expect(f.db.prepare('SELECT count(*) AS n FROM linked_identities').get()).toEqual({ n: 0 });
    expect(f.db.prepare('SELECT count(*) AS n FROM subject_identifiers').get()).toEqual({ n: 0 });
    expect(
      f.db
        .prepare(
          "SELECT count(*) AS n FROM pii_erasure_tombstones WHERE erasure_kind = 'anonymization_map'"
        )
        .get()
    ).toEqual({ n: 0 });

    expect(
      f.db
        .prepare(
          "SELECT state, raw_payload_json, challenge_verifier, projections_json FROM pii_identity_operations WHERE operation_id='upgrade'"
        )
        .get()
    ).toEqual({
      state: 'canceled',
      raw_payload_json: null,
      challenge_verifier: null,
      projections_json: null,
    });
    expect(
      f.db
        .prepare(
          "SELECT state, raw_payload_json, raw_values_erased_at, consumed_at FROM pii_identity_operations WHERE operation_id='challenge'"
        )
        .get()
    ).toEqual({
      state: 'consumed',
      raw_payload_json: null,
      raw_values_erased_at: f.receipt.sourceStartedAtMs,
      consumed_at: f.receipt.sourceStartedAtMs,
    });
    expect(
      f.db
        .prepare(
          "SELECT state, error_code FROM pii_identity_operations WHERE operation_id='replacement'"
        )
        .get()
    ).toEqual({
      state: 'canceled',
      error_code: 'account_deleted',
    });
    expect(
      f.db
        .prepare(
          "SELECT old_value_json, new_value_json, raw_values_erased_at FROM pii_audit_events WHERE id='audit-replacement'"
        )
        .get()
    ).toEqual({
      old_value_json: null,
      new_value_json: null,
      raw_values_erased_at: f.receipt.sourceStartedAtMs,
    });
    expect(
      f.db.prepare("SELECT status, last_error FROM pii_event_outbox WHERE id='outbox'").get()
    ).toEqual({
      status: 'blocked',
      last_error: 'account_deleted',
    });
    expect(
      f.db
        .prepare(
          "SELECT state, raw_payload_json, projections_json, raw_values_erased_at, error_code FROM pii_identity_operations WHERE operation_id='unlink'"
        )
        .get()
    ).toEqual({
      state: 'blocked',
      raw_payload_json: null,
      projections_json: null,
      raw_values_erased_at: f.receipt.sourceStartedAtMs,
      error_code: 'account_deleted',
    });
    expect(
      f.db
        .prepare(
          'SELECT email, claims_json, custom_attributes_json, webhook_snapshot_json, lifecycle_state, updated_at FROM account_pii_records'
        )
        .get()
    ).toEqual({
      email: null,
      claims_json: '{}',
      custom_attributes_json: '{}',
      webhook_snapshot_json: null,
      lifecycle_state: 'deleted',
      updated_at: f.receipt.sourceStartedAtMs,
    });
  });

  it('leaves completed operations completed while redacting raw payloads', async () => {
    const f = await fixture();
    f.insert('pii_identity_operations', {
      ...f.rows.pii_identity_operations,
      operation_id: 'upgrade-done',
      operation_kind: 'guest_upgrade',
      state: 'completed',
      outbox_id: null,
    });
    const marker = await f.port.start(f.receipt);
    const page = await f.port.listPage(f.receipt, { table: 'pii_identity_operations' });
    await f.port.drainPage(prepared(f), {
      table: 'pii_identity_operations',
      keys: page.keys,
      expectedRevision: marker.revision,
    });
    expect(
      f.db.prepare('SELECT state, raw_payload_json FROM pii_identity_operations').get()
    ).toEqual({
      state: 'completed',
      raw_payload_json: null,
    });
  });
});

describe('listGuestPiiDeletionMarkers paging', () => {
  async function deletedMarkers(count: number) {
    const f = await fixture();
    for (let i = 0; i < count; i++)
      f.db
        .prepare(
          `INSERT INTO pii_erasure_tombstones(
             tenant_id, erasure_kind, record_id, user_id, account_id,
             account_route_generation, erasure_state, revision, created_at, updated_at
           ) VALUES(?,'guest_marker',?,?,?,1,'deleted',2,1,1)`
        )
        .run(f.receipt.tenantId, `user-${i}`, `user-${i}`, `account-${i}`);
    return f;
  }
  const call = (f: any, extra: Record<string, unknown> = {}) =>
    listGuestPiiDeletionMarkers(f.adapter, {
      tenantId: f.receipt.tenantId,
      authorize: async () => undefined,
      ...extra,
    });

  it('returns at most limit markers in user order with a cursor to the last one returned', async () => {
    const f = await deletedMarkers(3);
    const first = await call(f, { limit: 2 });
    expect(first.markers.map((m) => m.user_id)).toEqual(['user-0', 'user-1']);
    expect(first.nextCursor).toBe('user-1');
    const rest = await call(f, { limit: 2, afterUserId: first.nextCursor });
    expect(rest.markers.map((m) => m.user_id)).toEqual(['user-2']);
    expect(rest.nextCursor).toBeNull();
    const exact = await call(f, { limit: 3 });
    expect(exact.markers).toHaveLength(3);
    expect(exact.nextCursor).toBeNull();
  });

  it('rejects an over-sized limit and an unchanged-epoch mismatch, and refuses while a marker is held', async () => {
    const f = await deletedMarkers(1);
    await expect(call(f, { limit: GUEST_PII_ERASURE_PAGE_SIZE + 1 })).rejects.toThrow(
      'page_budget_exceeded'
    );
    await expect(call(f, { limit: GUEST_PII_ERASURE_PAGE_SIZE })).resolves.toBeDefined();
    await expect(call(f, { expectedEpochRevision: 12345 })).rejects.toThrow('authority_changed');
    await f.port.start(f.receipt);
    await expect(call(f)).rejects.toThrow('authority_held');
  });

  it('authorizes before and after the read and rejects an epoch that moved during it', async () => {
    const f = await deletedMarkers(1);
    const authorize = vi.fn(async () => undefined);
    await call(f, { authorize });
    expect(authorize).toHaveBeenCalledTimes(2);
    let reads = 0;
    const adapter = {
      ...f.adapter,
      queryOne: async (sql: string, ...rest: unknown[]) => {
        if (sql.includes("namespace='guest_mutation_epoch'")) return { epoch_or_version: reads++ };
        return (f.adapter as any).queryOne(sql, ...rest);
      },
    } as unknown as DatabaseAdapter;
    await expect(
      listGuestPiiDeletionMarkers(adapter, { tenantId: f.receipt.tenantId, authorize })
    ).rejects.toThrow('authority_changed');
  });
});
