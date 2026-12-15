import { describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import {
  createLookupBlindIndex,
  type LookupIdentifierRow,
} from '@authrim/ar-lib-core/services/lookup-directory/index';
import { createAwsRuntimeDataPorts, type AwsDataTenantInventory } from './data-runtime';

const READ_KEY = { generation: 1, secret: 'lookup-secret-with-at-least-thirty-two-bytes' };

function route(generation: number, coreRef = 'TEST_TDB_CORE', piiRef = 'TEST_TDB_PII') {
  return {
    schemaVersion: 1,
    accountRouteGeneration: generation,
    residencyPolicyId: 'default',
    targets: [
      {
        dataRole: 'tenant_core/users',
        residencyPartition: 'global',
        shardId: 'core-1',
        bindingRef: coreRef,
        requiredBindingRouteGeneration: 1,
      },
      {
        dataRole: 'tenant_pii',
        residencyPartition: 'global',
        shardId: 'pii-1',
        bindingRef: piiRef,
        requiredBindingRouteGeneration: 1,
      },
    ],
  };
}

async function lookupRow(
  tenantId: string,
  accountId: string,
  kind: 'account_id' | 'email_exact',
  identifier: string,
  generation = 1,
  projection = route(generation)
): Promise<LookupIdentifierRow> {
  const index = await createLookupBlindIndex(kind, identifier, READ_KEY);
  return {
    virtual_bucket: index.virtualBucket,
    index_kind: index.indexKind,
    normalization_version: index.normalizationVersion,
    hmac_key_generation: index.hmacKeyGeneration,
    identifier_blind_digest: index.digest,
    tenant_id: tenantId,
    account_id: accountId,
    route_schema_version: 1,
    account_route_generation: generation,
    required_binding_route_generation: 1,
    residency_policy_id: 'default',
    route_projection_json: JSON.stringify(projection),
    tenant_lifecycle_state: 'active',
    runtime_route_status: 'active',
    lifecycle_state: 'active',
  };
}

interface Row {
  id: string;
  user_id: string;
  tenant_id: string;
  account_type: string;
  lifecycle_state: string;
  directory_publication_state: string;
  display_label: string | null;
  // PostgreSQL returns BIGINT as a string through node-pg.
  created_at: string;
  account_route_generation: string;
}

function account(userId: string, createdAt: number, patch: Partial<Row> = {}): Row {
  return {
    id: `account:${userId}`,
    user_id: userId,
    tenant_id: 'alpha',
    account_type: 'user',
    lifecycle_state: 'active',
    directory_publication_state: 'active',
    display_label: null,
    created_at: String(createdAt),
    account_route_generation: '1',
    ...patch,
  };
}

const LIST_STATES = ['active', 'deprovisioned', 'suspended', 'locked'];

/** A Core store that applies the list query as PostgreSQL would (binary order on ids here). */
function fakeCore(rows: Row[]) {
  const query = vi.fn(async (sql: string, params: unknown[]) => {
    if (sql.includes('ORDER BY created_at DESC, id DESC')) {
      const [tenantId, accountType, ...rest] = params as [string, string, ...unknown[]];
      const limit = rest[rest.length - 1] as number;
      const after =
        rest.length === 4 ? { createdAt: rest[0] as number, id: rest[2] as string } : null;
      return rows
        .filter(
          (row) =>
            row.tenant_id === tenantId &&
            row.account_type === accountType &&
            LIST_STATES.includes(row.lifecycle_state) &&
            row.directory_publication_state === 'active' &&
            (after === null ||
              Number(row.created_at) < after.createdAt ||
              (Number(row.created_at) === after.createdAt && row.id < after.id))
        )
        .sort(
          (left, right) =>
            Number(right.created_at) - Number(left.created_at) ||
            (right.id < left.id ? -1 : right.id > left.id ? 1 : 0)
        )
        .slice(0, limit);
    }
    if (sql.includes('id IN (')) {
      // The contacts read: account ids, then the same number of legacy user ids.
      const [tenantId, ...ids] = params as string[];
      const accountIds = ids.slice(0, ids.length / 2);
      const legacyUserIds = ids.slice(ids.length / 2);
      return rows.filter(
        (row) =>
          row.tenant_id === tenantId &&
          (accountIds.includes(row.id) || legacyUserIds.includes(row.user_id)) &&
          !['deleting', 'deleted'].includes(row.lifecycle_state) &&
          row.directory_publication_state === 'active'
      );
    }
    const [tenantId, accountId, legacyUserId] = params as [string, string, string];
    return rows.filter(
      (row) =>
        row.tenant_id === tenantId &&
        (row.id === accountId || row.user_id === legacyUserId) &&
        !['deleting', 'deleted'].includes(row.lifecycle_state) &&
        row.directory_publication_state === 'active'
    );
  });
  const queryOne = vi.fn(async (_sql: string, params: unknown[]) => {
    const [tenantId, accountId] = params as [string, string];
    return (
      rows.find(
        (row) =>
          row.tenant_id === tenantId &&
          row.id === accountId &&
          !['deleting', 'deleted'].includes(row.lifecycle_state) &&
          row.directory_publication_state === 'active'
      ) ?? null
    );
  });
  return {
    db: { getType: () => 'postgres', query, queryOne } as unknown as DatabaseAdapter,
    query,
    queryOne,
  };
}

function fakePii(owners: Array<{ tenantId: string; userId: string }>) {
  const queryOne = vi.fn(async (_sql: string, params: unknown[]) => {
    const [tenantId, userId] = params as [string, string];
    return owners.some((owner) => owner.tenantId === tenantId && owner.userId === userId)
      ? { owner_id: userId }
      : null;
  });
  const query = vi.fn(async (_sql: string, params: unknown[]) => {
    const [tenantId, ...userIds] = params as string[];
    return owners
      .filter((owner) => owner.tenantId === tenantId && userIds.includes(owner.userId))
      .map((owner) => ({ owner_id: owner.userId }));
  });
  return {
    db: { getType: () => 'postgres', query, queryOne } as unknown as DatabaseAdapter,
    query,
    queryOne,
  };
}

async function setup(
  input: { rows?: Row[]; lookupFor?: Row[]; emails?: Record<string, string> } = {}
) {
  const rows = input.rows ?? [
    account('user-1', 1_000),
    account('user-2', 3_000, { lifecycle_state: 'suspended' }),
    account('user-3', 2_000),
    account('user-4', 2_000),
    account('user-5', 4_000, { lifecycle_state: 'deleting' }),
    account('user-6', 5_000, { directory_publication_state: 'pending' }),
    account('beta-user', 9_000, { tenant_id: 'beta' }),
  ];
  const routed = (input.lookupFor ?? rows).filter((row) => row.tenant_id === 'alpha');
  const core = fakeCore(rows);
  const pii = fakePii(rows.map((row) => ({ tenantId: row.tenant_id, userId: row.user_id })));
  const lookupRows = await Promise.all(
    routed.map((row) =>
      lookupRow('alpha', row.id, 'account_id', row.id, Number(row.account_route_generation))
    )
  );
  for (const [email, accountId] of Object.entries(input.emails ?? {})) {
    lookupRows.push(await lookupRow('alpha', accountId, 'email_exact', email));
  }
  const value: AwsDataTenantInventory = {
    tenantId: 'alpha',
    allocationScope: 'shared_pool',
    metadataCoreDb: core.db,
    accountCoreByBindingRef: { TEST_TDB_CORE: core.db },
    accountPiiByBindingRef: { TEST_TDB_PII: pii.db },
    lookupRows,
    coreAccountRouteGenerations: Object.fromEntries(
      routed.map((row) => [row.id, Number(row.account_route_generation)])
    ),
    lookupReadKeys: [READ_KEY],
  };
  const directory = createAwsRuntimeDataPorts([value]).accountDirectory;
  if (!directory) throw new Error('directory port missing');
  return { directory, core, pii, value };
}

describe('AWS account directory read port', () => {
  it('lists the tenant users newest first with numbers, not BIGINT strings', async () => {
    const { directory, core, pii } = await setup();
    const page = await directory.listAdminUsers({ tenantId: 'alpha', limit: 10, after: null });

    expect(page.hasMore).toBe(false);
    expect(page.entries.map((entry) => [entry.id, entry.createdAt, entry.lifecycleState])).toEqual([
      ['account:user-2', 3_000, 'suspended'],
      ['account:user-4', 2_000, 'active'],
      ['account:user-3', 2_000, 'active'],
      ['account:user-1', 1_000, 'active'],
    ]);
    expect(page.entries[0]).toMatchObject({
      legacyUserId: 'user-2',
      tenantId: 'alpha',
      accountType: 'user',
      displayLabel: null,
      coreBindingRef: 'TEST_TDB_CORE',
      piiBindingRef: 'TEST_TDB_PII',
    });
    expect(page.entries[0].coreDb).toBe(core.db);
    expect(page.entries[0].piiDb).toBe(pii.db);
    const [sql, params] = core.query.mock.calls[0];
    expect(sql).toContain('WHERE tenant_id = ?');
    expect(sql).toContain("lifecycle_state IN ('active', 'deprovisioned', 'suspended', 'locked')");
    expect(sql).toContain("directory_publication_state = 'active'");
    expect(sql).toContain('ORDER BY created_at DESC, id DESC');
    expect(sql).not.toContain('created_at < ?');
    expect(params).toEqual(['alpha', 'user', 11]);
  });

  it('continues after a keyset position, ties broken by id, with one look-ahead row', async () => {
    const { directory, core } = await setup();
    const first = await directory.listAdminUsers({ tenantId: 'alpha', limit: 2, after: null });
    expect(first.entries.map((entry) => entry.id)).toEqual(['account:user-2', 'account:user-4']);
    expect(first.hasMore).toBe(true);

    const last = first.entries[1];
    const second = await directory.listAdminUsers({
      tenantId: 'alpha',
      limit: 2,
      after: { createdAt: last.createdAt, id: last.id },
    });
    expect(second.entries.map((entry) => entry.id)).toEqual(['account:user-3', 'account:user-1']);
    expect(second.hasMore).toBe(false);
    const [sql, params] = core.query.mock.calls[1];
    expect(sql).toContain('AND (created_at < ? OR (created_at = ? AND id < ?))');
    expect(params).toEqual(['alpha', 'user', 2_000, 2_000, 'account:user-4', 3]);
  });

  it('lists a user whose generated id begins with - or _ (the 21-character form)', async () => {
    const generated = ['-8T_hO-lFBorBQbAmFMhJ', '_8T_hO-lFBorBQbAmFMhJ'];
    const { directory } = await setup({
      rows: generated.map((id, index) => account(id, 1_000 + index)),
    });
    const page = await directory.listAdminUsers({ tenantId: 'alpha', limit: 10, after: null });
    expect(page.entries.map((entry) => entry.legacyUserId)).toEqual([...generated].reverse());
  });

  it('still refuses an account id outside the persisted user id forms', async () => {
    const { directory, core } = await setup();
    for (const userId of ['-short', `-${'a'.repeat(21)}`, 'a b']) {
      core.query.mockResolvedValueOnce([account(userId, 1_000)]);
      await expect(
        directory.listAdminUsers({ tenantId: 'alpha', limit: 10, after: null })
      ).rejects.toThrow('aws_data_account_directory_row_invalid');
    }
  });

  it('never returns a row of another tenant, even from a store that sends one', async () => {
    const { directory, core } = await setup();
    await expect(
      directory.listAdminUsers({ tenantId: 'beta', limit: 10, after: null })
    ).rejects.toThrow('aws_data_tenant_not_found');
    core.query.mockResolvedValueOnce([account('beta-user', 9_000, { tenant_id: 'beta' })]);
    await expect(
      directory.listAdminUsers({ tenantId: 'alpha', limit: 10, after: null })
    ).rejects.toThrow('aws_data_account_directory_row_invalid');
  });

  it('fails closed for an account the Lookup snapshot does not route to these stores', async () => {
    const rows = [account('user-1', 1_000), account('user-2', 2_000)];
    const unrouted = await setup({ rows, lookupFor: [rows[0]] });
    await expect(
      unrouted.directory.listAdminUsers({ tenantId: 'alpha', limit: 10, after: null })
    ).rejects.toThrow('aws_data_account_directory_route_invalid');

    const stale = await setup({
      rows: [account('user-1', 1_000, { account_route_generation: '2' })],
      lookupFor: [account('user-1', 1_000)],
    });
    await expect(
      stale.directory.listAdminUsers({ tenantId: 'alpha', limit: 10, after: null })
    ).rejects.toThrow('aws_data_account_directory_route_invalid');
  });

  it('refuses inventories with more than one Core or PII store and invalid input', async () => {
    const { value, directory } = await setup();
    const two = createAwsRuntimeDataPorts([
      {
        ...value,
        accountCoreByBindingRef: {
          ...value.accountCoreByBindingRef,
          OTHER_CORE: value.accountCoreByBindingRef.TEST_TDB_CORE,
        },
      },
    ]).accountDirectory;
    if (!two) throw new Error('directory port missing');
    await expect(two.listAdminUsers({ tenantId: 'alpha', limit: 10, after: null })).rejects.toThrow(
      'aws_data_account_directory_store_unsupported'
    );
    await expect(
      directory.listAdminUsers({ tenantId: 'alpha', limit: 101, after: null })
    ).rejects.toThrow('aws_data_account_directory_limit_invalid');
    await expect(
      directory.listAdminUsers({ tenantId: 'alpha', limit: 10, after: { createdAt: -1, id: 'x' } })
    ).rejects.toThrow('aws_data_account_directory_position_invalid');
  });

  it('finds a restricted user by email through the Lookup snapshot', async () => {
    const { directory, pii } = await setup({
      emails: { 'two@example.test': 'account:user-2' },
    });
    const found = await directory.findAdminUser({
      tenantId: 'alpha',
      identifier: 'two@example.test',
    });
    expect(found.map((entry) => [entry.id, entry.lifecycleState])).toEqual([
      ['account:user-2', 'suspended'],
    ]);
    expect(pii.queryOne).toHaveBeenCalledWith(expect.stringContaining('account_pii_records'), [
      'alpha',
      'user-2',
    ]);
    await expect(
      directory.findAdminUser({ tenantId: 'alpha', identifier: 'nobody@example.test' })
    ).resolves.toEqual([]);
    pii.queryOne.mockResolvedValueOnce(null);
    await expect(
      directory.findAdminUser({ tenantId: 'alpha', identifier: 'two@example.test' })
    ).resolves.toEqual([]);
  });

  it('does not find an email whose account is being deleted', async () => {
    const { directory } = await setup({ emails: { 'five@example.test': 'account:user-5' } });
    await expect(
      directory.findAdminUser({ tenantId: 'alpha', identifier: 'five@example.test' })
    ).resolves.toEqual([]);
  });

  it('finds nothing, without an error or a PII read, for an email of a non-user account', async () => {
    const service = account('svc', 6_000, {
      account_type: 'service',
      // The schema allows a non-user account without a legacy user id.
      user_id: null as unknown as string,
    });
    const { directory, pii } = await setup({
      rows: [account('user-1', 1_000), service],
      emails: { 'service@example.test': 'account:svc' },
    });
    await expect(
      directory.findAdminUser({ tenantId: 'alpha', identifier: 'service@example.test' })
    ).resolves.toEqual([]);
    expect(pii.queryOne).not.toHaveBeenCalled();
  });

  it('finds a user by id and requires the PII owner row', async () => {
    const { directory, core, pii } = await setup();
    const found = await directory.findAdminUser({ tenantId: 'alpha', identifier: 'user-3' });
    expect(found.map((entry) => entry.id)).toEqual(['account:user-3']);
    expect(core.query).toHaveBeenLastCalledWith(
      expect.stringContaining('(id = ? OR user_id = ?)'),
      ['alpha', 'account:user-3', 'user-3']
    );
    await expect(
      directory.findAdminUser({ tenantId: 'alpha', identifier: 'beta-user' })
    ).resolves.toEqual([]);
    await expect(
      directory.findAdminUser({ tenantId: 'alpha', identifier: 'user-5' })
    ).resolves.toEqual([]);
    pii.queryOne.mockResolvedValueOnce(null);
    await expect(
      directory.findAdminUser({ tenantId: 'alpha', identifier: 'user-3' })
    ).rejects.toThrow('aws_data_account_directory_pii_owner_invalid');
    await expect(directory.findAdminUser({ tenantId: 'alpha', identifier: '  ' })).rejects.toThrow(
      'aws_data_account_directory_search_invalid'
    );
  });

  it('finds the contacts of a page of user ids in the admin view, leaving out the rest', async () => {
    const { directory, core, pii } = await setup();
    const found = await directory.findAdminContacts({
      tenantId: 'alpha',
      userIds: ['user-1', 'user-2', 'user-5', 'user-6', 'beta-user', 'nobody', 'user-1'],
    });
    // user-5 is being deleted, user-6 unpublished, beta-user of another tenant: absent, no error.
    expect(
      found.map((entry) => [entry.legacyUserId, entry.lifecycleState, entry.createdAt])
    ).toEqual([
      ['user-1', 'active', 1_000],
      ['user-2', 'suspended', 3_000],
    ]);
    expect(found[0]).toMatchObject({
      id: 'account:user-1',
      tenantId: 'alpha',
      accountType: 'user',
      coreBindingRef: 'TEST_TDB_CORE',
      piiBindingRef: 'TEST_TDB_PII',
    });
    expect(found[0].coreDb).toBe(core.db);
    expect(found[0].piiDb).toBe(pii.db);
    const [sql, params] = core.query.mock.calls[0];
    expect(sql).toContain('WHERE tenant_id = ?');
    expect(sql).toContain("lifecycle_state NOT IN ('deleting', 'deleted')");
    expect(sql).toContain("directory_publication_state = 'active'");
    expect(params[0]).toBe('alpha');
    expect(pii.query).toHaveBeenCalledWith(expect.stringContaining('account_pii_records'), [
      'alpha',
      'user-1',
      'user-2',
    ]);
    await expect(directory.findAdminContacts({ tenantId: 'alpha', userIds: [] })).resolves.toEqual(
      []
    );
  });

  it('leaves out a contact without a PII owner row and a non-user account', async () => {
    const service = account('svc', 6_000, { account_type: 'service' });
    const { directory, pii } = await setup({ rows: [account('user-1', 1_000), service] });
    pii.query.mockResolvedValueOnce([]);
    await expect(
      directory.findAdminContacts({ tenantId: 'alpha', userIds: ['user-1', 'svc'] })
    ).resolves.toEqual([]);
  });

  it('fails closed for a contact the Lookup snapshot does not route, an ambiguity or bad input', async () => {
    const rows = [account('user-1', 1_000), account('user-2', 2_000)];
    const unrouted = await setup({ rows, lookupFor: [rows[0]] });
    await expect(
      unrouted.directory.findAdminContacts({ tenantId: 'alpha', userIds: ['user-2'] })
    ).rejects.toThrow('aws_data_account_directory_route_invalid');

    // A row whose account id names one user and whose legacy user id names another.
    const crossed = await setup({
      rows: [account('user-1', 1_000), account('user-2', 2_000, { user_id: 'user-1' })],
    });
    await expect(
      crossed.directory.findAdminContacts({ tenantId: 'alpha', userIds: ['user-1'] })
    ).rejects.toThrow('aws_data_account_directory_search_ambiguous');

    const { directory, core } = await setup();
    core.query.mockResolvedValueOnce([account('user-1', 1_000, { tenant_id: 'beta' })]);
    await expect(
      directory.findAdminContacts({ tenantId: 'alpha', userIds: ['user-1'] })
    ).rejects.toThrow('aws_data_account_directory_row_invalid');
    await expect(
      directory.findAdminContacts({ tenantId: 'beta', userIds: ['user-1'] })
    ).rejects.toThrow('aws_data_tenant_not_found');
    await expect(
      directory.findAdminContacts({ tenantId: 'alpha', userIds: ['bad id'] })
    ).rejects.toThrow('aws_data_account_directory_search_invalid');
    await expect(
      directory.findAdminContacts({
        tenantId: 'alpha',
        userIds: Array.from({ length: 501 }, (_, index) => `user-${index}`),
      })
    ).rejects.toThrow('aws_data_account_directory_search_invalid');
  });

  it('names the one Core and PII store of the tenant, and no other tenant', async () => {
    const { directory, core, pii, value } = await setup();
    await expect(directory.listAccountStores({ tenantId: 'alpha' })).resolves.toEqual([
      {
        coreBindingRef: 'TEST_TDB_CORE',
        piiBindingRef: 'TEST_TDB_PII',
        coreDb: core.db,
        piiDb: pii.db,
      },
    ]);
    await expect(directory.listAccountStores({ tenantId: 'beta' })).rejects.toThrow(
      'aws_data_tenant_not_found'
    );
    const two = createAwsRuntimeDataPorts([
      {
        ...value,
        accountPiiByBindingRef: { ...value.accountPiiByBindingRef, OTHER_PII: pii.db },
      },
    ]).accountDirectory;
    if (!two) throw new Error('directory port missing');
    await expect(two.listAccountStores({ tenantId: 'alpha' })).rejects.toThrow(
      'aws_data_account_directory_store_unsupported'
    );
  });
});
