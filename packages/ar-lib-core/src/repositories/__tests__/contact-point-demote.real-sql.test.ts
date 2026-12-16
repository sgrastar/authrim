import { describe, expect, it } from 'vitest';
import { CanonicalIdentityRepository } from '../identity/canonical-identity';
import { sqliteAdapter } from './sqlite-core-schema';

describe('demoteContactPointVerification', () => {
  it('marks a verified contact point unverified and leaves other tenants and rows alone', async () => {
    const { db, adapter } = sqliteAdapter('core');
    const insert = (id: string, tenant: string, state: string) =>
      db
        .prepare(
          `INSERT INTO contact_points (id, tenant_id, contact_type, purpose, normalized_hash,
             value_storage_ref, is_primary, verification_state, lifecycle_state, created_at,
             updated_at)
           VALUES (?, ?, 'email', 'primary', ?, 'ref', 1, ?, 'active', 1, 1)`
        )
        .run(id, tenant, `h:${id}`, state);
    insert('c1', 't1', 'verified');
    insert('c2', 't1', 'verified');
    insert('c3', 't2', 'verified');
    const repository = new CanonicalIdentityRepository(adapter, 't1');
    await repository.demoteContactPointVerification('c1');
    await repository.demoteContactPointVerification('c3');
    await repository.demoteContactPointVerification('missing');
    const states = db
      .prepare('SELECT id, verification_state FROM contact_points ORDER BY id')
      .all() as { id: string; verification_state: string }[];
    expect(states.map((row) => row.verification_state)).toEqual([
      'unverified',
      'verified',
      'verified',
    ]);
  });
});
