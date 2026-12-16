import { beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseAdapter } from '../../db/adapter';
import { encodeCanonicalSensitiveValueRef } from '../../repositories/identity';
import { sqliteAdapter } from '../../repositories/__tests__/sqlite-core-schema';
import {
  buildEndUserIdentityClaims,
  END_USER_IDENTITY_CLAIM_NAMES,
} from '../end-user-identity-claims';

const TENANT = 'tenant-a';
const USER = 'user-1';
const NOW = 1_700_000_000;
const ref = (field: Parameters<typeof encodeCanonicalSensitiveValueRef>[0]['field']) =>
  encodeCanonicalSensitiveValueRef({ tenantId: TENANT, userId: USER, field });

interface Seed {
  profile?: Record<string, unknown>;
  /** The PII record's own fields. */
  pii?: { email?: string | null; claims?: Record<string, unknown> };
  contacts?: { id: string; verification: 'verified' | 'unverified'; ref?: string }[];
  registrationState?: 'guest' | 'registered';
  accountLifecycle?: string;
}

describe('buildEndUserIdentityClaims (real SQLite)', () => {
  let core: DatabaseAdapter;
  let pii: DatabaseAdapter;

  beforeEach(() => {
    core = sqliteAdapter('core').adapter;
    pii = sqliteAdapter('pii').adapter;
  });

  async function seed(options: Seed): Promise<void> {
    await core.execute(
      `INSERT INTO identity_subjects (id, tenant_id, subject_type, lifecycle_state, profile_json, created_at, updated_at)
       VALUES ('subject-1', ?, 'person', 'active', ?, ?, ?)`,
      [TENANT, JSON.stringify(options.profile ?? {}), NOW, NOW]
    );
    await core.execute(
      `INSERT INTO identity_accounts (id, tenant_id, account_type, lifecycle_state, user_id, primary_subject_id,
         directory_publication_state, registration_state, created_at, updated_at)
       VALUES ('account-1', ?, 'user', ?, ?, 'subject-1', 'active', ?, ?, ?)`,
      [
        TENANT,
        options.accountLifecycle ?? 'active',
        USER,
        options.registrationState ?? 'registered',
        NOW,
        NOW,
      ]
    );
    for (const [index, contact] of (options.contacts ?? []).entries()) {
      await core.execute(
        `INSERT INTO contact_points (id, tenant_id, subject_id, account_id, contact_type, purpose,
           value_storage_ref, is_primary, verification_state, lifecycle_state, created_at, updated_at)
         VALUES (?, ?, 'subject-1', 'account-1', 'email', 'primary', ?, ?, ?, 'active', ?, ?)`,
        [
          contact.id,
          TENANT,
          contact.ref ?? ref('email'),
          index === 0 ? 1 : 0,
          contact.verification,
          NOW + index,
          NOW + index,
        ]
      );
    }
    await pii.execute(
      `INSERT INTO account_pii_records (tenant_id, account_id, user_id, subject_id, email, claims_json, created_at, updated_at)
       VALUES (?, 'account-1', ?, 'subject-1', ?, ?, ?, ?)`,
      [
        TENANT,
        USER,
        options.pii?.email ?? null,
        JSON.stringify(options.pii?.claims ?? {}),
        NOW,
        NOW,
      ]
    );
  }

  const build = () =>
    buildEndUserIdentityClaims({
      accountCoreAdapter: core,
      piiAdapter: pii,
      tenantId: TENANT,
      userId: USER,
    });

  const fullNames = {
    given_name: { $ref: ref('given_name') },
    family_name: { $ref: ref('family_name') },
    birthdate: { $ref: ref('birthdate') },
  };
  const fullClaims = { given_name: 'Taro', family_name: 'Yamada', birthdate: '1990-01-02' };

  it('includes a profile email that a verified contact holds too', async () => {
    await seed({
      profile: { ...fullNames, 'field.canonical.email': { $ref: ref('email') } },
      pii: { email: 'taro@example.test', claims: fullClaims },
      contacts: [{ id: 'c1', verification: 'verified' }],
    });
    const result = await build();
    expect(result).toMatchObject({
      found: true,
      claims: { ...fullClaims, email: 'taro@example.test' },
      includedClaims: ['birthdate', 'email', 'family_name', 'given_name'],
      accountId: 'account-1',
      subjectId: 'subject-1',
      accountType: 'user',
      registrationState: 'registered',
      lifecycleState: 'active',
      active: true,
    });
  });

  it('excludes a profile email when the verified contact holds a different address', async () => {
    await seed({
      profile: { ...fullNames, 'field.canonical.email': 'profile@example.test' },
      pii: { email: 'contact@example.test', claims: fullClaims },
      contacts: [{ id: 'c1', verification: 'verified' }],
    });
    const result = await build();
    expect(result).toMatchObject({
      found: true,
      includedClaims: ['birthdate', 'family_name', 'given_name'],
    });
    expect(result.found && result.claims.email).toBeUndefined();
  });

  it('excludes a profile email whose matching contact is unverified', async () => {
    await seed({
      profile: { ...fullNames, 'field.canonical.email': { $ref: ref('email') } },
      pii: { email: 'taro@example.test', claims: fullClaims },
      contacts: [{ id: 'c1', verification: 'unverified' }],
    });
    const result = await build();
    expect(result.found && result.includedClaims).toEqual([
      'birthdate',
      'family_name',
      'given_name',
    ]);
  });

  it('includes the email of a verified contact when the profile has none', async () => {
    await seed({
      profile: fullNames,
      pii: { email: 'taro@example.test', claims: fullClaims },
      contacts: [{ id: 'c1', verification: 'verified' }],
    });
    const result = await build();
    expect(result).toMatchObject({ found: true, claims: { email: 'taro@example.test' } });
    expect(result.found && result.includedClaims).toContain('email');
  });

  it('compares addresses trimmed and case-insensitively, as the write path stores them', async () => {
    await seed({
      profile: { ...fullNames, 'field.canonical.email': ' Taro@Example.TEST ' },
      pii: { email: 'taro@example.test', claims: fullClaims },
      contacts: [{ id: 'c1', verification: 'verified' }],
    });
    const result = await build();
    expect(result.found && result.includedClaims).toContain('email');
  });

  it('leaves out a claim that has no value', async () => {
    await seed({
      profile: { ...fullNames, 'field.canonical.email': { $ref: ref('email') } },
      pii: {
        email: 'taro@example.test',
        claims: { family_name: 'Yamada', birthdate: '1990-01-02' },
      },
      contacts: [{ id: 'c1', verification: 'verified' }],
    });
    const result = await build();
    expect(result.found && result.includedClaims).toEqual(['birthdate', 'email', 'family_name']);
    expect(result.found && 'given_name' in result.claims).toBe(false);
  });

  it('reports what the row says without deciding eligibility (inactive, guest)', async () => {
    await seed({
      profile: fullNames,
      pii: { claims: fullClaims },
      registrationState: 'guest',
      accountLifecycle: 'suspended',
    });
    const result = await build();
    expect(result).toMatchObject({
      found: true,
      registrationState: 'guest',
      lifecycleState: 'suspended',
      active: false,
      includedClaims: ['birthdate', 'family_name', 'given_name'],
    });
  });

  it('does not include other profile values', async () => {
    await seed({
      profile: { ...fullNames, 'field.canonical.nickname': 'taro' },
      pii: { claims: fullClaims },
    });
    const result = await build();
    expect(result.found && Object.keys(result.claims).sort()).toEqual([
      'birthdate',
      'family_name',
      'given_name',
    ]);
    expect([...END_USER_IDENTITY_CLAIM_NAMES]).toEqual([
      'given_name',
      'family_name',
      'email',
      'birthdate',
    ]);
  });

  it('returns found false for an unknown user or another tenant', async () => {
    await seed({ profile: fullNames, pii: { claims: fullClaims } });
    expect(
      await buildEndUserIdentityClaims({
        accountCoreAdapter: core,
        piiAdapter: pii,
        tenantId: TENANT,
        userId: 'nobody',
      })
    ).toEqual({ found: false });
    expect(
      await buildEndUserIdentityClaims({
        accountCoreAdapter: core,
        piiAdapter: pii,
        tenantId: 'tenant-b',
        userId: USER,
      })
    ).toEqual({ found: false });
  });

  it('needs a resolver or a PII adapter', async () => {
    await expect(
      buildEndUserIdentityClaims({ accountCoreAdapter: core, tenantId: TENANT, userId: USER })
    ).rejects.toThrow('end_user_identity_claims_resolver_required');
  });
});
