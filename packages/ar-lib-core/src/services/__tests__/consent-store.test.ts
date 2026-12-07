import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { DatabaseAdapter } from '../../db/adapter';
import { readMigrationSource } from '../../../../../test/helpers/migration-source.mjs';
import { renderPortableMigrationSql } from '../../migrations/sql-portability';
import { D1OperationError } from '../../utils/d1-retry';
import {
  isOAuthClientConsentGenerationChanged,
  listOAuthClientConsentsWithClients,
  upsertOAuthClientConsent,
} from '../consent-store';

const MIGRATIONS = new URL('../../../../../migrations/core/d1/', import.meta.url);

type SqlValue = string | number | null;

/**
 * The executable core D1 schema. `beforeFirstInsert` runs once before the first consent INSERT
 * (another request writing first), and `wrapConflict` hands a unique violation on as an
 * adapter error's cause.
 */
function createConsentDatabase(
  options: { beforeFirstInsert?: (db: DatabaseSync) => void; wrapConflict?: boolean } = {}
) {
  const db = new DatabaseSync(':memory:');
  for (const file of [
    '001_0_5_0_core_baseline.sql',
    '010_information_release_consent.sql',
    '022_canonical_consent_history.sql',
  ]) {
    db.exec(renderPortableMigrationSql(readMigrationSource(MIGRATIONS, file), 'sqlite'));
  }
  const values = (params: unknown[] = []) => params as SqlValue[];
  let insertSeen = false;
  const adapter = {
    async query(sql: string, params?: unknown[]) {
      return db.prepare(sql).all(...values(params));
    },
    async queryOne(sql: string, params?: unknown[]) {
      return db.prepare(sql).get(...values(params)) ?? null;
    },
    async execute(sql: string, params?: unknown[]) {
      if (sql.trimStart().startsWith('INSERT INTO oauth_client_consents') && !insertSeen) {
        insertSeen = true;
        options.beforeFirstInsert?.(db);
      }
      try {
        return {
          success: true,
          rowsAffected: Number(db.prepare(sql).run(...values(params)).changes),
        };
      } catch (error) {
        throw options.wrapConflict
          ? new D1OperationError('D1Adapter.execute[core]', 1, error as Error, false)
          : error;
      }
    },
    async transaction() {
      throw new Error('not used');
    },
    async batch(statements: Array<{ sql: string; params?: unknown[] }>) {
      db.exec('BEGIN');
      try {
        const results = [];
        for (const statement of statements) {
          results.push(await adapter.execute(statement.sql, statement.params));
        }
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    async isHealthy() {
      return { healthy: true, latencyMs: 0, type: 'sqlite' };
    },
    getType: () => 'sqlite',
    async close() {
      return undefined;
    },
  } as unknown as DatabaseAdapter;
  const consents = () =>
    db
      .prepare(
        `SELECT id, scope, consent_version, consent_generation, updated_at
           FROM oauth_client_consents ORDER BY id`
      )
      .all() as Array<{
      id: string;
      scope: string;
      consent_version: number;
      consent_generation: number;
      updated_at: number;
    }>;
  const insertConsent = (id: string, generation = 0) =>
    db
      .prepare(
        `INSERT INTO oauth_client_consents
           (id, user_id, client_id, scope, granted_at, consent_version, created_at, updated_at,
            tenant_id, consent_generation)
         VALUES (?, 'user-1', 'client-1', 'openid', 50, 2, 10, 50, 'tenant-a', ?)`
      )
      .run(id, generation);
  return { db, adapter, consents, insertConsent };
}

const input = {
  consentId: 'consent-new',
  userId: 'user-1',
  clientId: 'client-1',
  tenantId: 'tenant-a',
  scope: 'openid profile',
  grantedAt: 100,
  now: 100,
  consentGeneration: 0,
};

describe('upsertOAuthClientConsent', () => {
  it('inserts a new consent row with version 1 under the current generation', async () => {
    const { adapter, consents } = createConsentDatabase();

    const result = await upsertOAuthClientConsent(adapter, {
      ...input,
      selectedScopesJson: '["openid","profile"]',
      expiresAt: 200,
      privacyPolicyVersion: 'privacy-v1',
      tosVersion: 'tos-v1',
    });

    expect(result).toMatchObject({ inserted: true, id: 'consent-new', consentVersion: 1 });
    expect(consents()).toEqual([
      expect.objectContaining({ id: 'consent-new', consent_version: 1, consent_generation: 0 }),
    ]);
  });

  it('updates an existing consent row and increments version without replacing id', async () => {
    const { adapter, consents, insertConsent } = createConsentDatabase();
    insertConsent('consent-existing');

    const result = await upsertOAuthClientConsent(adapter, {
      ...input,
      consentId: 'consent-newer',
      scope: 'openid email',
    });

    expect(result).toMatchObject({ inserted: false, id: 'consent-existing', consentVersion: 3 });
    expect(consents()).toEqual([
      expect.objectContaining({
        id: 'consent-existing',
        scope: 'openid email',
        consent_version: 3,
      }),
    ]);
  });

  it.each([false, true])(
    'recovers from a concurrent first-grant unique constraint race (wrapped=%s)',
    async (wrapConflict) => {
      const { adapter, consents } = createConsentDatabase({
        wrapConflict,
        beforeFirstInsert: (db) =>
          db.exec(
            `INSERT INTO oauth_client_consents
               (id, user_id, client_id, scope, granted_at, consent_version, created_at,
                updated_at, tenant_id)
             VALUES ('consent-concurrent', 'user-1', 'client-1', 'openid', 90, 1, 90, 90,
                     'tenant-a')`
          ),
      });

      const result = await upsertOAuthClientConsent(adapter, { ...input, consentId: 'loser' });

      expect(result).toMatchObject({
        inserted: false,
        id: 'consent-concurrent',
        consentVersion: 2,
      });
      expect(consents()).toEqual([
        expect.objectContaining({ id: 'consent-concurrent', scope: 'openid profile' }),
      ]);
    }
  );

  it('records nothing when an approval races a withdrawal of the consent', async () => {
    // The approval read generation 1; the withdrawal then deleted the consent and moved the
    // generation to 2 before the approval's write.
    const { db, adapter, consents, insertConsent } = createConsentDatabase();
    insertConsent('consent-existing', 1);
    db.exec(
      `INSERT INTO oauth_client_consent_revocations (tenant_id, user_id, client_id, generation, revoked_at)
       VALUES ('tenant-a', 'user-1', 'client-1', 1, 10)`
    );
    db.exec(`DELETE FROM oauth_client_consents`);
    db.exec(`UPDATE oauth_client_consent_revocations SET generation = 2, revoked_at = 20`);

    await expect(
      upsertOAuthClientConsent(adapter, { ...input, consentGeneration: 1 })
    ).rejects.toSatisfy(isOAuthClientConsentGenerationChanged);
    expect(consents()).toEqual([]);
  });

  it('does not update a consent once the generation has moved on', async () => {
    const { db, adapter, consents, insertConsent } = createConsentDatabase();
    insertConsent('consent-existing', 1);
    db.exec(
      `INSERT INTO oauth_client_consent_revocations (tenant_id, user_id, client_id, generation, revoked_at)
       VALUES ('tenant-a', 'user-1', 'client-1', 2, 20)`
    );

    await expect(
      upsertOAuthClientConsent(adapter, { ...input, consentGeneration: 1 })
    ).rejects.toSatisfy(isOAuthClientConsentGenerationChanged);
    expect(consents()).toEqual([
      expect.objectContaining({ id: 'consent-existing', consent_version: 2 }),
    ]);
  });

  it('records a consent given again under the current generation', async () => {
    const { db, adapter, consents } = createConsentDatabase();
    db.exec(
      `INSERT INTO oauth_client_consent_revocations (tenant_id, user_id, client_id, generation, revoked_at)
       VALUES ('tenant-a', 'user-1', 'client-1', 2, 20)`
    );

    await upsertOAuthClientConsent(adapter, { ...input, consentGeneration: 2 });

    expect(consents()).toEqual([expect.objectContaining({ consent_generation: 2 })]);
  });
});

describe('upsertOAuthClientConsent with the information release and its history', () => {
  const release = {
    presented: ['email', 'name'],
    approved: ['name'],
    declined: ['email'],
    mode: 'once' as const,
    basis: 'user' as const,
  };
  const history = { action: 'granted' as const, scopesAfter: ['openid', 'profile'] };
  const withCanonicalAccount = () => {
    const created = createConsentDatabase();
    created.db.exec('PRAGMA foreign_keys = ON');
    created.db.exec(`INSERT INTO identity_accounts
      (id, tenant_id, account_type, created_at, updated_at)
      VALUES ('user-1', 'tenant-a', 'person', 1, 1)`);
    return created;
  };
  const historyRows = (db: DatabaseSync) =>
    db.prepare('SELECT action, metadata_json FROM consent_history').all() as Array<{
      action: string;
      metadata_json: string | null;
    }>;

  it('writes the decision with the consent and its history in one batch', async () => {
    const { adapter, db } = withCanonicalAccount();
    await upsertOAuthClientConsent(adapter, { ...input, release, history });
    expect(
      db
        .prepare(
          'SELECT release_approved_json, release_declined_json, release_basis FROM oauth_client_consents'
        )
        .get()
    ).toEqual({
      release_approved_json: '["name"]',
      release_declined_json: '["email"]',
      release_basis: 'user',
    });
    const [entry] = historyRows(db);
    expect(entry?.action).toBe('granted');
    const metadata = JSON.parse(entry?.metadata_json ?? '{}') as { release?: unknown };
    expect(metadata.release).toMatchObject({
      approved: ['name'],
      declined: ['email'],
    });
  });

  it('leaves neither when a withdrawal moved the generation on', async () => {
    const { adapter, db, consents } = withCanonicalAccount();
    db.prepare(
      `INSERT INTO oauth_client_consent_revocations (tenant_id, user_id, client_id, generation, revoked_at)
       VALUES ('tenant-a', 'user-1', 'client-1', 1, 10)`
    ).run();
    await expect(
      upsertOAuthClientConsent(adapter, { ...input, release, history })
    ).rejects.toThrow();
    expect(consents()).toEqual([]);
    expect(historyRows(db)).toEqual([]);
  });

  it('keeps the earlier decision when an update gives none', async () => {
    const { adapter, db } = withCanonicalAccount();
    await upsertOAuthClientConsent(adapter, { ...input, release });
    await upsertOAuthClientConsent(adapter, { ...input, now: 200, grantedAt: 200 });
    expect(db.prepare('SELECT release_approved_json FROM oauth_client_consents').get()).toEqual({
      release_approved_json: '["name"]',
    });
  });
});

describe('listOAuthClientConsentsWithClients', () => {
  function queryOnlyAdapter(
    query: (sql: string, params: unknown[]) => unknown[]
  ): DatabaseAdapter & { calls: Array<{ sql: string; params: unknown[] }> } {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    return {
      calls,
      async query(sql: string, params: unknown[] = []) {
        calls.push({ sql, params });
        return query(sql, params);
      },
    } as unknown as DatabaseAdapter & { calls: Array<{ sql: string; params: unknown[] }> };
  }

  it('reads consents from the account database and clients from tenant metadata in chunks', async () => {
    const consentRows = Array.from({ length: 95 }, (_, index) => ({
      id: `consent-${index}`,
      client_id: `client-${index}`,
      scope: 'openid',
      selected_scopes: null,
      granted_at: 1_000 - index,
      expires_at: null,
      privacy_policy_version: null,
      tos_version: null,
      consent_version: 1,
    }));
    const accountCore = queryOnlyAdapter((sql) =>
      sql.includes('FROM oauth_client_consents') ? consentRows : []
    );
    const tenantMetadata = queryOnlyAdapter((sql, params) =>
      sql.includes('FROM oauth_clients')
        ? (params.slice(1) as string[])
            .filter((clientId) => clientId !== 'client-94')
            .map((clientId) => ({
              client_id: clientId,
              client_name: `Name ${clientId}`,
              logo_uri: null,
            }))
        : []
    );

    const rows = await listOAuthClientConsentsWithClients({
      accountCore,
      tenantMetadata,
      tenantId: 'tenant-a',
      userId: 'user-1',
    });

    expect(accountCore.calls).toHaveLength(1);
    expect(accountCore.calls[0].sql).toContain('FROM oauth_client_consents');
    expect(accountCore.calls[0].params).toEqual(['tenant-a', 'user-1']);
    // Per chunk: the clients and their trust policies; once: the tenant's sign-in confirmation.
    const callsTo = (table: string) =>
      tenantMetadata.calls.filter((call) => call.sql.includes(`FROM ${table}`));
    expect(callsTo('oauth_clients')).toHaveLength(2);
    expect(callsTo('client_trust_policies')).toHaveLength(2);
    expect(callsTo('sign_in_confirmation_policies')).toHaveLength(1);
    expect(tenantMetadata.calls).toHaveLength(5);
    expect(tenantMetadata.calls.every((call) => call.params.length <= 91)).toBe(true);
    expect(tenantMetadata.calls.some((call) => call.sql.includes('oauth_client_consents'))).toBe(
      false
    );
    expect(rows).toHaveLength(95);
    expect(rows[0]).toMatchObject({ id: 'consent-0', client_name: 'Name client-0' });
    expect(rows[94]).toMatchObject({ id: 'consent-94', client_name: null, logo_uri: null });
    // No trust policy, the default setting (asks): the person's decision counts.
    expect(rows[0].release_current_basis).toBeNull();
  });
});

describe('canonical consent history migration', () => {
  it('preserves existing legacy history and indexes while accepting canonical accounts', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(
      renderPortableMigrationSql(
        readMigrationSource(MIGRATIONS, '001_0_5_0_core_baseline.sql'),
        'sqlite'
      )
    );
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(
      `INSERT INTO users_core (id, tenant_id, created_at, updated_at) VALUES ('legacy-user', 'tenant-a', 1, 1)`
    );
    db.exec(`INSERT INTO consent_history (id, tenant_id, user_id, client_id, action, created_at, metadata_json)
      VALUES ('original-history', 'tenant-a', 'legacy-user', 'client-1', 'granted', 123, '{"kept":true}')`);
    db.exec(readMigrationSource(MIGRATIONS, '022_canonical_consent_history.sql'));
    expect(
      db.prepare('SELECT id, user_id, created_at, metadata_json FROM consent_history').get()
    ).toEqual({
      id: 'original-history',
      user_id: 'legacy-user',
      created_at: 123,
      metadata_json: '{"kept":true}',
    });
    expect(db.prepare("PRAGMA foreign_key_list('consent_history')").all()).toEqual([]);
    const indexes = db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'consent_history' AND name LIKE 'idx_%'"
      )
      .all();
    expect(indexes).toHaveLength(4);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    db.close();
  });
});
