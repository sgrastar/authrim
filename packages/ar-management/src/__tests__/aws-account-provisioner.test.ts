import { createLookupBlindIndexes, type DatabaseAdapter, type Env } from '@authrim/ar-lib-core';
import { describe, expect, it } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { renderPortableMigrationSql } from '../../../ar-lib-core/dist/migrations/sql-portability';
import * as implementation from '../aws-account-provisioner';
import type * as PublicTypes from '../aws-account-provisioner.public';
import { createAwsAccountProvisioner } from '../aws-account-provisioner';
import { openCoreStore, sqliteAdapterFor } from './helpers/core-schema-sqlite';
import { DatabaseSync } from './test-sqlite';

const declared: typeof PublicTypes = implementation;
void declared;

const PII_MIGRATIONS = new URL('../../../../migrations/pii/d1/', import.meta.url);
const LOOKUP_MIGRATIONS = new URL('../../../../migrations/lookup/d1/', import.meta.url);

function openStreamStore(migrationsUrl: URL): { db: DatabaseSync; adapter: DatabaseAdapter } {
  const db = new DatabaseSync(':memory:');
  for (const sql of readCurrentStreamSql(migrationsUrl)) {
    db.exec(renderPortableMigrationSql(sql, 'sqlite'));
  }
  return { db, adapter: sqliteAdapterFor(db) };
}

describe('createAwsAccountProvisioner', () => {
  it('rejects non-positive or non-integer directoryBudgetMs', () => {
    expect(() =>
      createAwsAccountProvisioner({
        getEnv: () => ({}) as Env,
        directoryBudgetMs: 0,
      })
    ).toThrow('aws_account_provisioner_invalid');
    expect(() =>
      createAwsAccountProvisioner({
        getEnv: () => ({}) as Env,
        directoryBudgetMs: 1.5,
      })
    ).toThrow('aws_account_provisioner_invalid');
  });

  it('rejects malformed provisioning requests before opening database connections', async () => {
    const provisioner = createAwsAccountProvisioner({
      getEnv: () => ({}) as Env,
      directoryBudgetMs: 5_000,
    });
    await expect(provisioner.provisionAuthAccount(null as never)).rejects.toThrow();
    await expect(provisioner.getAuthAccountProvisioningStatus(null as never)).rejects.toThrow();
    await expect(provisioner.prepareAuthPasskeyRoute(null)).rejects.toThrow();
    await expect(provisioner.verifyAuthAccountEmail?.(null as never)).rejects.toThrow(
      'auth_email_verification_input_invalid'
    );
  });

  it('does not mark an unverified email A as verified if PII persistence for B fails, and completes cleanly on retry', async () => {
    const core = openCoreStore('tenant-a');
    const pii = openStreamStore(PII_MIGRATIONS);
    const lookup = openStreamStore(LOOKUP_MIGRATIONS);

    core.db
      .prepare(
        `INSERT INTO identity_subjects (id, tenant_id, subject_type, lifecycle_state,
           primary_account_id, created_at, updated_at)
         VALUES ('subject:user-1', 'tenant-a', 'person', 'active', 'account:user-1', 1, 1)`
      )
      .run();
    core.db
      .prepare(
        `INSERT INTO identity_accounts (id, tenant_id, user_id, primary_subject_id, account_type,
           lifecycle_state, registration_state, directory_publication_state, account_route_generation,
           email_verified, pii_field_keys_json, registration_pending_flow,
           registration_pending_created_at, registration_pending_expires_at, created_at, updated_at)
         VALUES ('account:user-1', 'tenant-a', 'user-1', 'subject:user-1', 'user', 'active',
           'registered', 'active', 1, 0, '["email"]', 'email_code', 1000, 2000, 1, 1)`
      )
      .run();
    core.db
      .prepare(
        `INSERT INTO contact_points (id, tenant_id, subject_id, account_id, contact_type, purpose,
           normalized_hash, value_storage_ref, is_primary, verification_state, lifecycle_state,
           created_at, updated_at)
         VALUES ('contact:user-1:email', 'tenant-a', 'subject:user-1', 'account:user-1', 'email',
           'primary', 'canonical-sensitive:user-1:email', 'ref', 1, 'unverified', 'active', 1, 1)`
      )
      .run();
    pii.db
      .prepare(
        `INSERT INTO account_pii_records (tenant_id, account_id, user_id, subject_id,
           lifecycle_state, email, claims_json, custom_attributes_json, version, created_at, updated_at)
         VALUES ('tenant-a', 'account:user-1', 'user-1', 'subject:user-1', 'active',
           'old-a@example.com', '{}', '{}', 1, 1, 1)`
      )
      .run();

    let failNextPiiMutation = true;
    const faultInjectedPii: DatabaseAdapter = {
      ...pii.adapter,
      execute: async (sql, params) => {
        if (failNextPiiMutation && sql.includes('account_pii_records')) {
          failNextPiiMutation = false;
          throw new Error('simulated_pii_connection_drop');
        }
        return pii.adapter.execute(sql, params);
      },
      batch: async (stmts, options) => {
        if (failNextPiiMutation) {
          failNextPiiMutation = false;
          throw new Error('simulated_pii_connection_drop');
        }
        return pii.adapter.batch(stmts, options);
      },
    };

    const routeProjection = {
      schemaVersion: 1 as const,
      accountRouteGeneration: 1,
      residencyPolicyId: 'global-default',
      targets: [
        {
          dataRole: 'tenant_core/users' as const,
          residencyPartition: 'default',
          shardId: 'platform-core-default',
          bindingRef: 'PLATFORM_TDB_DEFAULT',
          requiredBindingRouteGeneration: 1,
        },
        {
          dataRole: 'tenant_pii' as const,
          residencyPartition: 'default',
          shardId: 'platform-pii-default',
          bindingRef: 'PLATFORM_TDB_PII_DEFAULT',
          requiredBindingRouteGeneration: 1,
        },
      ],
    };

    const env = {
      LOOKUP_HMAC_KEYS: {
        load: async () => ({
          environmentId: 'test',
          activeWriteGeneration: 1,
          writeKeys: [{ generation: 1, secret: new Uint8Array(32).fill(9) }],
          readKeys: [{ generation: 1, secret: new Uint8Array(32).fill(9) }],
          retiredGenerations: new Set<number>(),
          keyIdByGeneration: new Map([[1, 'A'.repeat(43)]]),
        }),
      },
      ACCOUNT_STORES: {
        byBindingRef: (ref: string) =>
          ref === 'PLATFORM_TDB_DEFAULT'
            ? core.adapter
            : ref === 'PLATFORM_TDB_PII_DEFAULT'
              ? faultInjectedPii
              : null,
        activeSources: async () => [],
        lookupForBucket: async () => lookup.adapter,
      },
      RUNTIME_DATA_PORTS: {
        resolveAccount: async () => ({
          tenantId: 'tenant-a',
          accountId: 'account:user-1',
          legacyUserId: 'user-1',
          coreDb: core.adapter,
          piiDb: faultInjectedPii,
          membership: {
            tenantId: 'tenant-a',
            accountId: 'account:user-1',
            accountRouteGeneration: 1,
            routeProjection,
          },
        }),
      },
    } as unknown as Env;

    const provisioner = createAwsAccountProvisioner({
      getEnv: () => env,
      directoryBudgetMs: 5_000,
    });

    const requestAttempt1 = {
      schemaVersion: 1 as const,
      operationId: 'flow-email-verify-attempt-1',
      idempotencyKey: `auth-email-verify:${'1'.repeat(64)}`,
      tenantId: 'tenant-a',
      accountId: 'account:user-1',
      userId: 'user-1',
      email: 'new-b@example.com',
    };

    // First attempt fails during PII persistence: old unverified email A MUST remain unverified,
    // B's Lookup reservation MUST be released, and NO Lookup route or Core outbox row for B may exist!
    await expect(provisioner.verifyAuthAccountEmail?.(requestAttempt1)).rejects.toThrow(
      'auth_email_verification_internal_error'
    );
    expect(
      pii.db
        .prepare(
          "SELECT email FROM account_pii_records WHERE tenant_id = 'tenant-a' AND user_id = 'user-1'"
        )
        .get()
    ).toEqual({ email: 'old-a@example.com' });
    expect(
      core.db
        .prepare("SELECT verification_state FROM contact_points WHERE id = 'contact:user-1:email'")
        .get()
    ).toEqual({ verification_state: 'unverified' });
    expect(
      core.db
        .prepare(
          "SELECT email_verified, registration_pending_flow FROM identity_accounts WHERE id = 'account:user-1'"
        )
        .get()
    ).toEqual({ email_verified: 0, registration_pending_flow: 'email_code' });
    expect(
      lookup.db
        .prepare("SELECT claim_state FROM lookup_identifier_claims WHERE tenant_id = 'tenant-a'")
        .all()
    ).toEqual([{ claim_state: 'released' }]);
    expect(
      lookup.db
        .prepare("SELECT COUNT(*) AS cnt FROM lookup_identifiers WHERE tenant_id = 'tenant-a'")
        .get()
    ).toEqual({ cnt: 0 });
    expect(
      core.db
        .prepare("SELECT COUNT(*) AS cnt FROM core_event_outbox WHERE tenant_id = 'tenant-a'")
        .get()
    ).toEqual({ cnt: 0 });

    // Retry with a new OTP attemptId succeeds, updates PII to B, marks Core verified, and retires A!
    const requestAttempt2 = {
      schemaVersion: 1 as const,
      operationId: 'flow-email-verify-attempt-2',
      idempotencyKey: `auth-email-verify:${'2'.repeat(64)}`,
      tenantId: 'tenant-a',
      accountId: 'account:user-1',
      userId: 'user-1',
      email: 'new-b@example.com',
    };
    const ok = await provisioner.verifyAuthAccountEmail?.(requestAttempt2);
    expect(ok).toMatchObject({
      operationId: 'flow-email-verify-attempt-2',
      accountId: 'account:user-1',
    });
    expect(
      pii.db
        .prepare(
          "SELECT email FROM account_pii_records WHERE tenant_id = 'tenant-a' AND user_id = 'user-1'"
        )
        .get()
    ).toEqual({ email: 'new-b@example.com' });
    expect(
      core.db
        .prepare("SELECT verification_state FROM contact_points WHERE id = 'contact:user-1:email'")
        .get()
    ).toEqual({ verification_state: 'verified' });
    expect(
      core.db
        .prepare(
          "SELECT email_verified, registration_pending_flow FROM identity_accounts WHERE id = 'account:user-1'"
        )
        .get()
    ).toEqual({ email_verified: 1, registration_pending_flow: null });
  });

  it('retires initially published email A when B is verified, without leaking B on aborted PII writes', async () => {
    const core = openCoreStore('tenant-a');
    const pii = openStreamStore(PII_MIGRATIONS);
    const lookup = openStreamStore(LOOKUP_MIGRATIONS);
    const hmacKey = { generation: 1, secret: new Uint8Array(32).fill(9) };
    const [accountIndex] = await createLookupBlindIndexes('account_id', 'account:user-2', [
      hmacKey,
    ]);
    const [indexA] = await createLookupBlindIndexes('email_exact', 'old-a@example.com', [hmacKey]);
    const [indexB] = await createLookupBlindIndexes('email_exact', 'new-b@example.com', [hmacKey]);

    const routeProjection = {
      schemaVersion: 1 as const,
      accountRouteGeneration: 1,
      residencyPolicyId: 'global-default',
      targets: [
        {
          dataRole: 'tenant_core/users' as const,
          residencyPartition: 'default',
          shardId: 'platform-core-default',
          bindingRef: 'PLATFORM_TDB_DEFAULT',
          requiredBindingRouteGeneration: 1,
        },
        {
          dataRole: 'tenant_pii' as const,
          residencyPartition: 'default',
          shardId: 'platform-pii-default',
          bindingRef: 'PLATFORM_TDB_PII_DEFAULT',
          requiredBindingRouteGeneration: 1,
        },
      ],
    };

    core.db
      .prepare(
        `INSERT INTO identity_subjects (id, tenant_id, subject_type, lifecycle_state,
           primary_account_id, created_at, updated_at)
         VALUES ('subject:user-2', 'tenant-a', 'person', 'active', 'account:user-2', 1, 1)`
      )
      .run();
    core.db
      .prepare(
        `INSERT INTO identity_accounts (id, tenant_id, user_id, primary_subject_id, account_type,
           lifecycle_state, registration_state, directory_publication_state, account_route_generation,
           email_verified, pii_field_keys_json, registration_pending_flow,
           registration_pending_created_at, registration_pending_expires_at, created_at, updated_at)
         VALUES ('account:user-2', 'tenant-a', 'user-2', 'subject:user-2', 'user', 'active',
           'registered', 'active', 1, 0, '["email"]', 'email_code', 1000, 2000, 1, 1)`
      )
      .run();
    core.db
      .prepare(
        `INSERT INTO contact_points (id, tenant_id, subject_id, account_id, contact_type, purpose,
           normalized_hash, value_storage_ref, is_primary, verification_state, lifecycle_state,
           created_at, updated_at)
         VALUES ('contact:user-2:email', 'tenant-a', 'subject:user-2', 'account:user-2', 'email',
           'primary', 'canonical-sensitive:user-2:email', 'ref', 1, 'unverified', 'active', 1, 1)`
      )
      .run();
    core.db
      .prepare(
        `INSERT INTO core_event_outbox (id, tenant_id, outbox_kind, topic, event_type, subject_type,
           subject_id, operation_id, route_generation, route_schema_version, hmac_key_generation,
           payload_json, status, attempt_count, next_attempt_at, created_at, updated_at)
         VALUES ('account-routing:init-op-a', 'tenant-a', 'account_routing', 'account.routing',
           'account_created', 'account', 'account:user-2', 'init-op-a', 1, 1, 1, ?, 'succeeded',
           1, 1, 1, 1)`
      )
      .run(
        JSON.stringify({
          operationId: 'init-op-a',
          tenantId: 'tenant-a',
          accountId: 'account:user-2',
          idempotencyKey: `auth-account:${'a'.repeat(64)}`,
          routeProjection,
          indexes: [accountIndex, indexA],
        })
      );
    lookup.db
      .prepare(
        `INSERT INTO lookup_identifier_claims (claim_kind, virtual_bucket, tenant_id, index_kind,
           normalization_version, hmac_key_generation, identifier_blind_digest, claim_id, account_id,
           claim_state, operation_id, committed_at, created_at, updated_at)
         VALUES ('reservation', ?, 'tenant-a', 'email_exact', ?, 1, ?, '', 'account:user-2',
           'committed', 'init-op-a', 1, 1, 1)`
      )
      .run(indexA.virtualBucket, indexA.normalizationVersion, indexA.digest);
    lookup.db
      .prepare(
        `INSERT INTO lookup_identifiers (virtual_bucket, index_kind, normalization_version,
           hmac_key_generation, identifier_blind_digest, tenant_id, account_id, route_schema_version,
           account_route_generation, required_binding_route_generation, residency_policy_id,
           route_projection_json, tenant_lifecycle_state, runtime_route_status, lifecycle_state,
           created_at, updated_at)
         VALUES (?, 'account_id', ?, 1, ?, 'tenant-a', 'account:user-2', 1, 1, 1, 'global-default',
           ?, 'active', 'active', 'active', 1, 1)`
      )
      .run(
        accountIndex.virtualBucket,
        accountIndex.normalizationVersion,
        accountIndex.digest,
        JSON.stringify(routeProjection)
      );
    lookup.db
      .prepare(
        `INSERT INTO lookup_identifiers (virtual_bucket, index_kind, normalization_version,
           hmac_key_generation, identifier_blind_digest, tenant_id, account_id, route_schema_version,
           account_route_generation, required_binding_route_generation, residency_policy_id,
           route_projection_json, tenant_lifecycle_state, runtime_route_status, lifecycle_state,
           created_at, updated_at)
         VALUES (?, 'email_exact', ?, 1, ?, 'tenant-a', 'account:user-2', 1, 1, 1, 'global-default',
           ?, 'active', 'active', 'active', 1, 1)`
      )
      .run(
        indexA.virtualBucket,
        indexA.normalizationVersion,
        indexA.digest,
        JSON.stringify(routeProjection)
      );
    pii.db
      .prepare(
        `INSERT INTO account_pii_records (tenant_id, account_id, user_id, subject_id,
           lifecycle_state, email, claims_json, custom_attributes_json, version, created_at, updated_at)
         VALUES ('tenant-a', 'account:user-2', 'user-2', 'subject:user-2', 'active',
           'old-a@example.com', '{}', '{}', 1, 1, 1)`
      )
      .run();

    let failNextPii = true;
    const faultPii: DatabaseAdapter = {
      ...pii.adapter,
      execute: async (sql, params) => {
        if (failNextPii && sql.includes('account_pii_records')) {
          failNextPii = false;
          throw new Error('simulated_pii_drop');
        }
        return pii.adapter.execute(sql, params);
      },
      batch: async (stmts, options) => {
        if (failNextPii) {
          failNextPii = false;
          throw new Error('simulated_pii_drop');
        }
        return pii.adapter.batch(stmts, options);
      },
    };

    const env = {
      LOOKUP_HMAC_KEYS: {
        load: async () => ({
          environmentId: 'test',
          activeWriteGeneration: 1,
          writeKeys: [hmacKey],
          readKeys: [hmacKey],
          retiredGenerations: new Set<number>(),
          keyIdByGeneration: new Map([[1, 'A'.repeat(43)]]),
        }),
      },
      ACCOUNT_STORES: {
        byBindingRef: (ref: string) =>
          ref === 'PLATFORM_TDB_DEFAULT'
            ? core.adapter
            : ref === 'PLATFORM_TDB_PII_DEFAULT'
              ? faultPii
              : null,
        activeSources: async () => [],
        lookupForBucket: async () => lookup.adapter,
      },
      RUNTIME_DATA_PORTS: {
        resolveAccount: async () => ({
          tenantId: 'tenant-a',
          accountId: 'account:user-2',
          legacyUserId: 'user-2',
          coreDb: core.adapter,
          piiDb: faultPii,
          membership: {
            tenantId: 'tenant-a',
            accountId: 'account:user-2',
            accountRouteGeneration: 1,
            routeProjection,
          },
        }),
      },
    } as unknown as Env;

    const provisioner = createAwsAccountProvisioner({
      getEnv: () => env,
      directoryBudgetMs: 5_000,
    });

    // Aborted attempt to verify B: B is released, A stays active & unverified.
    await expect(
      provisioner.verifyAuthAccountEmail?.({
        schemaVersion: 1,
        operationId: 'flow-email-verify-b-abort',
        idempotencyKey: `auth-email-verify:${'3'.repeat(64)}`,
        tenantId: 'tenant-a',
        accountId: 'account:user-2',
        userId: 'user-2',
        email: 'new-b@example.com',
      })
    ).rejects.toThrow('auth_email_verification_internal_error');

    expect(
      lookup.db
        .prepare('SELECT lifecycle_state FROM lookup_identifiers WHERE identifier_blind_digest = ?')
        .get(indexA.digest)
    ).toEqual({ lifecycle_state: 'active' });
    expect(
      lookup.db
        .prepare('SELECT lifecycle_state FROM lookup_identifiers WHERE identifier_blind_digest = ?')
        .get(indexB.digest)
    ).toBeUndefined();

    // Retry B succeeds: B becomes active & committed, A becomes disabled & released!
    const verified = await provisioner.verifyAuthAccountEmail?.({
      schemaVersion: 1,
      operationId: 'flow-email-verify-b-commit',
      idempotencyKey: `auth-email-verify:${'4'.repeat(64)}`,
      tenantId: 'tenant-a',
      accountId: 'account:user-2',
      userId: 'user-2',
      email: 'new-b@example.com',
    });
    expect(verified).toMatchObject({ status: 201, accountId: 'account:user-2' });
    expect(
      lookup.db
        .prepare('SELECT lifecycle_state FROM lookup_identifiers WHERE identifier_blind_digest = ?')
        .get(indexB.digest)
    ).toEqual({ lifecycle_state: 'active' });
    expect(
      lookup.db
        .prepare('SELECT lifecycle_state FROM lookup_identifiers WHERE identifier_blind_digest = ?')
        .get(indexA.digest)
    ).toEqual({ lifecycle_state: 'disabled' });
    expect(
      lookup.db
        .prepare(
          'SELECT claim_state FROM lookup_identifier_claims WHERE identifier_blind_digest = ?'
        )
        .get(indexA.digest)
    ).toEqual({ claim_state: 'released' });
  });
});
