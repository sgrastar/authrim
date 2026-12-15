import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import type { DatabaseAdapter } from '../../db/adapter';
import { sqliteAdapter } from './sqlite-core-schema';
import { IssuedCredentialRepository } from '../vc/issued-credential';

const CONFIG = 'AuthrimIdentityCredential';

describe('IssuedCredentialRepository: end-user HAIP credentials by owner', () => {
  let db: DatabaseSync;
  let adapter: DatabaseAdapter;
  let repository: IssuedCredentialRepository;

  async function insert(
    id: string,
    overrides: Record<string, string | number | null> = {}
  ): Promise<void> {
    const row: Record<string, string | number | null> = {
      internal_id: `${id}-internal`,
      public_id: id,
      tenant_id: 't1',
      user_id: 'u1',
      credential_type: 'vct',
      format: 'dc+sd-jwt',
      claims: '{}',
      status: 'active',
      created_at: 1,
      updated_at: 1,
      issuance_mode: 'end_user_haip',
      credential_configuration_id: CONFIG,
      wallet_client_id: 'wallet',
      wallet_instance_key_thumbprint: `thumb-${id}`,
      included_claims: '["email"]',
      claims_digest: 'digest',
      claims_digest_key_generation: 1,
      policy_revision: 1,
      consent_id: 'consent',
      ...overrides,
    };
    const columns = Object.keys(row);
    await adapter.execute(
      `INSERT INTO issued_credentials (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
      Object.values(row)
    );
  }

  beforeEach(() => {
    ({ db, adapter } = sqliteAdapter('core'));
    repository = new IssuedCredentialRepository(adapter);
  });
  afterEach(() => db.close());

  it('returns only the user’s credentials of that configuration and issuance path', async () => {
    await insert('mine-active', { created_at: 2 });
    await insert('mine-suspended', { status: 'suspended', created_at: 3 });
    await insert('other-user', { user_id: 'u2' });
    await insert('other-tenant', { tenant_id: 't2' });
    await insert('other-config', { credential_configuration_id: 'AuthrimAdminCredential' });
    await insert('admin-path', {
      issuance_mode: 'admin_haip',
      wallet_client_id: null,
      wallet_instance_key_thumbprint: null,
    });
    await insert('legacy', {
      issuance_mode: null,
      credential_configuration_id: null,
      wallet_client_id: null,
      wallet_instance_key_thumbprint: null,
    });

    const all = await repository.findOwnedEndUserCredentials('t1', 'u1', CONFIG);
    expect(all.map((credential) => credential.id)).toEqual(['mine-suspended', 'mine-active']);
    expect(all[1]).toMatchObject({
      issuance_mode: 'end_user_haip',
      credential_configuration_id: CONFIG,
      wallet_instance_key_thumbprint: 'thumb-mine-active',
      included_claims: '["email"]',
    });
    expect(
      (await repository.findOwnedEndUserCredentials('t1', 'u1', CONFIG, ['active'])).map(
        (credential) => credential.id
      )
    ).toEqual(['mine-active']);

    expect(
      await repository.findOwnedEndUserCredential('t1', 'u1', CONFIG, 'mine-active')
    ).toMatchObject({
      id: 'mine-active',
    });
    for (const id of ['other-user', 'other-tenant', 'other-config', 'admin-path', 'legacy']) {
      expect(await repository.findOwnedEndUserCredential('t1', 'u1', CONFIG, id), id).toBeNull();
    }
  });
});
