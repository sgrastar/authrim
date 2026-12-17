/**
 * The one evaluation the consent screen and the credential endpoint share (1C C2), against real
 * SQLite databases: eligibility, the digest of the full claim set, and the check at issuance.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '../../db/adapter';
import { encodeCanonicalSensitiveValueRef } from '../../repositories/identity';
import { sqliteAdapter } from '../../repositories/__tests__/sqlite-core-schema';
import { loadClaimsDigestKeysFromEnv } from '../claims-digest';
import {
  END_USER_CREDENTIAL_RECHECK_SECONDS,
  checkEndUserCredentialGrant,
  prepareEndUserCredentialGrant,
  type EndUserCredentialGrantDependencies,
  type EndUserGrantAccountResolution,
} from '../end-user-credential-grant';
import {
  evaluateEndUserCredentialEligibility,
  type EndUserCredentialEligibilityInput,
} from '../end-user-credential-eligibility';

const TENANT = 'tenant-a';
const USER = 'user-1';
const NOW = 1_700_000_000;
const secret = (char: string) => char.repeat(43);
const keysOf = (current: number, generations: Record<string, string>) => {
  const keys = loadClaimsDigestKeysFromEnv({
    VC_CLAIMS_DIGEST_HMAC_KEYRING: JSON.stringify({ current, keys: generations }),
  });
  if (!keys) throw new Error('keyring expected');
  return keys;
};
const keys1 = keysOf(1, { '1': secret('a') });
const keys2 = keysOf(2, { '1': secret('a'), '2': secret('b') });
const keys3Only = keysOf(3, { '3': secret('c') });
const ref = (field: Parameters<typeof encodeCanonicalSensitiveValueRef>[0]['field']) =>
  encodeCanonicalSensitiveValueRef({ tenantId: TENANT, userId: USER, field });

describe('end-user credential grant (real SQLite)', () => {
  let metadata: DatabaseAdapter;
  let core: DatabaseAdapter;
  let pii: DatabaseAdapter;
  let lifecycle: { lifecycle: string | null; lifecycleVersionMs: number | null };
  let account: () => Promise<EndUserGrantAccountResolution>;
  let alert: ReturnType<typeof vi.fn>;
  let deps: EndUserCredentialGrantDependencies;
  let resolveMetadata: () => Promise<DatabaseAdapter>;

  beforeEach(async () => {
    metadata = sqliteAdapter('core').adapter;
    core = sqliteAdapter('core').adapter;
    pii = sqliteAdapter('pii').adapter;
    lifecycle = { lifecycle: 'active', lifecycleVersionMs: 1_699_999_000_000 };
    account = async () => ({ kind: 'resolved', accountCoreAdapter: core, piiAdapter: pii });
    resolveMetadata = async () => metadata;
    alert = vi.fn();
    deps = {
      resolveMetadataAdapter: () => resolveMetadata(),
      resolveAccount: () => account(),
      evaluate: (input) =>
        evaluateEndUserCredentialEligibility({
          ...input,
          readAuthenticationState: (async () =>
            lifecycle) as unknown as EndUserCredentialEligibilityInput['readAuthenticationState'],
        }),
      alert: alert as unknown as EndUserCredentialGrantDependencies['alert'],
    };
    await metadata.execute(
      `INSERT INTO credential_issuance_settings
         (tenant_id, setting_kind, revision, document_json, updated_by, created_at, updated_at)
       VALUES (?, 'end_user_haip', 4, ?, 'admin', ?, ?)`,
      [
        TENANT,
        JSON.stringify({
          enabled: true,
          allowedRoleIds: [],
          minimumKeyStorage: 'iso_18045_moderate',
        }),
        NOW,
        NOW,
      ]
    );
    await core.execute(
      `INSERT INTO identity_subjects (id, tenant_id, subject_type, lifecycle_state, profile_json, created_at, updated_at)
       VALUES ('subject-1', ?, 'person', 'active', ?, ?, ?)`,
      [TENANT, JSON.stringify({ given_name: { $ref: ref('given_name') } }), NOW, NOW]
    );
    await core.execute(
      `INSERT INTO identity_accounts (id, tenant_id, account_type, lifecycle_state, user_id, primary_subject_id,
         directory_publication_state, registration_state, created_at, updated_at)
       VALUES ('account-1', ?, 'user', 'active', ?, 'subject-1', 'active', 'registered', ?, ?)`,
      [TENANT, USER, NOW, NOW]
    );
    await pii.execute(
      `INSERT INTO account_pii_records (tenant_id, account_id, user_id, subject_id, email, claims_json, created_at, updated_at)
       VALUES (?, 'account-1', ?, 'subject-1', NULL, ?, ?, ?)`,
      [TENANT, USER, JSON.stringify({ given_name: 'Taro' }), NOW, NOW]
    );
  });

  const input = (overrides: Record<string, unknown> = {}) => ({
    env: {} as never,
    tenantId: TENANT,
    userId: USER,
    keys: keys1,
    now: NOW,
    deps,
    ...overrides,
  });

  async function setClaims(claims: Record<string, string>): Promise<void> {
    const profile = Object.fromEntries(
      Object.keys(claims).map((name) => [name, { $ref: ref(name as Parameters<typeof ref>[0]) }])
    );
    await core.execute(`UPDATE identity_subjects SET profile_json = ? WHERE id = 'subject-1'`, [
      JSON.stringify(profile),
    ]);
    await pii.execute(`UPDATE account_pii_records SET claims_json = ? WHERE user_id = ?`, [
      JSON.stringify(claims),
      USER,
    ]);
  }

  describe('prepareEndUserCredentialGrant', () => {
    it('returns the claims, their digest under the current generation, and the next look', async () => {
      const result = await prepareEndUserCredentialGrant(input({ keys: keys2 }));
      expect(result).toMatchObject({
        eligible: true,
        reason: 'eligible',
        retryable: false,
        claims: { given_name: 'Taro' },
        includedClaims: ['given_name'],
        claimsDigestKeyGeneration: 2,
        policyRevision: 4,
        minimumKeyStorage: 'iso_18045_moderate',
        accountLifecycleVersion: 1_699_999_000_000,
        reevaluateAt: NOW + END_USER_CREDENTIAL_RECHECK_SECONDS,
      });
      expect(result.claimsDigest).toMatch(/^[0-9a-f]{64}$/u);
    });

    it('has no lifecycle version while the account state holds none', async () => {
      lifecycle = { lifecycle: null, lifecycleVersionMs: null };
      expect(await prepareEndUserCredentialGrant(input())).toMatchObject({
        eligible: true,
        accountLifecycleVersion: null,
      });
    });

    it('stops at the role end when it is sooner than the daily re-check', async () => {
      await metadata.execute(
        `UPDATE credential_issuance_settings SET document_json = ? WHERE tenant_id = ?`,
        [
          JSON.stringify({
            enabled: true,
            allowedRoleIds: ['r1'],
            minimumKeyStorage: 'iso_18045_high',
          }),
          TENANT,
        ]
      );
      await metadata.execute(
        `INSERT INTO roles (id, tenant_id, name, permissions_json, created_at) VALUES ('r1', ?, 'n', '[]', ?)`,
        [TENANT, NOW]
      );
      await core.execute(
        `INSERT INTO role_assignments (id, tenant_id, subject_id, role_id, scope_type, scope_target, expires_at, created_at, updated_at)
         VALUES ('ra', ?, ?, 'r1', 'global', '', ?, ?, ?)`,
        [TENANT, USER, NOW + 600, NOW, NOW]
      );
      expect(await prepareEndUserCredentialGrant(input())).toMatchObject({
        eligible: true,
        reevaluateAt: NOW + 600,
      });
    });

    it('carries every eligibility reason, as a decision or as retryable', async () => {
      await core.execute(`UPDATE identity_accounts SET lifecycle_state = 'suspended'`);
      expect(await prepareEndUserCredentialGrant(input())).toMatchObject({
        eligible: false,
        reason: 'account_not_active',
        retryable: false,
        policyRevision: 4,
      });
      await core.execute(`UPDATE identity_accounts SET lifecycle_state = 'active'`);
      await setClaims({});
      expect(await prepareEndUserCredentialGrant(input())).toMatchObject({
        eligible: false,
        reason: 'no_claims',
        retryable: false,
      });
      await metadata.execute(`DELETE FROM credential_issuance_settings`);
      expect(await prepareEndUserCredentialGrant(input())).toMatchObject({
        eligible: false,
        reason: 'setting_unset',
        retryable: false,
      });
    });

    it('treats an unreadable source as retryable, never as a refusal', async () => {
      resolveMetadata = async () => {
        throw new Error('metadata down');
      };
      expect(await prepareEndUserCredentialGrant(input())).toMatchObject({
        eligible: false,
        reason: 'setting_unavailable',
        retryable: true,
      });
      resolveMetadata = async () => metadata;
      account = async () => {
        throw new Error('account db down');
      };
      expect(await prepareEndUserCredentialGrant(input())).toMatchObject({
        eligible: false,
        reason: 'account_unavailable',
        retryable: true,
      });
      account = async () => ({ kind: 'gone', reason: 'account_not_active' });
      expect(await prepareEndUserCredentialGrant(input())).toMatchObject({
        eligible: false,
        reason: 'account_not_active',
        retryable: false,
      });
    });

    it('is retryable when the keyring is missing, and decides before looking at it', async () => {
      expect(await prepareEndUserCredentialGrant(input({ keys: null }))).toMatchObject({
        eligible: false,
        reason: 'digest_keyring_unavailable',
        retryable: true,
      });
      await core.execute(`UPDATE identity_accounts SET lifecycle_state = 'suspended'`);
      expect(await prepareEndUserCredentialGrant(input({ keys: null }))).toMatchObject({
        reason: 'account_not_active',
        retryable: false,
      });
    });
  });

  describe('checkEndUserCredentialGrant', () => {
    async function consented(keys = keys1) {
      const prepared = await prepareEndUserCredentialGrant(input({ keys }));
      return {
        digest: prepared.claimsDigest as string,
        generation: prepared.claimsDigestKeyGeneration as number,
      };
    }

    it('matches while nothing changed, and returns what to issue', async () => {
      const consent = await consented();
      const check = await checkEndUserCredentialGrant(input({ ...consent }));
      expect(check.outcome).toBe('match');
      expect(check.preparation).toMatchObject({
        eligible: true,
        claims: { given_name: 'Taro' },
        includedClaims: ['given_name'],
        claimsDigest: consent.digest,
        claimsDigestKeyGeneration: 1,
        accountLifecycleVersion: 1_699_999_000_000,
      });
    });

    it('verifies under the generation the consent was made with, after a rotation', async () => {
      const consent = await consented(keys1);
      expect((await checkEndUserCredentialGrant(input({ ...consent, keys: keys2 }))).outcome).toBe(
        'match'
      );
    });

    it('reads a changed value, an added claim and a removed claim as changed', async () => {
      await setClaims({ given_name: 'Taro', family_name: 'Yamada' });
      const consent = await consented();
      expect((await checkEndUserCredentialGrant(input({ ...consent }))).outcome).toBe('match');
      await setClaims({ given_name: 'Jiro', family_name: 'Yamada' });
      expect((await checkEndUserCredentialGrant(input({ ...consent }))).outcome).toBe('changed');
      await setClaims({ given_name: 'Taro', family_name: 'Yamada', birthdate: '2000-01-01' });
      expect((await checkEndUserCredentialGrant(input({ ...consent }))).outcome).toBe('changed');
      await setClaims({ given_name: 'Taro' });
      expect((await checkEndUserCredentialGrant(input({ ...consent }))).outcome).toBe('changed');
    });

    it('says not_eligible for a decision and unavailable for a read failure', async () => {
      const consent = await consented();
      await core.execute(`UPDATE identity_accounts SET lifecycle_state = 'suspended'`);
      expect(await checkEndUserCredentialGrant(input({ ...consent }))).toMatchObject({
        outcome: 'not_eligible',
        preparation: { reason: 'account_not_active', retryable: false },
      });
      await core.execute(`UPDATE identity_accounts SET lifecycle_state = 'active'`);
      account = async () => {
        throw new Error('down');
      };
      expect(await checkEndUserCredentialGrant(input({ ...consent }))).toMatchObject({
        outcome: 'unavailable',
        preparation: { reason: 'account_unavailable', retryable: true },
      });
    });

    it('is unavailable without a keyring', async () => {
      const consent = await consented();
      expect(await checkEndUserCredentialGrant(input({ ...consent, keys: null }))).toMatchObject({
        outcome: 'unavailable',
        preparation: { reason: 'digest_keyring_unavailable', retryable: true },
      });
    });

    it('never says changed for a generation the keyring lost: it alerts and is retryable', async () => {
      const consent = await consented(keys1);
      const check = await checkEndUserCredentialGrant(input({ ...consent, keys: keys3Only }));
      expect(check).toMatchObject({
        outcome: 'generation_missing',
        preparation: { reason: 'digest_generation_missing', retryable: true },
      });
      expect(alert).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(alert.mock.calls)).not.toContain('Taro');
    });
  });
});
