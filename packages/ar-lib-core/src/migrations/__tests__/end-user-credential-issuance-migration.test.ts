import { renderPortableMigrationSql } from '../sql-portability';
import { readMigrationSource } from '../../../../../test/helpers/migration-source.mjs';

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { sqliteAdapter } from '../../repositories/__tests__/sqlite-core-schema';

const D1 = new URL('../../../../../migrations/core/d1/', import.meta.url);
const ADMIN_VCT = 'https://authrim.com/credentials/admin/v1';

function endUserRow(id: string, status: string, overrides: Record<string, unknown> = {}) {
  const row: Record<string, unknown> = {
    internal_id: id,
    public_id: id,
    tenant_id: 't1',
    user_id: 'u1',
    credential_type: 'vct',
    format: 'dc+sd-jwt',
    claims: '{}',
    status,
    created_at: 1,
    updated_at: 1,
    issuance_mode: 'end_user_haip',
    credential_configuration_id: 'AuthrimIdentityCredential',
    wallet_client_id: 'wallet',
    wallet_instance_key_thumbprint: 'thumb',
    included_claims: '["email"]',
    claims_digest: 'digest',
    claims_digest_key_generation: 1,
    policy_revision: 1,
    consent_id: 'consent',
    ...overrides,
  };
  const columns = Object.keys(row);
  return {
    sql: `INSERT INTO issued_credentials (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
    params: Object.values(row),
  };
}

describe('core migration 010: end-user credential issuance data contract', () => {
  it('keeps existing outbox rows and indexes, and marks lists holding admin credentials', async () => {
    const { db, adapter } = sqliteAdapter('core', Infinity, '010_');
    try {
      await adapter.execute(
        `INSERT INTO status_lists (internal_id, public_id, tenant_id, encoded_list)
         VALUES ('admin-list', 'admin-list', 't1', 'x'), ('other-list', 'other-list', 't1', 'x')`
      );
      await adapter.execute(
        `INSERT INTO issued_credentials (internal_id, public_id, tenant_id, user_id, credential_type,
           format, claims, created_at, updated_at, status_list_internal_id, status_list_index)
         VALUES ('c1', 'c1', 't1', 'u1', ?, 'dc+sd-jwt', '{}', 1, 1, 'admin-list', 7)`,
        [ADMIN_VCT]
      );
      await adapter.execute(
        `INSERT INTO core_event_outbox (id, tenant_id, outbox_kind, event_type, status, dedupe_key,
           created_at, updated_at)
         VALUES ('o1', 't1', 'account_lifecycle', 'account.suspended', 'pending', 'dedupe-1', 5, 6)`
      );
      const before = await adapter.query<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'core_event_outbox'
           AND name NOT LIKE 'sqlite_%' ORDER BY name`
      );

      db.exec(
        renderPortableMigrationSql(
          readMigrationSource(D1, '010_end_user_credential_issuance.sql'),
          'sqlite'
        )
      );

      expect(
        await adapter.query(
          `SELECT id, tenant_id, outbox_kind, status, dedupe_key, created_at, updated_at
             FROM core_event_outbox WHERE id = 'o1'`
        )
      ).toEqual([
        {
          id: 'o1',
          tenant_id: 't1',
          outbox_kind: 'account_lifecycle',
          status: 'pending',
          dedupe_key: 'dedupe-1',
          created_at: 5,
          updated_at: 6,
        },
      ]);
      expect(
        await adapter.query(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'core_event_outbox'
             AND name NOT LIKE 'sqlite_%' ORDER BY name`
        )
      ).toEqual(before);
      expect(
        await adapter.query(
          `SELECT internal_id, haip_signing_required FROM status_lists ORDER BY internal_id`
        )
      ).toEqual([
        { internal_id: 'admin-list', haip_signing_required: 1 },
        { internal_id: 'other-list', haip_signing_required: 0 },
      ]);
      // A legacy row says nothing about how it was issued.
      expect(
        await adapter.queryOne(
          `SELECT issuance_mode, credential_configuration_id FROM issued_credentials WHERE public_id = 'c1'`
        )
      ).toEqual({ issuance_mode: null, credential_configuration_id: null });
      // The old dedupe key still holds after the rebuild.
      await expect(
        adapter.execute(
          `INSERT INTO core_event_outbox (id, tenant_id, outbox_kind, event_type, dedupe_key,
             created_at, updated_at)
           VALUES ('o2', 't1', 'account_lifecycle', 'x', 'dedupe-1', 1, 1)`
        )
      ).rejects.toThrow(/UNIQUE/);
    } finally {
      db.close();
    }
  });

  it('accepts the credential_revocation outbox kind and the issuance settings table', async () => {
    const { db, adapter } = sqliteAdapter('core');
    try {
      await adapter.execute(
        `INSERT INTO core_event_outbox (id, tenant_id, outbox_kind, event_type, created_at, updated_at)
         VALUES ('r1', 't1', 'credential_revocation', 'user.reevaluate', 1, 1)`
      );
      await adapter.execute(
        `INSERT INTO credential_issuance_settings
           (tenant_id, setting_kind, revision, document_json, created_at, updated_at)
         VALUES ('t1', 'end_user_haip', 1, '{"enabled":false}', 1, 1)`
      );
      await expect(
        adapter.execute(
          `INSERT INTO credential_issuance_settings
             (tenant_id, setting_kind, revision, document_json, created_at, updated_at)
           VALUES ('t1', 'end_user_haip', 1, '{}', 1, 1)`
        )
      ).rejects.toThrow(/UNIQUE|PRIMARY/);
      for (const [kind, revision, document] of [
        ['unknown', 1, '{}'],
        ['pre_authorized', 0, '{}'],
        ['pre_authorized', 1, '[]'],
      ] as const) {
        await expect(
          adapter.execute(
            `INSERT INTO credential_issuance_settings
               (tenant_id, setting_kind, revision, document_json, created_at, updated_at)
             VALUES ('t2', ?, ?, ?, 1, 1)`,
            [kind, revision, document]
          )
        ).rejects.toThrow(/CHECK/);
      }
      await expect(
        adapter.execute(
          `INSERT INTO core_event_outbox (id, tenant_id, outbox_kind, event_type, created_at, updated_at)
           VALUES ('r2', 't1', 'not_a_kind', 'x', 1, 1)`
        )
      ).rejects.toThrow(/CHECK/);
    } finally {
      db.close();
    }
  });

  it('refuses an end-user HAIP row without the fields the revocation worker needs', async () => {
    const { db, adapter } = sqliteAdapter('core');
    try {
      for (const missing of [
        'credential_configuration_id',
        'wallet_client_id',
        'wallet_instance_key_thumbprint',
        'included_claims',
        'claims_digest',
        'claims_digest_key_generation',
        'policy_revision',
        'consent_id',
      ]) {
        const { sql, params } = endUserRow(`m-${missing}`, 'active', { [missing]: null });
        await expect(adapter.execute(sql, params), missing).rejects.toThrow(/CHECK/);
      }
      const notArray = endUserRow('bad-claims', 'active', { included_claims: '{"email":1}' });
      await expect(adapter.execute(notArray.sql, notArray.params)).rejects.toThrow(/CHECK/);
      const unknownMode = endUserRow('bad-mode', 'active', { issuance_mode: 'other' });
      await expect(adapter.execute(unknownMode.sql, unknownMode.params)).rejects.toThrow(/CHECK/);
    } finally {
      db.close();
    }
  });

  it('allows one active end-user credential per wallet instance, beside pending ones', async () => {
    const { db, adapter } = sqliteAdapter('core');
    try {
      const first = endUserRow('a1', 'active');
      await adapter.execute(first.sql, first.params);
      const pending = endUserRow('p1', 'pending');
      await adapter.execute(pending.sql, pending.params);
      const second = endUserRow('a2', 'active');
      await expect(adapter.execute(second.sql, second.params)).rejects.toThrow(/UNIQUE/);
      // Another wallet instance, another user or a revoked row is not a conflict.
      for (const [id, overrides] of [
        ['a3', { wallet_instance_key_thumbprint: 'other-thumb' }],
        ['a4', { user_id: 'u2' }],
        ['a5', { status: 'revoked' }],
      ] as const) {
        const row = endUserRow(id, 'active', overrides);
        await adapter.execute(row.sql, row.params);
      }
      // Two legacy (NULL mode) rows of the same user never collide.
      for (const id of ['l1', 'l2']) {
        await adapter.execute(
          `INSERT INTO issued_credentials (internal_id, public_id, tenant_id, user_id,
             credential_type, format, claims, status, created_at, updated_at)
           VALUES (?, ?, 't1', 'u1', 'vct', 'dc+sd-jwt', '{}', 'active', 1, 1)`,
          [id, id]
        );
      }
    } finally {
      db.close();
    }
  });
});

describe('core migration 012: end-user credential wallet index', () => {
  const PG = new URL('../../../../../migrations/core/postgresql/', import.meta.url);
  const FILE = '012_end_user_credential_wallet_index.sql';

  it('adds the partial index over a database that holds legacy and end-user rows, changing none', async () => {
    const { db, adapter } = sqliteAdapter('core', Infinity, '012_');
    try {
      await adapter.execute(
        `INSERT INTO issued_credentials (internal_id, public_id, tenant_id, user_id, credential_type,
           format, claims, status, created_at, updated_at)
         VALUES ('legacy', 'legacy', 't1', 'u1', 'vct', 'dc+sd-jwt', '{}', 'active', 1, 1)`
      );
      const row = endUserRow('eu1', 'active');
      await adapter.execute(row.sql, row.params);
      const before = await adapter.query(`SELECT * FROM issued_credentials ORDER BY public_id`);
      expect(
        await adapter.query(
          `SELECT name FROM sqlite_master WHERE name = 'idx_issued_credentials_end_user_wallet'`
        )
      ).toEqual([]);

      db.exec(renderPortableMigrationSql(readMigrationSource(D1, FILE), 'sqlite'));

      expect(await adapter.query(`SELECT * FROM issued_credentials ORDER BY public_id`)).toEqual(
        before
      );
      const index = await adapter.queryOne<{ sql: string }>(
        `SELECT sql FROM sqlite_master WHERE name = 'idx_issued_credentials_end_user_wallet'`
      );
      expect(index?.sql).toMatch(/tenant_id, wallet_client_id, created_at/u);
      expect(index?.sql).toMatch(/WHERE issuance_mode = 'end_user_haip'/u);
      // The lookup of a wallet's credentials uses it.
      const plan = await adapter.query<{ detail: string }>(
        `EXPLAIN QUERY PLAN SELECT public_id FROM issued_credentials
          WHERE tenant_id = 't1' AND wallet_client_id = 'wallet' AND issuance_mode = 'end_user_haip'`
      );
      expect(plan.map((step) => step.detail).join('\n')).toContain(
        'idx_issued_credentials_end_user_wallet'
      );
      // Idempotent: applying it again changes nothing and does not fail.
      db.exec(renderPortableMigrationSql(readMigrationSource(D1, FILE), 'sqlite'));
    } finally {
      db.close();
    }
  });

  it('is the same statement on D1 and PostgreSQL, and on a fresh install too', async () => {
    expect(readFileSync(new URL(FILE, PG), 'utf8')).toBe(readFileSync(new URL(FILE, D1), 'utf8'));
    const { db, adapter } = sqliteAdapter('core');
    try {
      expect(
        await adapter.query(
          `SELECT name FROM sqlite_master WHERE name = 'idx_issued_credentials_end_user_wallet'`
        )
      ).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});
