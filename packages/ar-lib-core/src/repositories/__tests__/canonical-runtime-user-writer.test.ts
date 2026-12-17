import type { AccountGovernanceMutationCapability } from '../../db/adapter';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CanonicalAccountRemovedError,
  CanonicalIdentityRepository,
  CanonicalRuntimeUserProjectionRepository,
  CanonicalRuntimeUserWriter,
  type CanonicalRuntimeValueResolver,
} from '../identity';
import { MockDatabaseAdapter } from './mock-adapter';

const CANONICAL_TABLES: Array<[string, string]> = [
  ['identity_subjects', 'id'],
  ['identity_accounts', 'id'],
  ['subject_account_links', 'id'],
  ['contact_points', 'id'],
  ['identity_bindings', 'id'],
  ['core_audit_events', 'id'],
  ['identity_onboarding_operations', 'operation_id'],
  ['subject_verifications', 'id'],
  ['core_event_outbox', 'id'],
  ['legal_holds', 'id'],
];

describe('CanonicalRuntimeUserWriter', () => {
  let adapter: MockDatabaseAdapter;
  let piiAdapter: MockDatabaseAdapter;
  let identityRepository: CanonicalIdentityRepository;
  let writer: CanonicalRuntimeUserWriter;

  beforeEach(() => {
    adapter = new MockDatabaseAdapter();
    const governance: AccountGovernanceMutationCapability = {
      putSupportContext: async () => {
        throw new Error('unused');
      },
      createLegalHold: async () => {
        throw new Error('unused');
      },
      releaseLegalHold: async () => {
        throw new Error('unused');
      },
      async transitionAccountDeletion(input) {
        const account = adapter.getById('identity_accounts', input.accountId);
        if (!account || account.tenant_id !== input.tenantId) return false;
        adapter.seed('identity_accounts', [
          {
            ...account,
            lifecycle_state: input.state,
            deleted_at: account.deleted_at ?? input.now,
            updated_at: input.now,
          },
        ]);
        return true;
      },
    };
    Object.assign(adapter, { accountGovernanceMutations: governance });
    for (const [tableName, primaryKey] of CANONICAL_TABLES) {
      adapter.initTable(tableName, primaryKey);
    }
    piiAdapter = new MockDatabaseAdapter();
    piiAdapter.initTable('account_pii_records', 'account_id');
    piiAdapter.initTable('pii_erasure_tombstones', 'record_id');
    identityRepository = new CanonicalIdentityRepository(adapter, 'tenant-a');
    writer = new CanonicalRuntimeUserWriter(identityRepository, piiAdapter);
  });

  it('creates a canonical graph and storage refs for a runtime user write', async () => {
    const result = await writer.createFromRuntimeUser({
      userId: 'user-1',
      tenantId: 'tenant-a',
      active: true,
      emailVerified: true,
      phoneNumberVerified: false,
      userType: 'end_user',
      displayName: 'Example Person',
      locale: 'ja-JP',
      zoneinfo: 'Asia/Tokyo',
      sourceRef: 'scim:/Users',
      piiFields: {
        email: true,
        phone_number: true,
        name: true,
        given_name: true,
        family_name: true,
      },
      sensitiveValues: {
        email: 'person@example.test',
        phone_number: '+819012345678',
        name: 'Example Person',
        given_name: 'Example',
        family_name: 'Person',
      },
      inlineProfileFields: {
        'field.custom.employee_number': 'E-001',
      },
    });

    expect(result.graph).not.toBeNull();
    const graph = result.graph!;
    expect(graph.subject).toMatchObject({
      id: 'subject:user-1',
      subject_type: 'person',
      primary_account_id: 'account:user-1',
    });
    expect(graph.account).toMatchObject({
      id: 'account:user-1',
      account_type: 'user',
      user_id: 'user-1',
      primary_subject_id: 'subject:user-1',
    });
    expect(result.profileAttributeCount).toBe(4);
    expect(result.contactPointCount).toBe(2);

    expect(adapter.getById('contact_points', 'contact:user-1:email')).toMatchObject({
      value_storage_ref: 'canonical-sensitive://tenant-a/user-1/email',
      verification_state: 'verified',
    });
    expect(
      JSON.parse(
        typeof adapter.getById('identity_subjects', 'subject:user-1')?.profile_json === 'string'
          ? (adapter.getById('identity_subjects', 'subject:user-1')?.profile_json as string)
          : '{}'
      )
    ).toMatchObject({
      'field.canonical.name': {
        $ref: 'canonical-sensitive://tenant-a/user-1/name',
      },
    });
    expect(piiAdapter.getById('account_pii_records', 'account:user-1')).toMatchObject({
      tenant_id: 'tenant-a',
      account_id: 'account:user-1',
      user_id: 'user-1',
      email: 'person@example.test',
      phone_number: '+819012345678',
      display_name: 'Example Person',
      lifecycle_state: 'active',
    });
  });

  it('round-trips a written graph through the runtime projection boundary', async () => {
    await writer.createFromRuntimeUser({
      userId: 'user-1',
      tenantId: 'tenant-a',
      active: true,
      emailVerified: true,
      displayName: 'Example Person',
      locale: 'ja-JP',
      piiFields: {
        email: true,
        name: true,
      },
      sensitiveValues: {
        email: 'person@example.test',
        name: 'Example Person',
      },
    });
    adapter.seed('identity_accounts', [
      {
        ...adapter.getById('identity_accounts', 'account:user-1'),
        id: 'account:user-1',
        directory_publication_state: 'active',
      },
    ]);
    const resolver: CanonicalRuntimeValueResolver = {
      async resolveValue(valueStorageRef) {
        const values: Record<string, unknown> = {
          'canonical-sensitive://tenant-a/user-1/email': 'person@example.test',
          'canonical-sensitive://tenant-a/user-1/name': 'Example Person',
        };
        return values[valueStorageRef] ?? null;
      },
    };
    const projectionRepository = new CanonicalRuntimeUserProjectionRepository(
      adapter,
      'tenant-a',
      resolver
    );

    const projection = await projectionRepository.findByLegacyUserId('user-1');

    expect(projection).toMatchObject({
      id: 'user-1',
      email: 'person@example.test',
      email_verified: 1,
      name: 'Example Person',
      locale: null,
      active: 1,
    });
    const queriedSql = adapter
      .getQueryLog()
      .map((entry) => entry.sql)
      .join('\n');
    expect(queriedSql).not.toContain('users_core');
    expect(queriedSql).not.toContain('users_pii');
  });

  describe('claim-source hook (end-user credential re-evaluation)', () => {
    const base = {
      userId: 'user-1',
      tenantId: 'tenant-a',
      active: true,
      displayName: 'Example Person',
    } as const;
    async function withHook() {
      const hook = vi.fn().mockResolvedValue(undefined);
      const hooked = new CanonicalRuntimeUserWriter(identityRepository, piiAdapter, hook);
      await hooked.createFromRuntimeUser({ ...base, emailVerified: true });
      hook.mockClear();
      return { hook, hooked };
    }

    it('does not fire for an unchanged verification flag, and not for a write that names no claim source', async () => {
      const { hook, hooked } = await withHook();
      await hooked.syncFromRuntimeUser({ ...base, emailVerified: true, displayName: 'Other' });
      await hooked.syncFromRuntimeUser({ ...base, phoneNumberVerified: true });
      expect(hook).not.toHaveBeenCalled();
    });

    it('fires for a changed verification flag, or an input that names a claim source', async () => {
      const { hook, hooked } = await withHook();
      await hooked.syncFromRuntimeUser({ ...base, emailVerified: false });
      expect(hook).toHaveBeenCalledTimes(1);
      expect(hook).toHaveBeenCalledWith({ tenantId: 'tenant-a', userId: 'user-1' });
      await hooked.syncFromRuntimeUser({
        ...base,
        piiFields: { email: true },
        sensitiveValues: { email: 'a@example.test' },
      });
      expect(hook).toHaveBeenCalledTimes(2);
    });

    it('never fails the write when the hook fails', async () => {
      const failing = new CanonicalRuntimeUserWriter(
        identityRepository,
        piiAdapter,
        vi.fn().mockRejectedValue(new Error('queue down'))
      );
      await failing.createFromRuntimeUser({ ...base, emailVerified: true });
      await expect(
        failing.syncFromRuntimeUser({ ...base, emailVerified: false })
      ).resolves.toMatchObject({ created: false });
    });
  });

  it('syncs lifecycle for an existing canonical runtime user without recreating the graph', async () => {
    await writer.createFromRuntimeUser({
      userId: 'user-1',
      tenantId: 'tenant-a',
      active: true,
      emailVerified: true,
      displayName: 'Example Person',
      piiFields: { email: true, phone_number: true },
      sensitiveValues: {
        email: 'person@example.test',
        phone_number: '+819012345678',
      },
      inlineProfileFields: {
        'field.custom.employee_number': 'E-001',
      },
      addressJson: JSON.stringify({ formatted: 'old address', country: 'JP' }),
      customAttributesJson: JSON.stringify({ department: 'Engineering' }),
    });

    const result = await writer.syncFromRuntimeUser({
      userId: 'user-1',
      tenantId: 'tenant-a',
      active: false,
      emailVerified: false,
      phoneNumberVerified: true,
      displayName: 'Updated Person',
      locale: 'en-US',
      zoneinfo: 'America/Los_Angeles',
      piiFields: { email: true, phone_number: true },
      sensitiveValues: {
        email: 'updated@example.test',
        phone_number: '+14155550123',
      },
      inlineProfileFields: {
        'field.custom.employee_number': 'E-002',
      },
      addressJson: JSON.stringify({ formatted: 'new address', country: 'US' }),
      customAttributesJson: JSON.stringify({ department: 'Product' }),
    });

    expect(result).toMatchObject({
      created: false,
      profileAttributeCount: 3,
      contactPointCount: 2,
    });
    expect(adapter.getById('identity_accounts', 'account:user-1')).toMatchObject({
      lifecycle_state: 'deprovisioned',
      display_label: null,
    });
    expect(adapter.getById('identity_subjects', 'subject:user-1')).toMatchObject({
      lifecycle_state: 'deprovisioned',
      display_label: null,
      locale: null,
      zoneinfo: null,
    });
    expect(adapter.getById('contact_points', 'contact:user-1:email')).toMatchObject({
      verification_state: 'unverified',
    });
    expect(adapter.getById('contact_points', 'contact:user-1:phone')).toMatchObject({
      verification_state: 'verified',
    });
    expect(
      JSON.parse(
        typeof adapter.getById('identity_subjects', 'subject:user-1')?.profile_json === 'string'
          ? (adapter.getById('identity_subjects', 'subject:user-1')?.profile_json as string)
          : '{}'
      )
    ).toMatchObject({
      'field.custom.employee_number': 'E-002',
      'field.canonical.custom_attributes': {
        $ref: 'canonical-sensitive://tenant-a/user-1/custom_attributes_json',
      },
      'field.canonical.address': {
        $ref: 'canonical-sensitive://tenant-a/user-1/address_json',
      },
    });

    await writer.syncFromRuntimeUser({
      userId: 'user-1',
      tenantId: 'tenant-a',
      active: true,
      emailVerified: true,
      phoneNumberVerified: false,
      displayName: 'Updated Person',
      piiFields: { email: true, phone_number: true },
      sensitiveValues: { email: null, phone_number: '+14155550123' },
      addressJson: null,
      customAttributesJson: null,
    });

    const syncedProfileRaw = adapter.getById('identity_subjects', 'subject:user-1')?.profile_json;
    const syncedProfile = JSON.parse(
      typeof syncedProfileRaw === 'string' ? syncedProfileRaw : '{}'
    ) as Record<string, unknown>;
    expect(syncedProfile['field.canonical.custom_attributes']).toBeUndefined();
    expect(syncedProfile['field.canonical.address']).toBeUndefined();
    expect(piiAdapter.getById('account_pii_records', 'account:user-1')).toMatchObject({
      email: null,
      phone_number: '+14155550123',
      lifecycle_state: 'active',
    });
  });

  it('updates only the given profile fields of an existing user', async () => {
    await writer.createFromRuntimeUser({
      userId: 'user-1',
      tenantId: 'tenant-a',
      active: true,
      emailVerified: true,
      piiFields: { email: true, name: true, given_name: true, zoneinfo: true },
      sensitiveValues: {
        email: 'person@example.test',
        name: 'Example Person',
        given_name: 'Example',
        zoneinfo: 'Asia/Tokyo',
      },
      inlineProfileFields: { 'field.custom.employee_number': 'E-001' },
    });
    const account = adapter.getById('identity_accounts', 'account:user-1');

    await expect(
      writer.updateProfileFields({
        userId: 'user-1',
        tenantId: 'tenant-a',
        values: { given_name: 'Updated', locale: 'en-US' },
      })
    ).resolves.toBe(true);

    const piiRow = piiAdapter.getById('account_pii_records', 'account:user-1')!;
    const piiClaims = JSON.parse(
      typeof piiRow.claims_json === 'string' ? piiRow.claims_json : '{}'
    ) as Record<string, unknown>;
    expect(piiClaims.given_name).toBe('Updated');
    expect(piiClaims.locale).toBe('en-US');
    // Fields the update does not name stay as they were.
    expect(piiClaims.zoneinfo).toBe('Asia/Tokyo');
    expect(piiRow.display_name).toBe('Example Person');
    expect(piiRow.email).toBe('person@example.test');
    expect(piiRow.lifecycle_state).toBe('active');
    expect(
      JSON.parse(
        typeof adapter.getById('identity_subjects', 'subject:user-1')?.profile_json === 'string'
          ? (adapter.getById('identity_subjects', 'subject:user-1')?.profile_json as string)
          : '{}'
      )
    ).toMatchObject({ 'field.custom.employee_number': 'E-001' });
    expect(adapter.getById('identity_accounts', 'account:user-1')).toEqual(account);

    await expect(
      writer.updateProfileFields({
        userId: 'unknown',
        tenantId: 'tenant-a',
        values: { given_name: 'X' },
      })
    ).resolves.toBe(false);
    await expect(writer.hasProfile('user-1')).resolves.toBe(true);
    await expect(writer.hasProfile('unknown')).resolves.toBe(false);
  });

  it('marks canonical runtime users deleted for SCIM delete cutover', async () => {
    await writer.createFromRuntimeUser({
      userId: 'user-1',
      tenantId: 'tenant-a',
      active: true,
      emailVerified: true,
      displayName: 'Example Person',
      piiFields: { email: true },
      sensitiveValues: { email: 'person@example.test' },
    });

    await expect(writer.deleteRuntimeUser('user-1')).resolves.toBe(true);
    expect(adapter.getById('identity_accounts', 'account:user-1')).toMatchObject({
      lifecycle_state: 'deleted',
    });
    expect(adapter.getById('identity_subjects', 'subject:user-1')).toMatchObject({
      lifecycle_state: 'deleted',
    });
    expect(piiAdapter.getById('account_pii_records', 'account:user-1')).toMatchObject({
      email: null,
      lifecycle_state: 'deleted',
    });
  });

  describe('an account being deleted', () => {
    const create = () =>
      writer.createFromRuntimeUser({
        userId: 'user-1',
        tenantId: 'tenant-a',
        active: true,
        emailVerified: true,
        displayName: 'Example Person',
        piiFields: { email: true },
        sensitiveValues: { email: 'person@example.test' },
      });
    const emailValue = () => piiAdapter.getById('account_pii_records', 'account:user-1');

    it('is not brought back to life, nor given PII again, by a later write', async () => {
      await create();
      await writer.deleteRuntimeUser('user-1');

      await expect(
        writer.syncFromRuntimeUser({
          userId: 'user-1',
          tenantId: 'tenant-a',
          active: true,
          emailVerified: true,
          piiFields: { email: true },
          sensitiveValues: { email: 'again@example.test' },
        })
      ).rejects.toBeInstanceOf(CanonicalAccountRemovedError);
      await expect(
        writer.updateProfileFields({
          userId: 'user-1',
          tenantId: 'tenant-a',
          values: { email: 'again@example.test' },
        })
      ).rejects.toBeInstanceOf(CanonicalAccountRemovedError);
      expect(adapter.getById('identity_accounts', 'account:user-1')).toMatchObject({
        lifecycle_state: 'deleted',
      });
      expect(emailValue()).toMatchObject({ lifecycle_state: 'deleted' });
      expect(JSON.stringify(emailValue())).not.toContain('again@example.test');
    });

    it('writes no PII when its deletion began after the account was read', async () => {
      await create();
      const before = JSON.stringify(emailValue());
      // The account moved to deleting between the read and the guarded update, which then
      // matches nothing.
      identityRepository.updateAccountRuntimeFields = async (accountId) => {
        const row = adapter.getById('identity_accounts', accountId);
        adapter.seed('identity_accounts', [{ ...row, lifecycle_state: 'deleting' }]);
        return false;
      };

      await expect(
        writer.syncFromRuntimeUser({
          userId: 'user-1',
          tenantId: 'tenant-a',
          active: true,
          emailVerified: true,
          piiFields: { email: true },
          sensitiveValues: { email: 'again@example.test' },
        })
      ).rejects.toBeInstanceOf(CanonicalAccountRemovedError);
      expect(JSON.stringify(emailValue())).toBe(before);
    });

    it('writes no profile values when the deletion began after the read', async () => {
      await create();
      const before = JSON.stringify(emailValue());
      // The account moves to deleting between the first read and the write of the values.
      const findAccountById = identityRepository.findAccountById.bind(identityRepository);
      identityRepository.findAccountById = async (accountId, options) => {
        const row = adapter.getById('identity_accounts', accountId);
        adapter.seed('identity_accounts', [{ ...row, lifecycle_state: 'deleting' }]);
        return findAccountById(accountId, options);
      };

      await expect(
        writer.updateProfileFields({
          userId: 'user-1',
          tenantId: 'tenant-a',
          values: { email: 'again@example.test' },
        })
      ).rejects.toBeInstanceOf(CanonicalAccountRemovedError);
      expect(JSON.stringify(emailValue())).toBe(before);
    });

    it('goes on when its update missed for another reason (the account is still live)', async () => {
      await create();
      identityRepository.updateAccountRuntimeFields = async () => false;

      await expect(
        writer.syncFromRuntimeUser({
          userId: 'user-1',
          tenantId: 'tenant-a',
          active: true,
          emailVerified: true,
          piiFields: { email: true },
          sensitiveValues: { email: 'again@example.test' },
        })
      ).resolves.toMatchObject({ created: false });
    });
  });
});
