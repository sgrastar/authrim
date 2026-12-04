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
// Postgres profile: a scripted catalog stands in for the physical schema.
// ---------------------------------------------------------------------------
const PG_TABLES = GUEST_PII_ERASURE_TABLES.slice(0, 6);
const PG_COLUMNS: Record<string, string> = {
  users_pii:
    'id:text:NO,tenant_id:text:NO,pii_class:text:NO,email:text:NO,email_blind_index:text:YES,phone_number:text:YES,name:text:YES,given_name:text:YES,family_name:text:YES,middle_name:text:YES,nickname:text:YES,preferred_username:text:YES,profile:text:YES,picture:text:YES,website:text:YES,gender:text:YES,birthdate:text:YES,locale:text:YES,zoneinfo:text:YES,address_formatted:text:YES,address_street_address:text:YES,address_locality:text:YES,address_region:text:YES,address_postal_code:text:YES,address_country:text:YES,declared_residence:text:YES,custom_attributes_json:jsonb:YES,created_at:int8:NO,updated_at:int8:NO',
  identity_sensitive_values:
    'id:text:NO,tenant_id:text:NO,owner_type:text:NO,owner_id:text:NO,value_key:text:NO,value_json:jsonb:YES,value_hash:text:YES,classification:text:NO,lifecycle_state:text:NO,created_at:int8:NO,updated_at:int8:NO',
  linked_identities:
    'id:text:NO,tenant_id:text:NO,user_id:text:NO,provider_id:text:NO,provider_user_id:text:NO,provider_email:text:YES,provider_name:text:YES,raw_attributes:jsonb:YES,linked_at:int8:NO,last_used_at:int8:YES,email_verified:bool:NO,access_token_encrypted:text:YES,refresh_token_encrypted:text:YES,token_expires_at:int8:YES,raw_claims:jsonb:YES,profile_data:jsonb:YES,last_login_at:int8:YES,updated_at:int8:YES,provisioning_state:text:NO',
  pairwise_subject_identifiers:
    'id:text:NO,tenant_id:text:NO,user_id:text:NO,client_id:text:NO,sector_identifier:text:NO,subject:text:NO,created_at:int8:NO',
  subject_identifiers:
    'id:text:NO,tenant_id:text:NO,subject_id:text:NO,identifier_type:text:NO,identifier_value:text:NO,is_primary:bool:NO,verified_at:int8:YES,verification_method:text:YES,destination_type:text:NO,destination_id:text:NO,identifier_value_hash:text:YES,identifier_storage_ref:text:YES,lifecycle_state:text:NO,created_at:int8:NO,updated_at:int8:NO',
  guest_upgrade_operations:
    'operation_id:text:NO,tenant_id:text:NO,user_id:text:NO,client_id:text:NO,initiating_session_id:text:NO,request_token_hash:text:NO,method:text:NO,state:text:NO,proof_payload_json:text:YES,challenge_verifier:text:YES,reservation_publication_json:text:YES,attempt_count:int8:NO,expires_at:int8:NO,lease_owner:text:YES,lease_expires_at:int8:YES,completed_at:int8:YES,created_at:int8:NO,updated_at:int8:NO',
};
const PG_PK: Record<string, string> = {
  users_pii: 'id',
  identity_sensitive_values: 'id',
  linked_identities: 'id',
  subject_identifiers: 'id',
  pairwise_subject_identifiers: 'id',
  guest_upgrade_operations: 'operation_id',
};
const ALLOWED_EXTRA_TABLES = [
  'audit_log_pii',
  'identity_sensitive_values',
  'linked_identities',
  'pairwise_subject_identifiers',
  'schema_migrations',
  'subject_identifiers',
  'totp_backup_codes',
  'totp_credentials',
  'users_pii',
  'users_pii_tombstone',
  'guest_upgrade_operations',
  'account_webhook_outbox',
  'account_webhook_snapshots',
  'account_webhook_delivery_fields',
  'service_group_inputs',
  'service_group_write_boundaries',
  'pii_log_purge_operations',
  'guest_pii_mutation_epoch',
  'guest_pii_erasure_markers',
  'screen_responses',
  'account_pii_erasure_markers',
  'authrim_migrations',
  'authrim_runtime_probes',
  'migration_metadata',
  'tenant_database_migration_state',
  'authrim_control_plane_shard_metadata',
];
type Trigger = {
  name: string;
  table_name: string;
  function_name: string;
  trigger_type: number;
  function_schema: string;
};
const guardTriggers = (): Trigger[] => [
  ...PG_TABLES.map((table) => ({
    name: `trg_guest_pii_${table}`,
    table_name: table,
    function_name: 'authrim_guest_pii_source_guard',
    trigger_type: 31,
    function_schema: 'public',
  })),
  {
    name: 'trg_guest_pii_marker_guard',
    table_name: 'guest_pii_erasure_markers',
    function_name: 'authrim_guest_pii_marker_guard',
    trigger_type: 31,
    function_schema: 'public',
  },
  {
    name: 'trg_guest_pii_epoch_immutable',
    table_name: 'guest_pii_mutation_epoch',
    function_name: 'authrim_guest_pii_epoch_guard',
    trigger_type: 27,
    function_schema: 'public',
  },
  {
    name: 'trg_guest_pii_epoch_no_replace',
    table_name: 'guest_pii_mutation_epoch',
    function_name: 'authrim_guest_pii_epoch_insert_guard',
    trigger_type: 7,
    function_schema: 'public',
  },
];
interface Catalog {
  valid: boolean | null;
  tables: string[];
  columns: Record<string, string>;
  pks: Record<string, string>;
  triggers: Trigger[];
}
const goodCatalog = (): Catalog => ({
  valid: true,
  tables: [...PG_TABLES, 'guest_pii_erasure_markers', 'guest_pii_mutation_epoch'],
  columns: { ...PG_COLUMNS },
  pks: { ...PG_PK },
  triggers: guardTriggers(),
});
function pgPort(catalog: Catalog, receiptPin: any) {
  const db = Object.create(PostgresAdapter.prototype);
  db.getType = () => 'postgres';
  db.queryOne = vi.fn(async (sql: string) => {
    if (sql.includes('guest_pii_mutation_epoch WHERE')) return { revision: 1 };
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
  it('accepts the closed profile and lists only the six Postgres tables', async () => {
    await expect(pgTables(() => undefined)).resolves.toEqual(PG_TABLES);
  });

  it('checks the connection schema, session role and every table with the primary class', async () => {
    const f = await fixture();
    const { db, port } = pgPort(goodCatalog(), f.receipt.piiPin);
    await port.tables();
    const call = db.queryOne.mock.calls.find((c: any[]) => c[0].includes('bool_and'))!;
    expect(call[0]).toContain("current_schema()='public'");
    expect(call[0]).toContain("current_setting('session_replication_role')='origin'");
    for (const table of [...PG_TABLES, 'guest_pii_erasure_markers', 'guest_pii_mutation_epoch'])
      expect(call[0]).toContain(`'${table}'`);
    expect(call[0]).not.toContain("'user_anonymization_map'");
    expect(call[2]).toEqual({ consistencyClass: 'primary_required' });
    for (const c of db.query.mock.calls)
      expect(c[2]).toEqual({ consistencyClass: 'primary_required' });
    for (const c of [...db.queryOne.mock.calls, ...db.query.mock.calls]) expect(c[1]).toEqual([]);
  });

  it.each([false, null])('rejects an unverified schema (valid=%s)', async (valid) => {
    await expect(pgTables((c) => (c.valid = valid))).rejects.toThrow('schema_unsupported');
  });

  it('accepts every bookkeeping table that may coexist with the profile', async () => {
    for (const extra of ALLOWED_EXTRA_TABLES) {
      await expect(
        pgTables((c) => {
          c.tables.push(extra);
        }),
        extra
      ).resolves.toEqual(PG_TABLES);
    }
  });

  it('rejects an unknown table, a missing profile table and a table of the wider profile', async () => {
    await expect(pgTables((c) => c.tables.push('unexpected'))).rejects.toThrow(
      'schema_unsupported'
    );
    await expect(
      pgTables((c) => c.tables.push('identity_identifier_replacement_challenges'))
    ).rejects.toThrow('schema_unsupported');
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
    // a row of another table carrying the right columns does not stand in for it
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

  describe.each(PG_TABLES)('source guard trigger of %s', (table) => {
    const mutated = (patch: Partial<Trigger> | null) => (c: Catalog) => {
      c.triggers = c.triggers.flatMap((trigger) =>
        trigger.name !== `trg_guest_pii_${table}`
          ? [trigger]
          : patch === null
            ? []
            : [{ ...trigger, ...patch }]
      );
    };
    it.each([
      ['missing', null],
      ['wrong function', { function_name: 'other' }],
      ['wrong type', { trigger_type: 29 }],
      ['wrong function schema', { function_schema: 'other' }],
      ['wrong table', { table_name: 'users' }],
    ] as const)('rejects %s', async (_label, patch) => {
      await expect(pgTables(mutated(patch as any))).rejects.toThrow('schema_unsupported');
    });
  });

  describe.each([
    'trg_guest_pii_marker_guard',
    'trg_guest_pii_epoch_immutable',
    'trg_guest_pii_epoch_no_replace',
  ])('fixed trigger %s', (name) => {
    const mutated = (patch: Partial<Trigger> | null) => (c: Catalog) => {
      c.triggers = c.triggers.flatMap((trigger) =>
        trigger.name !== name ? [trigger] : patch === null ? [] : [{ ...trigger, ...patch }]
      );
    };
    it.each([
      ['missing', null],
      ['wrong function', { function_name: 'other' }],
      ['wrong type', { trigger_type: 1 }],
      ['wrong table', { table_name: 'users' }],
    ] as const)('rejects %s', async (_label, patch) => {
      await expect(pgTables(mutated(patch as any))).rejects.toThrow('schema_unsupported');
    });
    it('is not satisfied by another trigger that only shares one attribute', async () => {
      const original = goodCatalog().triggers.find((trigger) => trigger.name === name)!;
      await expect(
        pgTables((c) => {
          c.triggers = c.triggers.filter((trigger) => trigger.name !== name);
          c.triggers.push({ ...original, name: 'renamed' });
        })
      ).rejects.toThrow('schema_unsupported');
    });
  });

  it('rejects a trigger that matches by name only', async () => {
    await expect(
      pgTables((c) => {
        c.triggers = c.triggers.map((trigger) =>
          trigger.name === 'trg_guest_pii_users_pii'
            ? {
                ...trigger,
                function_name: 'x',
                trigger_type: 0,
                function_schema: 'x',
                table_name: 'x',
              }
            : trigger
        );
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
        sql.includes('guest_pii_mutation_epoch')
          ? { revision }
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
        queryOne: async () => ({ revision }),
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
    // a space (0x20) is printable: the identity is valid, there is simply no marker for it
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
    // an account id may be longer than a runtime id, up to 512 bytes
    await expect(f.port.get({ ...f.receipt, accountId: 'x'.repeat(512) })).resolves.toBeNull();
    // the limit counts bytes, not characters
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
// D1/SQLite profile
// ---------------------------------------------------------------------------
const FIXED_TRIGGERS: Array<[string, string]> = [
  ['trg_guest_pii_epoch_no_delete', 'guest_pii_mutation_epoch'],
  ['trg_guest_pii_epoch_no_replace', 'guest_pii_mutation_epoch'],
  ['trg_guest_pii_epoch_monotonic', 'guest_pii_mutation_epoch'],
  ['trg_guest_pii_marker_no_delete', 'guest_pii_erasure_markers'],
  ['trg_guest_pii_marker_insert', 'guest_pii_erasure_markers'],
  ['trg_guest_pii_marker_update', 'guest_pii_erasure_markers'],
];
const SOURCE_TABLES = GUEST_PII_ERASURE_TABLES.filter(
  (table) => table !== 'user_anonymization_map'
);

describe('SQLite physical guards', () => {
  it.each(FIXED_TRIGGERS)('rejects a missing %s', async (name) => {
    const f = await fixture();
    f.db.exec(`DROP TRIGGER ${name}`);
    await expect(f.port.tables()).rejects.toThrow('schema_unsupported');
  });

  it.each(FIXED_TRIGGERS)('rejects %s attached to another table', async (name) => {
    const f = await fixture();
    f.db.exec(`DROP TRIGGER ${name}`);
    f.db.exec('CREATE TABLE decoy(x)');
    f.db.exec(`CREATE TRIGGER ${name} BEFORE INSERT ON decoy BEGIN SELECT 1; END`);
    await expect(f.port.tables()).rejects.toThrow('schema_unsupported');
  });

  it.each(SOURCE_TABLES.flatMap((table) => ['insert', 'update', 'delete'].map((e) => [table, e])))(
    'rejects a missing %s %s guard and a guard attached elsewhere',
    async (table, event) => {
      const f = await fixture();
      const name = `trg_guest_pii_${table}_${event}`;
      f.db.exec(`DROP TRIGGER ${name}`);
      await expect(f.port.tables()).rejects.toThrow('schema_unsupported');
      const g = await fixture();
      g.db.exec(`DROP TRIGGER ${name}`);
      g.db.exec('CREATE TABLE decoy(x)');
      g.db.exec(`CREATE TRIGGER ${name} BEFORE INSERT ON decoy BEGIN SELECT 1; END`);
      await expect(g.port.tables()).rejects.toThrow('schema_unsupported');
    }
  );

  it('does not require guards on the anonymization map', async () => {
    const f = await fixture();
    for (const event of ['insert', 'update', 'delete'])
      f.db.exec(`DROP TRIGGER IF EXISTS trg_guest_pii_user_anonymization_map_${event}`);
    await expect(f.port.tables()).resolves.toEqual(GUEST_PII_ERASURE_TABLES);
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
    // another tenant is independent
    const foreign = { ...f.receipt, tenantId: 'foreign', userId: 'u2', accountId: 'a2' };
    expect(await f.port.start(foreign)).toMatchObject({ tenant_id: 'foreign', state: 'erasing' });
  });
});

describe('listPage', () => {
  async function paged(n = 20) {
    const f = await fixture();
    for (let i = 0; i < n; i++)
      f.insert('pairwise_subject_identifiers', {
        ...f.rows.pairwise_subject_identifiers,
        id: `p${String(i).padStart(2, '0')}`,
        subject: `s${i}`,
        sector_identifier: `sector-${i}`,
      });
    // rows of another owner are never listed
    f.insert('pairwise_subject_identifiers', {
      ...f.rows.pairwise_subject_identifiers,
      id: 'zz-foreign',
      tenant_id: 'foreign',
      subject: 'sf',
      sector_identifier: 'sf',
    });
    f.insert('pairwise_subject_identifiers', {
      ...f.rows.pairwise_subject_identifiers,
      id: 'zz-other-user',
      user_id: 'someone-else',
      subject: 'so',
      sector_identifier: 'so',
    });
    await f.port.start(f.receipt);
    return f;
  }
  const table = 'pairwise_subject_identifiers' as const;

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
      table: 'users_pii',
      keys: [f.receipt.userId],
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
    // exactly the maximum number of keys is allowed by the budget (and then fails on ownership)
    const max = Array.from({ length: GUEST_PII_ERASURE_PAGE_SIZE }, (_, i) => `k${i}`);
    await expect(drain({ ...base, keys: max })).resolves.toBeDefined();
    expect(f.db.prepare('SELECT email FROM users_pii').get()).toEqual({
      email: expect.any(String),
    });
  });

  it('does not trust an acknowledged batch that did not advance the revision', async () => {
    const f = await fixture(true);
    const marker = await f.port.start(f.receipt);
    await expect(
      noopBatch(f).drainPage(prepared(f), {
        table: 'users_pii',
        keys: [f.receipt.userId],
        expectedRevision: marker.revision,
      })
    ).rejects.toThrow('page_unconfirmed');
  });

  it('treats a short or failed batch result as unconfirmed', async () => {
    const f = await fixture(true);
    const marker = await f.port.start(f.receipt);
    const page = {
      table: 'users_pii' as const,
      keys: [f.receipt.userId],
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
    // drain every table except linked_identities, which keeps raw data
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
    // a repeated completion returns the closed marker whatever the revision
    expect((await f.port.complete(done, { expectedRevision: 999 })).state).toBe('deleted');
  });
});

describe('drain outcome per table', () => {
  it('keeps the rows that carry lifecycle state in their erased form and deletes the others', async () => {
    const f = await fixture(true);
    let marker = await f.port.start(f.receipt);
    for (const table of GUEST_PII_ERASURE_TABLES) {
      const page = await f.port.listPage(f.receipt, { table });
      marker = await f.port.drainPage(prepared(f), {
        table,
        keys: page.keys,
        expectedRevision: marker.revision,
      });
    }
    const count = (table: string) =>
      (f.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    for (const table of [
      'users_pii',
      'linked_identities',
      'subject_identifiers',
      'pairwise_subject_identifiers',
      'user_anonymization_map',
    ])
      expect(count(table), table).toBe(0);
    expect(
      f.db
        .prepare(
          'SELECT state, proof_payload_json, challenge_verifier, reservation_publication_json FROM guest_upgrade_operations'
        )
        .get()
    ).toEqual({
      state: 'canceled',
      proof_payload_json: null,
      challenge_verifier: null,
      reservation_publication_json: null,
    });
    expect(
      f.db
        .prepare(
          'SELECT normalized_value_json, raw_value_erased_at FROM identity_identifier_replacement_challenges'
        )
        .get()
    ).toEqual({
      normalized_value_json: 'null',
      raw_value_erased_at: 2000,
    });
    expect(
      f.db.prepare('SELECT state, error_code FROM identity_identifier_replacement_operations').get()
    ).toEqual({
      state: 'canceled',
      error_code: 'account_deleted',
    });
    expect(
      f.db
        .prepare(
          'SELECT old_value_json, new_value_json, raw_values_erased_at FROM identity_identifier_replacement_history'
        )
        .get()
    ).toEqual({
      old_value_json: null,
      new_value_json: null,
      raw_values_erased_at: 2000,
    });
    expect(
      f.db.prepare('SELECT status, error_code FROM identity_identifier_replacement_outbox').get()
    ).toEqual({
      status: 'blocked',
      error_code: 'account_deleted',
    });
    expect(
      f.db
        .prepare(
          'SELECT state, issuer_json, subject_json, raw_values_erased_at, error_code FROM external_identifier_unlink_operations'
        )
        .get()
    ).toEqual({
      state: 'blocked',
      issuer_json: null,
      subject_json: null,
      raw_values_erased_at: 2000,
      error_code: 'account_deleted',
    });
    expect(
      f.db
        .prepare(
          'SELECT value_json, value_hash, lifecycle_state, updated_at FROM identity_sensitive_values'
        )
        .get()
    ).toEqual({
      value_json: null,
      value_hash: null,
      lifecycle_state: 'deleted',
      updated_at: f.receipt.sourceStartedAtMs,
    });
  });

  it('leaves completed operations completed', async () => {
    const f = await fixture();
    f.insert('guest_upgrade_operations', {
      ...f.rows.guest_upgrade_operations,
      state: 'completed',
    });
    const marker = await f.port.start(f.receipt);
    const page = await f.port.listPage(f.receipt, { table: 'guest_upgrade_operations' });
    await f.port.drainPage(prepared(f), {
      table: 'guest_upgrade_operations',
      keys: page.keys,
      expectedRevision: marker.revision,
    });
    expect(f.db.prepare('SELECT state FROM guest_upgrade_operations').get()).toEqual({
      state: 'completed',
    });
  });
});

describe('listGuestPiiDeletionMarkers paging', () => {
  async function deletedMarkers(count: number) {
    const f = await fixture();
    for (let i = 0; i < count; i++)
      f.db
        .prepare(
          `INSERT INTO guest_pii_erasure_markers(schema_version,tenant_id,user_id,account_id,account_route_generation,state,revision) VALUES(1,?,?,?,1,'deleted',2)`
        )
        .run(f.receipt.tenantId, `user-${i}`, `account-${i}`);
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
        if (sql.includes('guest_pii_mutation_epoch')) return { revision: reads++ };
        return (f.adapter as any).queryOne(sql, ...rest);
      },
    } as unknown as DatabaseAdapter;
    await expect(
      listGuestPiiDeletionMarkers(adapter, { tenantId: f.receipt.tenantId, authorize })
    ).rejects.toThrow('authority_changed');
  });
});
