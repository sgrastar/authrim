import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { DatabaseAdapter } from '../../db/adapter';
import { sqliteAdapter } from '../../repositories/__tests__/sqlite-core-schema';
import { D1OperationError } from '../../utils/d1-retry';
import {
  isOAuthClientConsentGenerationChanged,
  listOAuthClientConsentsWithClients,
  upsertOAuthClientConsent,
} from '../consent-store';

type SqlValue = string | number | null;

/**
 * The executable consolidated core D1 schema. `beforeFirstInsert` runs once before the first
 * consent INSERT (another request writing first), and `wrapConflict` hands a unique violation on
 * as an adapter error's cause.
 */
function createConsentDatabase(
  options: { beforeFirstInsert?: (db: DatabaseSync) => void; wrapConflict?: boolean } = {}
) {
  const { db } = sqliteAdapter('core');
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
      if (sql.trimStart().startsWith('INSERT INTO protocol_release_consents') && !insertSeen) {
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
      db.close();
      return undefined;
    },
  } as unknown as DatabaseAdapter;
  const consents = () =>
    db
      .prepare(
        `SELECT id, scope, consent_version, consent_generation, updated_at
           FROM protocol_release_consents
          WHERE protocol = 'oauth2' AND status = 'active'
          ORDER BY id`
      )
      .all() as Array<{
      id: string;
      scope: string | null;
      consent_version: number | null;
      consent_generation: number;
      updated_at: number;
    }>;
  const insertConsent = (id: string, generation = 0) =>
    db
      .prepare(
        `INSERT INTO protocol_release_consents
           (id, tenant_id, protocol, user_id, target_id, status, scope, granted_at,
            consent_version, created_at, updated_at, consent_generation, revocation_generation)
         VALUES (?, 'tenant-a', 'oauth2', 'user-1', 'client-1', 'active', 'openid', 50,
                 2, 10, 50, ?, ?)`
      )
      .run(id, generation, generation);
  const recordRevocation = (generation: number, revokedAt = 20, keepActive = false) => {
    const existing = db
      .prepare(
        `SELECT id FROM protocol_release_consents
          WHERE tenant_id = 'tenant-a' AND protocol = 'oauth2'
            AND user_id = 'user-1' AND target_id = 'client-1'`
      )
      .get();
    if (existing) {
      db.prepare(
        `UPDATE protocol_release_consents
            SET status = ?,
                revocation_generation = ?,
                revoked_at = ?,
                updated_at = ?
          WHERE tenant_id = 'tenant-a' AND protocol = 'oauth2'
            AND user_id = 'user-1' AND target_id = 'client-1'`
      ).run(keepActive ? 'active' : 'revoked', generation, revokedAt, revokedAt);
    } else {
      db.prepare(
        `INSERT INTO protocol_release_consents
           (id, tenant_id, protocol, user_id, target_id, status,
            consent_generation, revocation_generation, revoked_at, created_at, updated_at)
         VALUES ('revoked-row', 'tenant-a', 'oauth2', 'user-1', 'client-1', 'revoked',
                 0, ?, ?, ?, ?)`
      ).run(generation, revokedAt, revokedAt, revokedAt);
    }
  };
  return { db, adapter, consents, insertConsent, recordRevocation };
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
            `INSERT INTO protocol_release_consents
               (id, tenant_id, protocol, user_id, target_id, status, scope, granted_at,
                consent_version, created_at, updated_at, consent_generation, revocation_generation)
             VALUES ('consent-concurrent', 'tenant-a', 'oauth2', 'user-1', 'client-1', 'active',
                     'openid', 90, 1, 90, 90, 0, 0)`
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
    const { adapter, consents, insertConsent, recordRevocation } = createConsentDatabase();
    insertConsent('consent-existing', 1);
    recordRevocation(2, 20, false);

    await expect(
      upsertOAuthClientConsent(adapter, { ...input, consentGeneration: 1 })
    ).rejects.toSatisfy(isOAuthClientConsentGenerationChanged);
    expect(consents()).toEqual([]);
  });

  it('does not update a consent once the generation has moved on', async () => {
    const { adapter, consents, insertConsent, recordRevocation } = createConsentDatabase();
    insertConsent('consent-existing', 1);
    recordRevocation(2, 20, true);

    await expect(
      upsertOAuthClientConsent(adapter, { ...input, consentGeneration: 1 })
    ).rejects.toSatisfy(isOAuthClientConsentGenerationChanged);
    expect(consents()).toEqual([
      expect.objectContaining({ id: 'consent-existing', consent_version: 2 }),
    ]);
  });

  it('records a consent given again under the current generation', async () => {
    const { adapter, consents, recordRevocation } = createConsentDatabase();
    recordRevocation(2, 20, false);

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
    db
      .prepare(
        `SELECT event_type AS action, payload_json
           FROM core_audit_events
          WHERE event_category = 'consent'`
      )
      .all() as Array<{
      action: string;
      payload_json: string;
    }>;

  it('writes the decision with the consent and its history in one batch', async () => {
    const { adapter, db } = withCanonicalAccount();
    await upsertOAuthClientConsent(adapter, { ...input, release, history });
    expect(
      db
        .prepare(
          `SELECT approved_json AS release_approved_json,
                  declined_json AS release_declined_json,
                  release_basis
             FROM protocol_release_consents
            WHERE protocol = 'oauth2'`
        )
        .get()
    ).toEqual({
      release_approved_json: '["name"]',
      release_declined_json: '["email"]',
      release_basis: 'user',
    });
    const [entry] = historyRows(db);
    expect(entry?.action).toBe('granted');
    const payload = JSON.parse(entry?.payload_json ?? '{}') as {
      metadata?: { release?: unknown };
    };
    expect(payload.metadata?.release).toMatchObject({
      approved: ['name'],
      declined: ['email'],
    });
  });

  it('leaves neither when a withdrawal moved the generation on', async () => {
    const { adapter, db, consents, recordRevocation } = withCanonicalAccount();
    recordRevocation(1, 10, false);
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
    expect(
      db
        .prepare(
          `SELECT approved_json AS release_approved_json
             FROM protocol_release_consents
            WHERE protocol = 'oauth2'`
        )
        .get()
    ).toEqual({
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
      sql.includes('FROM protocol_release_consents') ? consentRows : []
    );
    const tenantMetadata = queryOnlyAdapter((sql, params) =>
      sql.includes('FROM oauth_clients')
        ? (params.slice(1) as string[])
            .filter((clientId) => clientId !== 'client-94')
            .map((clientId) => ({
              client_id: clientId,
              client_name: `Name ${clientId}`,
              logo_uri: null,
              trust_policy_json: null,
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
    expect(accountCore.calls[0].sql).toContain('FROM protocol_release_consents');
    expect(accountCore.calls[0].params).toEqual(['tenant-a', 'user-1']);
    // Per chunk: oauth_clients (carrying trust_policy_json); once: tenants (sign_in_confirmation_policies_json).
    const callsTo = (table: string) =>
      tenantMetadata.calls.filter((call) => call.sql.includes(`FROM ${table}`));
    expect(callsTo('oauth_clients')).toHaveLength(2);
    expect(callsTo('tenants')).toHaveLength(1);
    expect(tenantMetadata.calls).toHaveLength(3);
    expect(tenantMetadata.calls.every((call) => call.params.length <= 91)).toBe(true);
    expect(
      tenantMetadata.calls.some((call) => call.sql.includes('protocol_release_consents'))
    ).toBe(false);
    expect(rows).toHaveLength(95);
    expect(rows[0]).toMatchObject({ id: 'consent-0', client_name: 'Name client-0' });
    expect(rows[94]).toMatchObject({ id: 'consent-94', client_name: null, logo_uri: null });
    // No trust policy, the default setting (asks): the person's decision counts.
    expect(rows[0].release_current_basis).toBeNull();
  });
});

describe('canonical consent audit history on core_audit_events', () => {
  it('accepts canonical accounts without users_core foreign keys', () => {
    const { db } = sqliteAdapter('core');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(
      `INSERT INTO core_audit_events
         (id, tenant_id, event_category, event_type, actor_type, actor_id, subject_id, subject_type,
          client_id, resource_type, resource_id, payload_json, created_at)
       VALUES ('original-history', 'tenant-a', 'consent', 'granted', 'user', 'canonical-user',
               'canonical-user', 'user', 'client-1', 'oauth_client', 'client-1', '{"kept":true}', 123)`
    );
    expect(
      db
        .prepare(
          `SELECT id, subject_id AS user_id, created_at, payload_json
             FROM core_audit_events
            WHERE id = 'original-history'`
        )
        .get()
    ).toEqual({
      id: 'original-history',
      user_id: 'canonical-user',
      created_at: 123,
      payload_json: '{"kept":true}',
    });
    expect(db.prepare("PRAGMA foreign_key_list('core_audit_events')").all()).toEqual([]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    db.close();
  });
});
