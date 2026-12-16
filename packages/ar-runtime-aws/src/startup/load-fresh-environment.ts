/**
 * Build the serving runtime of a fresh environment: no restored backup, no tenant runtime, only
 * the Admin API's console host for the platform tenant `default`.
 *
 * Opened for serving: the restricted Admin runtime role, the SELECT-only Core and PII readers
 * (lazily, by the admin runtime) and the state database (rate limits, Admin WebAuthn challenges,
 * admin sessions' transient state and the audit writer), exactly as a restored tenant's admin
 * side uses them. The tenant Core and PII owner URLs are not part of this input at all. With the
 * Control database, also its SELECT-only runtime role (the release rollout fence's read); never
 * its owner.
 */
import { Pool } from 'pg';
import type { LookupBlindIndexKey } from '@authrim/ar-lib-core/services/lookup-directory/blind-index';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { withReplicationSqlQueries } from '@authrim/ar-lib-core/services/deployment-replication/write-effects';
import { createAuthRuntimePorts } from '../auth-runtime';
import type { AwsTenantAdminApiInput } from '../bootstrap';
import { assertAwsRuntimeSchemaReady } from '../import/aws-schema-bootstrap';
import { createAwsFreshAdminRuntime } from '../admin/admin-fresh-env';
import { PLATFORM_TENANT_ID } from '../admin/admin-setup-state';
import type { AwsPlatformAdminRuntime } from '../http-runtime';
import type { AwsAdminIngress } from '../admin/admin-http';
import type { AwsAdminAuditLogStore } from '../admin/admin-audit-store';
import type { AwsAdminChallengeKeyStore } from '../admin/admin-webauthn-challenge-store';
import { createAwsStateStores } from '../storage/create-state-stores';
import { createPostgresAuditRuntimePorts } from '../storage/postgres-audit';
import type { PostgresQueryClient } from '../storage/postgres-transient-state';

export interface LoadAwsFreshEnvironmentInput {
  environmentName: string;
  adminApi: AwsTenantAdminApiInput;
  /** The state database (deployment secret stateDatabaseUrl), as a restored tenant uses it. */
  state: { connectionString: string };
  lookupReadKeys: readonly LookupBlindIndexKey[];
  /** The CloudFront hop's origin-verify secret: the console host is served behind it only. */
  ingress: AwsAdminIngress;
  /** The Control database's runtime role (deployment secret controlDatabaseUrl), where present. */
  control?: { connectionString: string };
  /** The admin audit log store (deployment secret adminAuditLogStore), where present. */
  adminAuditLogStore?: AwsAdminAuditLogStore;
}

export interface LoadAwsFreshEnvironmentDependencies {
  /**
   * The admin connections (Control included); production uses the admin adapter (the admin task:
   * the statement-bounded one). Also a test seam.
   */
  createDatabase?: (connectionString: string) => DatabaseAdapter & { close(): Promise<void> };
  /** The state database; production uses a small bounded pool. Also a test seam. */
  createStateDb?: (connectionString: string) => PostgresQueryClient & { end(): Promise<void> };
}

export interface LoadedAwsFreshEnvironment {
  platformAdmin: AwsPlatformAdminRuntime;
  /**
   * The state database's transient store, where the admin task keeps its cursors (always set by
   * loadAwsFreshEnvironment; optional for the loader seam's stand-ins).
   */
  transientState?: AwsAdminChallengeKeyStore;
  close(): Promise<void>;
}

function createStateDb(connectionString: string) {
  return withReplicationSqlQueries(
    new Pool({ connectionString, max: 2, connectionTimeoutMillis: 5_000 })
  );
}

/** Startup requires the admin side's readiness; each admin request asks it again. */
export async function loadAwsFreshEnvironment(
  input: LoadAwsFreshEnvironmentInput,
  dependencies: LoadAwsFreshEnvironmentDependencies = {}
): Promise<LoadedAwsFreshEnvironment> {
  const cleanup: Array<() => Promise<void>> = [];
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await Promise.allSettled(cleanup.map((release) => release()));
  };
  try {
    const stateDb = (dependencies.createStateDb ?? createStateDb)(input.state.connectionString);
    cleanup.push(() => stateDb.end());
    const stores = createAwsStateStores({ backend: 'postgresql', db: stateDb });
    const admin = createAwsFreshAdminRuntime({
      config: input.adminApi.config,
      environmentName: input.environmentName,
      state: stores.state,
      rateLimit: stores.rateLimit,
      auth: createAuthRuntimePorts({
        state: stores.state,
        accountAuthentication: stores.accountAuthentication,
        authorizationCodes: stores.authorizationCodes,
        rateLimit: stores.rateLimit,
        replayGuard: stores.replayGuard,
        // The platform admin runtime serves no end-user accounts: no Core lifecycle to read.
        lifecycleCore: null,
      }),
      audit: createPostgresAuditRuntimePorts(stateDb, [PLATFORM_TENANT_ID]),
      lookupReadKeys: input.lookupReadKeys,
      adminDatabaseUrl: input.adminApi.adminDatabaseUrl,
      adminCoreDatabaseUrl: input.adminApi.adminCoreDatabaseUrl,
      adminPiiDatabaseUrl: input.adminApi.adminPiiDatabaseUrl,
      ...(input.adminApi.adminCoreWriterDatabaseUrl !== undefined
        ? { adminCoreWriterDatabaseUrl: input.adminApi.adminCoreWriterDatabaseUrl }
        : {}),
      ...(input.adminApi.adminLookupWriterDatabaseUrl !== undefined
        ? { adminLookupWriterDatabaseUrl: input.adminApi.adminLookupWriterDatabaseUrl }
        : {}),
      ...(input.adminApi.adminPiiWriterDatabaseUrl !== undefined
        ? { adminPiiWriterDatabaseUrl: input.adminApi.adminPiiWriterDatabaseUrl }
        : {}),
      ...(input.adminApi.tombstoneHmacKeyring !== undefined
        ? { tombstoneHmacKeyring: input.adminApi.tombstoneHmacKeyring }
        : {}),
      ...(input.control ? { controlDatabaseUrl: input.control.connectionString } : {}),
      loggingCursorHmacSecret: input.adminApi.loggingCursorHmacSecret,
      ...(input.adminAuditLogStore ? { adminAuditLogStore: input.adminAuditLogStore } : {}),
      assertStateReady: () => assertAwsRuntimeSchemaReady(stateDb),
      ...(dependencies.createDatabase ? { createDatabase: dependencies.createDatabase } : {}),
    });
    cleanup.push(() => admin.close());
    await admin.assertReady();
    return {
      platformAdmin: { tenantId: PLATFORM_TENANT_ID, admin, ingress: { ...input.ingress } },
      transientState: stores.state,
      close,
    };
  } catch {
    await close();
    throw new Error('aws_fresh_environment_load_failed');
  }
}
