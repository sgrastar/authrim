import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeFixtures, fixture } from './guest-pii-erasure-fixture';
afterEach(closeFixtures);
import { guestErasureBoundaryId } from '../guest-deletion-receipt';
import {
  executeWithActiveAccountPiiAnchor,
  mutateAccountPiiRecord,
} from '../../repositories/pii/account-pii-record';
import {
  createGuestPiiErasurePort,
  GUEST_PII_ERASURE_TABLES,
  listGuestPiiDeletionMarkers,
  normalizeGuestPiiDeletedMarker,
  prepareRestoredGuestPiiDeletedMarker,
} from '../guest-pii-erasure';

describe('Guest PII trigger-free CAS fence and bounded erasure', () => {
  it('never treats the migration sentinel as Guest data to erase', () => {
    expect(GUEST_PII_ERASURE_TABLES).not.toContain('tenant_database_migration_state');
  });

  it('keeps a closed terminal ID marker and blocks new raw data after full authorized drain', async () => {
    const f = await fixture(true);
    let marker = await f.port.start(f.receipt);
    expect(await f.port.tables()).toEqual(GUEST_PII_ERASURE_TABLES);
    await expect(
      f.port.complete(
        { ...f.receipt, preparedComplete: true, coreCompleted: true },
        { expectedRevision: marker.revision }
      )
    ).rejects.toThrow();
    for (const table of GUEST_PII_ERASURE_TABLES) {
      const page = await f.port.listPage(f.receipt, { table });
      expect(page.keys.length, table).toBe(1);
      marker = await f.port.drainPage(
        { ...f.receipt, preparedComplete: true },
        { table, keys: page.keys, expectedRevision: marker.revision }
      );
    }
    marker = await f.port.complete(
      { ...f.receipt, preparedComplete: true, coreCompleted: true },
      { expectedRevision: marker.revision }
    );
    expect(marker).toMatchObject({
      state: 'deleted',
      operation_id: null,
      boundary_id: null,
      source_started_at_ms: null,
      permit_table: null,
      permit_keys_json: null,
    });
    expect(normalizeGuestPiiDeletedMarker(marker)).toEqual(marker);
    expect(await f.port.start(f.receipt)).toEqual(marker);
    await expect(
      executeWithActiveAccountPiiAnchor(
        f.adapter,
        {
          tenantId: f.receipt.tenantId,
          userId: f.receipt.userId,
          accountId: f.receipt.accountId,
        },
        [
          {
            sql: `INSERT INTO linked_identities(id,tenant_id,account_id,user_id,provider_id,provider_user_id,linked_at)
                  VALUES('late-link',?,?,?,'issuer','subject',1)`,
            params: [f.receipt.tenantId, f.receipt.accountId, f.receipt.userId],
          },
        ]
      )
    ).rejects.toThrow();
    await expect(
      mutateAccountPiiRecord(
        f.adapter,
        {
          tenantId: f.receipt.tenantId,
          userId: f.receipt.userId,
          accountId: f.receipt.accountId,
        },
        (draft) => {
          draft.email = 'late@example.invalid';
        }
      )
    ).rejects.toThrow();
    // General anonymization remains under its existing lifecycle/TTL, including after Guest deletion.
    f.insert('pii_erasure_tombstones', f.rows.pii_erasure_tombstones);
    f.db
      .prepare("DELETE FROM pii_erasure_tombstones WHERE erasure_kind = 'anonymization_map'")
      .run();
    expect(
      f.db
        .prepare(
          'SELECT email,claims_json,custom_attributes_json,webhook_snapshot_json,lifecycle_state FROM account_pii_records'
        )
        .get()
    ).toMatchObject({
      email: null,
      claims_json: '{}',
      custom_attributes_json: '{}',
      webhook_snapshot_json: null,
      lifecycle_state: 'deleted',
    });
  });

  it('fences anchor-guarded PII writes immediately when start transitions the account to erasing', async () => {
    const f = await fixture(true);
    await f.port.start(f.receipt);
    await expect(
      mutateAccountPiiRecord(
        f.adapter,
        {
          tenantId: f.receipt.tenantId,
          userId: f.receipt.userId,
          accountId: f.receipt.accountId,
        },
        (draft) => {
          draft.email = 'concurrent@example.invalid';
        }
      )
    ).rejects.toThrow();
    await expect(
      executeWithActiveAccountPiiAnchor(
        f.adapter,
        {
          tenantId: f.receipt.tenantId,
          userId: f.receipt.userId,
          accountId: f.receipt.accountId,
        },
        [
          {
            sql: `INSERT INTO linked_identities(id,tenant_id,account_id,user_id,provider_id,provider_user_id,linked_at)
                  VALUES('blocked-link',?,?,?,'issuer','other',1)`,
            params: [f.receipt.tenantId, f.receipt.accountId, f.receipt.userId],
          },
        ]
      )
    ).rejects.toThrow();
  });

  it('does not confuse canonical account IDs, runtime user IDs or tenants', async () => {
    const f = await fixture();
    await f.port.start(f.receipt);
    // Another account in the same tenant or another tenant remains writable through the anchor CAS.
    await mutateAccountPiiRecord(
      f.adapter,
      {
        tenantId: f.receipt.tenantId,
        userId: 'other-user',
        accountId: 'account:other-user',
      },
      (draft) => {
        draft.email = 'other@example.invalid';
      }
    );
    await executeWithActiveAccountPiiAnchor(
      f.adapter,
      {
        tenantId: 'foreign',
        userId: f.receipt.userId,
        accountId: f.receipt.accountId,
      },
      [
        {
          sql: `INSERT INTO linked_identities(id,tenant_id,account_id,user_id,provider_id,provider_user_id,linked_at)
                VALUES('other-tenant-linked','foreign',?,?,'issuer','subject',1)`,
          params: [f.receipt.accountId, f.receipt.userId],
        },
      ]
    );
    expect(f.db.prepare('SELECT count(*) AS n FROM linked_identities').get()).toEqual({ n: 1 });
  });

  it('rejects changed source pins, operation, generation and unprepared drain/completion', async () => {
    const f = await fixture(true);
    const marker = await f.port.start(f.receipt);
    await expect(
      f.port.get({ ...f.receipt, piiPin: { ...f.receipt.piiPin, databaseId: 'different' } })
    ).rejects.toThrow('source_receipt_invalid');
    await expect(f.port.get({ ...f.receipt, accountRouteGeneration: 2 })).rejects.toThrow(
      'marker_identity_conflict'
    );
    const operationId = 'different-op';
    await expect(
      f.port.get({
        ...f.receipt,
        operationId,
        boundaryId: await guestErasureBoundaryId(operationId),
      })
    ).rejects.toThrow('marker_identity_conflict');
    await expect(
      f.port.drainPage(f.receipt as never, {
        table: 'linked_identities',
        keys: ['linked'],
        expectedRevision: marker.revision,
      })
    ).rejects.toThrow('capture_unconfirmed');
    await expect(
      f.port.complete({ ...f.receipt, preparedComplete: true } as never, {
        expectedRevision: marker.revision,
      })
    ).rejects.toThrow('completion_unconfirmed');
  });

  it('rejects cross-owner page keys and rolls back an armed permit on any failed statement', async () => {
    const f = await fixture(true);
    f.insert('account_pii_records', {
      ...f.rows.account_pii_records,
      account_id: 'account:foreign',
      user_id: 'foreign',
    });
    f.insert('linked_identities', {
      ...f.rows.linked_identities,
      id: 'foreign',
      account_id: 'account:foreign',
      user_id: 'foreign',
      provider_user_id: 'other',
    });
    const marker = await f.port.start(f.receipt);
    await expect(
      f.port.drainPage(
        { ...f.receipt, preparedComplete: true },
        {
          table: 'linked_identities',
          keys: ['linked', 'foreign'],
          expectedRevision: marker.revision,
        }
      )
    ).rejects.toThrow();
    const batch = f.adapter.batch.bind(f.adapter);
    f.adapter.batch = async (statements) =>
      batch([
        ...statements.slice(0, 3),
        { sql: 'INSERT INTO definitely_missing_table VALUES(1)' },
        ...statements.slice(3),
      ]);
    await expect(
      f.port.drainPage(
        { ...f.receipt, preparedComplete: true },
        { table: 'linked_identities', keys: ['linked'], expectedRevision: marker.revision }
      )
    ).rejects.toThrow();
    expect(await f.port.get(f.receipt)).toEqual(marker);
    expect(f.db.prepare("SELECT id FROM linked_identities WHERE id='linked'").get()).toBeTruthy();
  });

  it('guards the revision in SQL when ownership advances after the primary precheck', async () => {
    const f = await fixture(true);
    const marker = await f.port.start(f.receipt);
    const batch = f.adapter.batch.bind(f.adapter);
    let first = true;
    f.adapter.batch = async (statements) => {
      if (first) {
        first = false;
        await batch([
          {
            sql: "UPDATE pii_erasure_tombstones SET permit_table='linked_identities',permit_keys_json='[\"absent\"]' WHERE tenant_id=? AND erasure_kind='guest_marker' AND record_id=?",
            params: [f.receipt.tenantId, f.receipt.userId],
          },
          {
            sql: "UPDATE pii_erasure_tombstones SET permit_table=NULL,permit_keys_json=NULL,revision=revision+1 WHERE tenant_id=? AND erasure_kind='guest_marker' AND record_id=?",
            params: [f.receipt.tenantId, f.receipt.userId],
          },
        ]);
      }
      return batch(statements);
    };
    await expect(
      f.port.drainPage(
        { ...f.receipt, preparedComplete: true },
        { table: 'linked_identities', keys: ['linked'], expectedRevision: marker.revision }
      )
    ).rejects.toThrow();
    expect(
      f.db.prepare("SELECT provider_email FROM linked_identities WHERE id='linked'").get()
    ).toEqual({
      provider_email: 'secret@example.invalid',
    });
    expect(await f.port.get(f.receipt)).toMatchObject({
      revision: marker.revision + 1,
      permit_table: null,
      permit_keys_json: null,
    });
  });

  it('bounds pages and rejects stale revisions before side effects', async () => {
    const f = await fixture();
    f.insert('account_pii_records', f.rows.account_pii_records);
    for (let i = 0; i < 18; i++)
      f.insert('linked_identities', {
        ...f.rows.linked_identities,
        id: `link-${String(i).padStart(2, '0')}`,
        provider_user_id: `subject-${i}`,
      });
    const marker = await f.port.start(f.receipt);
    const first = await f.port.listPage(f.receipt, { table: 'linked_identities' });
    expect(first.keys).toHaveLength(16);
    expect(first.nextCursor).toBe('link-15');
    expect(first.highWater).toBe('link-17');
    expect(
      (
        await f.port.listPage(f.receipt, {
          table: 'linked_identities',
          cursor: first.nextCursor,
          highWater: first.highWater,
        })
      ).keys
    ).toEqual(['link-16', 'link-17']);
    await expect(
      f.port.drainPage(
        { ...f.receipt, preparedComplete: true },
        { table: 'linked_identities', keys: [...first.keys, 'link-16'], expectedRevision: 1 }
      )
    ).rejects.toThrow('page_budget_exceeded');
    await f.port.drainPage(
      { ...f.receipt, preparedComplete: true },
      { table: 'linked_identities', keys: first.keys, expectedRevision: marker.revision }
    );
    await expect(
      f.port.drainPage(
        { ...f.receipt, preparedComplete: true },
        { table: 'linked_identities', keys: ['link-16'], expectedRevision: marker.revision }
      )
    ).rejects.toThrow('revision_conflict');
  });

  it('pages identifier replacement audit history independently and erases raw values', async () => {
    const f = await fixture(true);
    let marker = await f.port.start(f.receipt);
    marker = await f.port.drainPage(
      { ...f.receipt, preparedComplete: true },
      {
        table: 'pii_identity_operations',
        keys: ['replacement'],
        expectedRevision: marker.revision,
      }
    );
    const page = await f.port.listPage(f.receipt, {
      table: 'pii_audit_events',
      limit: 1,
    });
    expect(page).toEqual({
      keys: ['audit-replacement'],
      nextCursor: null,
      highWater: 'audit-replacement',
    });
    await f.port.drainPage(
      { ...f.receipt, preparedComplete: true },
      {
        table: 'pii_audit_events',
        keys: page.keys,
        expectedRevision: marker.revision,
      }
    );
    expect(
      f.db
        .prepare(
          "SELECT old_value_json,new_value_json,raw_values_erased_at FROM pii_audit_events WHERE id='audit-replacement'"
        )
        .get()
    ).toEqual({
      old_value_json: null,
      new_value_json: null,
      raw_values_erased_at: f.receipt.sourceStartedAtMs,
    });
  });

  it('uses indexed reads without full-table scans for every high-water and keyset query', async () => {
    const f = await fixture(true);
    await f.port.start(f.receipt);
    const query = vi.spyOn(f.adapter, 'query'),
      queryOne = vi.spyOn(f.adapter, 'queryOne');
    for (const table of GUEST_PII_ERASURE_TABLES) {
      query.mockClear();
      queryOne.mockClear();
      await f.port.listPage(f.receipt, { table, cursor: '!' });
      const statements = [...queryOne.mock.calls, ...query.mock.calls].filter(
        ([sql]) => sql.includes(' AS high_water') || sql.includes(' AS id FROM')
      );
      expect(statements, table).toHaveLength(2);
      for (const [sql, params] of statements) {
        const values = (params ?? []).map((value) => {
          if (value === null || typeof value === 'string' || typeof value === 'number')
            return value;
          throw Error('invalid query plan fixture value');
        });
        const details = f.db
          .prepare('EXPLAIN QUERY PLAN ' + sql)
          .all(...values)
          .map((row) => String(row.detail));
        expect(
          details.some((detail) => /\bSCAN (?:source|owner)\b/u.test(detail)),
          table + ': ' + details.join(';')
        ).toBe(false);
      }
    }
  });

  it('shares only schema preflight inside one admitted invocation while checking live epoch each method', async () => {
    const f = await fixture();
    const query = vi.spyOn(f.adapter, 'query');
    const queryOne = vi.spyOn(f.adapter, 'queryOne');
    await f.port.tables();
    const marker = await f.port.start(f.receipt);
    await f.port.get(f.receipt);
    await f.port.listPage(f.receipt, { table: 'linked_identities' });
    await f.port.complete(
      { ...f.receipt, preparedComplete: true, coreCompleted: true },
      { expectedRevision: marker.revision }
    );
    expect(query.mock.calls.filter(([sql]) => sql.includes('sqlite_master'))).toHaveLength(2);
    expect(
      queryOne.mock.calls.filter(([sql]) => sql.includes("namespace='guest_mutation_epoch'"))
    ).toHaveLength(5);
    await createGuestPiiErasurePort(f.adapter, f.receipt.piiPin).tables();
    expect(query.mock.calls.filter(([sql]) => sql.includes('sqlite_master'))).toHaveLength(4);
  });

  it('caches a schema rejection only for that invocation and rejects any rogue SQLite trigger', async () => {
    const f = await fixture();
    f.db.exec(
      'CREATE TRIGGER rogue_trigger BEFORE INSERT ON linked_identities BEGIN SELECT 1; END'
    );
    const query = vi.spyOn(f.adapter, 'query');
    await expect(f.port.start(f.receipt)).rejects.toThrow('schema_unsupported');
    f.db.exec('DROP TRIGGER rogue_trigger');
    await expect(f.port.start(f.receipt)).rejects.toThrow('schema_unsupported');
    expect(query.mock.calls.filter(([sql]) => sql.includes('sqlite_master'))).toHaveLength(2);
    expect(
      (await createGuestPiiErasurePort(f.adapter, f.receipt.piiPin).start(f.receipt)).state
    ).toBe('erasing');
  });

  it('recovers a positively committed start after lost acknowledgement', async () => {
    const f = await fixture();
    const batch = f.adapter.batch.bind(f.adapter);
    f.adapter.batch = async (statements) => {
      await batch(statements);
      throw Error('lost-ack');
    };
    expect((await f.port.start(f.receipt)).state).toBe('erasing');
  });
});

describe('Guest PII live deny authority and restore', () => {
  it('exports only closed terminal IDs and atomically restores an exact, monotonic deny marker', async () => {
    const f = await fixture();
    const marker = await f.port.start(f.receipt);
    const terminal = await f.port.complete(
      { ...f.receipt, preparedComplete: true, coreCompleted: true },
      { expectedRevision: marker.revision }
    );
    const authorize = vi.fn(async () => {});
    const page = await listGuestPiiDeletionMarkers(f.adapter, {
      tenantId: f.receipt.tenantId,
      authorize,
    });
    expect(page.markers).toEqual([terminal]);
    expect(authorize).toHaveBeenCalledTimes(2);
    const target = await fixture();
    const statements = prepareRestoredGuestPiiDeletedMarker(terminal, { where: '1=1', params: [] });
    await target.adapter.batch(statements);
    await target.adapter.batch(statements);
    expect(await target.port.get(target.receipt)).toEqual(terminal);
    await expect(
      executeWithActiveAccountPiiAnchor(
        target.adapter,
        {
          tenantId: target.receipt.tenantId,
          userId: target.receipt.userId,
          accountId: target.receipt.accountId,
        },
        [
          {
            sql: `INSERT INTO linked_identities(id,tenant_id,account_id,user_id,provider_id,provider_user_id,linked_at)
                  VALUES('restored-blocked',?,?,?,'issuer','subject',1)`,
            params: [target.receipt.tenantId, target.receipt.accountId, target.receipt.userId],
          },
        ]
      )
    ).rejects.toThrow();
    await expect(
      target.adapter.batch(
        prepareRestoredGuestPiiDeletedMarker(
          { ...terminal, revision: terminal.revision + 1 },
          { where: '1=1', params: [] }
        )
      )
    ).rejects.toThrow();
    await expect(
      target.adapter.batch(
        prepareRestoredGuestPiiDeletedMarker(terminal, { where: '1=0', params: [] })
      )
    ).rejects.toThrow();
    expect(() => normalizeGuestPiiDeletedMarker({ ...terminal, extra: 'secret' })).toThrow(
      'terminal_invalid'
    );
  });

  it('refuses active erasure or an authority epoch change without returning a healthy empty page', async () => {
    const f = await fixture();
    await f.port.start(f.receipt);
    await expect(
      listGuestPiiDeletionMarkers(f.adapter, {
        tenantId: f.receipt.tenantId,
        authorize: async () => {},
      })
    ).rejects.toThrow('authority_held');
    const revision = Number(
      f.db
        .prepare(
          "SELECT epoch_or_version FROM pii_coordination_state WHERE scope_id='__shard__' AND namespace='guest_mutation_epoch' AND state_key='singleton'"
        )
        .get()?.epoch_or_version
    );
    await expect(
      listGuestPiiDeletionMarkers(f.adapter, {
        tenantId: 'foreign',
        expectedEpochRevision: revision - 1,
        authorize: async () => {},
      })
    ).rejects.toThrow('authority_changed');
    const query = f.adapter.query.bind(f.adapter);
    f.adapter.query = async <T>(sql: string, params?: unknown[]) => {
      const rows = await query<T>(sql, params);
      f.db.exec(
        "UPDATE pii_coordination_state SET epoch_or_version=epoch_or_version+1 WHERE scope_id='__shard__' AND namespace='guest_mutation_epoch' AND state_key='singleton'"
      );
      return rows;
    };
    await expect(
      listGuestPiiDeletionMarkers(f.adapter, { tenantId: 'foreign', authorize: async () => {} })
    ).rejects.toThrow('authority_changed');
  });
});
