import { describe, expect, it } from 'vitest';
import { SAMLAggregateMetadataStore } from '../SAMLAggregateMetadataStore';
import type { Env } from '../../types/env';

class MockDurableObjectState implements Partial<DurableObjectState> {
  private readonly values = new Map<string, unknown>();
  readonly listCalls: Array<string | null> = [];

  storage: DurableObjectStorage = {
    get: async <T>(keyOrKeys: string | string[]): Promise<T | Map<string, T> | undefined> => {
      if (Array.isArray(keyOrKeys)) {
        const result = new Map<string, T>();
        for (const key of keyOrKeys) {
          if (this.values.has(key)) {
            result.set(key, this.values.get(key) as T);
          }
        }
        return result;
      }
      return this.values.get(keyOrKeys) as T | undefined;
    },
    put: async (keyOrEntries: string | Record<string, unknown>, value?: unknown): Promise<void> => {
      if (typeof keyOrEntries === 'string') {
        this.values.set(keyOrEntries, value);
        return;
      }
      for (const [key, entryValue] of Object.entries(keyOrEntries)) {
        this.values.set(key, entryValue);
      }
    },
    delete: async (keyOrKeys: string | string[]): Promise<boolean | number> => {
      if (typeof keyOrKeys === 'string') {
        const existed = this.values.has(keyOrKeys);
        this.values.delete(keyOrKeys);
        return existed;
      }
      let deleted = 0;
      for (const key of keyOrKeys) {
        if (this.values.delete(key)) {
          deleted++;
        }
      }
      return deleted;
    },
    deleteAll: async (): Promise<void> => {
      this.values.clear();
    },
    list: async <T>(options?: DurableObjectListOptions): Promise<Map<string, T>> => {
      this.listCalls.push(options?.prefix ?? null);
      const prefix = options?.prefix;
      if (!prefix) {
        return new Map(this.values as Map<string, T>);
      }
      const filtered = new Map<string, T>();
      for (const [key, value] of this.values.entries()) {
        if (key.startsWith(prefix)) {
          filtered.set(key, value as T);
        }
      }
      return filtered;
    },
    transaction: async <T>(closure: (txn: DurableObjectStorage) => Promise<T>): Promise<T> =>
      closure(this.storage),
    getAlarm: async (): Promise<number | null> => null,
    setAlarm: async (): Promise<void> => {},
    deleteAlarm: async (): Promise<void> => {},
    sync: async (): Promise<void> => {},
    transactionSync: <T>(closure: () => T): T => closure(),
    sql: {} as SqlStorage,
    kv: {} as KVNamespace,
    getCurrentBookmark: (): string => '',
    getBookmarkForTime: (): string => '',
    onNextSessionRestoreBookmark: (): void => {},
  } as unknown as DurableObjectStorage;

  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
    return callback();
  }

  waitUntil(): void {
    // No-op for testing.
  }
}

function createStore(): SAMLAggregateMetadataStore {
  return new SAMLAggregateMetadataStore(
    new MockDurableObjectState() as unknown as DurableObjectState,
    {} as Env
  );
}

describe('SAMLAggregateMetadataStore', () => {
  it('stores preview XML in chunks and serves paged searchable entities', async () => {
    const store = createStore();
    const metadataXml = `<md:EntitiesDescriptor ID="_a">${'x'.repeat(130 * 1024)}</md:EntitiesDescriptor>`;

    const previewResponse = await store.fetch(
      new Request('https://saml-aggregate-metadata.local/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          previewId: 'preview-1',
          tenantId: 'tenant-a',
          metadataXml,
          metadataUrl: 'https://metadata.example.test/aggregate.xml',
          entities: [
            {
              entityId: 'https://idp.example.test/idp',
              role: 'saml_idp',
              displayName: 'Example IdP',
              keywords: ['category:location:tohoku'],
              certificateCount: 1,
            },
            {
              entityId: 'https://sp.example.test/sp',
              role: 'saml_sp',
              acsUrl: 'https://sp.example.test/acs',
              keywords: ['category:location:kanto'],
              certificateCount: 0,
            },
          ],
          verification: { status: 'verified', policy: 'strict' },
        }),
      })
    );

    expect(previewResponse.status).toBe(200);

    const storedResponse = await store.fetch(
      new Request('https://saml-aggregate-metadata.local/preview/preview-1')
    );
    const stored = (await storedResponse.json()) as { metadataXml: string; tenantId: string };
    expect(stored.tenantId).toBe('tenant-a');
    expect(stored.metadataXml).toBe(metadataXml);

    const entitiesResponse = await store.fetch(
      new Request(
        'https://saml-aggregate-metadata.local/preview/preview-1/entities?query=sp&offset=0&limit=1'
      )
    );
    const entities = (await entitiesResponse.json()) as {
      total: number;
      entities: Array<{ entityId: string }>;
      keywordFacets: Array<{ category: string; values: Array<{ keyword: string; count: number }> }>;
    };

    expect(entities.total).toBe(1);
    expect(entities.entities).toEqual([
      {
        entityId: 'https://sp.example.test/sp',
        role: 'saml_sp',
        acsUrl: 'https://sp.example.test/acs',
        keywords: ['category:location:kanto'],
        certificateCount: 0,
      },
    ]);
    expect(entities.keywordFacets).toEqual([
      {
        category: 'location',
        label: 'location',
        values: [{ keyword: 'category:location:kanto', label: 'kanto', count: 1 }],
      },
    ]);

    const filteredResponse = await store.fetch(
      new Request(
        'https://saml-aggregate-metadata.local/preview/preview-1/entities?keyword=category%3Alocation%3Atohoku'
      )
    );
    const filtered = (await filteredResponse.json()) as {
      total: number;
      entities: Array<{ entityId: string }>;
    };
    expect(filtered.total).toBe(1);
    expect(filtered.entities[0].entityId).toBe('https://idp.example.test/idp');
  });

  it('tracks batch progress and per-entity results', async () => {
    const store = createStore();

    const startResponse = await store.fetch(
      new Request('https://saml-aggregate-metadata.local/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchId: 'batch-1', tenantId: 'tenant-a', total: 2 }),
      })
    );
    expect(startResponse.status).toBe(200);

    await store.fetch(
      new Request('https://saml-aggregate-metadata.local/batch/batch-1/result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entityId: 'https://idp.example.test/idp',
          success: true,
          providerId: 'provider-1',
        }),
      })
    );
    await store.fetch(
      new Request('https://saml-aggregate-metadata.local/batch/batch-1/result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entityId: 'https://sp.example.test/sp',
          success: false,
          error: 'Provider already exists',
        }),
      })
    );
    await store.fetch(
      new Request('https://saml-aggregate-metadata.local/batch/batch-1/complete', {
        method: 'POST',
      })
    );

    const statusResponse = await store.fetch(
      new Request('https://saml-aggregate-metadata.local/batch/batch-1')
    );
    const status = (await statusResponse.json()) as {
      tenantId: string;
      status: string;
      processed: number;
      succeeded: number;
      failed: number;
      results: unknown[];
    };

    expect(status.tenantId).toBe('tenant-a');
    expect(status.status).toBe('completed');
    expect(status.processed).toBe(2);
    expect(status.succeeded).toBe(1);
    expect(status.failed).toBe(1);
    expect(status.results).toHaveLength(2);
  });

  it('evicts excess previews and purges expired previews and batches on alarm()', async () => {
    const state = new MockDurableObjectState();
    const store = new SAMLAggregateMetadataStore(state as unknown as DurableObjectState, {} as Env);

    const now = Date.now();
    await store.storePreview({
      previewId: 'expired-preview',
      tenantId: 'tenant-a',
      metadataXml: '<md:EntitiesDescriptor/>',
      entities: [],
      verification: { status: 'verified', policy: 'strict' },
      expiresAt: now - 1_000,
    });
    for (let i = 0; i < 12; i++) {
      await store.storePreview({
        previewId: `active-${i}`,
        tenantId: 'tenant-a',
        metadataXml: '<md:EntitiesDescriptor/>',
        entities: [],
        verification: { status: 'verified', policy: 'strict' },
        expiresAt: now + 60_000,
      });
    }

    expect(await store.getPreview('expired-preview')).toBeNull();
    expect(await store.getPreview('active-0')).toBeNull();
    expect(await store.getPreview('active-1')).toBeNull();
    expect(await store.getPreviewSummary('active-11')).toMatchObject({
      previewId: 'active-11',
      tenantId: 'tenant-a',
    });

    await state.storage.put('batch:expired-batch', {
      batchId: 'expired-batch',
      tenantId: 'tenant-a',
      status: 'completed',
      total: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      startedAt: now - 120_000,
      completedAt: now - 60_000,
      expiresAt: now - 1,
      results: [],
    });
    await store.alarm();
    expect(await store.getBatch('expired-batch')).toBeNull();
    // Every retention and alarm scan uses explicit manifest/batch prefixes and never scans raw XML chunks.
    expect(
      state.listCalls.every((prefix) => prefix === 'preview_manifest:' || prefix === 'batch:')
    ).toBe(true);
  });

  it('evicts terminal batches first and refuses a 26th batch with 429 when all 25 slots are running', async () => {
    const state = new MockDurableObjectState();
    const store = new SAMLAggregateMetadataStore(state as unknown as DurableObjectState, {} as Env);

    for (let i = 0; i < 25; i++) {
      const response = await store.fetch(
        new Request('https://saml-aggregate-metadata.local/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ batchId: `running-${i}`, tenantId: 'tenant-a', total: 3 }),
        })
      );
      expect(response.status).toBe(200);
    }

    const rejected = await store.fetch(
      new Request('https://saml-aggregate-metadata.local/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchId: 'running-overflow', tenantId: 'tenant-a', total: 3 }),
      })
    );
    expect(rejected.status).toBe(429);
    expect(await rejected.json()).toMatchObject({ error: 'batch_limit_exceeded' });
    // The oldest running batch was NOT evicted.
    expect(await store.getBatch('running-0')).toMatchObject({
      batchId: 'running-0',
      status: 'running',
    });

    // Once one batch finishes, a new batch evicts that completed slot and succeeds.
    await store.completeBatch('running-0');
    const admitted = await store.fetch(
      new Request('https://saml-aggregate-metadata.local/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchId: 'running-25', tenantId: 'tenant-a', total: 3 }),
      })
    );
    expect(admitted.status).toBe(200);
    expect(await store.getBatch('running-0')).toBeNull();
    expect(await store.getBatch('running-1')).toMatchObject({ status: 'running' });
  });
});
