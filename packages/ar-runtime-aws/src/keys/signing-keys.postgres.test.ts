// The sealed signing-key state on a real PostgreSQL core database (all core migrations applied):
// the maintenance operations commit the key-state row and its audit row together, a second
// initialize changes nothing, rotations advance the compare-and-swap revision and reach the
// runtime ports, two independent connections racing from one revision leave exactly one commit,
// a failing audit insert rolls the key-state write back, the row holds no private key text, and a
// row whose revision was tampered with makes the reader fail closed. An in-memory data key port
// stands in for KMS. Runs only with AUTHRIM_AWS_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgresAdapter } from '@authrim/ar-lib-core';
import type { KeyStateDataKeyPort } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';
import { initializeSigningKeys, rotateSigningKeys } from '../maintenance/signing-keys';
import { createAwsKeyRuntimePorts } from './key-runtime-ports';
import { createKeyStateStore, KeyStateConflictError } from './key-state-store';
import { createKmsProbe } from './kms-probe';
import { dropTestDatabase } from '../__tests__/postgres-test-database';

const coreMigrations = new URL('../../../../migrations/core/postgresql/', import.meta.url);
const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
const TENANT = 'default';

function memoryDataKeys(): KeyStateDataKeyPort {
  const wrappedKeys = new Map<string, { key: Uint8Array; context: string }>();
  return {
    async generateDataKey(context) {
      const key = crypto.getRandomValues(new Uint8Array(32));
      const wrapped = btoa(crypto.randomUUID());
      wrappedKeys.set(wrapped, { key: key.slice(), context: JSON.stringify(context) });
      return { plaintext: key, wrapped, keyId: 'memory-key' };
    },
    async unwrapDataKey({ wrapped, keyId, context }) {
      const entry = wrappedKeys.get(wrapped);
      if (!entry || keyId !== 'memory-key' || entry.context !== JSON.stringify(context))
        throw new Error('unwrap_refused');
      return entry.key.slice();
    },
  };
}

(databaseUrl ? describe : describe.skip)('sealed signing-key state on PostgreSQL', () => {
  const databaseName = `authrim_signing_keys_${randomUUID().replaceAll('-', '')}`;
  const dataKeys = memoryDataKeys();
  let admin: Client;
  let databaseCreated = false;
  let targetUrl = '';
  let observer: Pool;
  const opened: Client[] = [];
  const adapters: PostgresAdapter[] = [];

  beforeAll(async () => {
    const url = new URL(databaseUrl ?? '');
    url.pathname = `/${databaseName}`;
    targetUrl = url.toString();
    admin = new Client({ connectionString: databaseUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    databaseCreated = true;
    const migrator = new Client({ connectionString: targetUrl });
    await migrator.connect();
    try {
      for (const filename of freshInstallMigrationFiles(await readdir(coreMigrations))) {
        // The baseline leaves search_path empty; restore it before every file, as the executor.
        await migrator.query('SET search_path TO public');
        const sql = await readFile(new URL(filename, coreMigrations), 'utf8');
        await migrator.query(renderPortableMigrationSql(sql, 'postgres'));
      }
    } finally {
      await migrator.end();
    }
    observer = new Pool({ connectionString: targetUrl, max: 1, options: '-c search_path=public' });
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled(adapters.splice(0).map((adapter) => adapter.close()));
    await Promise.allSettled(opened.splice(0).map((client) => client.end()));
    await observer?.end();
    if (admin) {
      if (databaseCreated) await dropTestDatabase(admin, databaseName, { ifExists: true });
      await admin.end();
    }
  });

  /**
   * An adapter on its own connection. `after` runs after each statement this connection executes
   * (inside an open transaction too), with that statement's SQL.
   */
  function adapterOnOwnConnection(after?: (sql: string) => Promise<void>): PostgresAdapter {
    const adapter = new PostgresAdapter({
      connectionString: targetUrl,
      clientFactory: async () => {
        const client = new Client({
          connectionString: targetUrl,
          options: '-c search_path=public',
        });
        await client.connect();
        opened.push(client);
        return {
          async query<T>(sql: string, params?: unknown[]) {
            const result = await client.query(sql, params);
            if (after) await after(sql);
            return { rows: result.rows as T[], rowCount: result.rowCount ?? result.rows.length };
          },
          async end() {
            await client.end();
          },
        };
      },
    });
    adapters.push(adapter);
    return adapter;
  }

  async function row() {
    const result = await observer.query<{ epoch_or_version: string; value_json: string }>(
      `SELECT epoch_or_version, value_json FROM core_coordination_state
        WHERE scope_id = $1 AND namespace = 'key_manager_state' AND state_key = 'current'`,
      [TENANT]
    );
    return result.rows[0];
  }

  async function audits() {
    const result = await observer.query<{
      id: string;
      event_category: string;
      event_type: string;
      severity: string;
      actor_type: string;
      reason_code: string | null;
      payload_json: string;
    }>(
      `SELECT id, event_category, event_type, severity, actor_type, reason_code, payload_json
         FROM core_audit_events WHERE tenant_id = $1 AND event_category = 'signing_key'
        ORDER BY created_at, id`,
      [TENANT]
    );
    return result.rows;
  }

  function ports() {
    // A fresh reader each time, so nothing is served from an earlier cache.
    return createAwsKeyRuntimePorts({
      store: createKeyStateStore(adapterOnOwnConnection()),
      dataKeys,
    });
  }

  let now = 1_800_000_000_000;
  const tick = () => (now += 60_000);

  it('refuses to rotate before any key state exists, and an unknown tenant', async () => {
    const adapter = adapterOnOwnConnection();
    await expect(
      rotateSigningKeys({ adapter, dataKeys, tenantId: TENANT, now: tick(), mode: 'routine' })
    ).rejects.toThrow('aws_signing_keys_not_initialized');
    await expect(
      initializeSigningKeys({ adapter, dataKeys, tenantId: 'missing-tenant', now: tick() })
    ).rejects.toThrow('aws_signing_keys_tenant_not_found');
    expect(await row()).toBeUndefined();
    expect(await audits()).toEqual([]);
  });

  it('initializes revision 1 with its audit row in the same commit', async () => {
    const result = await initializeSigningKeys({
      adapter: adapterOnOwnConnection(),
      dataKeys,
      tenantId: TENANT,
      now: tick(),
    });
    expect(result).toMatchObject({ changed: true, previousRevision: null, revision: 1 });
    expect(result.created.map((item) => item.purpose).sort()).toEqual(
      ['oidcEs256', 'oidcPs256', 'requestObjectEnc', 'rsa'].sort()
    );
    const stored = await row();
    expect(Number(stored.epoch_or_version)).toBe(1);
    expect((JSON.parse(stored.value_json) as { revision: number }).revision).toBe(1);
    const [audit, ...more] = await audits();
    expect(more).toEqual([]);
    expect(audit).toMatchObject({
      event_category: 'signing_key',
      event_type: 'signing_keys.initialize',
      actor_type: 'maintenance',
    });
    expect(JSON.parse(audit.payload_json)).toMatchObject({
      tenantId: TENANT,
      operation: 'initialize',
      previousRevision: null,
      revision: 1,
      created: result.created,
    });
    expect(audit.payload_json).not.toMatch(/PRIVATE KEY|privatePEM|"d":/u);
  });

  it('does nothing on a second initialize', async () => {
    const before = await row();
    const result = await initializeSigningKeys({
      adapter: adapterOnOwnConnection(),
      dataKeys,
      tenantId: TENANT,
      now: tick(),
    });
    expect(result).toEqual({
      tenantId: TENANT,
      changed: false,
      previousRevision: 1,
      revision: 1,
      created: [],
    });
    expect(await row()).toEqual(before);
    expect(await audits()).toHaveLength(1);
  });

  it('stores no private key text in the row', async () => {
    const stored = await row();
    expect(stored.value_json).not.toMatch(/PRIVATE KEY|BEGIN|privatePEM/u);
    expect(Object.keys(JSON.parse(stored.value_json) as object).sort()).toEqual(
      [
        'algorithm',
        'ciphertext',
        'digest',
        'iv',
        'keyId',
        'kind',
        'revision',
        'tenantId',
        'version',
        'wrappedDataKey',
      ].sort()
    );
  });

  it('rotates routinely: revision 2, the new key served, both keys published', async () => {
    const previous = await ports().getSigningKey({ tenantId: TENANT, algorithm: 'RS256' });
    const result = await rotateSigningKeys({
      adapter: adapterOnOwnConnection(),
      dataKeys,
      tenantId: TENANT,
      now: tick(),
      mode: 'routine',
    });
    expect(result).toMatchObject({ previousRevision: 1, revision: 2, mode: 'routine' });
    const rsa = result.rotated.find((item) => item.purpose === 'rsa');
    expect(rsa?.previousKid).toBe(previous?.kid);
    expect(Number((await row()).epoch_or_version)).toBe(2);
    const reader = ports();
    const active = await reader.getSigningKey({ tenantId: TENANT, algorithm: 'RS256' });
    expect(active).toMatchObject({ kid: rsa?.newKid, revision: '2' });
    const jwks = await reader.getPublicKeys({ tenantId: TENANT, set: 'oidc' });
    expect(jwks.keys.map((key) => key.kid)).toEqual(
      expect.arrayContaining([rsa?.newKid, rsa?.previousKid])
    );
    // The overlapping key still verifies.
    await expect(
      reader.getSigningKey({ tenantId: TENANT, algorithm: 'RS256', kid: rsa?.previousKid ?? '' })
    ).resolves.toMatchObject({ kid: rsa?.previousKid });
    const audit = (await audits()).at(-1);
    expect(audit).toMatchObject({
      event_type: 'signing_keys.rotate.routine',
      severity: 'warning',
      reason_code: 'routine',
    });
  });

  it('rotates in an emergency: the previous key is revoked and unpublished', async () => {
    const result = await rotateSigningKeys({
      adapter: adapterOnOwnConnection(),
      dataKeys,
      tenantId: TENANT,
      now: tick(),
      mode: 'emergency',
      purposes: ['rsa'],
      reason: 'suspected exposure',
    });
    expect(result).toMatchObject({ previousRevision: 2, revision: 3 });
    const [rsa] = result.rotated;
    const reader = ports();
    const jwks = await reader.getPublicKeys({ tenantId: TENANT, set: 'oidc' });
    const kids = jwks.keys.map((key) => key.kid);
    expect(kids).toContain(rsa.newKid);
    expect(kids).not.toContain(rsa.previousKid);
    await expect(
      reader.getSigningKey({ tenantId: TENANT, algorithm: 'RS256', kid: rsa.previousKid ?? '' })
    ).resolves.toBeNull();
    const audit = (await audits()).at(-1);
    expect(audit).toMatchObject({
      event_type: 'signing_keys.rotate.emergency',
      severity: 'critical',
      reason_code: 'emergency',
    });
    expect(JSON.parse(audit?.payload_json ?? '{}')).toMatchObject({
      mode: 'emergency',
      reason: 'suspected exposure',
      previousRevision: 2,
      revision: 3,
    });
  });

  it('probes KMS over the stored sealed row, and fails when the data key cannot be opened', async () => {
    const stored = await row();
    const wrapped = (JSON.parse(stored.value_json) as { wrappedDataKey: string }).wrappedDataKey;
    const calls: { wrapped: string; context: Record<string, string> }[] = [];
    const probe = createKmsProbe({
      store: createKeyStateStore(adapterOnOwnConnection()),
      dataKeys: {
        generateDataKey: (context) => dataKeys.generateDataKey(context),
        unwrapDataKey: (input) => {
          calls.push({ wrapped: input.wrapped, context: input.context });
          return dataKeys.unwrapDataKey(input);
        },
      },
    });
    await expect(probe.probe(TENANT)).resolves.toBeUndefined();
    expect(calls).toEqual([
      { wrapped, context: { purpose: 'authrim-key-manager-state', tenant: TENANT } },
    ]);
    // A tenant without a row, and a KMS that refuses the stored key.
    await expect(probe.probe('missing-tenant')).rejects.toThrow('signing_keys_unavailable');
    const refusing = createKmsProbe({
      store: createKeyStateStore(adapterOnOwnConnection()),
      dataKeys: {
        generateDataKey: (context) => dataKeys.generateDataKey(context),
        unwrapDataKey: async () => {
          throw new Error('AccessDeniedException');
        },
      },
    });
    await expect(refusing.probe(TENANT)).rejects.toThrow('signing_keys_unavailable');
  });

  it('lets exactly one of two connections racing from one revision commit', async () => {
    const auditsBefore = (await audits()).length;
    const revisionBefore = Number((await row()).epoch_or_version);
    let updated!: () => void;
    const aUpdated = new Promise<void>((resolve) => {
      updated = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const adapterA = adapterOnOwnConnection(async (sql) => {
      if (!/^UPDATE core_coordination_state/u.test(sql.trim())) return;
      updated();
      await gate;
    });
    const adapterB = adapterOnOwnConnection();
    try {
      const first = rotateSigningKeys({
        adapter: adapterA,
        dataKeys,
        tenantId: TENANT,
        now: tick(),
        mode: 'routine',
        purposes: ['oidcEs256'],
      });
      // A holds the row lock of its uncommitted update; B read the same (committed) revision.
      await aUpdated;
      const second = rotateSigningKeys({
        adapter: adapterB,
        dataKeys,
        tenantId: TENANT,
        now: tick(),
        mode: 'routine',
        purposes: ['oidcEs256'],
      });
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const waiting = await observer.query<{ n: string }>(
          `SELECT COUNT(*) AS n FROM pg_stat_activity
            WHERE datname = $1 AND wait_event_type = 'Lock'`,
          [databaseName]
        );
        if (Number(waiting.rows[0]?.n ?? 0) >= 1) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      release();
      const [a, b] = await Promise.allSettled([first, second]);
      expect(a.status).toBe('fulfilled');
      expect(b.status).toBe('rejected');
      expect((b as PromiseRejectedResult).reason).toBeInstanceOf(KeyStateConflictError);
      expect(Number((await row()).epoch_or_version)).toBe(revisionBefore + 1);
      expect(await audits()).toHaveLength(auditsBefore + 1);
    } finally {
      release();
    }
  }, 60_000);

  it('rolls the key-state write back when its audit insert fails', async () => {
    const before = await row();
    const auditsBefore = await audits();
    // The audit row's id is already taken: the audit insert fails inside the batch.
    const takenId = auditsBefore[0].id;
    const failure = rotateSigningKeys({
      adapter: adapterOnOwnConnection(),
      dataKeys,
      tenantId: TENANT,
      now: tick(),
      mode: 'routine',
      purposes: ['oidcPs256'],
      id: () => takenId,
    });
    await expect(failure).rejects.toThrow();
    await expect(failure).rejects.not.toBeInstanceOf(KeyStateConflictError);
    expect(await row()).toEqual(before);
    expect(await audits()).toEqual(auditsBefore);
  });

  it('fails closed when the row revision was tampered with', async () => {
    await observer.query(
      `UPDATE core_coordination_state SET epoch_or_version = epoch_or_version + 5
        WHERE scope_id = $1 AND namespace = 'key_manager_state' AND state_key = 'current'`,
      [TENANT]
    );
    await expect(ports().getSigningKey({ tenantId: TENANT, algorithm: 'RS256' })).rejects.toThrow(
      'key_state_row_mismatch'
    );
    await expect(
      initializeSigningKeys({
        adapter: adapterOnOwnConnection(),
        dataKeys,
        tenantId: TENANT,
        now: tick(),
      })
    ).rejects.toThrow('key_state_row_mismatch');
  });
});
