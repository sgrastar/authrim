/**
 * K6m: a deleted subject's `user_evaluation` row in the tenant metadata database is a permanent
 * tombstone (`status = 'erased'`). The DynamicGroupStore claim, commit and lease release do not
 * take it: a claim is refused as `group_subject_erased`, and an evaluation running when the
 * tombstone lands cannot write its result back. Covered with the metadata database apart from
 * the account database (two SQLite databases), and with one database for both.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../log-iceberg-core-publication', () => ({
  prepareCoreLogPublication: vi.fn(async () => ({
    publicationId: 'pub-1',
    state: 'prepared',
    dispatch: async () => undefined,
    wrapBusinessBatch: (statements: unknown[]) => statements,
  })),
}));

import { sqliteAdapter } from '../../../repositories/__tests__/sqlite-core-schema';
import {
  DynamicGroupStore,
  type GroupInputReader,
  type GroupLogPublicationContext,
  type InputVersion,
} from '../store';
import { BUILTIN_GROUP_FIELDS, type ServiceGroup } from '../model';
import { tombstoneDynamicGroupEvaluation } from '../evaluation-tombstone';

const TENANT = 't1';
const USER = 'u1';
const VERSION: InputVersion = { core: 1, pii: 1, metadata: 1, epoch: 0 };
const group: ServiceGroup = {
  id: 'A',
  tenantId: TENANT,
  key: 'a',
  displayName: 'A',
  description: '',
  enabled: true,
  condition: null,
};

type Sqlite = ReturnType<typeof sqliteAdapter>;

describe.each([
  ['metadata apart from the account database', false],
  ['metadata and account in one database', true],
] as const)('metadata tombstone (%s)', (_name, sameDb) => {
  let meta: Sqlite;
  let account: Sqlite;
  let store: DynamicGroupStore;
  let onLoad: (() => Promise<void>) | null;
  let loads: number;
  const reader: GroupInputReader = {
    tenantId: TENANT,
    userId: USER,
    version: async () => VERSION,
    load: async () => {
      loads += 1;
      await onLoad?.();
      return { attributes: {}, sources: {} };
    },
  };

  const row = () =>
    meta.db
      .prepare(
        `SELECT status, user_id, result_json, lease_token, lease_until, error_code
           FROM dynamic_group_evaluations
          WHERE tenant_id = ? AND eval_kind = 'user_evaluation' AND eval_key = ?`
      )
      .get(TENANT, USER) as Record<string, unknown> | undefined;
  const erased = {
    status: 'erased',
    user_id: null,
    result_json: null,
    lease_token: null,
    lease_until: 0,
    error_code: null,
  };

  beforeEach(async () => {
    meta = sqliteAdapter();
    account = sameDb ? meta : sqliteAdapter();
    store = new DynamicGroupStore(meta.adapter, TENANT, {
      env: {},
      source: { tenantId: TENANT },
    } as unknown as GroupLogPublicationContext);
    onLoad = null;
    loads = 0;
    await store.save([group], BUILTIN_GROUP_FIELDS, 0, 'actor');
  });
  afterEach(() => {
    meta.db.close();
    if (!sameDb) account.db.close();
  });

  it('refuses a claim on the tombstone as group_subject_erased, and leaves it as it is', async () => {
    await tombstoneDynamicGroupEvaluation(meta.adapter, { tenantId: TENANT, userId: USER, now: 5 });

    await expect(store.evaluate(USER, reader)).rejects.toThrow('group_subject_erased');
    expect(loads).toBe(0);
    expect(row()).toEqual(erased);
  });

  it('still claims a live subject (the gate is the tombstone alone)', async () => {
    // The commit cannot finish here (no audit row), but the claim and the input load ran.
    await expect(store.evaluate(USER, reader)).rejects.toThrow();
    expect(loads).toBe(1);
    expect(row()).toMatchObject({ status: 'pending', user_id: USER });
  });

  it('keeps an evaluation running when the tombstone lands from writing its result', async () => {
    onLoad = async () => {
      await tombstoneDynamicGroupEvaluation(meta.adapter, {
        tenantId: TENANT,
        userId: USER,
        now: 6,
      });
    };

    await expect(store.evaluate(USER, reader)).rejects.toThrow('group_evaluation_superseded');
    expect(loads).toBe(1);
    // Neither the commit nor the lease release (which records an error code) took the row.
    expect(row()).toEqual(erased);
  });

  it('keeps the tombstone through a resumed authorization DELETE by user_id', async () => {
    account.db
      .prepare(
        `INSERT INTO dynamic_group_evaluations(tenant_id, eval_kind, eval_key, user_id, input_revision, updated_at)
         VALUES (?, 'user_evaluation', ?, ?, 3, 1) ON CONFLICT(tenant_id, eval_kind, eval_key) DO NOTHING`
      )
      .run(TENANT, USER, USER);
    const authorizationDelete = () =>
      account.db
        .prepare(`DELETE FROM dynamic_group_evaluations WHERE tenant_id = ? AND user_id = ?`)
        .run(TENANT, USER);
    authorizationDelete();
    await tombstoneDynamicGroupEvaluation(meta.adapter, { tenantId: TENANT, userId: USER, now: 7 });
    // A resumed run deletes by user_id again: the tombstone has none.
    authorizationDelete();

    expect(row()).toEqual(erased);
    await expect(store.evaluate(USER, reader)).rejects.toThrow('group_subject_erased');
  });
});
