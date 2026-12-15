// K1 on a real PostgreSQL with the pii migration stream and two connections: a PII writer's
// anchor upsert and the deletion's freeze (F2) serialise on the `account_pii_records` row lock.
//   (iv)   the writer holds the lock first: F2 waits, the writer commits, its row stays for the
//          erasure to read;
//   (v)    F2 holds the lock first: the writer waits, re-evaluates against `erasing`, its anchor
//          computes version 0, the CHECK fails and nothing of the batch is committed;
//   (vi)   the bridge's linked-identity create (the real writer) under (v);
//   (vii)  a sign-in screen response (the writer's statement shape) under (v);
//   (xiii) the audit anonymization map (the real service) under (v);
//   and the external-IdP provisioning link (provisioning-external-identity): written with its
//   anchor, kept on a replay, refused under (v).
// Runs only with AUTHRIM_AWS_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { PostgresAdapter } from '../../../ar-lib-core/src/db/adapters/postgres-adapter';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import {
  AnonymizationService,
  ensureActiveAccountPiiAnchorStatement,
  executeWithActiveAccountPiiAnchor,
} from '@authrim/ar-lib-core';
import { createLinkedIdentity } from '../../../ar-bridge/src/services/linked-identity-store';
import { writeExternalIdentityAuthority } from '../../../ar-management/src/auth-account-provisioning-entrypoint';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';
import { dropTestDatabase } from '../__tests__/postgres-test-database';

const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
const TENANT = 'tenant-a';
const NOW = 1_700_000_000_000;

/** F2 of the deletion's PII freeze (spec §F): the anchor row lock, `active` → `erasing`. */
const F2_SQL = `INSERT INTO account_pii_records (
    tenant_id, account_id, user_id, subject_id, lifecycle_state, claims_json,
    custom_attributes_json, version, created_at, updated_at
  ) VALUES ($1, $2, $3, $4, 'erasing', '{}', '{}', 1, $5, $6)
  ON CONFLICT (tenant_id, account_id) DO UPDATE SET
    lifecycle_state = CASE WHEN account_pii_records.lifecycle_state = 'active'
      THEN 'erasing' ELSE account_pii_records.lifecycle_state END,
    version = account_pii_records.version + 1,
    updated_at = excluded.updated_at`;

function f2Params(userId: string): unknown[] {
  return [TENANT, `account:${userId}`, userId, `subject:${userId}`, NOW + 1, NOW + 1];
}

/** `?` placeholders → `$n`, for the statements the holding connection runs by hand. */
function numbered(sql: string): string {
  let index = 0;
  return sql.replace(/\?/gu, () => `$${++index}`);
}

function linkedIdentityInsert(userId: string, id: string) {
  return {
    sql: `INSERT INTO linked_identities (
        id, tenant_id, user_id, provider_id, provider_user_id, provider_email, email_verified,
        access_token_encrypted, refresh_token_encrypted, token_expires_at, raw_claims,
        profile_data, linked_at, last_login_at, updated_at, account_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    params: [
      id,
      TENANT,
      userId,
      'provider-a',
      `subject-${id}`,
      null,
      0,
      'enc-access',
      null,
      null,
      '{}',
      null,
      NOW,
      NOW,
      NOW,
      `account:${userId}`,
    ],
  };
}

/** The sign-in screen response insert (login-runtime-flow.ts writeRuntimeScreenResponse). */
function screenResponseInsert(userId: string, id: string) {
  const accountId = `account:${userId}`;
  return {
    sql: `INSERT INTO screen_responses (
        id, tenant_id, user_id, screen_id, screen_key, flow_id, flow_version_id, interaction_id,
        step_id, answers_json, created_at, updated_at, account_id
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      FROM (SELECT 1) AS guard
       WHERE NOT EXISTS (
         SELECT 1 FROM pii_erasure_tombstones
          WHERE tenant_id = ?
            AND erasure_kind IN ('tombstone', 'account_marker', 'guest_marker')
            AND (user_id = ? OR account_id = ?)
       ) AND NOT EXISTS (
         SELECT 1 FROM account_pii_records
          WHERE tenant_id = ? AND account_id = ? AND lifecycle_state <> 'active'
       )
      ON CONFLICT (id) DO UPDATE SET answers_json = excluded.answers_json,
        updated_at = excluded.updated_at
      WHERE screen_responses.tenant_id = excluded.tenant_id
        AND screen_responses.user_id = excluded.user_id`,
    params: [
      id,
      TENANT,
      userId,
      'screen-1',
      'profile',
      'flow-1',
      'flow-version-1',
      'interaction-1',
      'step-1',
      '{"survey":"web"}',
      NOW,
      NOW,
      accountId,
      TENANT,
      userId,
      accountId,
      TENANT,
      accountId,
    ],
  };
}

(databaseUrl ? describe : describe.skip)('PII freeze vs anchored PII writers on PostgreSQL', () => {
  const name = `aws_pii_freeze_${randomUUID().replaceAll('-', '')}`;
  let admin: Client;
  let created = false;
  let holder: Client;
  let writer: PostgresAdapter;

  function dbUrl(): string {
    const url = new URL(databaseUrl ?? '');
    url.pathname = `/${name}`;
    return url.toString();
  }

  async function seedActiveAccount(userId: string): Promise<void> {
    await holder.query(
      `INSERT INTO account_pii_records
         (tenant_id, account_id, user_id, subject_id, lifecycle_state, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'active', $5, $5)`,
      [TENANT, `account:${userId}`, userId, `subject:${userId}`, NOW]
    );
  }

  async function anchor(userId: string): Promise<{ lifecycle_state: string; version: string }> {
    const { rows } = await holder.query<{ lifecycle_state: string; version: string }>(
      `SELECT lifecycle_state, CAST(version AS TEXT) AS version FROM account_pii_records
        WHERE tenant_id = $1 AND user_id = $2`,
      [TENANT, userId]
    );
    return rows[0];
  }

  async function count(table: string, userId: string): Promise<number> {
    const { rows } = await holder.query<{ n: string }>(
      `SELECT CAST(COUNT(*) AS TEXT) AS n FROM ${table} WHERE tenant_id = $1 AND user_id = $2`,
      [TENANT, userId]
    );
    return Number(rows[0].n);
  }

  /** Waits until the other connection is blocked on a row lock in this database. */
  async function untilBlocked(): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const { rows } = await admin.query<{ n: string }>(
        `SELECT CAST(COUNT(*) AS TEXT) AS n FROM pg_stat_activity
          WHERE datname = $1 AND wait_event_type = 'Lock'`,
        [name]
      );
      if (Number(rows[0].n) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('the second connection never waited on the anchor row lock');
  }

  /** F2 committed by the holding connection while `write` waits on the anchor row (case v). */
  async function freezeFirst(userId: string, write: () => Promise<unknown>): Promise<unknown> {
    await holder.query('BEGIN');
    try {
      await holder.query(F2_SQL, f2Params(userId));
      const pending = write().then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      );
      await untilBlocked();
      await holder.query('COMMIT');
      return await pending;
    } catch (error) {
      await holder.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }

  beforeAll(async () => {
    admin = new Client({ connectionString: databaseUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${name}"`);
    created = true;
    holder = new Client({ connectionString: dbUrl() });
    await holder.connect();
    const directory = new URL('../../../../migrations/pii/postgresql/', import.meta.url);
    for (const file of freshInstallMigrationFiles(await readdir(directory))) {
      await holder.query('SET search_path TO public');
      await holder.query(
        renderPortableMigrationSql(await readFile(new URL(file, directory), 'utf8'), 'postgres')
      );
    }
    await holder.query('SET search_path TO public');
    writer = new PostgresAdapter({ connectionString: dbUrl(), partition: 'pii' });
  });

  afterAll(async () => {
    await writer?.close();
    await holder?.end();
    if (created) await dropTestDatabase(admin, name);
    await admin?.end();
  });

  it('(iv) lets a writer that holds the anchor first commit before the freeze', async () => {
    const userId = 'user-iv';
    await seedActiveAccount(userId);
    const anchorStatement = ensureActiveAccountPiiAnchorStatement({
      tenantId: TENANT,
      userId,
      now: NOW,
    });
    const link = linkedIdentityInsert(userId, 'link-iv');

    await holder.query('BEGIN');
    await holder.query(numbered(anchorStatement.sql), anchorStatement.params);
    await holder.query(numbered(link.sql), link.params);
    const freeze = writer.execute(F2_SQL.replace(/\$\d+/gu, '?'), f2Params(userId));
    await untilBlocked();
    await holder.query('COMMIT');
    await freeze;

    // The writer's row is committed before F, so the erasure (R, after F) reads and erases it.
    expect(await count('linked_identities', userId)).toBe(1);
    expect(await anchor(userId)).toEqual({ lifecycle_state: 'erasing', version: '3' });
  });

  it('(v) refuses a writer that waits behind the freeze with a CHECK error, committing nothing', async () => {
    const userId = 'user-v';
    await seedActiveAccount(userId);

    const outcome = await freezeFirst(userId, () =>
      executeWithActiveAccountPiiAnchor(writer, { tenantId: TENANT, userId, now: NOW }, [
        linkedIdentityInsert(userId, 'link-v'),
      ])
    );

    expect(outcome).toEqual({ error: new Error('account_pii_erasure_mutation_blocked') });
    expect(await count('linked_identities', userId)).toBe(0);
    expect(await anchor(userId)).toEqual({ lifecycle_state: 'erasing', version: '2' });
  });

  it('(vi) refuses the bridge linked-identity create behind the freeze', async () => {
    const userId = 'user-vi';
    await seedActiveAccount(userId);
    const env = {
      // 64 random hex characters.
      RP_TOKEN_ENCRYPTION_KEY: `${randomUUID()}${randomUUID()}`.replaceAll('-', ''),
    } as never;
    const params = {
      tenantId: TENANT,
      userId,
      providerId: 'provider-a',
      providerUserId: 'provider-subject-vi',
      tokens: { access_token: 'access-token', token_type: 'Bearer' },
    };

    // Before the freeze the link is written with its anchor.
    await createLinkedIdentity(env, { ...params, providerUserId: 'before' }, writer);
    expect(await count('linked_identities', userId)).toBe(1);

    const outcome = await freezeFirst(userId, () => createLinkedIdentity(env, params, writer));

    expect(outcome).toEqual({ error: new Error('account_pii_erasure_mutation_blocked') });
    expect(await count('linked_identities', userId)).toBe(1);
    expect((await anchor(userId)).lifecycle_state).toBe('erasing');
  });

  it('(vii) refuses a screen response behind the freeze', async () => {
    const userId = 'user-vii';
    await seedActiveAccount(userId);
    const write = (id: string) =>
      executeWithActiveAccountPiiAnchor(writer, { tenantId: TENANT, userId, now: NOW }, [
        screenResponseInsert(userId, id),
      ]);

    await write('screen-before');
    expect(await count('screen_responses', userId)).toBe(1);

    const outcome = await freezeFirst(userId, () => write('screen-after'));

    expect(outcome).toEqual({ error: new Error('account_pii_erasure_mutation_blocked') });
    expect(await count('screen_responses', userId)).toBe(1);
  });

  it('writes the external-IdP provisioning link with its anchor and refuses it behind the freeze', async () => {
    const userId = 'user-provisioning';
    await seedActiveAccount(userId);
    const write = (id: string, providerUserId: string) =>
      writeExternalIdentityAuthority({
        tenantPii: writer,
        tenantId: TENANT,
        userId,
        identity: {
          id,
          providerId: 'provider-a',
          providerUserId,
          providerEmail: 'person@example.com',
          emailVerified: true,
          accessTokenEncrypted: 'encrypted-access-token',
          refreshTokenEncrypted: null,
          tokenExpiresAt: null,
          rawClaimsJson: '{}',
          profileDataEncrypted: null,
        } as never,
      });

    await write('provisioned-link', 'provider-user-1');
    // A replay of the same link keeps the one row (ON CONFLICT (id) DO NOTHING on PostgreSQL).
    await write('provisioned-link', 'provider-user-1');
    expect(await count('linked_identities', userId)).toBe(1);

    const outcome = await freezeFirst(userId, () => write('late-link', 'provider-user-2'));

    expect((outcome as { error?: Error }).error?.name).toBe('CanonicalAccountRemovedError');
    expect(await count('linked_identities', userId)).toBe(1);
  });

  it('(xiii) creates no anonymization mapping behind the freeze', async () => {
    const userId = 'user-xiii';
    await seedActiveAccount(userId);
    const service = new AnonymizationService(writer);
    const mappings = async () => {
      const { rows } = await holder.query<{ n: string }>(
        `SELECT CAST(COUNT(*) AS TEXT) AS n FROM pii_erasure_tombstones
          WHERE tenant_id = $1 AND user_id = $2 AND erasure_kind = 'anonymization_map'`,
        [TENANT, userId]
      );
      return Number(rows[0].n);
    };

    const outcome = await freezeFirst(userId, () =>
      service.getAnonymizedUserIdUnlessErased(TENANT, userId)
    );

    expect(outcome).toEqual({ value: null });
    expect(await mappings()).toBe(0);
    await expect(service.getAnonymizedUserId(TENANT, userId)).rejects.toThrow(
      'audit_subject_erased'
    );
    expect(await mappings()).toBe(0);

    // An active account gets its mapping, with its anchor.
    const other = 'user-xiii-active';
    await seedActiveAccount(other);
    await expect(service.getAnonymizedUserIdUnlessErased(TENANT, other)).resolves.toEqual(
      expect.any(String)
    );
  });
});
