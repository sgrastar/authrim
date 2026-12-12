import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter, Env } from '@authrim/ar-lib-core';

const mocked = vi.hoisted(() => ({
  resolveCustomClaimRuntimeSourcesFromEnv: vi.fn(),
  resolveAccountDataContext: vi.fn(),
  resolveAccountDataContextByIdentifier: vi.fn(),
  resolveTenantMetadataContext: vi.fn(),
}));

vi.mock('@authrim/ar-lib-core', async () => {
  const actual =
    await vi.importActual<typeof import('@authrim/ar-lib-core')>('@authrim/ar-lib-core');
  return {
    ...actual,
    resolveCustomClaimRuntimeSourcesFromEnv: mocked.resolveCustomClaimRuntimeSourcesFromEnv,
    resolveAccountDataContext: mocked.resolveAccountDataContext,
    resolveAccountDataContextByIdentifier: mocked.resolveAccountDataContextByIdentifier,
    resolveTenantMetadataContext: mocked.resolveTenantMetadataContext,
  };
});

import {
  findActiveSamlUserByEmail,
  getSamlUserCoreAdapter,
  getSamlUserInfoById,
  getSamlUserNameIdById,
} from '../user-store';

function createMockAdapter(
  options: {
    query?: (sql: string, params: unknown[]) => unknown[] | Promise<unknown[]>;
    queryOne?: (sql: string, params: unknown[]) => unknown | Promise<unknown>;
  } = {}
): DatabaseAdapter {
  const queryImpl: DatabaseAdapter['query'] = async <T>(
    sql: string,
    params: unknown[] = []
  ): Promise<T[]> => ((await options.query?.(sql, params)) ?? []) as T[];
  const queryOneImpl: DatabaseAdapter['queryOne'] = async <T>(
    sql: string,
    params: unknown[] = []
  ): Promise<T | null> => ((await options.queryOne?.(sql, params)) ?? null) as T | null;
  return {
    query: vi.fn(queryImpl) as unknown as DatabaseAdapter['query'],
    queryOne: vi.fn(queryOneImpl) as unknown as DatabaseAdapter['queryOne'],
    execute: vi.fn().mockResolvedValue({ rowsAffected: 1, insertId: undefined }),
    transaction: vi.fn(async (fn: any) => fn()),
    batch: vi.fn().mockResolvedValue([]),
    isHealthy: vi.fn().mockResolvedValue(true),
    getType: vi.fn().mockReturnValue('mock'),
    close: vi.fn().mockResolvedValue(undefined),
  };
}

describe('SAML user-store helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocked.resolveCustomClaimRuntimeSourcesFromEnv.mockResolvedValue({
      schemaDb: createMockAdapter(),
      nonPiiDb: createMockAdapter(),
      piiDb: null,
    });
    mocked.resolveTenantMetadataContext.mockRejectedValue(new Error('no metadata in this test'));
  });

  function createCanonicalCoreAdapter(
    tenantId: string,
    userId: string,
    options: {
      emailRef?: string;
      nameRef?: string;
      customAttributesJson?: string | null;
      memberGroupIds?: string[];
    } = {}
  ): DatabaseAdapter {
    const coreAdapter = createMockAdapter({
      queryOne: (sql, params) => {
        if (sql.includes('FROM identity_accounts')) {
          expect(params).toEqual([userId, tenantId]);
          return {
            id: `account:${userId}`,
            tenant_id: tenantId,
            account_type: 'user',
            lifecycle_state: 'active',
            user_id: userId,
            primary_subject_id: `subject:${userId}`,
            display_label: null,
            metadata_json: null,
            created_at: 1_700_000_000,
            updated_at: 1_700_000_010,
            deleted_at: null,
          };
        }
        if (sql.includes('FROM identity_subjects')) {
          expect(params).toEqual([`subject:${userId}`, tenantId]);
          const profileEntries: Record<string, unknown> = {};
          if (options.nameRef) {
            profileEntries['field.canonical.name'] = { $ref: options.nameRef };
          }
          if (options.customAttributesJson) {
            profileEntries['field.canonical.custom_attributes'] = {
              $ref: `canonical-sensitive://${tenantId}/${userId}/custom_attributes_json`,
            };
          }
          return {
            id: `subject:${userId}`,
            tenant_id: tenantId,
            subject_type: 'person',
            lifecycle_state: 'active',
            display_label: null,
            primary_account_id: `account:${userId}`,
            risk_tier: null,
            assurance_level: null,
            metadata_json: null,
            locale: null,
            zoneinfo: null,
            profile_json: JSON.stringify(profileEntries),
            provenance_json: '{}',
            version: 1,
            created_at: 1_700_000_000,
            updated_at: 1_700_000_010,
            deleted_at: null,
          };
        }
        return null;
      },
      query: (sql) => {
        if (sql.includes('FROM group_memberships')) {
          return (options.memberGroupIds ?? []).map((group_id) => ({ group_id }));
        }
        if (sql.includes('FROM contact_points')) {
          return options.emailRef
            ? [
                {
                  id: `contact:${userId}:email`,
                  tenant_id: tenantId,
                  subject_id: `subject:${userId}`,
                  account_id: `account:${userId}`,
                  contact_type: 'email',
                  purpose: 'primary',
                  normalized_hash: 'hash-email',
                  value_storage_ref: options.emailRef,
                  display_label: null,
                  is_primary: 1,
                  verification_state: 'verified',
                  lifecycle_state: 'active',
                  created_at: 1_700_000_000,
                  updated_at: 1_700_000_000,
                  deleted_at: null,
                },
              ]
            : [];
        }
        return [];
      },
    });
    return coreAdapter;
  }

  function mockAccountRoute(coreDb: DatabaseAdapter, piiDb: DatabaseAdapter): void {
    const route = { coreDb, piiDb };
    mocked.resolveAccountDataContext.mockResolvedValue(route);
    mocked.resolveAccountDataContextByIdentifier.mockResolvedValue(route);
  }

  it('finds active users by email from canonical sensitive PII storage', async () => {
    const coreAdapter = createCanonicalCoreAdapter('tenant-a', 'user-1');
    const piiAdapter = createMockAdapter({
      queryOne: (sql, params) => {
        if (sql.includes('FROM account_pii_records')) {
          if (sql.includes('lower(email) = lower(?)')) {
            expect(params).toEqual(['tenant-a', 'user@example.com']);
            return { user_id: 'user-1' };
          }
          return {
            tenant_id: 'tenant-a',
            account_id: 'account:user-1',
            user_id: 'user-1',
            email: 'user@example.com',
            lifecycle_state: 'active',
            version: 1,
            created_at: 1,
            updated_at: 1,
          };
        }
        return null;
      },
    });

    mockAccountRoute(coreAdapter, piiAdapter);

    await expect(
      findActiveSamlUserByEmail({ DB: {} } as Env, 'tenant-a', 'user@example.com')
    ).resolves.toEqual({ id: 'user-1' });
  });

  it('reads NameID email from canonical projection and PII sensitive storage', async () => {
    const coreAdapter = createCanonicalCoreAdapter('tenant-b', 'user-2', {
      emailRef: 'canonical-sensitive://tenant-b/user-2/email',
    });
    const piiAdapter = createMockAdapter({
      queryOne: (sql, params) => {
        if (sql.includes('FROM account_pii_records')) {
          expect(params).toEqual(['tenant-b', 'user-2']);
          return {
            tenant_id: 'tenant-b',
            account_id: 'account:user-2',
            user_id: 'user-2',
            email: 'nameid@example.com',
            lifecycle_state: 'active',
            version: 1,
            created_at: 1,
            updated_at: 1,
          };
        }
        return null;
      },
    });

    mockAccountRoute(coreAdapter, piiAdapter);

    await expect(getSamlUserNameIdById({ DB: {} } as Env, 'tenant-b', 'user-2')).resolves.toBe(
      'nameid@example.com'
    );
  });

  it('returns complete SAML user info from canonical projection stores', async () => {
    const coreAdapter = createCanonicalCoreAdapter('tenant-c', 'user-3', {
      emailRef: 'canonical-sensitive://tenant-c/user-3/email',
      nameRef: 'canonical-sensitive://tenant-c/user-3/name',
      customAttributesJson: JSON.stringify({
        libraryMemberId: 'member-a',
        piiEntitlement: ['premium'],
      }),
    });
    const piiAdapter = createMockAdapter({
      queryOne: (sql) => {
        if (sql.includes('FROM account_pii_records')) {
          return {
            tenant_id: 'tenant-c',
            account_id: 'account:user-3',
            user_id: 'user-3',
            subject_id: 'subject:user-3',
            email: 'full@example.com',
            display_name: 'Full User',
            claims_json: JSON.stringify({
              name: 'Full User',
            }),
            custom_attributes_json: JSON.stringify({
              libraryMemberId: 'member-a',
              piiEntitlement: ['premium'],
            }),
            lifecycle_state: 'active',
            version: 1,
            created_at: 1,
            updated_at: 1,
          };
        }
        return null;
      },
    });
    const customAdapter = createMockAdapter({
      queryOne: (sql, params) => {
        if (sql.includes('SELECT custom_fields_json FROM identity_accounts')) {
          expect(params).toEqual(['tenant-c', 'user-3']);
          return {
            custom_fields_json: JSON.stringify({
              affiliation: JSON.stringify(['member@example.edu']),
              entitlement: 'urn:mace:dir:entitlement:common-lib-terms',
              empty: null,
            }),
          };
        }
        return null;
      },
    });

    mockAccountRoute(coreAdapter, piiAdapter);
    mocked.resolveCustomClaimRuntimeSourcesFromEnv.mockResolvedValue({
      schemaDb: customAdapter,
      nonPiiDb: customAdapter,
      piiDb: null,
    });

    await expect(getSamlUserInfoById({ DB: {} } as Env, 'tenant-c', 'user-3')).resolves.toEqual({
      id: 'user-3',
      email: 'full@example.com',
      email_verified: true,
      name: 'Full User',
      display_name: 'Full User',
      customClaims: {
        affiliation: ['member@example.edu'],
        entitlement: 'urn:mace:dir:entitlement:common-lib-terms',
      },
      customFields: {
        libraryMemberId: 'member-a',
        piiEntitlement: ['premium'],
      },
    });
  });

  it('releases memberOf as the keys of the effective groups, ancestors included', async () => {
    const coreAdapter = createCanonicalCoreAdapter('tenant-g', 'user-g', {
      memberGroupIds: ['g-child'],
    });
    mockAccountRoute(coreAdapter, createMockAdapter());
    const nodes: Record<string, Record<string, unknown>> = {
      'g-child': {
        id: 'g-child',
        parent_group_id: 'g-parent',
        lifecycle_state: 'active',
        group_key: 'staff.tokyo',
        display_name: 'Tokyo staff',
        kind: 'static',
      },
      'g-parent': {
        id: 'g-parent',
        parent_group_id: null,
        lifecycle_state: 'active',
        group_key: 'staff',
        display_name: 'Staff',
        kind: 'static',
      },
    };
    const metadata = createMockAdapter({
      query: (sql, params) => {
        if (!sql.includes('FROM "groups"')) return [];
        // The binds are the tenant, then the ids asked for.
        return (params.slice(1) as string[]).flatMap((id) => (nodes[id] ? [nodes[id]] : []));
      },
    });
    mocked.resolveTenantMetadataContext.mockResolvedValue({
      tenantId: 'tenant-g',
      coreDb: metadata,
    });

    const info = await getSamlUserInfoById({ DB: {} } as Env, 'tenant-g', 'user-g');
    expect(info?.memberOf).toEqual(['staff', 'staff.tokyo']);
  });

  it.each([
    ['releases the confirmed groups while another is unknown', true, ['g-static']],
    ['leaves memberOf out when no group is confirmed and one is unknown', false, undefined],
  ])('%s', async (_label, withStatic, expected) => {
    const coreAdapter = createCanonicalCoreAdapter('tenant-g', 'user-u');
    const queryMock = vi.mocked(coreAdapter.query);
    const original = queryMock.getMockImplementation();
    const query = async (sql: string, params?: unknown[]): Promise<unknown[]> =>
      original ? original(sql, params) : [];
    // (A static membership and) a dynamic one with no publication on record.
    queryMock.mockImplementation(async (sql: string, params?: unknown[]) =>
      sql.includes('FROM group_memberships')
        ? [
            ...(withStatic
              ? [{ group_id: 'g-static', assignment_source: 'manual', source_ref: '' }]
              : []),
            { group_id: 'g-dyn', assignment_source: 'dynamic', source_ref: '0000000000000001:1' },
          ]
        : query(sql, params)
    );
    mockAccountRoute(coreAdapter, createMockAdapter());
    const metadata = createMockAdapter({
      query: (sql, params) =>
        sql.includes('FROM "groups"')
          ? (params.slice(1) as string[]).map((id) => ({
              id,
              parent_group_id: null,
              lifecycle_state: 'active',
              group_key: id,
              display_name: id,
              kind: 'static',
            }))
          : [],
    });
    mocked.resolveTenantMetadataContext.mockResolvedValue({
      tenantId: 'tenant-g',
      coreDb: metadata,
    });

    const info = await getSamlUserInfoById({ DB: {} } as Env, 'tenant-g', 'user-u');
    if (expected) expect(info?.memberOf).toEqual(expected);
    else expect(info).not.toHaveProperty('memberOf');
  });

  it('leaves memberOf out for a person with no groups', async () => {
    mockAccountRoute(createCanonicalCoreAdapter('tenant-g', 'user-h'), createMockAdapter());
    mocked.resolveTenantMetadataContext.mockResolvedValue({
      tenantId: 'tenant-g',
      coreDb: createMockAdapter(),
    });
    const info = await getSamlUserInfoById({ DB: {} } as Env, 'tenant-g', 'user-h');
    expect(info).not.toHaveProperty('memberOf');
  });

  it('returns active SAML users without an email address', async () => {
    const coreAdapter = createCanonicalCoreAdapter('tenant-no-email', 'user-no-email');
    const piiAdapter = createMockAdapter();

    mockAccountRoute(coreAdapter, piiAdapter);

    await expect(
      getSamlUserInfoById({ DB: {} } as Env, 'tenant-no-email', 'user-no-email')
    ).resolves.toEqual({
      id: 'user-no-email',
      email_verified: false,
      customClaims: {},
      customFields: {},
    });
  });

  it('prefers canonical runtime projection for SAML user info when cutover flag is enabled', async () => {
    const coreAdapter = createMockAdapter({
      queryOne: (sql, params) => {
        if (sql.includes('FROM identity_accounts')) {
          expect(params).toEqual(['user-4', 'tenant-d']);
          return {
            id: 'account:user-4',
            tenant_id: 'tenant-d',
            account_type: 'user',
            lifecycle_state: 'active',
            user_id: 'user-4',
            primary_subject_id: 'subject:user-4',
            display_label: null,
            metadata_json: null,
            created_at: 1_700_000_000,
            updated_at: 1_700_000_010,
            deleted_at: null,
          };
        }
        if (sql.includes('FROM identity_subjects')) {
          expect(params).toEqual(['subject:user-4', 'tenant-d']);
          return {
            id: 'subject:user-4',
            tenant_id: 'tenant-d',
            subject_type: 'person',
            lifecycle_state: 'active',
            display_label: 'Canonical User',
            primary_account_id: 'account:user-4',
            risk_tier: null,
            assurance_level: null,
            metadata_json: null,
            locale: 'ja-JP',
            zoneinfo: 'Asia/Tokyo',
            profile_json: JSON.stringify({
              'field.canonical.name': { $ref: 'canonical-sensitive://tenant-d/user-4/name' },
              'field.canonical.given_name': {
                $ref: 'canonical-sensitive://tenant-d/user-4/given_name',
              },
              'field.canonical.family_name': {
                $ref: 'canonical-sensitive://tenant-d/user-4/family_name',
              },
              'field.canonical.preferred_username': {
                $ref: 'canonical-sensitive://tenant-d/user-4/preferred_username',
              },
              'field.canonical.picture': {
                $ref: 'canonical-sensitive://tenant-d/user-4/picture',
              },
              eduPersonAffiliation: 'member',
            }),
            provenance_json: '{}',
            version: 1,
            created_at: 1_700_000_000,
            updated_at: 1_700_000_010,
            deleted_at: null,
          };
        }
        return null;
      },
      query: (sql) => {
        if (sql.includes('FROM contact_points')) {
          return [
            {
              id: 'contact:user-4:email',
              tenant_id: 'tenant-d',
              subject_id: 'subject:user-4',
              account_id: 'account:user-4',
              contact_type: 'email',
              purpose: 'primary',
              normalized_hash: 'hash-email',
              value_storage_ref: 'canonical-sensitive://tenant-d/user-4/email',
              display_label: null,
              is_primary: 1,
              verification_state: 'verified',
              lifecycle_state: 'active',
              created_at: 1_700_000_000,
              updated_at: 1_700_000_000,
              deleted_at: null,
            },
          ];
        }
        return [];
      },
    });
    const piiAdapter = createMockAdapter({
      queryOne: (sql) => {
        if (sql.includes('FROM account_pii_records')) {
          return {
            tenant_id: 'tenant-d',
            account_id: 'account:user-4',
            user_id: 'user-4',
            subject_id: 'subject:user-4',
            email: 'canonical@example.com',
            preferred_username: 'canonical-user',
            display_name: 'Canonical User',
            claims_json: JSON.stringify({
              name: 'Canonical User',
              given_name: 'Canonical',
              family_name: 'User',
              picture: 'https://example.test/canonical-user.png',
            }),
            custom_attributes_json: '{}',
            lifecycle_state: 'active',
            version: 1,
            created_at: 1,
            updated_at: 1,
          };
        }
        return null;
      },
    });

    mockAccountRoute(coreAdapter, piiAdapter);

    await expect(getSamlUserInfoById({ DB: {} } as Env, 'tenant-d', 'user-4')).resolves.toEqual({
      id: 'user-4',
      email: 'canonical@example.com',
      email_verified: true,
      name: 'Canonical User',
      display_name: 'Canonical User',
      given_name: 'Canonical',
      family_name: 'User',
      preferred_username: 'canonical-user',
      picture_url: 'https://example.test/canonical-user.png',
      locale: 'ja-JP',
      customClaims: {},
      customFields: {
        eduPersonAffiliation: 'member',
      },
    });

    expect(coreAdapter.queryOne).not.toHaveBeenCalledWith(
      expect.stringContaining('FROM users_core'),
      expect.anything()
    );
  });

  it('gives the canonical store of the account, which is where its assurance evidence lives', async () => {
    const coreDb = createMockAdapter();
    mocked.resolveAccountDataContext.mockResolvedValue({
      coreDb,
      piiDb: createMockAdapter(),
    });

    await expect(getSamlUserCoreAdapter({} as Env, 'tenant-a', 'user-1')).resolves.toBe(coreDb);
    expect(mocked.resolveAccountDataContext).toHaveBeenCalledWith(
      {},
      { tenantId: 'tenant-a', accountId: 'user-1' }
    );
  });

  it('does not hide a store that cannot be resolved: the caller must not take it for no evidence', async () => {
    mocked.resolveAccountDataContext.mockRejectedValue(new Error('account_data_route_not_found'));
    await expect(getSamlUserCoreAdapter({} as Env, 'tenant-a', 'user-1')).rejects.toThrow(
      'account_data_route_not_found'
    );
  });
});
