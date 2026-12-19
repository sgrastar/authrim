import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SqlStorageCursor, SqlStorageValue } from '@cloudflare/workers-types';
/* eslint-disable @typescript-eslint/no-base-to-string */
import { VPRequestStore } from '../VPRequestStore';
import type { VPRequestState } from '../../../types';

type Row = Record<string, SqlStorageValue>;
function cursor(rows: Row[] = [], _changes = 0): SqlStorageCursor<Row> {
  return {
    columnNames: rows.length ? Object.keys(rows[0]) : [],
    rowsRead: rows.length,
    // Cloudflare counts index writes in `rowsWritten`; the store must count RETURNING rows.
    get rowsWritten(): never {
      throw new Error('rowsWritten differs on Cloudflare; count RETURNING rows instead');
    },
    toArray: () => rows,
    one: () => rows[0],
    raw: () => rows.map(Object.values),
    [Symbol.iterator]: () => rows[Symbol.iterator](),
  } as unknown as SqlStorageCursor<Row>;
}

class MemoryVpSql {
  rows = new Map<string, Row>();
  exec<T extends Record<string, SqlStorageValue>>(
    query: string,
    ...p: SqlStorageValue[]
  ): SqlStorageCursor<T> {
    const q = query.replace(/\s+/g, ' ').trim();
    if (q.startsWith('PRAGMA table_info')) return cursor([{ pk: 1, notnull: 1 }]) as never;
    if (q.startsWith("SELECT name FROM pragma_table_info('admin_vp_requests')")) {
      return cursor(
        ['mode', 'expected_origin', 'encryption_jwk'].map((name) => ({ name }))
      ) as never;
    }
    if (q.startsWith('CREATE TABLE') || q.startsWith('CREATE INDEX')) return cursor() as never;
    if (q.startsWith('INSERT INTO vp_requests')) {
      const [
        id,
        tenant,
        client,
        user,
        profileId,
        profileVersionId,
        verificationFlowVersionId,
        mappingVersionId,
        mappingSnapshotHash,
        maximumAttributeAgeSeconds,
        nonce,
        statusTokenHash,
        pd,
        dcql,
        uri,
        mode,
        created,
        expires,
      ] = p;
      this.rows.set(String(id), {
        id,
        tenant_id: tenant,
        client_id: client,
        user_id: user,
        credential_profile_id: profileId,
        credential_profile_version_id: profileVersionId,
        verification_flow_version_id: verificationFlowVersionId,
        verification_mapping_version_id: mappingVersionId,
        verification_mapping_snapshot_hash: mappingSnapshotHash,
        maximum_attribute_age_seconds: maximumAttributeAgeSeconds,
        nonce,
        status_token_hash: statusTokenHash,
        presentation_definition_json: pd,
        dcql_query_json: dcql,
        response_uri: uri,
        response_mode: mode,
        status: 'pending',
        response_fingerprint: null,
        reservation_id: null,
        lease_expires_at: null,
        verified_claim_names_json: null,
        error_code: null,
        error_description: null,
        created_at: created,
        expires_at: expires,
      });
      return cursor([{ id: 'changed' }], 1) as never;
    }
    if (q.startsWith('SELECT * FROM vp_requests')) {
      const row = this.rows.get(String(p[0]));
      const matchesStatusToken = p.length < 3 || row?.status_token_hash === p[2];
      return cursor(row && row.tenant_id === p[1] && matchesStatusToken ? [row] : []) as never;
    }
    if (q.startsWith('SELECT MIN(')) {
      const now = Number(p[0]);
      const retention = Number(p[1]);
      const candidates = [...this.rows.values()]
        .map((row) => {
          const expiresAt = Number(row.expires_at);
          return expiresAt > now ? expiresAt : expiresAt + retention;
        })
        .filter((value) => value > now);
      return cursor([{ next_at: candidates.length ? Math.min(...candidates) : null }]) as never;
    }
    if (q.startsWith('SELECT id FROM vp_requests')) {
      const row = [...this.rows.values()].find(
        (entry) => entry.response_fingerprint === p[0] && entry.id !== p[1]
      );
      return cursor(row ? [{ id: row.id }] : []) as never;
    }
    if (q.includes("SET status = 'processing', response_fingerprint = ?")) {
      const row = this.rows.get(String(p[3]));
      if (
        !row ||
        row.tenant_id !== p[4] ||
        row.status !== 'pending' ||
        Number(row.expires_at) <= Number(p[5])
      )
        return cursor() as never;
      row.status = 'processing';
      row.response_fingerprint = p[0];
      row.reservation_id = p[1];
      row.lease_expires_at = p[2];
      return cursor([{ id: 'changed' }], 1) as never;
    }
    if (q.includes("SET status = 'verified'")) {
      const row = this.rows.get(String(p[1]));
      if (
        !row ||
        row.tenant_id !== p[2] ||
        row.status !== 'processing' ||
        row.reservation_id !== p[3]
      )
        return cursor() as never;
      row.status = 'verified';
      row.verified_claim_names_json = p[0];
      row.reservation_id = null;
      row.lease_expires_at = null;
      return cursor([{ id: 'changed' }], 1) as never;
    }
    if (q.includes("SET status = 'failed'")) {
      const row = this.rows.get(String(p[2]));
      if (
        !row ||
        row.tenant_id !== p[3] ||
        row.status !== 'processing' ||
        row.reservation_id !== p[4]
      )
        return cursor() as never;
      row.status = 'failed';
      row.error_code = p[0];
      row.error_description = p[1];
      row.reservation_id = null;
      row.lease_expires_at = null;
      return cursor([{ id: 'changed' }], 1) as never;
    }
    if (q.includes("SET status = 'pending'")) {
      const row = this.rows.get(String(p[0]));
      const allowed =
        row?.tenant_id === p[1] &&
        row.status === 'processing' &&
        (p.length === 3
          ? row.lease_expires_at !== null && Number(row.lease_expires_at) <= Number(p[2])
          : row.reservation_id === p[2] && Number(row.expires_at) > Number(p[3]));
      if (!allowed || !row) return cursor() as never;
      row.status = 'pending';
      row.response_fingerprint = null;
      row.reservation_id = null;
      row.lease_expires_at = null;
      return cursor([{ id: 'changed' }], 1) as never;
    }
    if (q.includes("SET status = 'expired'")) {
      if (q.includes('WHERE id = ?')) {
        const row = this.rows.get(String(p[0]));
        if (row && row.tenant_id === p[1]) row.status = 'expired';
      } else
        for (const row of this.rows.values())
          if (Number(row.expires_at) <= Number(p[0])) row.status = 'expired';
      return cursor([{ id: 'changed' }], 1) as never;
    }
    if (q.startsWith('ALTER TABLE')) return cursor() as never;
    if (q.startsWith('DELETE')) return cursor() as never;
    throw new Error(`Unhandled SQL: ${q}`);
  }
}

function createState(
  sql: MemoryVpSql,
  setAlarm: ReturnType<typeof vi.fn> = vi.fn().mockResolvedValue(undefined)
): DurableObjectState {
  return {
    storage: {
      sql,
      transactionSync: (fn: () => unknown) => fn(),
      getAlarm: vi.fn().mockResolvedValue(null),
      setAlarm,
    } as unknown as DurableObjectStorage,
    blockConcurrencyWhile: (fn: () => Promise<unknown>) => fn(),
  } as unknown as DurableObjectState;
}

describe('VPRequestStore security state machine', () => {
  let store: VPRequestStore;
  const request = (id: string, overrides: Partial<VPRequestState> = {}): VPRequestState => ({
    id,
    tenantId: 'tenant-a',
    clientId: 'client-a',
    nonce: `nonce-${id}`,
    statusTokenHash: 'status-token-hash',
    responseUri: 'https://issuer.example/vp/response',
    responseMode: 'direct_post',
    status: 'pending',
    createdAt: 1_000,
    expiresAt: 20_000,
    presentationDefinition: {
      id: 'pd',
      input_descriptors: [
        { id: 'identity', constraints: { fields: [{ path: ['$.age_over_18'] }] } },
      ],
    },
    ...overrides,
  });

  beforeEach(() => {
    store = new VPRequestStore(createState(new MemoryVpSql()), {} as never);
  });

  it('keeps multiple requests in one shard', () => {
    store.createRequestRpc(request('request-a'));
    store.createRequestRpc(request('request-b', { clientId: 'client-b' }));
    expect(
      store.getRequestRpc({ id: 'request-a', tenantId: 'tenant-a', now: 2_000 })?.clientId
    ).toBe('client-a');
    expect(
      store.getRequestRpc({ id: 'request-b', tenantId: 'tenant-a', now: 2_000 })?.clientId
    ).toBe('client-b');
  });

  it('reschedules cleanup for the next retained request after an alarm', async () => {
    vi.useFakeTimers();
    const now = 10_000;
    const sql = new MemoryVpSql();
    const setAlarm = vi.fn().mockResolvedValue(undefined);
    const alarmStore = new VPRequestStore(createState(sql, setAlarm), {} as never);
    alarmStore.createRequestRpc(
      request('request-a', { createdAt: now - 1_000, expiresAt: now + 5_000 })
    );
    alarmStore.createRequestRpc(
      request('request-b', { createdAt: now - 1_000, expiresAt: now + 10_000 })
    );

    try {
      vi.runAllTicks();
      setAlarm.mockClear();
      vi.setSystemTime(now);
      await alarmStore.alarm();
      expect(setAlarm).toHaveBeenCalledWith(now + 5_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('requires the separate status capability digest for polling', () => {
    store.createRequestRpc(request('request-a'));
    expect(
      store.getStatusRpc({
        id: 'request-a',
        tenantId: 'tenant-a',
        statusTokenHash: 'wrong-hash',
      })
    ).toBeNull();
    expect(
      store.getStatusRpc({
        id: 'request-a',
        tenantId: 'tenant-a',
        statusTokenHash: 'status-token-hash',
        now: 2_000,
      })?.status
    ).toBe('pending');
  });

  it('allows only one response reservation', () => {
    store.createRequestRpc(request('request-a'));
    const first = store.reserveResponseRpc({
      id: 'request-a',
      tenantId: 'tenant-a',
      responseFingerprint: 'response-a',
      now: 2_000,
    });
    const replay = store.reserveResponseRpc({
      id: 'request-a',
      tenantId: 'tenant-a',
      responseFingerprint: 'response-a',
      now: 2_001,
    });
    expect(first.reserved).toBe(true);
    expect(replay).toEqual({ reserved: false, reason: 'replayed' });
  });

  it('requires the matching reservation to complete', () => {
    store.createRequestRpc(request('request-a'));
    const result = store.reserveResponseRpc({
      id: 'request-a',
      tenantId: 'tenant-a',
      responseFingerprint: 'response-a',
      now: 2_000,
    });
    expect(
      store.completeResponseRpc({
        id: 'request-a',
        tenantId: 'tenant-a',
        reservationId: 'attacker',
      })
    ).toBe(false);
    if (result.reserved)
      expect(
        store.completeResponseRpc({
          id: 'request-a',
          tenantId: 'tenant-a',
          reservationId: result.reservationId,
          verifiedClaimNames: ['age_over_18', 'email', 'nested_profile'],
        })
      ).toBe(true);
    expect(
      store.getRequestRpc({ id: 'request-a', tenantId: 'tenant-a', now: 3_000 })?.verifiedClaimNames
    ).toEqual(['age_over_18']);
  });

  it('expires before reserving and rejects cross-tenant lookup', () => {
    store.createRequestRpc(request('request-a', { expiresAt: 2_000 }));
    expect(
      store.reserveResponseRpc({
        id: 'request-a',
        tenantId: 'tenant-a',
        responseFingerprint: 'response-a',
        now: 2_001,
      })
    ).toEqual({ reserved: false, reason: 'expired' });
    expect(store.getRequestRpc({ id: 'request-a', tenantId: 'tenant-b', now: 1_500 })).toBeNull();
  });

  it('does not let a second request reuse a fingerprint reserved by another request', () => {
    store.createRequestRpc(request('request-a'));
    store.createRequestRpc(request('request-b'));
    const first = store.reserveResponseRpc({
      id: 'request-a',
      tenantId: 'tenant-a',
      responseFingerprint: 'shared-fingerprint',
      now: 2_000,
    });

    expect(first.reserved).toBe(true);
    expect(
      store.reserveResponseRpc({
        id: 'request-b',
        tenantId: 'tenant-a',
        responseFingerprint: 'shared-fingerprint',
        now: 2_001,
      })
    ).toEqual({ reserved: false, reason: 'replayed' });
    expect(store.getRequestRpc({ id: 'request-b', tenantId: 'tenant-a', now: 2_002 })?.status).toBe(
      'pending'
    );
  });

  it('reclaims an expired lease and rejects completion with the old reservation', () => {
    store.createRequestRpc(request('request-a', { expiresAt: 200_000 }));
    const first = store.reserveResponseRpc({
      id: 'request-a',
      tenantId: 'tenant-a',
      responseFingerprint: 'first-response',
      now: 2_000,
      leaseMs: 5_000,
    });
    expect(first.reserved).toBe(true);
    const second = store.reserveResponseRpc({
      id: 'request-a',
      tenantId: 'tenant-a',
      responseFingerprint: 'second-response',
      now: 7_000,
    });
    expect(second.reserved).toBe(true);
    if (!first.reserved || !second.reserved) return;

    expect(
      store.completeResponseRpc({
        id: 'request-a',
        tenantId: 'tenant-a',
        reservationId: first.reservationId,
      })
    ).toBe(false);
    expect(
      store.completeResponseRpc({
        id: 'request-a',
        tenantId: 'tenant-a',
        reservationId: second.reservationId,
      })
    ).toBe(true);
    expect(store.getRequestRpc({ id: 'request-a', tenantId: 'tenant-a', now: 8_000 })?.status).toBe(
      'verified'
    );
  });

  it('keeps a failed response terminal and limits its stored description', () => {
    store.createRequestRpc(request('request-a'));
    const reserved = store.reserveResponseRpc({
      id: 'request-a',
      tenantId: 'tenant-a',
      responseFingerprint: 'response-a',
      now: 2_000,
    });
    if (!reserved.reserved) throw new Error('Expected the first response to reserve');

    expect(
      store.failResponseRpc({
        id: 'request-a',
        tenantId: 'tenant-a',
        reservationId: 'wrong-reservation',
        errorCode: 'invalid_presentation',
      })
    ).toBe(false);
    expect(
      store.failResponseRpc({
        id: 'request-a',
        tenantId: 'tenant-a',
        reservationId: reserved.reservationId,
        errorCode: 'invalid_presentation',
        errorDescription: 'x'.repeat(800),
      })
    ).toBe(true);
    expect(
      store.getRequestRpc({ id: 'request-a', tenantId: 'tenant-a', now: 3_000 })
    ).toMatchObject({
      status: 'failed',
      errorCode: 'invalid_presentation',
      errorDescription: 'x'.repeat(500),
    });
    expect(
      store.completeResponseRpc({
        id: 'request-a',
        tenantId: 'tenant-a',
        reservationId: reserved.reservationId,
      })
    ).toBe(false);
  });

  it('releases only the matching reservation and permits a different retry', () => {
    vi.useFakeTimers();
    vi.setSystemTime(3_000);
    try {
      store.createRequestRpc(request('request-a'));
      const first = store.reserveResponseRpc({
        id: 'request-a',
        tenantId: 'tenant-a',
        responseFingerprint: 'first-response',
        now: 2_000,
      });
      if (!first.reserved) throw new Error('Expected the first response to reserve');
      expect(
        store.releaseResponseRpc({
          id: 'request-a',
          tenantId: 'tenant-b',
          reservationId: first.reservationId,
        })
      ).toBe(false);
      expect(
        store.releaseResponseRpc({
          id: 'request-a',
          tenantId: 'tenant-a',
          reservationId: 'wrong-reservation',
        })
      ).toBe(false);
      expect(
        store.releaseResponseRpc({
          id: 'request-a',
          tenantId: 'tenant-a',
          reservationId: first.reservationId,
        })
      ).toBe(true);
      expect(
        store.getRequestRpc({ id: 'request-a', tenantId: 'tenant-a', now: 3_000 })?.status
      ).toBe('pending');
      expect(
        store.reserveResponseRpc({
          id: 'request-a',
          tenantId: 'tenant-a',
          responseFingerprint: 'second-response',
          now: 3_001,
        }).reserved
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('internal HTTP adapter', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(2_000);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const post = (path: string, body: unknown) =>
      new Request(`https://coordinator.internal${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    it('creates and reads a request while enforcing the tenant in the query', async () => {
      const created = await store.fetch(post('/create', request('request-a')));
      expect(created.status).toBe(201);
      expect((await created.json<{ id: string }>()).id).toBe('request-a');

      const allowed = await store.fetch(
        new Request('https://coordinator.internal/get?id=request-a&tenant_id=tenant-a')
      );
      expect(allowed.status).toBe(200);
      expect((await allowed.json<VPRequestState>()).status).toBe('pending');

      const denied = await store.fetch(
        new Request('https://coordinator.internal/get?id=request-a&tenant_id=tenant-b')
      );
      expect(denied.status).toBe(404);
      expect(await denied.json<{ error: string }>()).toEqual({ error: 'not_found' });
      expect((await store.fetch(new Request('https://coordinator.internal/unknown'))).status).toBe(
        404
      );
    });

    it('requires the status capability and does not let the body override a query tenant', async () => {
      store.createRequestRpc(request('request-a'));
      const wrongCapability = await store.fetch(
        post('/status', {
          id: 'request-a',
          tenantId: 'tenant-a',
          statusTokenHash: 'wrong-hash',
        })
      );
      expect(wrongCapability.status).toBe(404);

      const wrongTenant = await store.fetch(
        post('/status?id=request-a&tenant_id=tenant-b', {
          id: 'request-a',
          tenantId: 'tenant-a',
          statusTokenHash: 'status-token-hash',
        })
      );
      expect(wrongTenant.status).toBe(404);

      const allowed = await store.fetch(
        post('/status', {
          id: 'request-a',
          tenantId: 'tenant-a',
          statusTokenHash: 'status-token-hash',
        })
      );
      expect(allowed.status).toBe(200);
      expect((await allowed.json<VPRequestState>()).id).toBe('request-a');
    });

    it('returns reservation and completion results without exposing internal errors', async () => {
      store.createRequestRpc(request('request-a'));
      const reserved = await store.fetch(
        post('/reserve', {
          id: 'request-a',
          tenantId: 'tenant-a',
          responseFingerprint: 'response-a',
          now: 2_000,
        })
      );
      const reservation = await reserved.json<{ reserved: boolean; reservationId: string }>();
      expect(reservation.reserved).toBe(true);

      const rejected = await store.fetch(
        post('/complete', {
          id: 'request-a',
          tenantId: 'tenant-a',
          reservationId: 'wrong-reservation',
        })
      );
      expect(await rejected.json<{ completed: boolean }>()).toEqual({ completed: false });

      const completed = await store.fetch(
        post('/complete', {
          id: 'request-a',
          tenantId: 'tenant-a',
          reservationId: reservation.reservationId,
        })
      );
      expect(await completed.json<{ completed: boolean }>()).toEqual({ completed: true });
      expect(
        store.getRequestRpc({ id: 'request-a', tenantId: 'tenant-a', now: 2_001 })?.status
      ).toBe('verified');

      const invalid = await store.fetch(post('/create', { id: 'request-b' }));
      expect(invalid.status).toBe(500);
      expect(await invalid.json<{ error: string }>()).toEqual({ error: 'internal_error' });
      expect(store.getRequestRpc({ id: 'request-b', tenantId: 'tenant-a', now: 2_001 })).toBeNull();
    });
  });
});
