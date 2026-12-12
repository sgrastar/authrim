import { readCurrentStreamSql } from '../../../../../../test/helpers/migration-source.mjs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { afterEach, beforeEach, expect, it } from 'vitest';
import type { DatabaseAdapter, PreparedStatement } from '../../../db/adapter';
import { TenantBackupImportRequestStore } from '../import-request';
import { TenantBackupOperationKeyStore } from '../operation-key-store';
import { TenantBackupRequestStore } from '../operation-request';
import { createTenantBundleKeyEnvelope } from '../bundle-key-envelope';
import type { TenantBackupStepContext } from '../operation-executor';

let sqlite: DatabaseSync;
let database: Pick<DatabaseAdapter, 'query' | 'queryOne' | 'execute' | 'batch'>;
const source = {
  tenantId: 'tenant-a',
  issuer: 'https://tenant.example',
  productVersion: '0.4.2',
};
const selection = {
  settings: true,
  users: false,
  admin: false,
  artifacts: false,
  logs: { audit: false, other: false, sensitive: false, period: 'all' as const },
};

const authorityOf = (actorId: string) => ({
  actorId,
  platformSettingsCategories: ['institution'],
  globalAdmin: { permitted: false, hierarchyLevel: 0 },
});

function migrations() {
  for (const sql of readCurrentStreamSql(
    new URL('../../../../../../migrations/admin/d1/', import.meta.url)
  ))
    sqlite.exec(sql);
}
function adapter(): typeof database {
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      return sqlite.prepare(sql).all(...(params as SQLInputValue[])) as T[];
    },
    async queryOne<T>(sql: string, params: unknown[] = []) {
      return (sqlite.prepare(sql).get(...(params as SQLInputValue[])) as T) ?? null;
    },
    async execute(sql: string, params: unknown[] = []) {
      const result = sqlite.prepare(sql).run(...(params as SQLInputValue[]));
      return { success: true, rowsAffected: Number(result.changes) };
    },
    async batch(statements: PreparedStatement[]) {
      sqlite.exec('BEGIN');
      try {
        const results = statements.map(({ sql, params = [] }) => {
          const result = sqlite.prepare(sql).run(...(params as SQLInputValue[]));
          return { success: true, rowsAffected: Number(result.changes) };
        });
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
function uploaded(id: string, idempotencyKey: string, digest: string, expiresAt = 10000) {
  sqlite
    .prepare(
      `INSERT INTO tenant_backup_artifacts
       (id,tenant_id,artifact_kind,created_by,record_key,byte_count,checksum_sha256,object_key,multipart_id,
        object_version,object_etag,verified_sha256,completed_at,state,created_at,updated_at,expires_at)
       VALUES (?,?,'upload',?,?,174,?,?,?, ?,?,?,100,'uploaded',0,100,?)`
    )
    .run(
      id,
      'tenant-a',
      'admin',
      idempotencyKey,
      digest,
      `inputs/${id}`,
      `multipart-${id}`,
      `version-${id}`,
      `etag-${id}`,
      digest,
      expiresAt
    );
}

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys=ON');
  migrations();
  database = adapter();
  uploaded('upload-a', 'upload-a-request', 'aa'.repeat(32));
  uploaded('upload-b', 'upload-b-request', 'bb'.repeat(32));
});
afterEach(() => sqlite.close());

it('atomically creates an import request with ordered immutable object identities', async () => {
  const store = new TenantBackupImportRequestStore(database);
  const operation = await store.create({
    id: 'operation-a',
    tenantId: 'tenant-a',
    actorId: 'admin',
    authority: authorityOf('admin'),
    idempotencyKey: 'import-request',
    source,
    selection,
    uploadIds: ['upload-b', 'upload-a'],
    now: 200,
  });
  expect(operation).toMatchObject({ id: 'operation-a', kind: 'import', state: 'waiting' });
  const inputsRow = sqlite
    .prepare("SELECT inputs_json FROM tenant_backup_operations WHERE id='operation-a'")
    .get() as { inputs_json: string };
  expect(JSON.parse(inputsRow.inputs_json)).toEqual([
    {
      ordinal: 0,
      upload_id: 'upload-b',
      object_key: 'inputs/upload-b',
      object_version: 'version-upload-b',
      object_etag: 'etag-upload-b',
      size_bytes: 174,
      digest_sha256: 'bb'.repeat(32),
      bound_at: 200,
    },
    {
      ordinal: 1,
      upload_id: 'upload-a',
      object_key: 'inputs/upload-a',
      object_version: 'version-upload-a',
      object_etag: 'etag-upload-a',
      size_bytes: 174,
      digest_sha256: 'aa'.repeat(32),
      bound_at: 200,
    },
  ]);
  expect(() =>
    sqlite.exec("UPDATE tenant_backup_operations SET inputs_json='{}' WHERE id='operation-a'")
  ).toThrow();
});

it('returns the same durable request after upload expiry and rejects changed retry intent', async () => {
  const store = new TenantBackupImportRequestStore(database);
  const input = {
    id: 'operation-a',
    tenantId: 'tenant-a',
    actorId: 'admin',
    authority: authorityOf('admin'),
    idempotencyKey: 'import-request',
    source,
    selection,
    uploadIds: ['upload-a'],
    now: 200,
  };
  expect((await store.create(input)).id).toBe('operation-a');
  expect((await store.create({ ...input, id: 'retry-id', now: 20000 })).id).toBe('operation-a');
  await expect(
    store.create({ ...input, selection: { ...selection, users: true }, now: 20000 })
  ).rejects.toThrow('invalid_backup_import_request');
  await expect(store.create({ ...input, actorId: 'other', now: 20000 })).rejects.toThrow(
    'invalid_backup_import_request'
  );
  // A retry made with other authority is not the same request.
  await expect(
    store.create({
      ...input,
      authority: { ...input.authority, platformSettingsCategories: [] },
      now: 20000,
    })
  ).rejects.toThrow('invalid_backup_import_request');
  // The requester's authority is part of the intent and its digest, bound to the creator.
  const intent = await new TenantBackupRequestStore(database).load('tenant-a', 'operation-a');
  expect(intent.authority).toEqual(authorityOf('admin'));
  sqlite.exec(
    `UPDATE tenant_backup_operations SET request_json=replace(request_json,'"permitted":false','"permitted":true') WHERE id='operation-a'`
  );
  await expect(
    new TenantBackupRequestStore(database).load('tenant-a', 'operation-a')
  ).rejects.toThrow('invalid_backup_request_intent');
});

it('refuses to load an intent whose recorded authority is not its creator', async () => {
  const requests = new TenantBackupRequestStore(database);
  await requests.create({
    id: 'operation-forged',
    tenantId: 'tenant-a',
    actorId: 'admin',
    idempotencyKey: 'forged',
    intent: {
      version: 1,
      kind: 'import',
      source,
      selection,
      inputs: [{ id: 'upload-a', digestSha256: 'aa'.repeat(32) }],
      authority: authorityOf('platform-admin'),
    },
    now: 200,
  });
  await expect(requests.load('tenant-a', 'operation-forged')).rejects.toThrow(
    'invalid_backup_request_intent'
  );
});

it('refuses an import request whose recorded authority is not its creator', async () => {
  await expect(
    new TenantBackupImportRequestStore(database).create({
      id: 'operation-a',
      tenantId: 'tenant-a',
      actorId: 'admin',
      authority: authorityOf('other'),
      idempotencyKey: 'import-request',
      source,
      selection,
      uploadIds: ['upload-a'],
      now: 200,
    })
  ).rejects.toThrow('invalid_backup_import_request');
});

it('rejects missing, cross-actor and expired uploads without creating partial operations', async () => {
  const store = new TenantBackupImportRequestStore(database);
  for (const [key, uploadIds, now] of [
    ['missing', ['missing'], 200],
    ['mixed', ['upload-a', 'missing'], 200],
    ['expired', ['upload-a'], 10000],
  ] as const)
    await expect(
      store.create({
        id: `operation-${key}`,
        tenantId: 'tenant-a',
        actorId: 'admin',
        authority: authorityOf('admin'),
        idempotencyKey: key,
        source,
        selection,
        uploadIds: [...uploadIds],
        now,
      })
    ).rejects.toThrow('invalid_backup_import_request');
  await expect(
    store.create({
      id: 'operation-actor',
      tenantId: 'tenant-a',
      actorId: 'other',
      authority: authorityOf('other'),
      idempotencyKey: 'actor',
      source,
      selection,
      uploadIds: ['upload-a'],
      now: 200,
    })
  ).rejects.toThrow('invalid_backup_import_request');
  expect(
    sqlite.prepare('SELECT count(*) AS total FROM tenant_backup_operations').get()?.total
  ).toBe(0);
});

it('rolls back operation creation when authorization changes before the atomic batch', async () => {
  const base = adapter();
  let first = true;
  const racing = {
    ...base,
    async batch(statements: PreparedStatement[]) {
      if (first) {
        first = false;
        sqlite.exec(
          "UPDATE tenant_backup_artifacts SET expires_at=150 WHERE artifact_kind='upload' AND id='upload-a'"
        );
      }
      return base.batch(statements);
    },
  };
  await expect(
    new TenantBackupImportRequestStore(racing).create({
      id: 'operation-race',
      tenantId: 'tenant-a',
      actorId: 'admin',
      authority: authorityOf('admin'),
      idempotencyKey: 'race',
      source,
      selection,
      uploadIds: ['upload-a'],
      now: 200,
    })
  ).rejects.toThrow('invalid_backup_import_request');
  expect(
    sqlite.prepare('SELECT count(*) AS total FROM tenant_backup_operations').get()?.total
  ).toBe(0);
});

it('enforces non-null composite input identities in D1 schema and execution validation', async () => {
  const imports = new TenantBackupImportRequestStore(database);
  await imports.create({
    id: 'operation-a',
    tenantId: 'tenant-a',
    actorId: 'admin',
    authority: authorityOf('admin'),
    idempotencyKey: 'import-request',
    source,
    selection,
    uploadIds: ['upload-a'],
    now: 200,
  });
  expect(() =>
    sqlite.exec("UPDATE tenant_backup_operations SET inputs_json=NULL WHERE id='operation-a'")
  ).toThrow('NOT NULL');
  sqlite.exec(
    `UPDATE tenant_backup_operations SET state='running',lease_owner='worker',lease_expires_at=1000,fencing_token=1,
     inputs_json='[{"ordinal":null,"upload_id":"upload-a","object_key":"inputs/upload-a","object_version":"version-upload-a","object_etag":"etag-upload-a","size_bytes":174,"digest_sha256":"${'aa'.repeat(32)}","bound_at":200}]'
     WHERE id='operation-a'`
  );
  const operation = sqlite
    .prepare("SELECT * FROM tenant_backup_operations WHERE id='operation-a'")
    .get();
  await expect(
    imports.loadForExecution(
      {
        operation,
        lease: {
          tenantId: 'tenant-a',
          operationId: 'operation-a',
          owner: 'worker',
          fencingToken: 1,
        },
        signal: new AbortController().signal,
      } as unknown as TenantBackupStepContext,
      () => 204
    )
  ).rejects.toThrow('invalid_backup_import_request');
});

it('binds one accepted content key to each input before starting a multi-bundle import', async () => {
  const imports = new TenantBackupImportRequestStore(database);
  await imports.create({
    id: 'operation-a',
    tenantId: 'tenant-a',
    actorId: 'admin',
    authority: authorityOf('admin'),
    idempotencyKey: 'import-request',
    source,
    selection,
    uploadIds: ['upload-a', 'upload-b'],
    now: 200,
  });
  const wrapping = {
    id: 'wrapping-v1',
    key: await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt',
    ]),
  };
  const keys = new TenantBackupOperationKeyStore(database, wrapping);
  async function accept(inputId: string, password: string) {
    const offer = await keys.issue('tenant-a', 'operation-a', 'admin', 201, inputId);
    expect(offer.context.inputId).toBe(inputId);
    const publicKey = await crypto.subtle.importKey(
      'jwk',
      offer.publicKey,
      { name: 'RSA-OAEP', hash: 'SHA-256' },
      false,
      ['encrypt']
    );
    const opened = await createTenantBundleKeyEnvelope(password, {
      publicKey,
      context: offer.context,
    });
    await keys.accept(
      'tenant-a',
      'operation-a',
      'admin',
      offer.context.challengeId,
      opened.envelope,
      opened.handoff!,
      202
    );
    return offer.context.challengeId;
  }
  const challengeA = await accept('upload-a', 'first durable import password');
  const challengeB = await accept('upload-b', 'second durable import password');
  const requests = new TenantBackupRequestStore(database);
  // The read-only pre-check agrees with the write, before anything is changed.
  const startable = (challenges: { inputId: string; challengeId: string }[], revision = 0) =>
    requests.importStartable({
      tenantId: 'tenant-a',
      operationId: 'operation-a',
      actorId: 'admin',
      revision,
      now: 203,
      challenges,
    });
  expect(
    await startable([
      { inputId: 'upload-a', challengeId: challengeB },
      { inputId: 'upload-b', challengeId: challengeA },
    ])
  ).toBe(false);
  expect(await startable([{ inputId: 'upload-a', challengeId: challengeA }])).toBe(false);
  expect(
    await startable(
      [
        { inputId: 'upload-a', challengeId: challengeA },
        { inputId: 'upload-b', challengeId: challengeB },
      ],
      1
    )
  ).toBe(false);
  expect(
    await startable([
      { inputId: 'upload-a', challengeId: challengeA },
      { inputId: 'upload-b', challengeId: challengeB },
    ])
  ).toBe(true);
  expect(
    sqlite
      .prepare("SELECT state, revision FROM tenant_backup_operations WHERE id='operation-a'")
      .get()
  ).toMatchObject({ state: 'waiting', revision: 0 });
  expect(
    await requests.startImport({
      tenantId: 'tenant-a',
      operationId: 'operation-a',
      actorId: 'admin',
      revision: 0,
      now: 203,
      challenges: [
        { inputId: 'upload-a', challengeId: challengeB },
        { inputId: 'upload-b', challengeId: challengeA },
      ],
    })
  ).toBeNull();
  expect(
    await requests.startImport({
      tenantId: 'tenant-a',
      operationId: 'operation-a',
      actorId: 'admin',
      revision: 0,
      now: 203,
      challenges: [
        { inputId: 'upload-a', challengeId: challengeA },
        { inputId: 'upload-b', challengeId: challengeB },
      ],
    })
  ).toMatchObject({ state: 'queued', phase: 'prepare', revision: 1 });
  sqlite.exec(
    "UPDATE tenant_backup_operations SET state='running',lease_owner='worker',lease_expires_at=1000 WHERE id='operation-a'"
  );
  const operation = sqlite
    .prepare("SELECT * FROM tenant_backup_operations WHERE id='operation-a'")
    .get();
  const context = {
    operation,
    lease: {
      tenantId: 'tenant-a',
      operationId: 'operation-a',
      owner: 'worker',
      fencingToken: 1,
    },
    signal: new AbortController().signal,
  } as unknown as TenantBackupStepContext;
  expect(await imports.loadForExecution(context, () => 204)).toMatchObject({
    intent: { kind: 'import', inputs: [{ id: 'upload-a' }, { id: 'upload-b' }] },
    inputs: [
      { inputId: 'upload-a', ordinal: 0, identity: { version: 'version-upload-a' } },
      { inputId: 'upload-b', ordinal: 1, identity: { version: 'version-upload-b' } },
    ],
  });
  const active = await keys.loadActiveInputs(
    {
      tenantId: 'tenant-a',
      operationId: 'operation-a',
      owner: 'worker',
      fencingToken: 1,
    },
    () => 204
  );
  expect(active.map((item) => item.inputId)).toEqual(['upload-a', 'upload-b']);
  expect(active[0].key.envelope).not.toEqual(active[1].key.envelope);
});
