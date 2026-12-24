import { logProducerFixture } from './log-iceberg-producer-fixture';
import type { DatabaseSync, SQLInputValue } from './sqlite-history-fixture';
import type { PreparedStatement } from '../../db/adapter';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSettingsCanonicalStore } from '../settings-canonical-store';
import { IDENTITY_MAPPING_CATEGORY_META } from '../../types/settings/identity-mapping';
import type {
  IdentityMappingLevelHistoryMetadata,
  IdentityMappingLevelHistoryRow,
} from '../identity-mapping-level-history';
import {
  ConflictError,
  generateVersion,
  projectLatestSettingsDocument,
  SettingsManager,
} from '../../utils/settings-manager';

function adapter(db: DatabaseSync) {
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      return db.prepare(sql).all(...(params as SQLInputValue[])) as T[];
    },
    async queryOne<T>(sql: string, params: unknown[] = []) {
      return (db.prepare(sql).get(...(params as SQLInputValue[])) as T) ?? null;
    },
    async execute(sql: string, params: unknown[] = []) {
      const result = db.prepare(sql).run(...(params as SQLInputValue[]));
      return { success: true, rowsAffected: Number(result.changes) };
    },
    async batch(statements: PreparedStatement[]) {
      db.exec('BEGIN');
      try {
        const results = statements.map(({ sql, params = [] }) => {
          const result = db.prepare(sql).run(...(params as SQLInputValue[]));
          return { success: true, rowsAffected: Number(result.changes) };
        });
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

function category(manager: SettingsManager) {
  manager.registerCategory({
    category: 'security',
    label: 'Security',
    description: 'fixture',
    settings: {
      'security.enabled': {
        key: 'security.enabled',
        type: 'boolean',
        default: false,
        label: 'Enabled',
        description: 'fixture',
      },
    },
  });
  return manager;
}

describe.each(['scheduled', 'pipeline'] as const)('DatabaseSettingsCanonicalStore (%s)', (mode) => {
  let db: DatabaseSync;
  let now: number;
  let values: Map<string, string>;
  let put: ReturnType<typeof vi.fn<(key: string, value: string) => Promise<Map<string, string>>>>;
  let logFixture: Awaited<ReturnType<typeof logProducerFixture>>;
  const logging = () => ({ env: logFixture.env, adapter: logFixture.adminAdapter });
  let store: DatabaseSettingsCanonicalStore;

  beforeEach(async () => {
    logFixture = await logProducerFixture(mode, { separateAdmin: true });
    db = logFixture.adminDb;
    now = 100;
    values = new Map([
      ['settings:tenant:tenant-a:security', JSON.stringify({ 'security.enabled': true })],
    ]);
    put = vi.fn(async (key: string, value: string) => values.set(key, value));
    store = new DatabaseSettingsCanonicalStore(adapter(db), () => now++, logging());
  });

  afterEach(() => logFixture.close());

  function manager() {
    return category(
      new SettingsManager({
        env: {},
        kv: {
          get: async (key: string) => values.get(key) ?? null,
          put,
        } as unknown as KVNamespace,
        canonicalStore: store,
        cacheTTL: 0,
        strictReads: true,
      })
    );
  }

  it('bootstraps once from KV and then reads the canonical document', async () => {
    const first = manager();
    expect((await first.getAll('security', { type: 'tenant', id: 'tenant-a' })).values).toEqual({
      'security.enabled': true,
    });
    expect(
      db
        .prepare(
          "SELECT projection_state FROM settings_documents WHERE doc_kind='settings_document' AND scope_kind='tenant'"
        )
        .get()
    ).toEqual({
      projection_state: 'applied',
    });
    values.set('settings:tenant:tenant-a:security', JSON.stringify({ 'security.enabled': false }));
    expect((await manager().getAll('security', { type: 'tenant', id: 'tenant-a' })).values).toEqual(
      {
        'security.enabled': true,
      }
    );
  });

  it('keeps platform documents too: bootstrap, compare-and-set and the projection listings', async () => {
    values.set('settings:platform:security', JSON.stringify({ 'security.enabled': true }));
    const platform = { type: 'platform' } as const;
    const first = manager();
    const initial = await first.getAll('security', platform);
    expect(initial.values).toEqual({ 'security.enabled': true });
    expect(
      db
        .prepare(
          "SELECT category_or_key AS category,projection_state FROM settings_documents WHERE doc_kind='settings_document' AND scope_kind='platform'"
        )
        .all()
    ).toEqual([{ category: 'security', projection_state: 'applied' }]);

    put.mockRejectedValue(new Error('kv unavailable'));
    const changed = await first.patch(
      'security',
      platform,
      { ifMatch: initial.version, set: { 'security.enabled': false } },
      'admin'
    );
    expect(changed.projection).toBe('pending');
    await expect(
      first.patch(
        'security',
        platform,
        { ifMatch: initial.version, set: { 'security.enabled': true } },
        'admin'
      )
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await store.pending()).toEqual([
      expect.objectContaining({
        tenantId: null,
        scope: platform,
        storageKey: 'settings:platform:security',
      }),
    ]);
    expect((await store.leastRecentlyReconciled()).map(({ storageKey }) => storageKey)).toEqual(
      expect.arrayContaining(['settings:platform:security'])
    );

    put.mockReset();
    put.mockImplementation(async (key: string, value: string) => values.set(key, value));
    await expect(
      projectLatestSettingsDocument(
        store,
        { put } as unknown as KVNamespace,
        'security',
        platform,
        'settings:platform:security'
      )
    ).resolves.toBe('applied');
    expect(JSON.parse(values.get('settings:platform:security')!)).toEqual({
      'security.enabled': false,
    });
    expect(await store.pending()).toEqual([]);
  });

  it('removes its own KV write when the document is deleted while it is written', async () => {
    const scope = { type: 'tenant' as const, id: 'discarded' };
    const data = { 'security.enabled': true };
    await store.create('security', scope, { data, version: generateVersion(data) });
    const kv = new Map<string, string>();
    const storageKey = 'settings:tenant:discarded:security';
    const result = await projectLatestSettingsDocument(
      store,
      {
        async put(key: string, value: string) {
          kv.set(key, value);
          // A discarded restore removes the document and its key while this write is in flight.
          db.prepare(
            "DELETE FROM settings_documents WHERE doc_kind='settings_document' AND tenant_id='discarded'"
          ).run();
          kv.delete(key);
          kv.set(key, value);
        },
        async delete(key: string) {
          kv.delete(key);
        },
      } as unknown as KVNamespace,
      'security',
      scope,
      storageKey
    );
    expect(result).toBe('applied');
    expect(kv.has(storageKey)).toBe(false);
  });

  it('retries removing its own KV write when the first delete fails', async () => {
    const scope = { type: 'tenant' as const, id: 'discarded' };
    const data = { 'security.enabled': true };
    await store.create('security', scope, { data, version: generateVersion(data) });
    const kv = new Map<string, string>();
    const storageKey = 'settings:tenant:discarded:security';
    let deletes = 0;
    await projectLatestSettingsDocument(
      store,
      {
        async put(key: string, value: string) {
          kv.set(key, value);
          db.prepare(
            "DELETE FROM settings_documents WHERE doc_kind='settings_document' AND tenant_id='discarded'"
          ).run();
        },
        async delete(key: string) {
          if (++deletes === 1) throw new Error('kv unavailable');
          kv.delete(key);
        },
      } as unknown as KVNamespace,
      'security',
      scope,
      storageKey
    );
    expect(deletes).toBe(2);
    expect(kv.has(storageKey)).toBe(false);
  });

  it("reads a tenant's documents and the platform's copy state as one snapshot", async () => {
    const scope = { type: 'tenant' as const, id: 'acme' };
    const data = { 'security.enabled': true };
    const version = generateVersion(data);
    await store.create('security', scope, { data, version });
    await store.create('oauth', { type: 'tenant', id: 'other' }, { data, version });
    await store.create('oauth', { type: 'platform' }, { data, version });

    await expect(store.snapshot(['security', 'oauth'], scope)).resolves.toEqual({
      documents: new Map([
        ['security', { version, pending: true }],
        ['oauth', null],
      ]),
      platformPending: ['oauth'],
    });
    await store.markProjected('security', scope, version);
    await store.markProjected('oauth', { type: 'platform' }, version);
    await expect(store.snapshot(['security', 'oauth'], scope)).resolves.toEqual({
      documents: new Map([
        ['security', { version, pending: false }],
        ['oauth', null],
      ]),
      platformPending: [],
    });
    await expect(store.snapshot([], scope)).resolves.toEqual({
      documents: new Map(),
      platformPending: [],
    });
  });

  it('reads without creating anything when read-only', async () => {
    const readOnly = category(
      new SettingsManager({
        env: {},
        kv: { get: async (key: string) => values.get(key) ?? null, put } as unknown as KVNamespace,
        canonicalStore: store,
        cacheTTL: 0,
        strictReads: true,
        readOnly: true,
      })
    );
    const result = await readOnly.getAll('security', { type: 'tenant', id: 'tenant-a' });
    expect(result.values).toEqual({ 'security.enabled': true });
    expect(
      db
        .prepare(
          "SELECT count(*) AS n FROM settings_documents WHERE doc_kind='settings_document' AND scope_kind='tenant'"
        )
        .get()
    ).toEqual({
      n: 0,
    });
    await expect(
      readOnly.patch(
        'security',
        { type: 'tenant', id: 'tenant-a' },
        { ifMatch: result.version, set: { 'security.enabled': false } },
        'admin'
      )
    ).rejects.toThrow();
    expect(put).not.toHaveBeenCalled();
  });

  it('commits with CAS and leaves a retryable projection when KV fails', async () => {
    const first = manager();
    const initial = await first.getAll('security', { type: 'tenant', id: 'tenant-a' });
    // The manager tries the projection three times before leaving it to the scheduled retry.
    put.mockRejectedValueOnce(new Error('kv unavailable'));
    put.mockRejectedValueOnce(new Error('kv unavailable'));
    put.mockRejectedValueOnce(new Error('kv unavailable'));
    const changed = await first.patch(
      'security',
      { type: 'tenant', id: 'tenant-a' },
      { ifMatch: initial.version, set: { 'security.enabled': false } },
      'admin'
    );
    expect(changed.applied).toEqual(['security.enabled']);
    expect(changed.projection).toBe('pending');
    expect((await store.pending()).map(({ storageKey }) => storageKey)).toEqual([
      'settings:tenant:tenant-a:security',
    ]);
    expect((await manager().getAll('security', { type: 'tenant', id: 'tenant-a' })).values).toEqual(
      {
        'security.enabled': false,
      }
    );
    const [pending] = await store.pending();
    const backwardsClockStore = new DatabaseSettingsCanonicalStore(adapter(db), () => 1, logging());
    await backwardsClockStore.markProjected(pending.category, pending.scope, pending.version);
    const timestamps = db
      .prepare(
        "SELECT updated_at,projected_at FROM settings_documents WHERE doc_kind='settings_document' AND scope_kind='tenant'"
      )
      .get();
    expect(timestamps).toEqual({ updated_at: 102, projected_at: 102 });
  });

  it('projects on the retry when the first KV write fails', async () => {
    const first = manager();
    const initial = await first.getAll('security', { type: 'tenant', id: 'tenant-a' });
    put.mockRejectedValueOnce(new Error('kv unavailable'));
    const changed = await first.patch(
      'security',
      { type: 'tenant', id: 'tenant-a' },
      { ifMatch: initial.version, set: { 'security.enabled': false } },
      'admin'
    );
    expect(changed.projection).toBeUndefined();
    expect(await store.pending()).toEqual([]);
  });

  it('re-projects the latest document when a save lands after the pending list was read', async () => {
    const scope = { type: 'tenant' as const, id: 'tenant-a' };
    const first = manager();
    const initial = await first.getAll('security', scope);
    put.mockRejectedValue(new Error('kv unavailable'));
    const stale = await first.patch(
      'security',
      scope,
      { ifMatch: initial.version, set: { 'security.enabled': false } },
      'admin'
    );
    expect(stale.projection).toBe('pending');
    const [item] = await store.pending();

    // A newer save projects itself after the scheduled retry listed the older one.
    put.mockImplementation(async (key: string, value: string) => values.set(key, value));
    const latest = await manager().getAll('security', scope);
    await manager().patch(
      'security',
      scope,
      { ifMatch: latest.version, set: { 'security.enabled': true } },
      'admin'
    );

    const result = await projectLatestSettingsDocument(
      store,
      { put } as unknown as KVNamespace,
      item.category,
      item.scope,
      item.storageKey
    );
    expect(result).toBe('applied');
    expect(JSON.parse(values.get(item.storageKey)!)).toEqual({ 'security.enabled': true });
    expect(await store.pending()).toEqual([]);
  });

  it('lists recently projected documents for reconciliation', async () => {
    const scope = { type: 'tenant' as const, id: 'tenant-a' };
    const first = manager();
    const initial = await first.getAll('security', scope);
    await first.patch(
      'security',
      scope,
      { ifMatch: initial.version, set: { 'security.enabled': false } },
      'admin'
    );

    const recent = await store.recentlyProjected(0);
    expect(recent.map(({ storageKey }) => storageKey)).toEqual([
      'settings:tenant:tenant-a:security',
    ]);
    expect(await store.recentlyProjected(now + 1_000)).toEqual([]);
  });

  it('reports pending instead of failing when the canonical copy cannot be read after writing', async () => {
    const scope = { type: 'tenant' as const, id: 'tenant-a' };
    await manager().getAll('security', scope);
    const [initial] = await store.recentlyProjected(0);
    const flaky = {
      load: vi
        .fn()
        .mockImplementationOnce((c: string, s: typeof scope) => store.load(c, s))
        .mockRejectedValue(new Error('d1 unavailable')),
      markProjected: vi.fn(),
      markPending: vi.fn(async () => {}),
    };

    const result = await projectLatestSettingsDocument(
      flaky as never,
      { put } as unknown as KVNamespace,
      'security',
      scope,
      initial.storageKey
    );

    expect(result).toBe('pending');
    expect(flaky.markProjected).not.toHaveBeenCalled();
    expect(flaky.markPending).toHaveBeenCalledWith('security', scope, initial.version);
  });

  it('lists documents by when they were last reconciled, pending ones included', async () => {
    const data = { 'security.enabled': true };
    for (const tenant of ['tenant-b', 'tenant-a']) {
      const scope = { type: 'tenant' as const, id: tenant };
      now += 10;
      await store.create('security', scope, { data, version: generateVersion(data) });
    }
    await store.markProjected(
      'security',
      { type: 'tenant', id: 'tenant-a' },
      generateVersion(data)
    );

    // Created first, so reconciled least recently.
    let order = await store.leastRecentlyReconciled(5);
    expect(order.map(({ storageKey, projectionState }) => [storageKey, projectionState])).toEqual([
      ['settings:tenant:tenant-b:security', 'pending'],
      ['settings:tenant:tenant-a:security', 'applied'],
    ]);

    now += 10;
    await store.markReconciled('security', { type: 'tenant', id: 'tenant-b' });
    order = await store.leastRecentlyReconciled(5);
    expect(order.map(({ storageKey }) => storageKey)).toEqual([
      'settings:tenant:tenant-a:security',
      'settings:tenant:tenant-b:security',
    ]);
  });

  it('bootstraps a tenant document from the creation-time copy when SETTINGS has none', async () => {
    values.delete('settings:tenant:tenant-a:security');
    const legacy = new Map([
      ['settings:tenant:tenant-a:security', JSON.stringify({ 'security.enabled': false })],
    ]);
    const withLegacy = category(
      new SettingsManager({
        env: {},
        kv: { get: async (key: string) => values.get(key) ?? null, put } as unknown as KVNamespace,
        legacyKv: { get: async (key: string) => legacy.get(key) ?? null } as unknown as KVNamespace,
        canonicalStore: store,
        cacheTTL: 0,
        strictReads: true,
      })
    );

    const result = await withLegacy.getAll('security', { type: 'tenant', id: 'tenant-a' });

    expect(result.values).toEqual({ 'security.enabled': false });
    // Left pending, so the scheduled retry copies it to SETTINGS.
    expect((await store.pending()).map(({ storageKey }) => storageKey)).toEqual([
      'settings:tenant:tenant-a:security',
    ]);
  });

  it('marks only the given version pending again', async () => {
    const scope = { type: 'tenant' as const, id: 'tenant-a' };
    const first = manager();
    const initial = await first.getAll('security', scope);
    const saved = await first.patch(
      'security',
      scope,
      { ifMatch: initial.version, set: { 'security.enabled': false } },
      'admin'
    );
    expect(await store.pending()).toEqual([]);

    await store.markPending('security', scope, initial.version);
    expect(await store.pending()).toEqual([]);
    await store.markPending('security', scope, saved.version);
    expect((await store.pending()).map(({ version }) => version)).toEqual([saved.version]);
  });

  it('rejects a stale concurrent patch without replacing the canonical winner', async () => {
    const left = manager();
    const right = manager();
    const version = (await left.getAll('security', { type: 'tenant', id: 'tenant-a' })).version;
    await right.getAll('security', { type: 'tenant', id: 'tenant-a' });
    await left.patch(
      'security',
      { type: 'tenant', id: 'tenant-a' },
      { ifMatch: version, set: { 'security.enabled': false } },
      'left'
    );
    await expect(
      right.patch(
        'security',
        { type: 'tenant', id: 'tenant-a' },
        { ifMatch: version, set: { 'security.enabled': true } },
        'right'
      )
    ).rejects.toBeInstanceOf(ConflictError);
    expect((await store.load('security', { type: 'tenant', id: 'tenant-a' }))?.data).toEqual({
      'security.enabled': false,
    });
  });

  describe('an audit record committed with the save', () => {
    const tenant = { type: 'tenant', id: 'tenant-a' } as const;
    const auditRows = () =>
      db
        .prepare("SELECT id, action, resource_id FROM admin_audit_log WHERE action='fixture.audit'")
        .all();
    function audited(id: string) {
      return {
        statements: [
          {
            sql: `INSERT INTO admin_audit_log (id, tenant_id, action, result, created_at)
                  VALUES (?, 'tenant-a', 'fixture.audit', 'success', 1)`,
            params: [id],
          },
        ],
      };
    }
    async function saved() {
      const current = await manager().getAll('security', tenant);
      const data = { 'security.enabled': false };
      return { expected: current.version, document: { data, version: generateVersion(data) } };
    }

    it('commits the document and the record together', async () => {
      const { expected, document } = await saved();
      await expect(
        store.compareAndSet('security', tenant, expected, document, undefined, audited('a1'))
      ).resolves.toBe(true);
      expect((await store.load('security', tenant))?.version).toBe(document.version);
      expect(auditRows()).toEqual([{ id: 'a1', action: 'fixture.audit', resource_id: null }]);
    });

    it('commits neither when another save won the race', async () => {
      const { expected, document } = await saved();
      const other = { 'security.enabled': true, extra: 1 };
      await store.compareAndSet('security', tenant, expected, {
        data: other,
        version: generateVersion(other),
      });
      await expect(
        store.compareAndSet('security', tenant, expected, document, undefined, audited('a2'))
      ).resolves.toBe(false);
      expect((await store.load('security', tenant))?.version).toBe(generateVersion(other));
      expect(auditRows()).toEqual([]);
    });

    it('saves nothing and throws when the record cannot be written', async () => {
      const { expected, document } = await saved();
      db.prepare(
        "INSERT INTO admin_audit_log (id, tenant_id, action, result, created_at) VALUES ('taken', 'tenant-a', 'fixture.audit', 'success', 1)"
      ).run();
      await expect(
        store.compareAndSet('security', tenant, expected, document, undefined, audited('taken'))
      ).rejects.toThrow();
      expect((await store.load('security', tenant))?.version).toBe(expected);
      expect(auditRows()).toEqual([{ id: 'taken', action: 'fixture.audit', resource_id: null }]);
    });

    it('refuses an empty record, a missing batch and the Mapping Set history beside it', async () => {
      const { expected, document } = await saved();
      await expect(
        store.compareAndSet('security', tenant, expected, document, undefined, { statements: [] })
      ).rejects.toThrow('settings_canonical_store_invalid');
      const { batch: _batch, ...noBatch } = adapter(db);
      await expect(
        new DatabaseSettingsCanonicalStore(noBatch, () => now++).compareAndSet(
          'security',
          tenant,
          expected,
          document,
          undefined,
          audited('a3')
        )
      ).rejects.toThrow('settings_canonical_batch_required');
      expect((await store.load('security', tenant))?.version).toBe(expected);
      expect(auditRows()).toEqual([]);
    });

    it('lets the manager save a change only with its record, and never calls the callback', async () => {
      const auditCallback = vi.fn(async () => undefined);
      const coCommitAudit = vi.fn(async (event: { category: string; actor: string }) => [
        {
          sql: `INSERT INTO admin_audit_log (id, tenant_id, action, resource_id, result, created_at)
                VALUES ('m1', 'tenant-a', 'fixture.audit', ?, 'success', 1)`,
          params: [`${event.category}:${event.actor}`],
        },
      ]);
      const settings = category(
        new SettingsManager({
          env: {},
          kv: {
            get: async (key: string) => values.get(key) ?? null,
            put,
          } as unknown as KVNamespace,
          canonicalStore: store,
          cacheTTL: 0,
          strictReads: true,
          auditCallback,
          coCommitAudit,
        })
      );
      const { version } = await settings.getAll('security', tenant);
      const result = await settings.patch(
        'security',
        tenant,
        { ifMatch: version, set: { 'security.enabled': false } },
        'admin-1'
      );
      expect(result.applied).toEqual(['security.enabled']);
      expect(auditRows()).toEqual([
        { id: 'm1', action: 'fixture.audit', resource_id: 'security:admin-1' },
      ]);
      expect(coCommitAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'settings.updated',
          category: 'security',
          diff: { 'security.enabled': { before: true, after: false } },
        })
      );
      expect(auditCallback).not.toHaveBeenCalled();
    });

    it('lets the manager refuse a change when its record cannot be written', async () => {
      const settings = category(
        new SettingsManager({
          env: {},
          kv: {
            get: async (key: string) => values.get(key) ?? null,
            put,
          } as unknown as KVNamespace,
          canonicalStore: store,
          cacheTTL: 0,
          strictReads: true,
          coCommitAudit: async () => {
            throw new Error('audit_unavailable');
          },
        })
      );
      const { version } = await settings.getAll('security', tenant);
      await expect(
        settings.patch(
          'security',
          tenant,
          { ifMatch: version, set: { 'security.enabled': false } },
          'admin-1'
        )
      ).rejects.toThrow('audit_unavailable');
      // The read created nothing, and neither did the refused first save.
      expect(await store.load('security', tenant)).toBeNull();
    });

    describe('a document not stored yet', () => {
      const documentRows = () =>
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM settings_documents WHERE doc_kind='settings_document' AND scope_kind='tenant' AND scope_id='tenant-a' AND category_or_key='security'"
          )
          .get() as { n: number };
      function coCommitted(id = 'm1') {
        return category(
          new SettingsManager({
            env: {},
            kv: {
              get: async (key: string) => values.get(key) ?? null,
              put,
            } as unknown as KVNamespace,
            canonicalStore: store,
            cacheTTL: 0,
            strictReads: true,
            coCommitAudit: async () => [
              {
                sql: `INSERT INTO admin_audit_log (id, tenant_id, action, result, created_at)
                      VALUES (?, 'tenant-a', 'fixture.audit', 'success', 1)`,
                params: [id],
              },
            ],
          })
        );
      }

      it('is read without being created: the values and version it would be created with', async () => {
        const settings = coCommitted();
        const read = await settings.getAll('security', tenant);
        expect(read.values).toEqual({ 'security.enabled': true });
        expect(read.version).toBe(generateVersion({ 'security.enabled': true }));
        expect(await settings.getVersion('security', tenant)).toBe(read.version);
        expect(documentRows()).toEqual({ n: 0 });
        expect(put).not.toHaveBeenCalled();
        // Without KV data the version is that of the empty document, as a first view stores it.
        values.clear();
        expect((await coCommitted().getAll('security', tenant)).version).toBe(generateVersion({}));
        expect(documentRows()).toEqual({ n: 0 });
        // Without the co-committed audit, the first view still creates it (unchanged).
        expect((await manager().getAll('security', tenant)).version).toBe(generateVersion({}));
        expect(documentRows()).toEqual({ n: 1 });
      });

      it('is created by the first save, in the batch of its record', async () => {
        const settings = coCommitted();
        const { version } = await settings.getAll('security', tenant);
        await expect(
          settings.patch(
            'security',
            tenant,
            { ifMatch: version, set: { 'security.enabled': false } },
            'admin-1'
          )
        ).resolves.toMatchObject({ applied: ['security.enabled'] });
        expect(documentRows()).toEqual({ n: 1 });
        expect((await store.load('security', tenant))?.data).toEqual({ 'security.enabled': false });
        expect(auditRows()).toEqual([{ id: 'm1', action: 'fixture.audit', resource_id: null }]);
      });

      it('leaves no document when the first save fails its version check or its record', async () => {
        await expect(
          coCommitted().patch(
            'security',
            tenant,
            { ifMatch: generateVersion({ other: 1 }), set: { 'security.enabled': false } },
            'admin-1'
          )
        ).rejects.toBeInstanceOf(ConflictError);
        db.prepare(
          "INSERT INTO admin_audit_log (id, tenant_id, action, result, created_at) VALUES ('taken', 'tenant-a', 'fixture.audit', 'success', 1)"
        ).run();
        const settings = coCommitted('taken');
        const { version } = await settings.getAll('security', tenant);
        await expect(
          settings.patch(
            'security',
            tenant,
            { ifMatch: version, set: { 'security.enabled': false } },
            'admin-1'
          )
        ).rejects.toThrow();
        expect(documentRows()).toEqual({ n: 0 });
      });

      it('lets exactly one of two first saves commit, with its record alone', async () => {
        const absent = generateVersion({ 'security.enabled': true });
        const first = { 'security.enabled': false };
        const second = { 'security.enabled': false, extra: 1 };
        const create = (data: Record<string, unknown>, id: string) =>
          store.compareAndSet(
            'security',
            tenant,
            absent,
            { data, version: generateVersion(data) },
            undefined,
            { ...audited(id), createsDocument: true }
          );
        await expect(create(first, 'c1')).resolves.toBe(true);
        // The same document as well as another one: refused once a document exists.
        await expect(create(first, 'c2')).resolves.toBe(false);
        await expect(create(second, 'c3')).resolves.toBe(false);
        expect(documentRows()).toEqual({ n: 1 });
        expect((await store.load('security', tenant))?.version).toBe(generateVersion(first));
        expect(auditRows()).toEqual([{ id: 'c1', action: 'fixture.audit', resource_id: null }]);
      });

      it('throws, creating nothing, when a record statement fails', async () => {
        db.prepare(
          "INSERT INTO admin_audit_log (id, tenant_id, action, result, created_at) VALUES ('taken', 'tenant-a', 'fixture.audit', 'success', 1)"
        ).run();
        const data = { 'security.enabled': false };
        await expect(
          store.compareAndSet(
            'security',
            tenant,
            generateVersion({}),
            { data, version: generateVersion(data) },
            undefined,
            { ...audited('taken'), createsDocument: true }
          )
        ).rejects.toThrow();
        expect(documentRows()).toEqual({ n: 0 });
      });

      it('throws the record failure even when another save creates the document before it is read back', async () => {
        db.prepare(
          "INSERT INTO admin_audit_log (id, tenant_id, action, result, created_at) VALUES ('taken', 'tenant-a', 'fixture.audit', 'success', 1)"
        ).run();
        const other = { 'security.enabled': true, extra: 1 };
        const base = adapter(db);
        // Request A's batch fails on its audit row's key; request B's first save of the same
        // document commits before A reads the document back.
        const racing = {
          ...base,
          async batch(statements: PreparedStatement[]) {
            try {
              return await base.batch(statements);
            } catch (error) {
              await store.compareAndSet(
                'security',
                tenant,
                generateVersion({}),
                { data: other, version: generateVersion(other) },
                undefined,
                { ...audited('b1'), createsDocument: true }
              );
              throw error;
            }
          },
        };
        const data = { 'security.enabled': false };
        await expect(
          new DatabaseSettingsCanonicalStore(racing, () => now++).compareAndSet(
            'security',
            tenant,
            generateVersion({}),
            { data, version: generateVersion(data) },
            undefined,
            { ...audited('taken'), createsDocument: true }
          )
        ).rejects.toThrow(/admin_audit_log/u);
        expect((await store.load('security', tenant))?.version).toBe(generateVersion(other));
        expect(auditRows()).toEqual([
          { id: 'taken', action: 'fixture.audit', resource_id: null },
          { id: 'b1', action: 'fixture.audit', resource_id: null },
        ]);
      });
    });
  });

  describe('saving several categories at once with their audit records', () => {
    const tenant = { type: 'tenant', id: 'tenant-a' } as const;
    const auditRows = () =>
      db
        .prepare(
          "SELECT id, resource_id FROM admin_audit_log WHERE action='fixture.audit' ORDER BY id"
        )
        .all();
    const auditRow = (id: string, resourceId: string | null = null) => ({
      sql: `INSERT INTO admin_audit_log (id, tenant_id, action, resource_id, result, created_at)
            VALUES (?, 'tenant-a', 'fixture.audit', ?, 'success', 1)`,
      params: [id, resourceId],
    });
    const takenRow = () =>
      db
        .prepare(
          "INSERT INTO admin_audit_log (id, tenant_id, action, result, created_at) VALUES ('taken', 'tenant-a', 'fixture.audit', 'success', 1)"
        )
        .run();
    const auditCallback = vi.fn(async () => undefined);
    const before = { security: { 'security.enabled': true }, oauth: { 'oauth.sso_enabled': true } };
    const after = {
      security: { 'security.enabled': false },
      oauth: { 'oauth.sso_enabled': false },
    };

    function coCommitted(
      coCommitAudit: (event: { category: string }) => Promise<PreparedStatement[]> = async (
        event
      ) => [auditRow(`audit-${event.category}`, event.category)]
    ) {
      const settings = category(
        new SettingsManager({
          env: {},
          kv: { get: async () => null, put } as unknown as KVNamespace,
          canonicalStore: store,
          cacheTTL: 0,
          strictReads: true,
          auditCallback,
          coCommitAudit,
        })
      );
      settings.registerCategory({
        category: 'oauth',
        label: 'OAuth',
        description: 'OAuth',
        settings: {
          'oauth.sso_enabled': {
            key: 'oauth.sso_enabled',
            type: 'boolean',
            default: true,
            label: 'SSO',
            description: 'SSO',
            visibility: 'admin',
          },
        },
      });
      return settings;
    }
    async function seed(name: 'security' | 'oauth') {
      const data = before[name];
      await store.create(name, tenant, { data, version: generateVersion(data) });
    }
    async function changes(settings: SettingsManager) {
      return [
        {
          category: 'security',
          request: {
            ifMatch: (await settings.getAll('security', tenant)).version,
            set: after.security,
          },
        },
        {
          category: 'oauth',
          request: { ifMatch: (await settings.getAll('oauth', tenant)).version, set: after.oauth },
        },
      ];
    }
    /** What the store is asked to save: security and oauth, each from `expected` to `after`. */
    const writes = (creates: { security?: boolean; oauth?: boolean } = {}) =>
      (['security', 'oauth'] as const).map((name) => ({
        category: name,
        scope: tenant,
        expectedVersion: generateVersion(before[name]),
        document: { data: after[name], version: generateVersion(after[name]) },
        ...(creates[name] ? { createsDocument: true } : {}),
      }));

    beforeEach(() => auditCallback.mockClear());

    it.each([
      ['stored documents', ['security', 'oauth'] as const],
      ['one document stored and one not yet', ['security'] as const],
      ['documents not stored yet', [] as const],
    ])('commits every document and its record: %s', async (_name, stored) => {
      for (const name of stored) await seed(name);
      const batch = vi.spyOn(DatabaseSettingsCanonicalStore.prototype, 'compareAndSetMany');
      const settings = coCommitted();
      const results = await settings.patchMany(tenant, await changes(settings), 'admin-1');
      expect(results.map((result) => result.applied)).toEqual([
        ['security.enabled'],
        ['oauth.sso_enabled'],
      ]);
      expect((await store.load('security', tenant))?.data).toEqual(after.security);
      expect((await store.load('oauth', tenant))?.data).toEqual(after.oauth);
      expect(auditRows()).toEqual([
        { id: 'audit-oauth', resource_id: 'oauth' },
        { id: 'audit-security', resource_id: 'security' },
      ]);
      expect(batch).toHaveBeenCalledTimes(1);
      batch.mockRestore();
      expect(auditCallback).not.toHaveBeenCalled();
    });

    it('records only the documents that change', async () => {
      await seed('security');
      await seed('oauth');
      const settings = coCommitted();
      const [security, oauth] = await changes(settings);
      await settings.patchMany(
        tenant,
        [security, { ...oauth, request: { ifMatch: oauth.request.ifMatch } }],
        'admin-1'
      );
      expect(auditRows()).toEqual([{ id: 'audit-security', resource_id: 'security' }]);
    });

    it('commits nothing when a version is stale or a record cannot be prepared', async () => {
      await seed('security');
      await seed('oauth');
      const settings = coCommitted();
      const [security, oauth] = await changes(settings);
      const stale = { ...oauth, request: { ...oauth.request, ifMatch: generateVersion({}) } };
      await expect(settings.patchMany(tenant, [security, stale], 'admin-1')).rejects.toBeInstanceOf(
        ConflictError
      );
      const failing = coCommitted(async (event) => {
        if (event.category === 'oauth') throw new Error('audit_unavailable');
        return [auditRow('audit-security')];
      });
      await expect(failing.patchMany(tenant, [security, oauth], 'admin-1')).rejects.toThrow(
        'audit_unavailable'
      );
      expect((await store.load('security', tenant))?.data).toEqual(before.security);
      expect((await store.load('oauth', tenant))?.data).toEqual(before.oauth);
      expect(auditRows()).toEqual([]);
    });

    it('reports a conflict, committing nothing, when a document moves before the batch', async () => {
      await seed('security');
      await seed('oauth');
      const other = { 'oauth.sso_enabled': true, extra: 1 };
      const settings = coCommitted(async (event) => {
        if (event.category === 'oauth')
          await store.compareAndSet('oauth', tenant, generateVersion(before.oauth), {
            data: other,
            version: generateVersion(other),
          });
        return [auditRow(`audit-${event.category}`)];
      });
      await expect(
        settings.patchMany(tenant, await changes(settings), 'admin-1')
      ).rejects.toMatchObject({ currentVersion: generateVersion(other) });
      expect((await store.load('security', tenant))?.data).toEqual(before.security);
      expect((await store.load('oauth', tenant))?.data).toEqual(other);
      expect(auditRows()).toEqual([]);
    });

    it('answers false, committing nothing, when another save created a document first', async () => {
      await seed('security');
      await seed('oauth');
      await expect(
        store.compareAndSetMany(writes({ oauth: true }), { statements: [auditRow('late')] })
      ).resolves.toBe(false);
      expect((await store.load('security', tenant))?.data).toEqual(before.security);
      expect(auditRows()).toEqual([]);
    });

    it('throws, committing nothing, when a record statement fails', async () => {
      await seed('security');
      takenRow();
      await expect(
        store.compareAndSetMany(writes({ oauth: true }), {
          statements: [auditRow('first'), auditRow('taken')],
        })
      ).rejects.toThrow(/admin_audit_log/u);
      expect((await store.load('security', tenant))?.data).toEqual(before.security);
      expect(await store.load('oauth', tenant)).toBeNull();
      expect(auditRows()).toEqual([{ id: 'taken', resource_id: null }]);
    });

    it('never replays the batch, and throws when its answer is lost', async () => {
      await seed('security');
      await seed('oauth');
      const base = adapter(db);
      const options: unknown[] = [];
      const lossy = new DatabaseSettingsCanonicalStore(
        {
          ...base,
          async batch(statements: PreparedStatement[], batchOptions?: unknown) {
            options.push(batchOptions);
            await base.batch(statements);
            throw new Error('network');
          },
        },
        () => now++
      );
      await expect(
        lossy.compareAndSetMany(writes(), { statements: [auditRow('lost')] })
      ).rejects.toThrow('network');
      expect(options).toEqual([{ retry: false }]);
    });

    it('refuses an empty record, and creating a document without records', async () => {
      await expect(store.compareAndSetMany(writes(), { statements: [] })).rejects.toThrow(
        'settings_canonical_store_invalid'
      );
      await expect(store.compareAndSetMany(writes({ oauth: true }))).rejects.toThrow(
        'settings_canonical_store_invalid'
      );
    });
  });

  describe('saving several categories at once', () => {
    const tenant = { type: 'tenant', id: 'tenant-a' } as const;
    function twoCategories() {
      const settings = manager();
      settings.registerCategory({
        category: 'oauth',
        label: 'OAuth',
        description: 'fixture',
        settings: {
          'oauth.sso_enabled': {
            key: 'oauth.sso_enabled',
            type: 'boolean',
            default: true,
            label: 'SSO',
            description: 'fixture',
          },
        },
      });
      return settings;
    }

    it('saves every document and projects each to KV', async () => {
      const settings = twoCategories();
      const security = (await settings.getAll('security', tenant)).version;
      const oauth = (await settings.getAll('oauth', tenant)).version;
      const results = await settings.patchMany(
        tenant,
        [
          {
            category: 'security',
            request: { ifMatch: security, set: { 'security.enabled': false } },
          },
          { category: 'oauth', request: { ifMatch: oauth, set: { 'oauth.sso_enabled': false } } },
        ],
        'admin'
      );
      expect(results.map((result) => result.applied)).toEqual([
        ['security.enabled'],
        ['oauth.sso_enabled'],
      ]);
      expect((await store.load('security', tenant))?.data).toEqual({ 'security.enabled': false });
      expect((await store.load('oauth', tenant))?.data).toEqual({ 'oauth.sso_enabled': false });
      expect(JSON.parse(values.get('settings:tenant:tenant-a:oauth') ?? '{}')).toEqual({
        'oauth.sso_enabled': false,
      });
    });

    it('saves none when another save changed one of them in between', async () => {
      const settings = twoCategories();
      const security = (await settings.getAll('security', tenant)).version;
      const oauth = (await settings.getAll('oauth', tenant)).version;
      // The second document changes after both were read: the store refuses the pair.
      const decided = await store.load('oauth', tenant);
      const other = { 'oauth.sso_enabled': true, extra: 1 };
      await store.compareAndSet('oauth', tenant, decided?.version ?? '', {
        data: other,
        version: generateVersion(other),
      });
      await expect(
        settings.patchMany(
          tenant,
          [
            {
              category: 'security',
              request: { ifMatch: security, set: { 'security.enabled': false } },
            },
            { category: 'oauth', request: { ifMatch: oauth, set: { 'oauth.sso_enabled': false } } },
          ],
          'admin'
        )
      ).rejects.toBeInstanceOf(ConflictError);
      expect((await store.load('security', tenant))?.data).toEqual({ 'security.enabled': true });
    });

    it('counts a document another save already wrote the same way as saved, never half of it', async () => {
      await manager().getAll('security', tenant);
      const first = await store.load('security', tenant);
      const seed = { 'oauth.sso_enabled': true };
      const oauth = await store.create('oauth', tenant, {
        data: seed,
        version: generateVersion(seed),
      });
      const next = { 'security.enabled': false };
      const later = { 'oauth.sso_enabled': false };
      // Another request saved exactly this security document first.
      await store.compareAndSet('security', tenant, first?.version ?? '', {
        data: next,
        version: generateVersion(next),
      });
      await expect(
        store.compareAndSetMany([
          {
            category: 'security',
            scope: tenant,
            expectedVersion: first?.version ?? '',
            document: { data: next, version: generateVersion(next) },
          },
          {
            category: 'oauth',
            scope: tenant,
            expectedVersion: oauth.version,
            document: { data: later, version: generateVersion(later) },
          },
        ])
      ).resolves.toBe(true);
      expect((await store.load('oauth', tenant))?.data).toEqual(later);
    });

    it('passes on a failure it cannot read as saved or refused', async () => {
      await manager().getAll('security', tenant);
      const first = await store.load('security', tenant);
      const base = adapter(db);
      const next = { 'security.enabled': false };
      const other = { 'security.enabled': true, later: 1 };
      // The batch commits, its answer is lost, and another save changes the document at once.
      const lossy = new DatabaseSettingsCanonicalStore(
        {
          ...base,
          async batch(statements: PreparedStatement[]) {
            await base.batch(statements);
            await store.compareAndSet('security', tenant, generateVersion(next), {
              data: other,
              version: generateVersion(other),
            });
            throw new Error('network');
          },
        },
        () => now++
      );
      await expect(
        lossy.compareAndSetMany([
          {
            category: 'security',
            scope: tenant,
            expectedVersion: first?.version ?? '',
            document: { data: next, version: generateVersion(next) },
          },
        ])
      ).rejects.toThrow('network');
    });

    it('does not read a refusal on a retry as nothing saved', async () => {
      await manager().getAll('security', tenant);
      const first = await store.load('security', tenant);
      const base = adapter(db);
      const next = { 'security.enabled': false };
      const other = { 'security.enabled': true, later: 1 };
      // The first try commits and its answer is lost; another save changes the document; the
      // retry is refused by the check. The refusal says nothing about the first try.
      const retried = new DatabaseSettingsCanonicalStore(
        {
          ...base,
          async batch(statements: PreparedStatement[]) {
            await base.batch(statements);
            await store.compareAndSet('security', tenant, generateVersion(next), {
              data: other,
              version: generateVersion(other),
            });
            const refused = new Error('NOT NULL constraint failed: settings_documents.id');
            throw Object.assign(
              new Error('D1Adapter.batch failed after retries exhausted', { cause: refused }),
              {
                attempts: 2,
              }
            );
          },
        },
        () => now++
      );
      await expect(
        retried.compareAndSetMany([
          {
            category: 'security',
            scope: tenant,
            expectedVersion: first?.version ?? '',
            document: { data: next, version: generateVersion(next) },
          },
        ])
      ).rejects.toThrow('retries exhausted');
    });

    it('saves nothing when the first document does not exist', async () => {
      const seed = { 'oauth.sso_enabled': true };
      const oauth = await store.create('oauth', tenant, {
        data: seed,
        version: generateVersion(seed),
      });
      const next = { 'security.enabled': false };
      const later = { 'oauth.sso_enabled': false };
      await expect(
        store.compareAndSetMany([
          {
            category: 'security',
            scope: tenant,
            expectedVersion: generateVersion({}),
            document: { data: next, version: generateVersion(next) },
          },
          {
            category: 'oauth',
            scope: tenant,
            expectedVersion: oauth.version,
            document: { data: later, version: generateVersion(later) },
          },
        ])
      ).resolves.toBe(false);
      expect((await store.load('oauth', tenant))?.data).toEqual(seed);
    });

    it('reads a batch whose answer was lost after it committed as saved', async () => {
      await manager().getAll('security', tenant);
      const first = await store.load('security', tenant);
      const base = adapter(db);
      const lossy = new DatabaseSettingsCanonicalStore(
        {
          ...base,
          async batch(statements: PreparedStatement[]) {
            await base.batch(statements);
            throw new Error('network');
          },
        },
        () => now++
      );
      const next = { 'security.enabled': false };
      await expect(
        lossy.compareAndSetMany([
          {
            category: 'security',
            scope: tenant,
            expectedVersion: first?.version ?? '',
            document: { data: next, version: generateVersion(next) },
          },
        ])
      ).resolves.toBe(true);
    });

    it('applies none of the batch when a later document is not at its version', async () => {
      await manager().getAll('security', tenant);
      const first = await store.load('security', tenant);
      const seed = { 'oauth.sso_enabled': true };
      await store.create('oauth', tenant, { data: seed, version: generateVersion(seed) });
      const next = { 'security.enabled': false };
      const later = { 'oauth.sso_enabled': false };
      const stale = generateVersion({ stale: true });
      await expect(
        store.compareAndSetMany([
          {
            category: 'security',
            scope: tenant,
            expectedVersion: first?.version ?? '',
            document: { data: next, version: generateVersion(next) },
          },
          {
            category: 'oauth',
            scope: tenant,
            expectedVersion: stale,
            document: { data: later, version: generateVersion(later) },
          },
        ])
      ).resolves.toBe(false);
      expect((await store.load('security', tenant))?.version).toBe(first?.version ?? '');
      expect((await store.load('oauth', tenant))?.data).toEqual(seed);
    });
  });

  it('rejects a canonical JSON document larger than one MiB in UTF-8 bytes', async () => {
    const data = { label: 'あ'.repeat(400_000) };
    await expect(
      store.create(
        'custom',
        { type: 'tenant', id: 'tenant-b' },
        {
          data,
          version: generateVersion(data),
        }
      )
    ).rejects.toThrow('settings_canonical_store_invalid');
  });

  it('replaces bootstrap settings while retaining a pending projection revision', async () => {
    const scope = { type: 'tenant', id: 'tenant-bootstrap' } as const;
    const first = { enabled: false };
    const second = { enabled: true };
    await store.replace('bootstrap', scope, { data: first, version: generateVersion(first) });
    await store.replace('bootstrap', scope, { data: second, version: generateVersion(second) });

    expect(await store.load('bootstrap', scope)).toEqual({
      data: second,
      version: generateVersion(second),
    });
    expect(
      db
        .prepare(
          `SELECT revision,projection_state,projected_at FROM settings_documents
          WHERE doc_kind='settings_document' AND tenant_id='tenant-bootstrap'`
        )
        .get()
    ).toEqual({ revision: 2, projection_state: 'pending', projected_at: null });
  });

  it('enforces storage identity and digest constraints during direct restore writes and loads', async () => {
    const insert = db.prepare(
      `INSERT INTO settings_documents
      (id,doc_kind,scope_kind,tenant_id,scope_id,category_or_key,document_json,version_hash,revision,projection_state,created_at,updated_at,projected_at)
      VALUES(?,'settings_document',?,?,?,?,?,?,1,'pending',0,0,NULL)`
    );
    expect(() =>
      insert.run(
        'settings:tenant:null:security',
        'tenant',
        null,
        'tenant-a',
        'security',
        '{}',
        'sha256:44136fa355b3678a'
      )
    ).toThrow();
    insert.run(
      'settings:tenant:tenant-a:different:security',
      'tenant',
      'tenant-a',
      'different',
      'security',
      '{}',
      'sha256:44136fa355b3678a'
    );
    await expect(store.load('security', { type: 'tenant', id: 'tenant-a' })).resolves.toBeNull();
    await expect(store.pending()).rejects.toThrow('settings_canonical_store_invalid');
    db.prepare(
      "DELETE FROM settings_documents WHERE id='settings:tenant:tenant-a:different:security'"
    ).run();

    insert.run(
      'settings:tenant:tenant-a:tenant-a:security',
      'tenant',
      'tenant-a',
      'tenant-a',
      'security',
      '{}',
      'sha256:GGGGGGGGGGGGGGGG'
    );
    await expect(store.load('security', { type: 'tenant', id: 'tenant-a' })).rejects.toThrow(
      'settings_canonical_store_invalid'
    );
    await expect(
      store.create(
        'security',
        { type: 'tenant', id: 'tenant-c' },
        { data: {}, version: 'sha256:GGGGGGGGGGGGGGGG' }
      )
    ).rejects.toThrow('settings_canonical_store_invalid');
  });
  describe('atomic tenant Mapping Set choice history', () => {
    const key = 'identity_mapping.oidc_default_set_id';
    const scope = { type: 'tenant', id: 'tenant-a' } as const;
    const history = () =>
      db
        .prepare(
          "SELECT id,tenant_id,tier_or_scope AS tier,client_id,before_json,after_json,actor_id,actor_type,via,bulk_id,source_version,status,created_at,updated_at,committed_at,last_reconciled_at,receipt_acknowledged_at FROM admin_config_history WHERE resource_type='identity_mapping_level' ORDER BY created_at,id"
        )
        .all() as unknown as IdentityMappingLevelHistoryRow[];
    function mappingManager(metadata: Partial<IdentityMappingLevelHistoryMetadata> = {}) {
      const m = new SettingsManager({
        env: {},
        kv: { get: async (k: string) => values.get(k) ?? null, put } as unknown as KVNamespace,
        canonicalStore: store,
        cacheTTL: 0,
        identityMappingHistory: {
          actorId: 'admin-1',
          actorType: 'human',
          via: 'settings',
          ...metadata,
        },
      });
      m.registerCategory(IDENTITY_MAPPING_CATEGORY_META);
      return m;
    }
    it('commits one raw before/after row with the canonical CAS, and omits a no-op', async () => {
      const m = mappingManager();
      const initial = await m.getAll('identity-mapping', scope);
      const saved = await m.patch(
        'identity-mapping',
        scope,
        { ifMatch: initial.version, set: { [key]: 'set-a' } },
        'admin-1'
      );
      expect(history()).toMatchObject([
        {
          tenant_id: 'tenant-a',
          tier: 'tenant_default',
          client_id: null,
          before_json: 'null',
          after_json: '"set-a"',
          actor_id: 'admin-1',
          actor_type: 'human',
          via: 'settings',
          source_version: saved.version,
          status: 'committed',
        },
      ]);
      expect(history()[0].committed_at).toBe(history()[0].created_at);
      expect(await logFixture.rows('admin.identity_mapping_level_history')).toEqual([
        expect.objectContaining({
          id: history()[0].id,
          source_version: saved.version,
          status: 'committed',
          before_json: 'null',
          after_json: '"set-a"',
        }),
      ]);
      await m.patch(
        'identity-mapping',
        scope,
        { ifMatch: saved.version, set: { [key]: 'set-a' } },
        'admin-1'
      );
      expect(history()).toHaveLength(1);
    });
    it('records clear as null even when the platform default is inherited', async () => {
      values.set('settings:platform:identity-mapping', JSON.stringify({ [key]: 'set-platform' }));
      values.set('settings:tenant:tenant-a:identity-mapping', JSON.stringify({ [key]: 'set-a' }));
      const m = mappingManager();
      const initial = await m.getAll('identity-mapping', scope, {
        parents: [{ type: 'platform' }],
      });
      await m.patch(
        'identity-mapping',
        scope,
        { ifMatch: initial.version, clear: [key] },
        'admin-1',
        { parents: [{ type: 'platform' }] }
      );
      expect(history()).toMatchObject([{ before_json: '"set-a"', after_json: 'null' }]);
      expect(
        (await m.getAll('identity-mapping', scope, { parents: [{ type: 'platform' }] })).values[key]
      ).toBe('set-platform');
    });
    it('does not leave history for a stale CAS', async () => {
      const first = mappingManager();
      const stale = await first.getAll('identity-mapping', scope);
      await first.patch(
        'identity-mapping',
        scope,
        { ifMatch: stale.version, set: { [key]: 'set-a' } },
        'admin-1'
      );
      await expect(
        mappingManager().patch(
          'identity-mapping',
          scope,
          { ifMatch: stale.version, set: { [key]: 'set-b' } },
          'admin-1'
        )
      ).rejects.toBeInstanceOf(ConflictError);
      expect(history()).toHaveLength(1);
      expect((await store.load('identity-mapping', scope))?.data[key]).toBe('set-a');
    });
    it('refuses a restore after A to B to A even when the raw settings hash has returned', async () => {
      const m = mappingManager();
      const initial = await m.getAll('identity-mapping', scope);
      const first = await m.patch(
        'identity-mapping',
        scope,
        { ifMatch: initial.version, set: { [key]: 'set-a' } },
        'admin-1'
      );
      const expectedLatestHistoryId = history()[0].id;
      const second = await m.patch(
        'identity-mapping',
        scope,
        { ifMatch: first.version, set: { [key]: 'set-b' } },
        'admin-1'
      );
      const third = await m.patch(
        'identity-mapping',
        scope,
        { ifMatch: second.version, set: { [key]: 'set-a' } },
        'admin-1'
      );
      expect(third.version).toBe(first.version);
      await expect(
        mappingManager({ via: 'restore', expectedLatestHistoryId }).patch(
          'identity-mapping',
          scope,
          { ifMatch: first.version, set: { [key]: 'set-restore' } },
          'admin-1'
        )
      ).rejects.toBeInstanceOf(ConflictError);
      expect(history()).toHaveLength(3);
      expect((await store.load('identity-mapping', scope))?.data[key]).toBe('set-a');
      await mappingManager({ via: 'restore', expectedLatestHistoryId: history()[2].id }).patch(
        'identity-mapping',
        scope,
        { ifMatch: third.version, set: { [key]: 'set-restore' } },
        'admin-1'
      );
      expect(history()).toHaveLength(4);
      expect(history()[3]).toMatchObject({ via: 'restore', after_json: '"set-restore"' });
    });
    it('does not insert history if another writer wins between the read and the atomic CAS', async () => {
      const original = store;
      const sql = adapter(db);
      store = new DatabaseSettingsCanonicalStore(
        {
          ...sql,
          async batch(statements) {
            const current = await original.load('identity-mapping', scope);
            if (!current) throw new Error('fixture_missing_canonical_document');
            const data = { [key]: 'set-winner' };
            expect(
              await original.compareAndSet('identity-mapping', scope, current.version, {
                data,
                version: generateVersion(data),
              })
            ).toBe(true);
            return sql.batch(statements);
          },
        },
        () => now++,
        logging()
      );
      const m = mappingManager();
      const initial = await m.getAll('identity-mapping', scope);
      await expect(
        m.patch(
          'identity-mapping',
          scope,
          { ifMatch: initial.version, set: { [key]: 'set-loser' } },
          'admin-1'
        )
      ).rejects.toBeInstanceOf(ConflictError);
      expect(history()).toEqual([]);
      expect((await original.load('identity-mapping', scope))?.data[key]).toBe('set-winner');
    });
    it('confirms its committed history when the successful atomic batch response is lost', async () => {
      const sql = adapter(db);
      store = new DatabaseSettingsCanonicalStore(
        {
          ...sql,
          async batch(statements) {
            await sql.batch(statements);
            throw new Error('response_lost');
          },
        },
        () => now++,
        logging()
      );
      const m = mappingManager();
      const initial = await m.getAll('identity-mapping', scope);
      const result = await m.patch(
        'identity-mapping',
        scope,
        { ifMatch: initial.version, set: { [key]: 'set-a' } },
        'admin-1'
      );
      expect(history()).toMatchObject([{ status: 'committed', source_version: result.version }]);
      expect((await store.load('identity-mapping', scope))?.data[key]).toBe('set-a');
    });
    it('rolls history back when the source update fails, and keeps the original document', async () => {
      const m = mappingManager();
      const initial = await m.getAll('identity-mapping', scope);
      db.exec(
        `CREATE TRIGGER refuse_mapping_update BEFORE UPDATE ON settings_documents WHEN NEW.doc_kind='settings_document' AND NEW.category_or_key='identity-mapping' BEGIN SELECT RAISE(ABORT,'source_write_failed'); END`
      );
      await expect(
        m.patch(
          'identity-mapping',
          scope,
          { ifMatch: initial.version, set: { [key]: 'set-a' } },
          'admin-1'
        )
      ).rejects.toThrow('source_write_failed');
      expect(history()).toEqual([]);
      expect((await store.load('identity-mapping', scope))?.data).toEqual({});
    });
    it('keeps the source unchanged when the history insert fails', async () => {
      const m = mappingManager();
      const initial = await m.getAll('identity-mapping', scope);
      db.exec(
        `CREATE TRIGGER refuse_mapping_history BEFORE INSERT ON admin_config_history WHEN NEW.resource_type='identity_mapping_level' BEGIN SELECT RAISE(ABORT,'history_write_failed'); END`
      );
      await expect(
        m.patch(
          'identity-mapping',
          scope,
          { ifMatch: initial.version, set: { [key]: 'set-a' } },
          'admin-1'
        )
      ).rejects.toThrow('history_write_failed');
      expect(history()).toEqual([]);
      expect((await store.load('identity-mapping', scope))?.data).toEqual({});
    });
    it.each(['bulk_apply', 'restore'] as const)(
      'preserves %s provenance independently of the audit',
      async (via) => {
        const m = mappingManager({
          via,
          bulkId: via === 'bulk_apply' ? 'bulk-1' : undefined,
          actorType: 'machine',
        });
        const initial = await m.getAll('identity-mapping', scope);
        await m.patch(
          'identity-mapping',
          scope,
          { ifMatch: initial.version, set: { [key]: 'none' } },
          'admin-1'
        );
        expect(history()).toMatchObject([
          {
            via,
            actor_type: 'machine',
            bulk_id: via === 'bulk_apply' ? 'bulk-1' : null,
            after_json: '"none"',
          },
        ]);
      }
    );
    it('keeps history committed when only the KV projection fails', async () => {
      const m = mappingManager();
      const initial = await m.getAll('identity-mapping', scope);
      put.mockRejectedValue(new Error('kv_unavailable'));
      const result = await m.patch(
        'identity-mapping',
        scope,
        { ifMatch: initial.version, set: { [key]: 'set-a' } },
        'admin-1'
      );
      expect(result.projection).toBe('pending');
      expect(history()).toMatchObject([{ status: 'committed', after_json: '"set-a"' }]);
    });
  });
});
