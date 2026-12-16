import { describe, expect, it } from 'vitest';
import {
  IETF_TSL_FORMAT,
  bitOrderForFormat,
  decodeStatusListBytes,
  encodeStatusListBytes,
  readStatusEntry,
} from '../status-list-codec';
import {
  transitionCredentialStatus,
  type CredentialStatusTransitionAudit,
} from '../credential-status-transition';
import { createStatusTestDb, type StatusTestDb } from './status-test-db';

const TENANT = 'tenant-1';
const NOW = 1_800_000_000_123;

const audit = (id = 'evt-1:c1', extra: Partial<CredentialStatusTransitionAudit> = {}) => ({
  id,
  eventType: 'credential.revoked',
  actorType: 'system',
  actorId: null,
  reasonCode: 'policy_revoked',
  payload: { policy_revision: 4 },
  ...extra,
});

async function setup(engine: 'd1' | 'postgres', withList: boolean): Promise<StatusTestDb> {
  const db = createStatusTestDb({ engine });
  const encoded = await encodeStatusListBytes(new Uint8Array(16), IETF_TSL_FORMAT);
  db.sqlite
    .prepare(
      `INSERT INTO status_lists (internal_id, public_id, tenant_id, purpose, encoded_list,
         capacity, format, bits) VALUES ('list-1-internal', 'list-1', ?, 'revocation', ?, 64, ?, 2)`
    )
    .run(TENANT, encoded, IETF_TSL_FORMAT);
  for (const id of ['c1', 'c2']) {
    db.sqlite
      .prepare(
        `INSERT INTO issued_credentials (internal_id, public_id, tenant_id, user_id, credential_type,
           format, claims, status, status_list_id, status_list_internal_id, status_list_index,
           created_at, updated_at) VALUES (?, ?, ?, 'user-1', 'vct', 'dc+sd-jwt', '{}', 'active', ?, ?, ?, 1, 1)`
      )
      .run(
        `${id}-internal`,
        id,
        TENANT,
        withList ? 'list-1' : null,
        withList ? 'list-1-internal' : null,
        withList ? (id === 'c1' ? 3 : 4) : null
      );
  }
  return db;
}

const auditRows = (db: StatusTestDb) =>
  db.sqlite.prepare('SELECT * FROM core_audit_events ORDER BY id').all() as Record<
    string,
    unknown
  >[];
const status = (db: StatusTestDb, id: string) =>
  (
    db.sqlite.prepare('SELECT status FROM issued_credentials WHERE public_id = ?').get(id) as {
      status: string;
    }
  ).status;
async function bit(db: StatusTestDb, index: number): Promise<number> {
  const row = db.sqlite
    .prepare("SELECT encoded_list FROM status_lists WHERE public_id = 'list-1'")
    .get() as { encoded_list: string };
  const bytes = await decodeStatusListBytes(row.encoded_list, IETF_TSL_FORMAT);
  return readStatusEntry(bytes, index, 2, bitOrderForFormat(IETF_TSL_FORMAT));
}
const listVersion = (db: StatusTestDb) =>
  (
    db.sqlite.prepare("SELECT version FROM status_lists WHERE public_id = 'list-1'").get() as {
      version: number;
    }
  ).version;

const revoke = (db: StatusTestDb, a?: CredentialStatusTransitionAudit, id = 'c1') =>
  transitionCredentialStatus(db.adapter, {
    tenantId: TENANT,
    credentialId: id,
    from: ['active'],
    to: 'revoked',
    reason: 'policy',
    now: NOW,
    audit: a,
  });

describe.each([
  ['d1', true],
  ['d1', false],
  ['postgres', true],
  ['postgres', false],
] as const)('transition audit (%s, status list: %s)', (engine, withList) => {
  it('writes exactly one audit row in the same unit as the change', async () => {
    const db = await setup(engine, withList);
    expect(await revoke(db, audit())).toEqual({ outcome: 'changed', previous: 'active' });
    expect(status(db, 'c1')).toBe('revoked');
    if (withList) expect(await bit(db, 3)).toBe(1);
    const rows = auditRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'evt-1:c1',
      tenant_id: TENANT,
      event_category: 'credential_status',
      event_type: 'credential.revoked',
      result: 'success',
      actor_type: 'system',
      actor_id: null,
      resource_type: 'issued_credential',
      resource_id: 'c1',
      reason_code: 'policy_revoked',
      payload_json: '{"policy_revision":4}',
      event_at: NOW,
      created_at: NOW,
    });
    if (engine === 'd1') {
      expect(db.batchOptions.at(-1)).toEqual({ retry: false });
    }
  });

  it('a re-run after the committed unit is unchanged and adds no duplicate', async () => {
    const db = await setup(engine, withList);
    await revoke(db, audit());
    expect(await revoke(db, audit())).toEqual({ outcome: 'unchanged' });
    expect(auditRows(db)).toHaveLength(1);
  });

  it('writes nothing for not_found, not_allowed and unchanged', async () => {
    const db = await setup(engine, withList);
    expect(await revoke(db, audit('a'), 'missing')).toEqual({ outcome: 'not_found' });
    expect(
      await transitionCredentialStatus(db.adapter, {
        tenantId: TENANT,
        credentialId: 'c1',
        from: ['suspended'],
        to: 'suspended',
        audit: audit('b'),
      })
    ).toEqual({ outcome: 'not_allowed', current: 'active' });
    expect(
      await transitionCredentialStatus(db.adapter, {
        tenantId: TENANT,
        credentialId: 'c1',
        from: ['active'],
        to: 'active',
        audit: audit('c'),
      })
    ).toEqual({ outcome: 'unchanged' });
    expect(auditRows(db)).toHaveLength(0);
  });

  it('a losing CAS writes no audit row; the retry that finds the change done is unchanged', async () => {
    const db = await setup(engine, withList);
    let raced = false;
    const original = db.adapter.batch.bind(db.adapter);
    const originalTx = db.adapter.transaction.bind(db.adapter);
    const race = async () => {
      if (raced) return;
      raced = true;
      // Another writer commits the same transition between the read and the unit.
      await transitionCredentialStatus(db.adapter, {
        tenantId: TENANT,
        credentialId: 'c1',
        from: ['active'],
        to: 'revoked',
        audit: audit('other-writer'),
      });
    };
    db.adapter.batch = async (statements, options) => {
      await race();
      return original(statements, options);
    };
    db.adapter.transaction = (async (fn: never) => {
      await race();
      return originalTx(fn);
    }) as never;
    expect(await revoke(db, audit('mine'))).toEqual({ outcome: 'unchanged' });
    expect(auditRows(db).map((row) => row.id)).toEqual(['other-writer']);
  });

  it('losing a race on another credential of the list retries and still writes one row', async () => {
    if (!withList) return;
    const db = await setup(engine, withList);
    let raced = false;
    const original = db.adapter.batch.bind(db.adapter);
    const originalTx = db.adapter.transaction.bind(db.adapter);
    const race = async () => {
      if (raced) return;
      raced = true;
      await revoke(db, audit('c2-evt'), 'c2');
    };
    db.adapter.batch = async (statements, options) => {
      await race();
      return original(statements, options);
    };
    db.adapter.transaction = (async (fn: never) => {
      await race();
      return originalTx(fn);
    }) as never;
    expect(await revoke(db, audit('c1-evt'))).toEqual({ outcome: 'changed', previous: 'active' });
    expect(auditRows(db).map((row) => row.id)).toEqual(['c1-evt', 'c2-evt']);
    expect(await bit(db, 3)).toBe(1);
    expect(await bit(db, 4)).toBe(1);
  });

  it('rolls everything back when the audit insert fails (CHECK on payload_json)', async () => {
    const db = await setup(engine, withList);
    await expect(
      revoke(db, audit('bad', { payload: [] as unknown as Record<string, unknown> }))
    ).rejects.toThrow();
    expect(status(db, 'c1')).toBe('active');
    if (withList) {
      expect(await bit(db, 3)).toBe(0);
      expect(listVersion(db)).toBe(0);
    }
    expect(auditRows(db)).toHaveLength(0);
  });

  it('an audit id already used by a different transition fails closed: not revoked, error thrown', async () => {
    const db = await setup(engine, withList);
    await revoke(db, audit('shared-id'), 'c2');
    await expect(revoke(db, audit('shared-id'), 'c1')).rejects.toThrow(/UNIQUE|constraint/i);
    expect(status(db, 'c1')).toBe('active');
    if (withList) expect(await bit(db, 3)).toBe(0);
    expect(auditRows(db)).toHaveLength(1);
  });

  it('behaves as before without audit', async () => {
    const db = await setup(engine, withList);
    expect(await revoke(db)).toEqual({ outcome: 'changed', previous: 'active' });
    expect(auditRows(db)).toHaveLength(0);
    expect(db.batchOptions.every((o) => o === undefined)).toBe(true);
  });
});
