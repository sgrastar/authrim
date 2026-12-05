import { expect, it } from 'vitest';
import {
  createKeyManagerTenantBackupInspectionPolicy,
  decodeKeyManagerTenantBackupRow,
  encodeKeyManagerTenantBackupRow,
  KEY_MANAGER_TENANT_BACKUP_DATASET,
} from '../key-manager-dataset';
import { emptyKeyManagerTenantBackupSnapshot } from '../key-manager-portability';

it('encodes one tenant-owned KeyManager snapshot as an encrypted-bundle NDJSON record', async () => {
  const snapshot = emptyKeyManagerTenantBackupSnapshot();
  const bytes = await encodeKeyManagerTenantBackupRow('tenant-a', snapshot);
  const rowJson = new TextDecoder().decode(bytes).trimEnd();

  await expect(decodeKeyManagerTenantBackupRow(rowJson, 'tenant-a')).resolves.toEqual(snapshot);
  await expect(decodeKeyManagerTenantBackupRow(rowJson, 'tenant-b')).rejects.toThrow(
    'backup_key_manager_dataset_invalid'
  );
  expect(KEY_MANAGER_TENANT_BACKUP_DATASET.store).toBe('durable_object');
});

it('uses an installed policy to reject malformed snapshots before restore', async () => {
  const policy = createKeyManagerTenantBackupInspectionPolicy();
  const row = {
    tenant_id: ['text', 'tenant-a'] as const,
    snapshot_json: ['text', JSON.stringify({ kind: 'wrong' })] as const,
  };
  await expect(policy.inspectRow(row, {} as never)).rejects.toThrow(
    'backup_key_manager_dataset_invalid'
  );
});

const invalid = 'backup_key_manager_dataset_invalid';
const goodRow = async (tenantId = 'tenant-a') =>
  new TextDecoder()
    .decode(await encodeKeyManagerTenantBackupRow(tenantId, emptyKeyManagerTenantBackupSnapshot()))
    .trimEnd();

it('writes exactly one newline-terminated row carrying the normalized snapshot', async () => {
  const snapshot = emptyKeyManagerTenantBackupSnapshot();
  const bytes = await encodeKeyManagerTenantBackupRow('tenant-a', snapshot);
  const text = new TextDecoder().decode(bytes);
  expect(text.endsWith('\n')).toBe(true);
  expect(text.indexOf('\n')).toBe(text.length - 1);
  expect(JSON.parse(text)).toEqual({
    tenant_id: ['text', 'tenant-a'],
    snapshot_json: ['text', JSON.stringify(snapshot)],
  });
});

it('bounds the tenant id by its UTF-8 byte length', async () => {
  await expect(
    encodeKeyManagerTenantBackupRow('', emptyKeyManagerTenantBackupSnapshot())
  ).rejects.toThrow(invalid);
  await expect(
    encodeKeyManagerTenantBackupRow('a'.repeat(256), emptyKeyManagerTenantBackupSnapshot())
  ).resolves.toBeInstanceOf(Uint8Array);
  await expect(
    encodeKeyManagerTenantBackupRow('a'.repeat(257), emptyKeyManagerTenantBackupSnapshot())
  ).rejects.toThrow(invalid);
  // 129 two-byte characters are 258 bytes but only 129 UTF-16 units.
  await expect(
    encodeKeyManagerTenantBackupRow('é'.repeat(129), emptyKeyManagerTenantBackupSnapshot())
  ).rejects.toThrow(invalid);
  await expect(
    encodeKeyManagerTenantBackupRow('é'.repeat(128), emptyKeyManagerTenantBackupSnapshot())
  ).resolves.toBeInstanceOf(Uint8Array);
});

it('refuses to encode a malformed snapshot', async () => {
  await expect(
    encodeKeyManagerTenantBackupRow('tenant-a', { kind: 'wrong' } as never)
  ).rejects.toThrow();
});

it('rejects rows that are not exactly a tenant_id/snapshot_json object', async () => {
  const good = JSON.parse(await goodRow()) as Record<string, unknown>;
  for (const text of [
    'not json',
    '',
    'null',
    '[]',
    '1',
    '"x"',
    JSON.stringify({ tenant_id: good.tenant_id }),
    JSON.stringify({ snapshot_json: good.snapshot_json }),
    JSON.stringify({ ...good, extra: ['text', 'x'] }),
    JSON.stringify({ tenant_id: good.tenant_id, snapshot_json: good.snapshot_json, a: 1, b: 2 }),
  ])
    await expect(decodeKeyManagerTenantBackupRow(text, 'tenant-a')).rejects.toThrow(invalid);
});

it('requires both fields to be non-null text values', async () => {
  const good = JSON.parse(await goodRow()) as { tenant_id: unknown; snapshot_json: unknown };
  const decode = (row: unknown) => decodeKeyManagerTenantBackupRow(JSON.stringify(row), 'tenant-a');
  await expect(decode({ ...good, tenant_id: ['integer', 1] })).rejects.toThrow(invalid);
  await expect(decode({ ...good, tenant_id: ['text', null] })).rejects.toThrow(invalid);
  await expect(decode({ ...good, tenant_id: null })).rejects.toThrow(invalid);
  await expect(decode({ ...good, tenant_id: ['text', ''] })).rejects.toThrow(invalid);
  await expect(decode({ ...good, snapshot_json: ['blob', 'x'] })).rejects.toThrow(invalid);
  await expect(decode({ ...good, snapshot_json: ['text', null] })).rejects.toThrow(invalid);
  await expect(decode({ ...good, snapshot_json: null })).rejects.toThrow(invalid);
  await expect(decode({ ...good, snapshot_json: ['text', 'not json'] })).rejects.toThrow(invalid);
  await expect(decode({ ...good, snapshot_json: ['text', '{"kind":"wrong"}'] })).rejects.toThrow(
    invalid
  );
  await expect(decode(good)).resolves.toEqual(emptyKeyManagerTenantBackupSnapshot());
});

it('describes the dataset and its capture schema exactly', () => {
  expect(KEY_MANAGER_TENANT_BACKUP_DATASET).toEqual({
    id: 'credentials.key_manager_tenant_state',
    module: 'credentials',
    kind: 'settings',
    store: 'durable_object',
    schemaVersion: 1,
    disposition: 'include',
  });
  const policy = createKeyManagerTenantBackupInspectionPolicy();
  expect(policy.dataset).toEqual(KEY_MANAGER_TENANT_BACKUP_DATASET);
  expect(policy.schema).toEqual({
    table: 'key_manager_tenant_backup_state',
    tenantColumn: 'tenant_id',
    columns: ['tenant_id', 'snapshot_json'],
    primaryKey: ['tenant_id'],
    uniqueKeys: [],
  });
});

it('hands out private copies of the dataset and schema', () => {
  const policy = createKeyManagerTenantBackupInspectionPolicy();
  (policy.schema.columns as string[]).push('x');
  policy.dataset.id = 'changed';
  const fresh = createKeyManagerTenantBackupInspectionPolicy();
  expect(fresh.schema.columns).toEqual(['tenant_id', 'snapshot_json']);
  expect(fresh.dataset.id).toBe('credentials.key_manager_tenant_state');
  expect(KEY_MANAGER_TENANT_BACKUP_DATASET.id).toBe('credentials.key_manager_tenant_state');
});

it('accepts a valid row without findings and checks the row against its own tenant', async () => {
  const policy = createKeyManagerTenantBackupInspectionPolicy();
  const row = JSON.parse(await goodRow('tenant-z')) as never;
  await expect(policy.inspectRow(row, {} as never)).resolves.toEqual([]);
  await expect(
    policy.inspectRow({ ...(row as object), tenant_id: ['integer', 1] } as never, {} as never)
  ).rejects.toThrow(invalid);
});
