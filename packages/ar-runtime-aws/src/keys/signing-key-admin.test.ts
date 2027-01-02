import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { SigningKeyAdminConflictError, type DatabaseAdapter } from '@authrim/ar-lib-core';
import { openKeyManagerState } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { memoryKms } from '../__tests__/fresh-tenant-fixture';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
import { createKeyStateStore } from './key-state-store';
import { createAwsSigningKeyAdmin } from './signing-key-admin';
import { initializeSigningKeys } from './signing-key-seed';

const REPO_ROOT = resolve(import.meta.dirname, '../../../..');
const TENANT = 'default';
const START = 1_800_000_000_000;

const { port: dataKeys } = memoryKms();
let db: ReturnType<typeof openSqlite>;
let core: DatabaseAdapter;
let clock: number;

beforeEach(() => {
  db = openSqlite();
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/core/d1/'))) db.exec(sql);
  core = sqliteAdapter(db);
  clock = START;
});

const keyAdmin = (adapter: DatabaseAdapter = core) =>
  createAwsSigningKeyAdmin({ core: adapter, dataKeys, now: () => ++clock });
const seed = () => initializeSigningKeys({ adapter: core, dataKeys, tenantId: TENANT, now: clock });

async function snapshot() {
  const row = await createKeyStateStore(core).read(TENANT);
  if (!row) throw new Error('no key state');
  return (await openKeyManagerState({ tenantId: TENANT, envelope: row.envelope, dataKeys }))
    .snapshot;
}

const audits = () =>
  db
    .prepare(
      `SELECT event_type, actor_type, actor_id, severity, reason_code, payload_json
         FROM core_audit_events WHERE event_category = 'signing_key' ORDER BY event_at`
    )
    .all() as Array<Record<string, string | null>>;

const others = async () => {
  const state = await snapshot();
  return [state.oidcEs256, state.oidcPs256, state.requestObjectEnc];
};

describe('createAwsSigningKeyAdmin', () => {
  it('answers an empty status for a tenant without key state, and makes none', async () => {
    expect(await keyAdmin().getStatus({ tenantId: TENANT })).toEqual({
      keys: [],
      activeKeyId: null,
      lastRotation: null,
    });
    expect(await createKeyStateStore(core).read(TENANT)).toBeNull();
    await expect(keyAdmin().rotate({ tenantId: TENANT })).rejects.toThrow(
      'aws_signing_keys_not_initialized'
    );
    expect(audits()).toEqual([]);
  });

  it('reports the RS256 keys without their private halves', async () => {
    await seed();
    const state = await snapshot();
    const status = await keyAdmin().getStatus({ tenantId: TENANT });

    expect(status.activeKeyId).toBe(state.rsa.activeKeyId);
    expect(status.lastRotation).toBe(START);
    expect(status.keys).toEqual([
      { kid: state.rsa.activeKeyId, status: 'active', createdAt: START },
    ]);
    expect(JSON.stringify(status)).not.toContain('PRIVATE KEY');
  });

  it('rotates the RS256 key alone and names the administrator in the Core audit row', async () => {
    await seed();
    const before = await snapshot();
    const untouched = await others();

    const { kid } = await keyAdmin().rotate({ tenantId: TENANT, actorId: 'admin-1' });

    const status = await keyAdmin().getStatus({ tenantId: TENANT });
    expect(status.activeKeyId).toBe(kid);
    expect(status.keys.map((key) => [key.kid, key.status])).toEqual([
      [before.rsa.activeKeyId, 'overlap'],
      [kid, 'active'],
    ]);
    expect(await others()).toEqual(untouched);
    expect(audits().at(-1)).toMatchObject({
      event_type: 'signing_keys.rotate.routine',
      actor_type: 'admin',
      actor_id: 'admin-1',
      severity: 'warning',
    });
  });

  it('revokes the previous key on an emergency rotation, with a reason the KeyManager takes', async () => {
    await seed();
    const previous = (await snapshot()).rsa.activeKeyId;
    // Longer than the maintenance action's limit, and over two lines.
    const reason = `Leaked in a support bundle.\n${'x'.repeat(400)}`;

    const result = await keyAdmin().emergencyRotate({ tenantId: TENANT, reason });

    expect(result.oldKid).toBe(previous);
    const status = await keyAdmin().getStatus({ tenantId: TENANT });
    expect(status.activeKeyId).toBe(result.newKid);
    expect(status.keys.find((key) => key.kid === previous)).toMatchObject({
      status: 'revoked',
      revokedReason: reason,
    });
    expect(audits().at(-1)).toMatchObject({
      event_type: 'signing_keys.rotate.emergency',
      actor_type: 'admin',
      actor_id: 'admin-api',
      severity: 'critical',
    });
  });

  it('answers a conflict, writing nothing, when the state changed under the rotation', async () => {
    await seed();
    let raced = false;
    const racing: DatabaseAdapter = {
      ...core,
      queryOne: (async (sql: string, params?: unknown[]) => {
        const row = await core.queryOne(sql, params);
        // Another rotation commits right after this one read the row.
        if (!raced && sql.includes('core_coordination_state')) {
          raced = true;
          await keyAdmin().rotate({ tenantId: TENANT });
        }
        return row;
      }) as DatabaseAdapter['queryOne'],
    };

    await expect(keyAdmin(racing).rotate({ tenantId: TENANT })).rejects.toBeInstanceOf(
      SigningKeyAdminConflictError
    );
    expect((await snapshot()).rsa.keys).toHaveLength(2);
    expect(audits().filter((row) => row.event_type === 'signing_keys.rotate.routine')).toHaveLength(
      1
    );
  });
});
