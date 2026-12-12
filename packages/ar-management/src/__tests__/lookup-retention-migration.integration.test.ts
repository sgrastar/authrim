import { resolve } from 'node:path';
// @ts-expect-error node:sqlite is available in the required runtime but this package omits Node types.
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

describe('Lookup retention and OTP bucket migration', () => {
  let database: DatabaseSync;

  beforeEach(() => {
    database = new DatabaseSync(':memory:');
    for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/lookup/d1'))) {
      database.exec(sql);
    }
  });

  afterEach(() => database.close());

  it('consolidates Lookup into a trigger-free schema with NOT NULL challenge virtual buckets', () => {
    expect(
      database.prepare(`SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'trigger'`).get()
    ).toEqual({ count: 0 });
    expect(
      database
        .prepare(
          `SELECT name FROM sqlite_master
            WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'migration_metadata'
            ORDER BY name`
        )
        .all()
    ).toEqual([
      { name: 'lookup_bucket_counters' },
      { name: 'lookup_coordination_state' },
      { name: 'lookup_discovery_otp_challenges' },
      { name: 'lookup_identifier_claims' },
      { name: 'lookup_identifiers' },
      { name: 'lookup_tenant_aliases' },
    ]);

    database.exec(
      `INSERT INTO lookup_tenant_aliases (
         virtual_bucket, alias_kind, alias_sha256_digest, tenant_id, route_schema_version,
         route_projection_json, tenant_lifecycle_state, runtime_route_status,
         lifecycle_state, created_at, updated_at, disabled_at
       ) VALUES (
         41, 'tenant_slug', '${'a'.repeat(64)}', 'tenant-a', 1, '{}',
         'disabled', 'disabled', 'disabled', 100, 150, 150
       );
       INSERT INTO lookup_discovery_otp_challenges (
         challenge_id, normalization_version, email_blind_digest, hmac_key_generation,
         otp_verifier, delivery_state, attempt_count, attempt_limit, expires_at,
         consumed_at, created_at, updated_at, virtual_bucket
       ) VALUES (
         'discovery-41-1-00000000-0000-4000-8000-000000000001', 1,
         '${'b'.repeat(64)}', 1, '${'c'.repeat(64)}', 'sent', 0, 5, 1000, NULL, 100, 100, 41
       );`
    );

    expect(database.prepare(`SELECT disabled_at FROM lookup_tenant_aliases`).get()).toEqual({
      disabled_at: 150,
    });
    expect(
      database.prepare(`SELECT virtual_bucket FROM lookup_discovery_otp_challenges`).get()
    ).toEqual({ virtual_bucket: 41 });
    expect(() =>
      database.exec(
        `INSERT INTO lookup_discovery_otp_challenges (
           challenge_id, normalization_version, email_blind_digest, hmac_key_generation,
           otp_verifier, delivery_state, attempt_count, attempt_limit, expires_at,
           consumed_at, created_at, updated_at
         ) VALUES (
           'discovery-42-1-00000000-0000-4000-8000-000000000002', 1,
           '${'d'.repeat(64)}', 1, '${'e'.repeat(64)}', 'sent', 0, 5, 1000, NULL, 100, 100
         )`
      )
    ).toThrow(/NOT NULL constraint failed: lookup_discovery_otp_challenges\.virtual_bucket/u);
  });

  it('fails closed when a challenge has no exact virtual bucket or an out-of-range bucket', () => {
    expect(() =>
      database.exec(
        `INSERT INTO lookup_discovery_otp_challenges (
           challenge_id, normalization_version, email_blind_digest, hmac_key_generation,
           otp_verifier, delivery_state, attempt_count, attempt_limit, expires_at,
           consumed_at, created_at, updated_at
         ) VALUES (
           'legacy-unclassifiable-challenge', 1, '${'f'.repeat(64)}', 1,
           '${'0'.repeat(64)}', 'sent', 0, 5, 1000, NULL, 100, 100
         )`
      )
    ).toThrow(/NOT NULL constraint failed: lookup_discovery_otp_challenges\.virtual_bucket/u);
    expect(() =>
      database.exec(
        `INSERT INTO lookup_discovery_otp_challenges (
           challenge_id, normalization_version, email_blind_digest, hmac_key_generation,
           otp_verifier, delivery_state, attempt_count, attempt_limit, expires_at,
           consumed_at, created_at, updated_at, virtual_bucket
         ) VALUES (
           'out-of-range-bucket-challenge', 1, '${'f'.repeat(64)}', 1,
           '${'0'.repeat(64)}', 'sent', 0, 5, 1000, NULL, 100, 100, 4096
         )`
      )
    ).toThrow(/CHECK constraint failed/u);
  });
});
