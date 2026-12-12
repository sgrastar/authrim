import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '../../db/adapter';
import {
  CanonicalRuntimeUserProjectionRepository,
  CanonicalSensitiveValueResolver,
  decodeCanonicalSensitiveValueRef,
  encodeCanonicalSensitiveValueRef,
  type CanonicalRuntimeValueResolver,
} from '../identity';
import { MockDatabaseAdapter } from './mock-adapter';

const CANONICAL_TABLES = ['identity_subjects', 'identity_accounts', 'contact_points'];

class ConcurrencyTrackingAdapter extends MockDatabaseAdapter {
  coreReadsInFlight = 0;
  maxCoreReadsInFlight = 0;

  override async query<T>(sql: string, params?: unknown[]): Promise<T[]> {
    return this.trackCoreRead(sql, () => super.query<T>(sql, params));
  }

  private async trackCoreRead<T>(sql: string, read: () => Promise<T>): Promise<T> {
    if (!/FROM\s+(identity_subjects|contact_points)\b/i.test(sql)) {
      return read();
    }
    this.coreReadsInFlight += 1;
    this.maxCoreReadsInFlight = Math.max(this.maxCoreReadsInFlight, this.coreReadsInFlight);
    try {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return await read();
    } finally {
      this.coreReadsInFlight -= 1;
    }
  }
}

describe('CanonicalRuntimeUserProjectionRepository', () => {
  let adapter: MockDatabaseAdapter;
  let valueResolver: CanonicalRuntimeValueResolver;
  let repository: CanonicalRuntimeUserProjectionRepository;

  beforeEach(() => {
    adapter = new MockDatabaseAdapter();
    for (const tableName of CANONICAL_TABLES) {
      adapter.initTable(tableName, 'id');
    }
    valueResolver = {
      async resolveValue(valueStorageRef) {
        const values: Record<string, unknown> = {
          'pii://tenant-a/email/user-1': 'person@example.test',
          'pii://tenant-a/phone/user-1': '+819012345678',
          'pii://tenant-a/name/user-1': 'Example Person',
          'pii://tenant-a/address/user-1': {
            formatted: '1-1 Chiyoda',
            country: 'JP',
          },
        };
        return values[valueStorageRef] ?? null;
      },
    };
    repository = new CanonicalRuntimeUserProjectionRepository(adapter, 'tenant-a', valueResolver);
  });

  it('projects an active canonical identity graph into the runtime user shape', async () => {
    seedActiveCanonicalUser();

    const projection = await repository.findByLegacyUserId('user-1');

    expect(projection).toMatchObject({
      id: 'user-1',
      tenant_id: 'tenant-a',
      subject_id: 'subject-1',
      account_id: 'account-1',
      email: 'person@example.test',
      email_verified: 1,
      phone_number: '+819012345678',
      phone_number_verified: 0,
      name: 'Example Person',
      given_name: 'Example',
      family_name: 'Person',
      locale: 'ja-JP',
      zoneinfo: 'Asia/Tokyo',
      active: 1,
      address_json: JSON.stringify({
        formatted: '1-1 Chiyoda',
        country: 'JP',
      }),
    });
    expect(projection?.custom_attributes_json).toBe(
      JSON.stringify({ 'field.custom.employee_number': 'E-001' })
    );
  });

  it('parallelizes independent core and sensitive-value reads without changing projection order', async () => {
    const trackingAdapter = new ConcurrencyTrackingAdapter();
    adapter = trackingAdapter;
    for (const tableName of CANONICAL_TABLES) {
      adapter.initTable(tableName, 'id');
    }
    let sensitiveReadsInFlight = 0;
    let maxSensitiveReadsInFlight = 0;
    valueResolver = {
      async resolveValue(valueStorageRef) {
        sensitiveReadsInFlight += 1;
        maxSensitiveReadsInFlight = Math.max(maxSensitiveReadsInFlight, sensitiveReadsInFlight);
        try {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return valueStorageRef.includes('/email/')
            ? 'person@example.test'
            : valueStorageRef.includes('/phone/')
              ? '+819012345678'
              : valueStorageRef.includes('/name/')
                ? 'Example Person'
                : null;
        } finally {
          sensitiveReadsInFlight -= 1;
        }
      },
    };
    repository = new CanonicalRuntimeUserProjectionRepository(adapter, 'tenant-a', valueResolver);
    seedActiveCanonicalUser();
    const existingSubject = adapter.getById('identity_subjects', 'subject-1')!;
    const extraProfileEntries = Object.fromEntries(
      Array.from({ length: 8 }, (_, index) => [
        `field.custom.bounded_${index}`,
        { $ref: `pii://tenant-a/bounded-${index}/user-1` },
      ])
    );
    adapter.seed('identity_subjects', [
      {
        ...existingSubject,
        profile_json: JSON.stringify({
          ...JSON.parse(String(existingSubject.profile_json)),
          ...extraProfileEntries,
        }),
      },
    ]);

    const projection = await repository.findByLegacyUserId('user-1');

    expect(trackingAdapter.maxCoreReadsInFlight).toBe(2);
    expect(maxSensitiveReadsInFlight).toBe(4);
    expect(projection).toMatchObject({
      name: 'Example Person',
      email: 'person@example.test',
      phone_number: '+819012345678',
    });
  });

  describe('claimNames', () => {
    function trackResolvedRefs(): string[] {
      const resolved: string[] = [];
      const inner = valueResolver;
      valueResolver = {
        async resolveValue(valueStorageRef, context) {
          resolved.push(valueStorageRef);
          return inner.resolveValue(valueStorageRef, context);
        },
      };
      repository = new CanonicalRuntimeUserProjectionRepository(adapter, 'tenant-a', valueResolver);
      return resolved;
    }

    it('looks up no sensitive value for claims stored inline', async () => {
      seedActiveCanonicalUser();
      const resolved = trackResolvedRefs();

      const projection = await repository.findByLegacyUserId('user-1', {
        claimNames: ['given_name'],
      });

      expect(projection?.given_name).toBe('Example');
      expect(resolved).toEqual([]);
      expect(projection?.email).toBeNull();
      expect(projection?.phone_number).toBeNull();
    });

    it('resolves the contacts the full way when a contact-derived claim is asked for', async () => {
      seedActiveCanonicalUser();
      const resolved = trackResolvedRefs();

      const projection = await repository.findByLegacyUserId('user-1', {
        claimNames: ['email'],
      });

      expect(projection?.email).toBe('person@example.test');
      expect(projection?.email_verified).toBe(1);
      // Never the profile values or the other account's contacts of claims not asked for.
      expect(resolved).not.toContain('pii://tenant-a/name/user-1');
      expect(resolved).not.toContain('pii://tenant-a/address/user-1');
      expect(resolved).not.toContain('pii://tenant-a/email/other-account');
    });

    it('reads no contact when no contact-derived claim is asked for', async () => {
      seedActiveCanonicalUser();
      const resolved = trackResolvedRefs();

      const projection = await repository.findByLegacyUserId('user-1', {
        claimNames: ['name', 'given_name'],
      });

      expect(projection?.email).toBeNull();
      expect(projection?.phone_number).toBeNull();
      expect(resolved).toEqual(['pii://tenant-a/name/user-1']);
      expect(
        adapter.getQueryLog().some((entry) => /FROM\s+contact_points\b/i.test(entry.sql))
      ).toBe(false);
    });

    it('looks up only the profile value of the claim asked for', async () => {
      seedActiveCanonicalUser();
      const resolved = trackResolvedRefs();

      const projection = await repository.findByLegacyUserId('user-1', {
        claimNames: ['name'],
      });

      expect(projection?.name).toBe('Example Person');
      expect(resolved).toEqual(['pii://tenant-a/name/user-1']);
      expect(projection?.email).toBeNull();
      expect(projection?.address_json).toBeNull();
      expect(projection?.custom_attributes_json).toBeNull();
    });

    it('reads no profile or contact value when no standard claim is asked for', async () => {
      seedActiveCanonicalUser();
      const resolved = trackResolvedRefs();

      const projection = await repository.findByLegacyUserId('user-1', { claimNames: [] });

      expect(projection?.id).toBe('user-1');
      expect(resolved).toEqual([]);
    });

    describe('a partial projection returns what the full one does', () => {
      const contact = (overrides: Record<string, unknown>) => ({
        tenant_id: 'tenant-a',
        subject_id: 'subject-1',
        purpose: 'primary',
        normalized_hash: `hash-${String(overrides.id)}`,
        display_label: 'masked',
        is_primary: 1,
        lifecycle_state: 'active',
        created_at: 1_700_000_000,
        updated_at: 1_700_000_000,
        deleted_at: null,
        ...overrides,
      });
      const profileEmail = {
        id: 'profile-attribute-email',
        tenant_id: 'tenant-a',
        profile_id: 'profile-1',
        catalog_entry_id: 'field.canonical.email',
        value_type: 'string',
        value_json: JSON.stringify('profile@example.test'),
        value_storage_ref: null,
        value_hash: null,
        classification: 'internal',
        purpose: 'profile',
        is_primary: 0,
        display_order: 9,
        lifecycle_state: 'active',
        created_at: 1_700_000_009,
        updated_at: 1_700_000_009,
        deleted_at: null,
      };

      /** Contacts, and the profile's own email, that decide which value and flag a claim has. */
      const FIXTURES: Record<
        string,
        {
          contacts: Record<string, unknown>[];
          withProfileEmail?: boolean;
          /** What a full projection returns (as before partial projections existed). */
          full: Record<string, unknown>;
        }
      > = {
        'account contacts of both types': {
          full: {
            email: 'person@example.test',
            email_verified: 1,
            phone_number: '+819012345678',
            phone_number_verified: 0,
          },
          contacts: [
            contact({
              id: 'c-email',
              account_id: 'account-1',
              contact_type: 'email',
              value_storage_ref: 'pii://tenant-a/email/user-1',
              verification_state: 'verified',
            }),
            contact({
              id: 'c-phone',
              account_id: 'account-1',
              contact_type: 'phone',
              value_storage_ref: 'pii://tenant-a/phone/user-1',
              verification_state: 'unverified',
            }),
          ],
        },
        "the account's phone only, with the subject's shared verified email": {
          full: {
            email: null,
            email_verified: 0,
            phone_number: '+819012345678',
            phone_number_verified: 0,
          },
          contacts: [
            contact({
              id: 'c-phone',
              account_id: 'account-1',
              contact_type: 'phone',
              value_storage_ref: 'pii://tenant-a/phone/user-1',
              verification_state: 'unverified',
            }),
            contact({
              id: 'c-shared-email',
              account_id: null,
              contact_type: 'email',
              value_storage_ref: 'pii://tenant-a/email/user-1',
              verification_state: 'verified',
            }),
          ],
        },
        "the account's web contact only, with the subject's shared verified email": {
          full: { email: null, email_verified: 0, phone_number: null, phone_number_verified: 0 },
          contacts: [
            contact({
              id: 'c-web',
              account_id: 'account-1',
              contact_type: 'web',
              value_storage_ref: 'pii://tenant-a/web/user-1',
              verification_state: 'verified',
            }),
            contact({
              id: 'c-shared-email',
              account_id: null,
              contact_type: 'email',
              value_storage_ref: 'pii://tenant-a/email/user-1',
              verification_state: 'verified',
            }),
          ],
        },
        "the profile's own email, with a verified contact email": {
          withProfileEmail: true,
          full: {
            email: 'profile@example.test',
            email_verified: 0,
            phone_number: null,
            phone_number_verified: 0,
          },
          contacts: [
            contact({
              id: 'c-email',
              account_id: 'account-1',
              contact_type: 'email',
              value_storage_ref: 'pii://tenant-a/email/user-1',
              verification_state: 'verified',
            }),
          ],
        },
        'shared contacts only': {
          full: {
            email: 'person@example.test',
            email_verified: 1,
            phone_number: '+819012345678',
            phone_number_verified: 1,
          },
          contacts: [
            contact({
              id: 'c-shared-email',
              account_id: null,
              contact_type: 'email',
              value_storage_ref: 'pii://tenant-a/email/user-1',
              verification_state: 'verified',
            }),
            contact({
              id: 'c-shared-phone',
              account_id: null,
              contact_type: 'phone',
              value_storage_ref: 'pii://tenant-a/phone/user-1',
              verification_state: 'verified',
            }),
          ],
        },
      };

      const CLAIM_FIELDS = {
        email: 'email',
        email_verified: 'email_verified',
        phone_number: 'phone_number',
        phone_number_verified: 'phone_number_verified',
        name: 'name',
        given_name: 'given_name',
        family_name: 'family_name',
        locale: 'locale',
        zoneinfo: 'zoneinfo',
        address: 'address_json',
      } as const;

      it.each(Object.entries(FIXTURES))('with %s', async (_name, fixture) => {
        seedActiveCanonicalUser();
        adapter.initTable('contact_points', 'id');
        adapter.seed('contact_points', fixture.contacts);
        if (fixture.withProfileEmail) {
          const subjectRow = adapter.getById('identity_subjects', 'subject-1')!;
          adapter.seed('identity_subjects', [
            {
              ...subjectRow,
              profile_json: JSON.stringify({
                ...JSON.parse(String(subjectRow.profile_json)),
                'field.canonical.email': 'profile@example.test',
              }),
            },
          ]);
        }

        const full = await repository.findByLegacyUserId('user-1');
        expect(full).toMatchObject(fixture.full);
        const requests: Array<readonly string[]> = [
          ...Object.keys(CLAIM_FIELDS).map((claim) => [claim]),
          ['email', 'email_verified'],
          ['phone_number', 'phone_number_verified'],
          ['email_verified', 'phone_number_verified'],
          ['email', 'phone_number_verified'],
        ];
        for (const claimNames of requests) {
          const partial = await repository.findByLegacyUserId('user-1', { claimNames });
          for (const claim of claimNames) {
            const field = CLAIM_FIELDS[claim as keyof typeof CLAIM_FIELDS];
            expect(partial?.[field], `${claimNames.join('+')} -> ${claim}`).toEqual(full?.[field]);
          }
        }
      });
    });

    it('materializes everything without claimNames', async () => {
      seedActiveCanonicalUser();
      const resolved = trackResolvedRefs();

      await repository.findByLegacyUserId('user-1');

      expect(resolved.length).toBeGreaterThan(3);
    });
  });

  it('does not read legacy users_core or users_pii tables', async () => {
    seedActiveCanonicalUser();

    await repository.findByLegacyUserId('user-1');

    const queriedSql = adapter
      .getQueryLog()
      .map((entry) => entry.sql)
      .join('\n');
    expect(queriedSql).toContain('identity_accounts');
    expect(queriedSql).toContain('identity_subjects');
    expect(queriedSql).not.toContain('users_core');
    expect(queriedSql).not.toContain('users_pii');
  });

  it('returns null for inactive accounts unless explicitly requested', async () => {
    seedActiveCanonicalUser({
      accountLifecycleState: 'suspended',
      accountMetadata: {
        status: 'suspended',
        suspended_at: 1_752_700_000,
        suspended_until: 1_752_786_400,
      },
    });

    await expect(repository.findByLegacyUserId('user-1')).resolves.toBeNull();

    const projection = await repository.findByLegacyUserId('user-1', { includeInactive: true });
    expect(projection).toMatchObject({
      id: 'user-1',
      active: 0,
      status: 'suspended',
      suspended_at: 1_752_700_000,
      suspended_until: 1_752_786_400,
      locked_at: null,
      locked_until: null,
    });
  });

  it('hides accounts until directory publication is active', async () => {
    seedActiveCanonicalUser({ directoryPublicationState: 'active_pending_directory' });

    await expect(repository.findByLegacyUserId('user-1')).resolves.toBeNull();
    await expect(
      repository.findByLegacyUserId('user-1', { includeInactive: true })
    ).resolves.toMatchObject({ id: 'user-1', account_id: 'account-1' });
  });

  it('normalizes millisecond timestamps and retains the last login timestamp', async () => {
    const createdAt = Date.UTC(2026, 6, 10, 10, 35, 4);
    const lastLoginAt = createdAt + 90_000;
    seedActiveCanonicalUser({
      accountTimestamp: createdAt,
      accountMetadata: { last_login_at: lastLoginAt },
    });

    const projection = await repository.findByLegacyUserId('user-1');

    expect(projection).toMatchObject({
      created_at: new Date(createdAt).toISOString(),
      updated_at: new Date(createdAt + 20).toISOString(),
      last_login_at: lastLoginAt,
    });
  });

  it('projects PostgreSQL bigint epoch strings without treating them as date strings', async () => {
    seedActiveCanonicalUser();
    const row = adapter.getById('identity_accounts', 'account-1');
    if (!row) throw new Error('fixture_missing');
    adapter.seed('identity_accounts', [
      { ...row, created_at: '1700000000000', updated_at: '1700000000020' },
    ]);
    await expect(repository.findByLegacyUserId('user-1')).resolves.toMatchObject({
      created_at: '2023-11-14T22:13:20.000Z',
      updated_at: '2023-11-14T22:13:20.020Z',
    });
    adapter.seed('identity_accounts', [{ ...row, updated_at: '9007199254740993' }]);
    await expect(repository.findByLegacyUserId('user-1')).rejects.toThrow(
      'canonical_projection_timestamp_invalid'
    );
  });

  it.each([
    ['email', 'person@example.test'],
    ['address_json', { formatted: 'Tokyo' }],
  ] as const)(
    'resolves consolidated account_pii_records field %s on PostgreSQL',
    async (field, value) => {
      const queryOne = vi.fn(async () => ({
        tenant_id: 'tenant-a',
        account_id: 'account:user-1',
        user_id: 'user-1',
        subject_id: 'subject:user-1',
        lifecycle_state: 'active',
        email: field === 'email' ? String(value) : null,
        phone_number: null,
        preferred_username: null,
        display_name: null,
        claims_json: field === 'address_json' ? JSON.stringify({ address_json: value }) : '{}',
        custom_attributes_json: '{}',
        webhook_snapshot_json: null,
        version: 1,
        created_at: 1,
        updated_at: 1,
      }));
      const resolver = new CanonicalSensitiveValueResolver({
        getType: () => 'postgres',
        queryOne,
      } as unknown as DatabaseAdapter);
      const ref = encodeCanonicalSensitiveValueRef({
        tenantId: 'tenant-a',
        userId: 'user-1',
        field,
      });
      await expect(resolver.resolveValue(ref, { tenantId: 'tenant-a' })).resolves.toEqual(value);
      expect(queryOne).toHaveBeenCalledWith(
        expect.stringContaining('FROM account_pii_records'),
        ['tenant-a', 'user-1'],
        undefined
      );
    }
  );

  it('encodes and resolves canonical sensitive value storage refs through an explicit resolver', async () => {
    const piiAdapter = new MockDatabaseAdapter();
    piiAdapter.initTable('account_pii_records', 'account_id');
    piiAdapter.seed('account_pii_records', [
      {
        tenant_id: 'tenant-a',
        account_id: 'account:user-1',
        user_id: 'user-1',
        subject_id: 'subject:user-1',
        lifecycle_state: 'active',
        email: 'resolved@example.test',
        phone_number: null,
        preferred_username: null,
        display_name: null,
        claims_json: '{}',
        custom_attributes_json: '{}',
        webhook_snapshot_json: null,
        version: 1,
        created_at: 1,
        updated_at: 1,
      },
    ]);
    const ref = encodeCanonicalSensitiveValueRef({
      tenantId: 'tenant-a',
      userId: 'user-1',
      field: 'email',
    });
    const resolver = new CanonicalSensitiveValueResolver(piiAdapter);

    expect(decodeCanonicalSensitiveValueRef(ref)).toEqual({
      tenantId: 'tenant-a',
      userId: 'user-1',
      field: 'email',
    });
    await expect(
      resolver.resolveValue(ref, {
        tenantId: 'tenant-a',
        subjectId: 'subject-1',
        accountId: 'account-1',
      })
    ).resolves.toBe('resolved@example.test');
    await expect(
      resolver.resolveValue(ref, {
        tenantId: 'tenant-b',
        subjectId: 'subject-1',
        accountId: 'account-1',
      })
    ).rejects.toThrow(/tenant mismatch/);
  });

  function seedActiveCanonicalUser(
    options: {
      accountLifecycleState?: string;
      directoryPublicationState?: 'pending' | 'active_pending_directory' | 'active' | 'disabled';
      subjectLifecycleState?: string;
      accountTimestamp?: number;
      accountMetadata?: Record<string, unknown>;
    } = {}
  ): void {
    const accountTimestamp = options.accountTimestamp ?? 1_700_000_000;
    adapter.seed('identity_subjects', [
      {
        id: 'subject-1',
        tenant_id: 'tenant-a',
        subject_type: 'person',
        lifecycle_state: options.subjectLifecycleState ?? 'active',
        display_label: 'Fallback Name',
        primary_account_id: 'account-1',
        risk_tier: null,
        assurance_level: null,
        metadata_json: null,
        locale: 'ja-JP',
        zoneinfo: 'Asia/Tokyo',
        profile_json: JSON.stringify({
          'field.canonical.name': { $ref: 'pii://tenant-a/name/user-1' },
          'field.canonical.given_name': 'Example',
          'field.canonical.family_name': 'Person',
          'field.custom.employee_number': 'E-001',
          'field.canonical.address': { $ref: 'pii://tenant-a/address/user-1' },
        }),
        provenance_json: '{}',
        version: 1,
        created_at: 1_700_000_000,
        updated_at: 1_700_000_010,
        deleted_at: null,
      },
    ]);
    adapter.seed('identity_accounts', [
      {
        id: 'account-1',
        tenant_id: 'tenant-a',
        account_type: 'user',
        lifecycle_state: options.accountLifecycleState ?? 'active',
        user_id: 'user-1',
        primary_subject_id: 'subject-1',
        display_label: null,
        metadata_json: options.accountMetadata ? JSON.stringify(options.accountMetadata) : null,
        directory_publication_state: options.directoryPublicationState ?? 'active',
        account_route_generation: 1,
        created_at: accountTimestamp,
        updated_at: accountTimestamp + 20,
        deleted_at: null,
      },
    ]);
    adapter.seed('contact_points', [
      {
        id: 'contact-email-other-account',
        tenant_id: 'tenant-a',
        subject_id: 'subject-1',
        account_id: 'account-2',
        contact_type: 'email',
        purpose: 'primary',
        normalized_hash: 'hash-email-other-account',
        value_storage_ref: 'pii://tenant-a/email/other-account',
        display_label: 'other@example.test',
        is_primary: 1,
        verification_state: 'verified',
        lifecycle_state: 'active',
        created_at: 1_699_999_999,
        updated_at: 1_699_999_999,
        deleted_at: null,
      },
      {
        id: 'contact-email',
        tenant_id: 'tenant-a',
        subject_id: 'subject-1',
        account_id: 'account-1',
        contact_type: 'email',
        purpose: 'primary',
        normalized_hash: 'hash-email',
        value_storage_ref: 'pii://tenant-a/email/user-1',
        display_label: 'p***@example.test',
        is_primary: 1,
        verification_state: 'verified',
        lifecycle_state: 'active',
        created_at: 1_700_000_000,
        updated_at: 1_700_000_000,
        deleted_at: null,
      },
      {
        id: 'contact-phone',
        tenant_id: 'tenant-a',
        subject_id: 'subject-1',
        account_id: 'account-1',
        contact_type: 'phone',
        purpose: 'primary',
        normalized_hash: 'hash-phone',
        value_storage_ref: 'pii://tenant-a/phone/user-1',
        display_label: '+81********78',
        is_primary: 1,
        verification_state: 'unverified',
        lifecycle_state: 'active',
        created_at: 1_700_000_001,
        updated_at: 1_700_000_001,
        deleted_at: null,
      },
    ]);
  }
});
