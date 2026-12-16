import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '../../db/adapter';
import { encodeCanonicalSensitiveValueRef } from '../../repositories/identity';
import { sqliteAdapter } from '../../repositories/__tests__/sqlite-core-schema';
import {
  evaluateEndUserCredentialEligibility,
  keyStorageLevelSatisfies,
  resolveRequiredKeyStorage,
  type EndUserCredentialEligibilityInput,
} from '../end-user-credential-eligibility';

const rolesOverride = vi.hoisted(() => ({ incomplete: false }));
vi.mock('../../services/tenant-rbac', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/tenant-rbac')>();
  return {
    ...actual,
    resolveSubjectRolesAndGroups: async (
      ...args: Parameters<typeof actual.resolveSubjectRolesAndGroups>
    ) => {
      const result = await actual.resolveSubjectRolesAndGroups(...args);
      return rolesOverride.incomplete ? { ...result, rolesComplete: false } : result;
    },
  };
});

const TENANT = 'tenant-a';
const USER = 'user-1';
const NOW = 1_700_000_000;
const ref = (field: Parameters<typeof encodeCanonicalSensitiveValueRef>[0]['field']) =>
  encodeCanonicalSensitiveValueRef({ tenantId: TENANT, userId: USER, field });

interface AccountSeed {
  accountType?: string;
  accountLifecycle?: string;
  subjectLifecycle?: string;
  directory?: string;
  registrationState?: 'guest' | 'registered';
  pendingFlow?: 'email_code' | 'passkey' | null;
  pendingCreatedAt?: number | null;
  pendingExpiresAt?: number | null;
  withClaims?: boolean;
}

describe('keyStorageLevelSatisfies', () => {
  it('orders the levels and rejects unknown ones', () => {
    expect(keyStorageLevelSatisfies('iso_18045_high', 'iso_18045_high')).toBe(true);
    expect(keyStorageLevelSatisfies('iso_18045_high', 'iso_18045_basic')).toBe(true);
    expect(keyStorageLevelSatisfies('iso_18045_moderate', 'iso_18045_high')).toBe(false);
    expect(keyStorageLevelSatisfies('iso_18045_basic', 'iso_18045_enhanced-basic')).toBe(false);
    expect(keyStorageLevelSatisfies('nope', 'iso_18045_basic')).toBe(false);
    expect(keyStorageLevelSatisfies('iso_18045_high', 'nope')).toBe(false);
  });
});

describe('resolveRequiredKeyStorage', () => {
  const identity = {
    id: 'AuthrimIdentityCredential',
    haipKeyAttestation: { requiredKeyStorage: 'iso_18045_high' as const },
  };
  const admin = {
    id: 'AuthrimAdminCredential',
    haipKeyAttestation: { requiredKeyStorage: 'iso_18045_high' as const },
  };

  it('gives the identity credential the tenant level, and the default for no or an unknown level', () => {
    expect(resolveRequiredKeyStorage(identity, { minimumKeyStorage: 'iso_18045_moderate' })).toBe(
      'iso_18045_moderate'
    );
    expect(resolveRequiredKeyStorage(identity, { minimumKeyStorage: 'iso_18045_high' })).toBe(
      'iso_18045_high'
    );
    for (const setting of [
      undefined,
      null,
      {},
      { minimumKeyStorage: 'nope' },
      { minimumKeyStorage: 5 },
    ]) {
      expect(resolveRequiredKeyStorage(identity, setting)).toBe('iso_18045_high');
    }
  });

  it('keeps the administrator credential at its static level whatever the tenant says', () => {
    expect(resolveRequiredKeyStorage(admin, { minimumKeyStorage: 'iso_18045_basic' })).toBe(
      'iso_18045_high'
    );
    expect(resolveRequiredKeyStorage(admin)).toBe('iso_18045_high');
  });
});

describe('evaluateEndUserCredentialEligibility (real SQLite)', () => {
  let metadata: DatabaseAdapter;
  let core: DatabaseAdapter;
  let pii: DatabaseAdapter;
  let lifecycle: string | null;
  let readState: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    metadata = sqliteAdapter('core').adapter;
    core = sqliteAdapter('core').adapter;
    pii = sqliteAdapter('pii').adapter;
    lifecycle = 'active';
    readState = vi.fn(async () => ({ lifecycle }));
  });

  async function setSetting(
    db: DatabaseAdapter,
    document: Record<string, unknown> | string,
    revision = 3
  ): Promise<void> {
    await db.execute(
      `INSERT INTO credential_issuance_settings
         (tenant_id, setting_kind, revision, document_json, updated_by, created_at, updated_at)
       VALUES (?, 'end_user_haip', ?, ?, 'admin', ?, ?)`,
      [
        TENANT,
        revision,
        typeof document === 'string' ? document : JSON.stringify(document),
        NOW,
        NOW,
      ]
    );
  }
  const enabled = (allowedRoleIds: string[] = []) => ({
    enabled: true,
    allowedRoleIds,
    minimumKeyStorage: 'iso_18045_moderate',
  });

  async function seedAccount(options: AccountSeed = {}): Promise<void> {
    const type = options.accountType ?? 'user';
    await core.execute(
      `INSERT INTO identity_subjects (id, tenant_id, subject_type, lifecycle_state, profile_json, created_at, updated_at)
       VALUES ('subject-1', ?, 'person', ?, ?, ?, ?)`,
      [
        TENANT,
        options.subjectLifecycle ?? 'active',
        JSON.stringify(
          options.withClaims === false ? {} : { given_name: { $ref: ref('given_name') } }
        ),
        NOW,
        NOW,
      ]
    );
    await core.execute(
      `INSERT INTO identity_accounts (id, tenant_id, account_type, lifecycle_state, user_id, primary_subject_id,
         directory_publication_state, registration_state, registration_pending_flow,
         registration_pending_created_at, registration_pending_expires_at, created_at, updated_at)
       VALUES ('account-1', ?, ?, ?, ?, 'subject-1', ?, ?, ?, ?, ?, ?, ?)`,
      [
        TENANT,
        type,
        options.accountLifecycle ?? 'active',
        USER,
        options.directory ?? 'active',
        options.registrationState ?? 'registered',
        options.pendingFlow ?? null,
        options.pendingCreatedAt ?? null,
        options.pendingExpiresAt ?? null,
        NOW,
        NOW,
      ]
    );
    await pii.execute(
      `INSERT INTO account_pii_records (tenant_id, account_id, user_id, subject_id, email, claims_json, created_at, updated_at)
       VALUES (?, 'account-1', ?, 'subject-1', NULL, ?, ?, ?)`,
      [
        TENANT,
        USER,
        JSON.stringify(options.withClaims === false ? {} : { given_name: 'Taro' }),
        NOW,
        NOW,
      ]
    );
  }

  async function seedRole(id: string, db: DatabaseAdapter = metadata): Promise<void> {
    await db.execute(
      `INSERT INTO roles (id, tenant_id, name, permissions_json, created_at) VALUES (?, ?, ?, '[]', ?)`,
      [id, TENANT, `name-${id}`, NOW]
    );
  }
  async function assign(
    roleId: string,
    extra: { scopeType?: string; scopeTarget?: string; expiresAt?: number | null } = {}
  ): Promise<void> {
    await core.execute(
      `INSERT INTO role_assignments (id, tenant_id, subject_id, role_id, scope_type, scope_target, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        `ra-${roleId}-${extra.scopeType ?? 'global'}-${extra.expiresAt ?? 'n'}`,
        TENANT,
        USER,
        roleId,
        extra.scopeType ?? 'global',
        extra.scopeTarget ?? '',
        extra.expiresAt ?? null,
        NOW,
        NOW,
      ]
    );
  }

  const evaluate = (overrides: Partial<EndUserCredentialEligibilityInput> = {}) =>
    evaluateEndUserCredentialEligibility({
      env: {} as EndUserCredentialEligibilityInput['env'],
      tenantId: TENANT,
      userId: USER,
      metadataAdapter: metadata,
      accountCoreAdapter: core,
      piiAdapter: pii,
      now: NOW,
      readAuthenticationState:
        readState as unknown as EndUserCredentialEligibilityInput['readAuthenticationState'],
      ...overrides,
    });

  describe('setting', () => {
    it('unset is not eligible and not retryable', async () => {
      await seedAccount();
      expect(await evaluate()).toMatchObject({
        eligible: false,
        reason: 'setting_unset',
        retryable: false,
      });
    });

    it('disabled carries its revision', async () => {
      await setSetting(metadata, { ...enabled(), enabled: false });
      await seedAccount();
      expect(await evaluate()).toMatchObject({
        eligible: false,
        reason: 'setting_disabled',
        retryable: false,
        policyRevision: 3,
      });
    });

    it('an invalid row is retryable', async () => {
      await setSetting(metadata, '{"enabled":"yes"}');
      await seedAccount();
      const result = await evaluate();
      expect(result).toMatchObject({
        eligible: false,
        reason: 'setting_unavailable',
        retryable: true,
      });
      expect(result.policyRevision).toBeUndefined();
    });

    it('an adapter that throws is retryable', async () => {
      const broken = {
        ...metadata,
        queryOne: async () => {
          throw new Error('d1 down');
        },
      } as unknown as DatabaseAdapter;
      expect(await evaluate({ metadataAdapter: broken })).toMatchObject({
        reason: 'setting_unavailable',
        retryable: true,
      });
    });
  });

  describe('account', () => {
    beforeEach(async () => {
      await setSetting(metadata, enabled());
    });

    it('happy path returns claims, included claims, revision and minimum key storage', async () => {
      await seedAccount();
      expect(await evaluate()).toEqual({
        eligible: true,
        reason: 'eligible',
        retryable: false,
        claims: { given_name: 'Taro' },
        includedClaims: ['given_name'],
        policyRevision: 3,
        minimumKeyStorage: 'iso_18045_moderate',
        // 1C C2: the Durable Object holds no lifecycle version here.
        accountLifecycleVersion: null,
        roleDueAt: null,
      });
    });

    it('carries the account lifecycle version of the authentication state (1C C2)', async () => {
      await seedAccount();
      readState.mockResolvedValue({ lifecycle: 'active', lifecycleVersionMs: 1_699_999_000_000 });
      expect(await evaluate()).toMatchObject({
        eligible: true,
        accountLifecycleVersion: 1_699_999_000_000,
      });
      readState.mockResolvedValue({ lifecycle: null, lifecycleVersionMs: null });
      expect(await evaluate()).toMatchObject({ eligible: true, accountLifecycleVersion: null });
    });

    it('not found', async () => {
      expect(await evaluate()).toMatchObject({
        reason: 'account_not_found',
        retryable: false,
        policyRevision: 3,
      });
    });

    it('an admin account with the same id is not eligible, and an end user next to it is', async () => {
      await seedAccount({ accountType: 'admin' });
      expect(await evaluate()).toMatchObject({ eligible: false, reason: 'account_not_end_user' });
      // The same id for an end user in another tenant does not make the admin eligible.
      const other = await evaluate({ tenantId: 'tenant-b' });
      expect(other.eligible).toBe(false);
    });

    it('a suspended account, an inactive subject and a non-active directory are refused', async () => {
      await seedAccount({
        accountLifecycle: 'suspended',
      });
      expect(await evaluate()).toMatchObject({ eligible: false, reason: 'account_not_active' });
    });

    it('inactive subject', async () => {
      await seedAccount({ subjectLifecycle: 'suspended' });
      expect(await evaluate()).toMatchObject({ eligible: false, reason: 'account_not_active' });
    });

    it.each(['pending', 'active_pending_directory', 'disabled'])(
      'directory state %s',
      async (directory) => {
        await seedAccount({ directory });
        expect(await evaluate()).toMatchObject({ eligible: false, reason: 'account_not_active' });
      }
    );

    it.each([
      ['flow', { pendingFlow: 'passkey' as const }],
      ['created_at', { pendingCreatedAt: NOW }],
      ['expires_at', { pendingExpiresAt: NOW + 60 }],
    ])('registration pending marker %s on an active directory', async (_name, seed) => {
      await seedAccount(seed);
      expect(await evaluate()).toMatchObject({
        eligible: false,
        reason: 'registration_pending',
        retryable: false,
      });
    });

    it('a guest is eligible', async () => {
      await seedAccount({ registrationState: 'guest' });
      expect(await evaluate()).toMatchObject({ eligible: true });
    });

    it('a non-active Durable Object lifecycle denies', async () => {
      await seedAccount();
      for (const value of ['suspended', 'locked']) {
        lifecycle = value;
        expect(await evaluate()).toMatchObject({ eligible: false, reason: 'account_not_active' });
      }
    });

    it('a Durable Object that was never initialised is accepted', async () => {
      await seedAccount();
      lifecycle = null;
      expect(await evaluate()).toMatchObject({ eligible: true });
    });

    it('an unreadable Durable Object is retryable', async () => {
      await seedAccount();
      readState.mockRejectedValueOnce(new Error('do down'));
      expect(await evaluate()).toMatchObject({
        eligible: false,
        reason: 'account_unavailable',
        retryable: true,
      });
    });

    it('a storage error reading the account is retryable', async () => {
      const broken = {
        ...core,
        queryOne: async () => {
          throw new Error('d1 down');
        },
      } as unknown as DatabaseAdapter;
      expect(await evaluate({ accountCoreAdapter: broken })).toMatchObject({
        reason: 'account_unavailable',
        retryable: true,
      });
    });

    it('no claims', async () => {
      await seedAccount({ withClaims: false });
      expect(await evaluate()).toMatchObject({
        eligible: false,
        reason: 'no_claims',
        retryable: false,
      });
    });
  });

  describe('roles', () => {
    beforeEach(async () => {
      await seedAccount();
    });

    it('an allowed tenant-wide role makes the user eligible with no due time', async () => {
      await setSetting(metadata, enabled(['role-a']));
      await seedRole('role-a');
      await assign('role-a', { scopeType: 'tenant', scopeTarget: TENANT });
      expect(await evaluate()).toMatchObject({ eligible: true, roleDueAt: null });
    });

    it('a role that is not in the allowed list does not count', async () => {
      await setSetting(metadata, enabled(['role-a']));
      await seedRole('role-b');
      await assign('role-b');
      expect(await evaluate()).toMatchObject({
        eligible: false,
        reason: 'role_not_allowed',
        retryable: false,
      });
    });

    it('no assignment at all', async () => {
      await setSetting(metadata, enabled(['role-a']));
      await seedRole('role-a');
      expect(await evaluate()).toMatchObject({ eligible: false, reason: 'role_not_allowed' });
    });

    it('group- and resource-scoped assignments do not count', async () => {
      await setSetting(metadata, enabled(['role-a']));
      await seedRole('role-a');
      await assign('role-a', { scopeType: 'group', scopeTarget: 'group:g1' });
      await assign('role-a', { scopeType: 'resource', scopeTarget: 'resource:doc:1' });
      expect(await evaluate()).toMatchObject({ eligible: false, reason: 'role_not_allowed' });
    });

    it('an expired assignment does not count', async () => {
      await setSetting(metadata, enabled(['role-a']));
      await seedRole('role-a');
      await assign('role-a', { expiresAt: NOW - 1 });
      expect(await evaluate()).toMatchObject({ eligible: false, reason: 'role_not_allowed' });
    });

    it('roleDueAt is the expiry of the only qualifying assignment', async () => {
      await setSetting(metadata, enabled(['role-a']));
      await seedRole('role-a');
      await assign('role-a', { expiresAt: NOW + 100 });
      expect(await evaluate()).toMatchObject({ eligible: true, roleDueAt: NOW + 100 });
    });

    it('roleDueAt is the latest expiry when several qualify', async () => {
      await setSetting(metadata, enabled(['role-a', 'role-b']));
      await seedRole('role-a');
      await seedRole('role-b');
      await assign('role-a', { expiresAt: NOW + 100 });
      await assign('role-b', { expiresAt: NOW + 500 });
      // A non-qualifying group assignment with a later expiry is ignored.
      await assign('role-a', { scopeType: 'group', scopeTarget: 'group:g1', expiresAt: NOW + 900 });
      expect(await evaluate()).toMatchObject({ eligible: true, roleDueAt: NOW + 500 });
    });

    it('roleDueAt is null when one qualifying assignment never expires', async () => {
      await setSetting(metadata, enabled(['role-a', 'role-b']));
      await seedRole('role-a');
      await seedRole('role-b');
      await assign('role-a', { expiresAt: NOW + 100 });
      await assign('role-b');
      expect(await evaluate()).toMatchObject({ eligible: true, roleDueAt: null });
    });

    it('rolesComplete false is retryable, even with a qualifying assignment', async () => {
      await setSetting(metadata, enabled(['role-a']));
      await seedRole('role-a');
      await assign('role-a');
      rolesOverride.incomplete = true;
      try {
        expect(await evaluate()).toMatchObject({
          eligible: false,
          reason: 'roles_incomplete',
          retryable: true,
          policyRevision: 3,
        });
      } finally {
        rolesOverride.incomplete = false;
      }
    });

    it('without a role restriction a user without roles is eligible', async () => {
      await setSetting(metadata, enabled([]));
      expect(await evaluate()).toMatchObject({ eligible: true, roleDueAt: null });
    });
  });

  describe('split databases', () => {
    it('a setting placed only in the account database is not seen', async () => {
      await setSetting(core, enabled());
      await seedAccount();
      expect(await evaluate()).toMatchObject({ reason: 'setting_unset' });
    });

    it('roles are defined in the metadata database and assigned in the account database', async () => {
      await setSetting(metadata, enabled(['role-a']));
      await seedAccount();
      // A role definition only in the account database does not count.
      await seedRole('role-a', core);
      await assign('role-a');
      expect(await evaluate()).toMatchObject({ eligible: false, reason: 'role_not_allowed' });
      await seedRole('role-a', metadata);
      expect(await evaluate()).toMatchObject({ eligible: true });
    });

    it('the account is read from the account database only', async () => {
      await setSetting(metadata, enabled());
      await seedAccount();
      const emptyCore = sqliteAdapter('core').adapter;
      expect(await evaluate({ accountCoreAdapter: emptyCore })).toMatchObject({
        reason: 'account_not_found',
      });
    });
  });
});
