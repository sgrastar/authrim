// The key-state store's statements and row checks without a database: the insert and the
// compare-and-swap update carry the row-count assertion, a revision that does not follow the
// expected one is refused before any write, a stored BIGINT string is normalised, and a failed
// row-count assertion surfaces as the typed conflict.
import { describe, expect, it, vi } from 'vitest';
import {
  sealKeyManagerState,
  type KeyStateDataKeyPort,
} from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import { emptyKeyManagerTenantBackupSnapshot } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-portability';
import {
  createKeyStateStore,
  KeyStateConflictError,
  keyStateWriteError,
  KEY_STATE_NAMESPACE,
} from './key-state-store';

const dataKeys: KeyStateDataKeyPort = {
  async generateDataKey() {
    return {
      plaintext: crypto.getRandomValues(new Uint8Array(32)),
      wrapped: btoa('wrapped'),
      keyId: 'memory-key',
    };
  },
  async unwrapDataKey() {
    throw new Error('not used');
  },
};

async function envelopeAt(revision: number, tenantId = 'default') {
  return sealKeyManagerState({
    tenantId,
    snapshot: { ...emptyKeyManagerTenantBackupSnapshot(), revision },
    dataKeys,
  });
}

function adapterReturning(row: unknown) {
  return { queryOne: vi.fn(async () => row) } as unknown as Parameters<
    typeof createKeyStateStore
  >[0] & { queryOne: ReturnType<typeof vi.fn> };
}

describe('createKeyStateStore', () => {
  it('inserts a first state with the row-count assertion', async () => {
    const store = createKeyStateStore(adapterReturning(null));
    const envelope = await envelopeAt(1);
    const [statement, ...rest] = store.statementsForWrite({
      tenantId: 'default',
      envelope,
      expectedRevision: null,
      now: 5,
    });
    expect(rest).toEqual([]);
    expect(statement.sql).toMatch(/^INSERT INTO core_coordination_state/u);
    expect(statement.sql).toMatch(/ON CONFLICT \(scope_id, namespace, state_key\) DO NOTHING/u);
    expect(statement.params).toEqual([
      'default',
      KEY_STATE_NAMESPACE,
      'current',
      1,
      JSON.stringify(envelope),
      5,
      5,
    ]);
    expect(statement.expectedRowsAffected).toBe(1);
  });

  it('updates with a compare-and-swap on the expected revision', async () => {
    const store = createKeyStateStore(adapterReturning(null));
    const [statement] = store.statementsForWrite({
      tenantId: 'default',
      envelope: await envelopeAt(4),
      expectedRevision: 3,
      now: 9,
    });
    expect(statement.sql).toMatch(/^UPDATE core_coordination_state/u);
    expect(statement.sql).toMatch(/AND epoch_or_version = \?$/u);
    expect(statement.params?.slice(1)).toEqual([
      4,
      9,
      'default',
      KEY_STATE_NAMESPACE,
      'current',
      3,
    ]);
    expect(statement.expectedRowsAffected).toBe(1);
  });

  it('refuses revisions that do not follow, another tenant and a malformed envelope', async () => {
    const store = createKeyStateStore(adapterReturning(null));
    const cases: [unknown, number | null, string][] = [
      [await envelopeAt(3), 3, 'default'],
      [await envelopeAt(5), 3, 'default'],
      [await envelopeAt(0), null, 'default'],
      [await envelopeAt(1, 'other'), null, 'default'],
      [{ kind: 'x' }, null, 'default'],
    ];
    for (const [envelope, expectedRevision, tenantId] of cases)
      expect(() =>
        store.statementsForWrite({ tenantId, envelope, expectedRevision, now: 1 })
      ).toThrow('key_state_store_invalid_input');
  });

  it('reads a row on the primary and normalises a BIGINT string', async () => {
    const envelope = await envelopeAt(2);
    const adapter = adapterReturning({
      epoch_or_version: '2',
      value_json: JSON.stringify(envelope),
    });
    await expect(createKeyStateStore(adapter).read('default')).resolves.toEqual({
      envelope: JSON.parse(JSON.stringify(envelope)) as unknown,
      revision: 2,
    });
    expect(adapter.queryOne.mock.calls[0][1]).toEqual(['default', KEY_STATE_NAMESPACE, 'current']);
    expect(adapter.queryOne.mock.calls[0][2]).toEqual({ consistencyClass: 'primary_required' });
  });

  it('answers a missing row with null and refuses an unreadable one', async () => {
    await expect(createKeyStateStore(adapterReturning(null)).read('default')).resolves.toBeNull();
    for (const row of [
      { epoch_or_version: '-1', value_json: '{}' },
      { epoch_or_version: '1.5', value_json: '{}' },
      { epoch_or_version: 1, value_json: null },
      { epoch_or_version: 1, value_json: '{' },
    ])
      await expect(createKeyStateStore(adapterReturning(row)).read('default')).rejects.toThrow(
        'key_state_store_row_invalid'
      );
  });

  it('turns a failed row-count assertion into the typed conflict, and nothing else', () => {
    expect(keyStateWriteError(new Error('database_batch_rows_affected_mismatch'))).toBeInstanceOf(
      KeyStateConflictError
    );
    const other = new Error('connection reset');
    expect(keyStateWriteError(other)).toBe(other);
  });
});
