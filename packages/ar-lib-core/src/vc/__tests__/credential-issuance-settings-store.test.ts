import { describe, expect, it } from 'vitest';
import { sqliteAdapter } from '../../repositories/__tests__/sqlite-core-schema';
import {
  CredentialIssuanceSettingsInvalidError,
  loadPreAuthorizedIssuanceEnabled,
} from '../credential-issuance-settings';
import {
  CredentialIssuanceSettingsRevisionConflictError,
  credentialIssuanceDocumentDigest,
  loadEndUserIssuanceSetting,
  loadPreAuthorizedIssuanceSetting,
  parseEndUserIssuanceDocument,
  saveCredentialIssuanceSetting,
  type EndUserIssuanceDocument,
} from '../credential-issuance-settings-store';

const DOC: EndUserIssuanceDocument = {
  enabled: true,
  allowedRoleIds: ['role-a'],
  minimumKeyStorage: 'iso_18045_high',
};

let n = 0;
const save = (
  adapter: ReturnType<typeof sqliteAdapter>['adapter'],
  overrides: Partial<Parameters<typeof saveCredentialIssuanceSetting>[1]> = {}
) =>
  saveCredentialIssuanceSetting(adapter, {
    tenantId: 't1',
    kind: 'end_user_haip',
    document: DOC,
    expectedRevision: 0,
    actorId: 'admin-1',
    operationId: `op-${++n}`,
    now: 1000 + n,
    ...overrides,
  });

const count = (db: ReturnType<typeof sqliteAdapter>['db'], table: string) =>
  Number((db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c);

const outbox = (db: ReturnType<typeof sqliteAdapter>['db']) =>
  db
    .prepare(
      `SELECT outbox_kind, event_type, dedupe_key, payload_json, status FROM core_event_outbox
        WHERE outbox_kind = 'credential_revocation' ORDER BY created_at, id`
    )
    .all() as Record<string, string>[];

describe('end-user setting store', () => {
  it('reads unset, then saves revision 1 with audit and a reevaluate event', async () => {
    const { db, adapter } = sqliteAdapter('core');
    expect(await loadEndUserIssuanceSetting(adapter, 't1')).toEqual({ state: 'unset' });
    expect(await save(adapter)).toBe(1);
    expect(await loadEndUserIssuanceSetting(adapter, 't1')).toMatchObject({
      state: 'enabled',
      revision: 1,
      document: DOC,
      updatedBy: 'admin-1',
    });
    const audit = db.prepare('SELECT * FROM core_audit_events').all() as Record<string, unknown>[];
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      event_type: 'credential_issuance.end_user.updated',
      actor_id: 'admin-1',
      tenant_id: 't1',
    });
    // Audit times are epoch milliseconds; the setting row keeps seconds.
    expect(Number(audit[0].event_at)).toBeGreaterThan(1_000_000);
    expect(audit[0].created_at).toBe(audit[0].event_at);
    expect(JSON.parse(audit[0].payload_json as string)).toMatchObject({
      previous_revision: 0,
      revision: 1,
      document: DOC,
    });
    expect(outbox(db)).toEqual([
      {
        outbox_kind: 'credential_revocation',
        event_type: 'policy.reevaluate',
        dedupe_key: 'end_user_haip:rev:1',
        payload_json: JSON.stringify({
          tenant_id: 't1',
          setting_kind: 'end_user_haip',
          revision: 1,
        }),
        status: 'pending',
      },
    ]);
  });

  it('disabling emits policy.revoke and narrowing emits policy.reevaluate', async () => {
    const { db, adapter } = sqliteAdapter('core');
    await save(adapter);
    expect(await save(adapter, { document: { ...DOC, enabled: false }, expectedRevision: 1 })).toBe(
      2
    );
    expect(await loadEndUserIssuanceSetting(adapter, 't1')).toMatchObject({
      state: 'disabled',
      revision: 2,
    });
    await save(adapter, {
      document: { ...DOC, allowedRoleIds: ['role-b'] },
      expectedRevision: 2,
    });
    expect(outbox(db).map((row) => [row.event_type, row.dedupe_key])).toEqual([
      ['policy.reevaluate', 'end_user_haip:rev:1'],
      ['policy.revoke', 'end_user_haip:rev:2'],
      ['policy.reevaluate', 'end_user_haip:rev:3'],
    ]);
    expect(count(db, 'core_audit_events')).toBe(3);
  });

  it('writes nothing on a stale revision (insert and update paths)', async () => {
    const { db, adapter } = sqliteAdapter('core');
    await save(adapter);
    // Insert path: the row exists already.
    await expect(save(adapter, { expectedRevision: 0 })).rejects.toBeInstanceOf(
      CredentialIssuanceSettingsRevisionConflictError
    );
    // Update path: wrong revision.
    await expect(
      save(adapter, { expectedRevision: 5, document: { ...DOC, enabled: false } })
    ).rejects.toBeInstanceOf(CredentialIssuanceSettingsRevisionConflictError);
    expect(count(db, 'core_audit_events')).toBe(1);
    expect(outbox(db)).toHaveLength(1);
    expect(await loadEndUserIssuanceSetting(adapter, 't1')).toMatchObject({ revision: 1 });
  });

  it('keeps tenants and kinds apart', async () => {
    const { adapter } = sqliteAdapter('core');
    await save(adapter);
    await save(adapter, { tenantId: 't2', document: { ...DOC, enabled: false } });
    expect(await loadEndUserIssuanceSetting(adapter, 't2')).toMatchObject({ state: 'disabled' });
    await save(adapter, { kind: 'pre_authorized', document: { enabled: true } });
    expect(await loadEndUserIssuanceSetting(adapter, 't1')).toMatchObject({ revision: 1 });
  });

  it('rejects an invalid document and writes nothing', async () => {
    const { db, adapter } = sqliteAdapter('core');
    for (const document of [
      { ...DOC, minimumKeyStorage: 'none' },
      { ...DOC, allowedRoleIds: ['a', 'a'] },
      { ...DOC, allowedRoleIds: [''] },
      { ...DOC, extra: 1 },
      { enabled: true },
      { ...DOC, allowedRoleIds: Array.from({ length: 101 }, (_, i) => `r${i}`) },
    ]) {
      await expect(save(adapter, { document: document as never })).rejects.toBeInstanceOf(
        CredentialIssuanceSettingsInvalidError
      );
    }
    expect(count(db, 'core_audit_events')).toBe(0);
    expect(count(db, 'credential_issuance_settings')).toBe(0);
  });

  it('throws on stored rows that cannot be read as a document', async () => {
    const { db, adapter } = sqliteAdapter('core');
    db.prepare(
      `INSERT INTO credential_issuance_settings (tenant_id, setting_kind, revision, document_json, created_at, updated_at)
       VALUES ('t1', 'end_user_haip', 1, '{"enabled":"yes"}', 1, 1)`
    ).run();
    await expect(loadEndUserIssuanceSetting(adapter, 't1')).rejects.toBeInstanceOf(
      CredentialIssuanceSettingsInvalidError
    );
    expect(() => parseEndUserIssuanceDocument(null)).toThrow(
      CredentialIssuanceSettingsInvalidError
    );
  });
});

describe('pre-authorized setting store', () => {
  it('saves with an audit row and no outbox event, readable by the gate loader', async () => {
    const { db, adapter } = sqliteAdapter('core');
    expect(await loadPreAuthorizedIssuanceSetting(adapter, 't1')).toEqual({
      revision: 0,
      enabled: false,
      updatedAt: null,
      updatedBy: null,
    });
    await save(adapter, { kind: 'pre_authorized', document: { enabled: true } });
    expect(await loadPreAuthorizedIssuanceEnabled(adapter, 't1')).toBe(true);
    expect(await loadPreAuthorizedIssuanceSetting(adapter, 't1')).toMatchObject({
      revision: 1,
      enabled: true,
    });
    const audit = db.prepare('SELECT event_type FROM core_audit_events').all();
    expect(audit).toEqual([{ event_type: 'credential_issuance.pre_authorized.updated' }]);
    expect(outbox(db)).toHaveLength(0);
    await expect(
      save(adapter, { kind: 'pre_authorized', document: { enabled: false }, expectedRevision: 0 })
    ).rejects.toBeInstanceOf(CredentialIssuanceSettingsRevisionConflictError);
    expect(count(db, 'core_audit_events')).toBe(1);
  });

  it('refuses a document with other fields', async () => {
    const { adapter } = sqliteAdapter('core');
    await expect(
      save(adapter, { kind: 'pre_authorized', document: { enabled: true, x: 1 } as never })
    ).rejects.toBeInstanceOf(CredentialIssuanceSettingsInvalidError);
  });
});

describe('document digest', () => {
  it('ignores key order and changes with content', async () => {
    const a = await credentialIssuanceDocumentDigest({ a: 1, b: 2 });
    expect(a).toMatch(/^[\w-]{43}$/);
    expect(await credentialIssuanceDocumentDigest({ b: 2, a: 1 })).toBe(a);
    expect(await credentialIssuanceDocumentDigest({ a: 1, b: 3 })).not.toBe(a);
  });
});
