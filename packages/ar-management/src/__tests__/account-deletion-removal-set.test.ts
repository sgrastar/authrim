/**
 * Spec S6 PR 2a §3 and §4 R over real schemas: acceptance writes the plan and the accept row in
 * one Core batch; recollect writes one content-addressed row per member of M (S1′ ∪ S2 ∪ S3 ∪ S4 ∪
 * S5 − S1), each holding S1 ∪ {m}, byte-equal on a re-run; every identity is persisted before any
 * erasure; and a completed run leaves the rows ready.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  accountDeletionId,
  createLookupBlindIndex,
  createLookupBlindIndexes,
  directoryIdentityLookupSubject,
  type AccountDirectoryRemovalPublication,
} from '@authrim/ar-lib-core';
import { runAccountDeletion } from '../account-deletion-runner';
import { canonicalJson, indexIdentity, memberPublication } from '../account-deletion-removal-set';
import {
  deletionFixture,
  KEYS,
  ROUTE,
  TENANT,
  type DeletionFixture,
} from './helpers/account-deletion-fixture';

const USER = 'user-a';
const ACCOUNT = `account:${USER}`;
let fixture: DeletionFixture;

afterEach(() => fixture?.close());

function removalRows(f: DeletionFixture) {
  return (
    f.core.db
      .prepare(
        `SELECT id, status, payload_json FROM core_event_outbox
          WHERE outbox_kind = 'account_routing' AND event_type = 'account_deleted'
          ORDER BY id`
      )
      .all() as Array<{ id: string; status: string; payload_json: string }>
  ).map((row) => ({
    ...row,
    payload: JSON.parse(row.payload_json) as AccountDirectoryRemovalPublication,
  }));
}

describe('account deletion: acceptance and the removal set', () => {
  it('accepts with the plan and the accept row, then writes one content-addressed row per member', async () => {
    fixture = deletionFixture();
    await fixture.seedAccount(USER);
    fixture.seedPersonalData(USER);
    // S3: an identifier the account added; S4: a directory identity link; S5: a replacement's projection.
    const added = await createLookupBlindIndex(
      'external_subject',
      { issuer: 'urn:authrim:passkey:old.example.com', subject: 'old-credential' },
      KEYS[0]
    );
    fixture.core.db
      .prepare(
        `INSERT INTO core_event_outbox (
           id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
           route_generation, route_schema_version, hmac_key_generation, payload_json, status,
           attempt_count, created_at, updated_at
         ) VALUES ('identifier-added-1', ?, 'account_routing', 'account.routing', 'identifier_added',
                   'account', ?, 1, 1, 1, ?, 'succeeded', 0, 1, 1)`
      )
      .run(
        TENANT,
        ACCOUNT,
        JSON.stringify({ tenantId: TENANT, accountId: ACCOUNT, indexes: [added] })
      );
    fixture.core.db
      .prepare(
        `INSERT INTO directory_migration_user_states (
           id, record_kind, tenant_id, connector_id, directory_subject, user_id, state,
           created_at, updated_at
         ) VALUES ('dirlink-1', 'identity_link', ?, 'corp-ldap', 'uid=a', ?, 'active', 1, 1)`
      )
      .run(TENANT, USER);
    const replacementNew = await createLookupBlindIndex('email_exact', 'new@example.com', KEYS[0]);
    fixture.pii.db
      .prepare(
        `INSERT INTO pii_identity_operations (
           operation_id, tenant_id, operation_kind, account_id, user_id, state, identifier_kind,
           projections_json, created_at, updated_at
         ) VALUES ('replacement-1', ?, 'identifier_replacement', ?, ?, 'committed', 'email_exact',
                   ?, 1, 1)`
      )
      .run(
        TENANT,
        ACCOUNT,
        USER,
        JSON.stringify([
          {
            identifier_side: 'new',
            hmac_key_generation: replacementNew.hmacKeyGeneration,
            normalization_version: replacementNew.normalizationVersion,
            virtual_bucket: replacementNew.virtualBucket,
            blind_digest: replacementNew.digest,
          },
        ])
      );

    const result = await runAccountDeletion(fixture.ports(), {
      tenantId: TENANT,
      userId: USER,
      request: fixture.request(),
    });
    expect(result).toMatchObject({ outcome: 'accepted', state: 'A' });

    const deletionId = await accountDeletionId(TENANT, ACCOUNT);
    const account = fixture.core.db
      .prepare(
        `SELECT lifecycle_state, directory_publication_state, deleted_at, metadata_json
           FROM identity_accounts WHERE id = ?`
      )
      .get(ACCOUNT) as Record<string, string>;
    expect(account.lifecycle_state).toBe('deleted');
    expect(account.directory_publication_state).toBe('disabled');
    expect(Number(account.deleted_at)).toBe(fixture.now.ms);
    const metadata = JSON.parse(account.metadata_json) as {
      lifecycle_operation_id?: string;
      lifecycle_deletion_plan?: unknown;
    };
    expect(metadata.lifecycle_operation_id).toBe(`${deletionId}#deleted`);
    expect(metadata.lifecycle_deletion_plan).toMatchObject({
      v: 1,
      kind: 'delete',
      prestate: 'active',
      unpublished: false,
      tombstone: { emailIndex: 'email-index-a', retentionDays: 30 },
    });

    const rows = removalRows(fixture);
    const accept = rows.find((row) => row.id === `account-routing-removal:${deletionId}:accept`);
    const s1 = await createLookupBlindIndexes('account_id', ACCOUNT, KEYS);
    expect(accept?.payload).toEqual({
      operationId: `${deletionId}:accept`,
      idempotencyKey: `${deletionId}:accept`,
      tenantId: TENANT,
      accountId: ACCOUNT,
      routeProjection: ROUTE,
      scope: 'account',
      indexes: s1,
    });
    // Members: email, linked identity, passkey (S2), the added identifier (S3), the directory link
    // (S4) and the replacement's projection (S5); one row each, with S1 and the member only.
    const members = [
      ...(await createLookupBlindIndexes('email_exact', 'a@example.com', KEYS)),
      ...(await createLookupBlindIndexes(
        'external_subject',
        { issuer: 'https://idp.example.com', subject: `idp-${USER}` },
        KEYS
      )),
      ...(await createLookupBlindIndexes(
        'external_subject',
        { issuer: 'urn:authrim:passkey:login.example.com', subject: `credential-${USER}` },
        KEYS
      )),
      added,
      ...(await createLookupBlindIndexes(
        'external_subject',
        directoryIdentityLookupSubject({ connectorId: 'corp-ldap', directorySubject: 'uid=a' }),
        KEYS
      )),
      replacementNew,
    ];
    const contentRows = rows.filter((row) => row.id.includes(':i:'));
    expect(contentRows).toHaveLength(members.length);
    for (const member of members) {
      const expected = await memberPublication(
        { tenantId: TENANT, userId: USER, accountId: ACCOUNT, deletionId },
        ROUTE,
        s1,
        member
      );
      const row = contentRows.find(
        (candidate) => candidate.payload.operationId === expected.operationId
      );
      expect(row?.payload_json).toBe(JSON.stringify(expected));
      expect(row?.payload.indexes.map(indexIdentity).sort()).toEqual(
        [...s1, member].map(indexIdentity).sort()
      );
    }
    // The verified run made every row ready (the directory owns delivery from here).
    expect(rows.every((row) => row.status === 'pending')).toBe(true);
    expect(fixture.attemptImmediate).toHaveBeenCalledTimes(1);
  });

  it('hashes the canonical input (sorted keys, no whitespace) into the row id', async () => {
    const deletionId = await accountDeletionId(TENANT, ACCOUNT);
    const s1 = await createLookupBlindIndexes('account_id', ACCOUNT, KEYS);
    const member = (await createLookupBlindIndexes('email_exact', 'a@example.com', KEYS))[0];
    const publication = await memberPublication(
      { tenantId: TENANT, userId: USER, accountId: ACCOUNT, deletionId },
      ROUTE,
      s1,
      member
    );
    const input = canonicalJson({
      v: 1,
      tenantId: TENANT,
      accountId: ACCOUNT,
      scope: 'account',
      routeProjection: ROUTE,
      indexes: [...s1, member].sort((a, b) => (a.indexKind < b.indexKind ? -1 : 1)),
    });
    expect(input.startsWith('{"accountId":')).toBe(true);
    expect(input).not.toMatch(/\s/u);
    const digest = Array.from(
      new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))),
      (byte) => byte.toString(16).padStart(2, '0')
    ).join('');
    expect(publication.operationId).toBe(`${deletionId}:i:${digest.slice(0, 32)}`);
    expect(publication.idempotencyKey).toBe(publication.operationId);
    expect(Object.keys(publication).sort()).toEqual(
      [
        'accountId',
        'idempotencyKey',
        'indexes',
        'operationId',
        'routeProjection',
        'scope',
        'tenantId',
      ].sort()
    );
  });

  it('re-running adopts every stored row byte for byte and adds none', async () => {
    fixture = deletionFixture();
    await fixture.seedAccount(USER);
    fixture.seedPersonalData(USER);
    // A run that stops after the removal set: the erasure fails once.
    let fail = true;
    const ports = fixture.ports({
      eraseIdentifierValues: async () => {
        if (fail) throw new Error('admin_unavailable');
      },
    });
    await expect(
      runAccountDeletion(ports, { tenantId: TENANT, userId: USER, request: fixture.request() })
    ).rejects.toThrow('admin_unavailable');
    const before = removalRows(fixture);
    expect(before.every((row) => row.status === 'prepared')).toBe(true);
    expect(before.length).toBeGreaterThan(1);
    fail = false;
    const again = await runAccountDeletion(fixture.ports(), {
      tenantId: TENANT,
      userId: USER,
      request: fixture.request(),
    });
    expect(again).toMatchObject({ outcome: 'accepted', state: 'A' });
    const after = removalRows(fixture);
    expect(after.map(({ id, payload_json }) => ({ id, payload_json }))).toEqual(
      before.map(({ id, payload_json }) => ({ id, payload_json }))
    );
  });

  it('refuses a held account and leaves it as it was', async () => {
    fixture = deletionFixture();
    await fixture.seedAccount(USER);
    fixture.core.db
      .prepare(
        `UPDATE identity_accounts SET legal_hold_state = 'active', legal_hold_active = 1,
                active_legal_hold_id = 'hold-1' WHERE id = ?`
      )
      .run(ACCOUNT);
    const result = await runAccountDeletion(fixture.ports(), {
      tenantId: TENANT,
      userId: USER,
      request: fixture.request(),
    });
    expect(result.outcome).toBe('held');
    expect(removalRows(fixture)).toEqual([]);
    expect(
      fixture.core.db
        .prepare('SELECT lifecycle_state FROM identity_accounts WHERE id = ?')
        .get(ACCOUNT)
    ).toEqual({ lifecycle_state: 'active' });
  });
});
