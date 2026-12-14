import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseAdapter } from '../../db/adapter';
import { ClientRepository } from '../core/client';
import { sqliteAdapter } from './sqlite-core-schema';

const MARKER_ID = '__test_directory_marker__:1';

/** A marker statement of the same shape the Admin API's directory audit gives (selected, not VALUES). */
const marker = (source: { table: 'oauth_clients'; where: string; params: unknown[] }) => ({
  id: MARKER_ID,
  statement: {
    sql: `INSERT INTO idempotency_records (id, tenant_id, scope, actor_id, method, path, resource_id,
      idempotency_key, body_hash, status, response_status, response_body, created_at, updated_at, expires_at)
      SELECT ?, 'default', 'custom', 'admin', 'INTERNAL', 'internal', NULL, 'k', 'h', 'completed', 200, '{}', 1, 1, 9
      FROM ${source.table} WHERE ${source.where}`,
    params: [MARKER_ID, ...source.params],
  },
});

describe('ClientRepository.update with a directory audit marker (real SQLite)', () => {
  let close: () => void;
  let count: () => number;
  let adapter: DatabaseAdapter;
  let repository: ClientRepository;
  let version: number;

  beforeEach(async () => {
    const store = sqliteAdapter();
    close = () => store.db.close();
    count = () =>
      Number(
        (
          store.db
            .prepare('SELECT COUNT(*) AS n FROM idempotency_records WHERE id = ?')
            .get(MARKER_ID) as { n: number }
        ).n
      );
    adapter = store.adapter;
    adapter.getType = () => 'sqlite';
    repository = new ClientRepository(adapter, 'default');
    version = (
      await repository.create({
        client_id: 'client-a',
        client_name: 'App',
        redirect_uris: [],
        grant_types: ['authorization_code'],
        response_types: ['code'],
      })
    ).updated_at;
  });
  afterEach(() => close());

  it('commits the marker in the same batch as the update', async () => {
    const changed = await repository.update(
      'client-a',
      { client_name: 'Changed' },
      { expectedUpdatedAt: version, directoryMarker: marker }
    );
    expect(changed?.client_name).toBe('Changed');
    expect(count()).toBe(1);
  });

  it('writes neither when the version moved before the batch', async () => {
    const batch = adapter.batch.bind(adapter);
    adapter.batch = async (statements) => {
      await adapter.execute(
        'UPDATE oauth_clients SET updated_at = updated_at + 1 WHERE client_id = ?',
        ['client-a']
      );
      return batch(statements);
    };
    expect(
      await repository.update(
        'client-a',
        { client_name: 'Changed' },
        { expectedUpdatedAt: version, directoryMarker: marker }
      )
    ).toBeNull();
    expect(count()).toBe(0);
    expect((await repository.findByClientId('client-a'))?.client_name).toBe('App');
  });

  it('writes neither when the marker ID is already taken (a reconciliation fence)', async () => {
    await adapter.execute(
      `INSERT INTO idempotency_records (id, tenant_id, scope, actor_id, method, path, resource_id,
        idempotency_key, body_hash, status, response_status, response_body, created_at, updated_at, expires_at)
        VALUES (?, 'default', 'custom', 'reconciler', 'INTERNAL', 'internal', NULL, 'k', 'h', 'rejected', 409, '{}', 1, 1, 9)`,
      [MARKER_ID]
    );
    await expect(
      repository.update(
        'client-a',
        { client_name: 'Changed' },
        { expectedUpdatedAt: version, directoryMarker: marker }
      )
    ).rejects.toThrow();
    expect((await repository.findByClientId('client-a'))?.client_name).toBe('App');
  });
});

describe('ClientRepository.create with a directory audit marker (real SQLite)', () => {
  let close: () => void;
  let count: (sql: string, params?: unknown[]) => number;
  let adapter: DatabaseAdapter;
  let repository: ClientRepository;
  const input = {
    client_id: 'client-new',
    client_name: 'New',
    redirect_uris: [],
    grant_types: ['authorization_code'],
    response_types: ['code'],
  };
  const dependent = (client: { client_id: string }) => [
    {
      sql: `INSERT INTO web_origin_registry (id, tenant_id, client_id, origin, cors_allowed, csp_frame_ancestors,
        handoff_allowed, iframe_allowed, environment, is_active, created_at, updated_at)
        VALUES ('origin-1', 'default', ?, 'https://rp.example.test', 1, NULL, 1, 0, NULL, 1, 1, 1)`,
      params: [client.client_id],
    },
  ];

  beforeEach(() => {
    const store = sqliteAdapter();
    close = () => store.db.close();
    count = (sql, params = []) =>
      Number((store.db.prepare(sql).get(...(params as string[])) as { n: number }).n);
    adapter = store.adapter;
    adapter.getType = () => 'sqlite';
    repository = new ClientRepository(adapter, 'default');
  });
  afterEach(() => close());

  const markers = () =>
    count('SELECT COUNT(*) AS n FROM idempotency_records WHERE id = ?', [MARKER_ID]);
  const clients = () =>
    count("SELECT COUNT(*) AS n FROM oauth_clients WHERE client_id = 'client-new'");
  const origins = () =>
    count("SELECT COUNT(*) AS n FROM web_origin_registry WHERE client_id = 'client-new'");

  it('commits the client, its dependent rows and the marker in one batch', async () => {
    const created = await repository.create(input, { directoryMarker: marker, dependent });
    expect(created.client_id).toBe('client-new');
    expect([clients(), origins(), markers()]).toEqual([1, 1, 1]);
  });

  it('without a marker writes exactly as before: one INSERT, no batch, no dependent rows', async () => {
    const batch = adapter.batch.bind(adapter);
    let batches = 0;
    adapter.batch = async (statements) => {
      batches += 1;
      return batch(statements);
    };
    await repository.create(input, { dependent });
    expect(batches).toBe(0);
    expect([clients(), origins(), markers()]).toEqual([1, 0, 0]);
  });

  it('writes none of them when the marker ID is already taken (a reconciliation fence)', async () => {
    await adapter.execute(
      `INSERT INTO idempotency_records (id, tenant_id, scope, actor_id, method, path, resource_id,
        idempotency_key, body_hash, status, response_status, response_body, created_at, updated_at, expires_at)
        VALUES (?, 'default', 'custom', 'reconciler', 'INTERNAL', 'internal', NULL, 'k', 'h', 'rejected', 409, '{}', 1, 1, 9)`,
      [MARKER_ID]
    );
    await expect(
      repository.create(input, { directoryMarker: marker, dependent })
    ).rejects.toThrow();
    expect([clients(), origins()]).toEqual([0, 0]);
  });

  it('writes none of them when a dependent row fails', async () => {
    await expect(
      repository.create(input, {
        directoryMarker: marker,
        dependent: () => [{ sql: 'INSERT INTO no_such_table (id) VALUES (1)', params: [] }],
      })
    ).rejects.toThrow();
    expect([clients(), markers()]).toEqual([0, 0]);
  });
});
