/**
 * The admin Env of a fresh environment: no restored tenant, so no tenant Env to derive it from.
 *
 * The base below is built from scratch and holds only what the admin entry points need besides
 * the admin keys composeAwsAdminEnv adds (admin-env.ts, shared with the restored path). What a
 * restored tenant's Env would have contributed is supplied as follows; nothing else is present:
 *
 * - `DEFAULT_TENANT_ID`: the platform tenant `default` (the row the Core baseline seeds).
 * - `ISSUER_URL`, `UI_URL`: absent. There is no tenant issuer or login UI: the WebAuthn origin
 *   check then allows the console's origin (`ADMIN_UI_URL`) alone.
 * - `SETTINGS`, `AUTHRIM_CONFIG`: a reader with no keys (no snapshot exists), so every setting
 *   takes its code default, the secure option.
 * - `AUTH_RUNTIME_PORTS`: real PostgreSQL ports over the state database (rate limits, sessions,
 *   replay guard), as the restored tenant's are. Its presence also keeps the shared rate limiter
 *   on the AWS path, which trusts only the gateway's source IP.
 * - `AUDIT_RUNTIME_PORTS`, `EVENT_RUNTIME_PORTS`: the durable PostgreSQL audit writer on the state
 *   database for the platform tenant, and events recorded through it, as for a restored tenant,
 *   except that two-segment event types (admin sign-out's `user.logout`) are accepted too.
 * - `RUNTIME_DATA_PORTS`: account routing over the admin readers (bound as `DB` / `DB_PII`, the
 *   platform tenant's Cloudflare binding names) with no Lookup rows: a fresh environment has no
 *   accounts, so directory lists are empty and every single-account route answers "not found".
 * - `LOGIN_UI_ENABLED`, `ENABLE_LOGIN_RUNTIME_FLOW`: `false`.
 * - `SAML_RUNTIME_PORTS`, `STATE_STORE`, `KV`, `FLOW_RUNTIME_HMAC_SECRET`, the SAML and replication
 *   bindings: absent. No admin route of the `m0`/`m0_setup` profiles reads them.
 */
import type { Env } from '@authrim/ar-lib-core';
import type { AuditRuntimePorts } from '@authrim/ar-lib-core/types/audit-runtime-ports';
import type { AuthRuntimePorts } from '@authrim/ar-lib-core/types/auth-runtime-ports';
import type { LookupBlindIndexKey } from '@authrim/ar-lib-core/services/lookup-directory/blind-index';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { createAwsRuntimeDataPorts } from '../data-runtime';
import { createAwsEventRuntimePorts } from '../event-runtime';
import type { RateLimitStore } from '../storage/state-ports';
import type { AwsAdminApiConfig } from './admin-api-config';
import {
  composeAwsAdminEnv,
  createLazyAwsAdminRuntime,
  type AwsAdminDatabases,
  type AwsAdminRuntime,
} from './admin-env';
import { PLATFORM_SUPER_ADMIN_ROLE_ID, PLATFORM_TENANT_ID } from './admin-setup-state';
import type { AwsAdminChallengeKeyStore } from './admin-webauthn-challenge-store';

/** The base bindings of a fresh admin Env, before composeAwsAdminEnv adds the admin keys. */
export const AWS_FRESH_ADMIN_BASE_KEYS = [
  'DEFAULT_TENANT_ID',
  'ENVIRONMENT',
  'AUTHRIM_ENVIRONMENT_NAME',
  'LOGIN_UI_ENABLED',
  'ENABLE_LOGIN_RUNTIME_FLOW',
  'SETTINGS',
  'AUTHRIM_CONFIG',
  'AUTH_RUNTIME_PORTS',
  'AUDIT_RUNTIME_PORTS',
  'EVENT_RUNTIME_PORTS',
] as const;

/**
 * Admin sign-out publishes `user.logout` (two segments) besides `session.user.destroyed`; the
 * tenant runtime's pattern (three or more) would refuse it and fail the sign-out.
 */
const ADMIN_EVENT_TYPE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/u;

/** No settings snapshot exists in a fresh environment: every key is absent. */
const NO_KEYS = Object.freeze({
  get: async (_key: string): Promise<string | null> => null,
});

export interface CreateAwsFreshAdminEnvInput {
  config: AwsAdminApiConfig;
  environmentName: string;
  databases: AwsAdminDatabases;
  state: AwsAdminChallengeKeyStore;
  auth: AuthRuntimePorts;
  audit: AuditRuntimePorts;
  /** The deployment's Lookup read keys (no Lookup rows exist yet). */
  lookupReadKeys: readonly LookupBlindIndexKey[];
  loggingCursorHmacSecret: string;
}

/** Pure, like createAwsAdminEnv: it opens nothing. */
export function createAwsFreshAdminEnv(input: CreateAwsFreshAdminEnvInput): Env {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(input.environmentName))
    throw new Error('aws_fresh_admin_env_invalid');
  const base = {
    DEFAULT_TENANT_ID: PLATFORM_TENANT_ID,
    ENVIRONMENT: 'production',
    AUTHRIM_ENVIRONMENT_NAME: input.environmentName,
    LOGIN_UI_ENABLED: 'false',
    ENABLE_LOGIN_RUNTIME_FLOW: 'false',
    SETTINGS: NO_KEYS,
    AUTHRIM_CONFIG: NO_KEYS,
    AUTH_RUNTIME_PORTS: input.auth,
    AUDIT_RUNTIME_PORTS: input.audit,
    EVENT_RUNTIME_PORTS: createAwsEventRuntimePorts({
      tenantId: PLATFORM_TENANT_ID,
      audit: input.audit,
      typePattern: ADMIN_EVENT_TYPE,
    }),
  } satisfies Record<(typeof AWS_FRESH_ADMIN_BASE_KEYS)[number], unknown>;
  return composeAwsAdminEnv(base, {
    tenantId: PLATFORM_TENANT_ID,
    config: input.config,
    databases: input.databases,
    dataPorts: createAwsRuntimeDataPorts([
      {
        tenantId: PLATFORM_TENANT_ID,
        // The isolation policy the Core baseline seeds for the platform tenant.
        allocationScope: 'tenant_exclusive',
        metadataCoreDb: input.databases.core,
        // The binding names Cloudflare gives the platform tenant's Core and PII stores. No Lookup
        // row names them yet (there are no accounts); the directory lists answer empty.
        accountCoreByBindingRef: { DB: input.databases.core },
        accountPiiByBindingRef: { DB_PII: input.databases.pii },
        lookupRows: [],
        coreAccountRouteGenerations: {},
        lookupReadKeys: input.lookupReadKeys,
      },
    ]),
    state: input.state,
    loggingCursorHmacSecret: input.loggingCursorHmacSecret,
  });
}

/**
 * The fresh environment's readiness, asked at startup and on every admin request: each admin
 * connection answers with the schema and seed rows the maintenance initialise left (the Admin
 * baseline's platform role, the Core baseline's platform tenant, the PII baseline's table), and
 * the state database has the AWS runtime schema. Nothing here depends on a restored snapshot.
 */
export async function assertAwsFreshAdminDatabasesReady(
  databases: AwsAdminDatabases
): Promise<void> {
  const [role, tenant] = await Promise.all([
    databases.admin.queryOne<{ id: string }>('SELECT id FROM admin_roles WHERE id = ?', [
      PLATFORM_SUPER_ADMIN_ROLE_ID,
    ]),
    databases.core.queryOne<{ id: string }>('SELECT id FROM tenants WHERE id = ?', [
      PLATFORM_TENANT_ID,
    ]),
    databases.pii.query('SELECT tenant_id FROM account_pii_records WHERE tenant_id = ? LIMIT 1', [
      PLATFORM_TENANT_ID,
    ]),
  ]);
  if (role?.id !== PLATFORM_SUPER_ADMIN_ROLE_ID || tenant?.id !== PLATFORM_TENANT_ID)
    throw new Error('aws_fresh_admin_schema_not_ready');
}

export interface CreateAwsFreshAdminRuntimeInput {
  config: AwsAdminApiConfig;
  environmentName: string;
  state: AwsAdminChallengeKeyStore;
  rateLimit: RateLimitStore;
  auth: AuthRuntimePorts;
  audit: AuditRuntimePorts;
  lookupReadKeys: readonly LookupBlindIndexKey[];
  /** The restricted Admin runtime role's URL (deployment secret adminDatabaseUrl). */
  adminDatabaseUrl: string;
  /** The SELECT-only Core and PII reader roles' URLs; never the owner URLs. */
  adminCoreDatabaseUrl: string;
  adminPiiDatabaseUrl: string;
  loggingCursorHmacSecret: string;
  /** The state database's AWS runtime schema check (assertAwsRuntimeSchemaReady). */
  assertStateReady(this: void): Promise<void>;
  /** Test seam; production uses the bounded int8-as-number adapter. */
  createDatabase?: (connectionString: string) => DatabaseAdapter & { close(): Promise<void> };
}

/** The same lazy runtime as a restored tenant's, composed without a tenant. */
export function createAwsFreshAdminRuntime(
  input: CreateAwsFreshAdminRuntimeInput
): AwsAdminRuntime {
  let databases: AwsAdminDatabases | undefined;
  const runtime: AwsAdminRuntime = createLazyAwsAdminRuntime({
    config: input.config,
    rateLimit: input.rateLimit,
    adminDatabaseUrl: input.adminDatabaseUrl,
    adminCoreDatabaseUrl: input.adminCoreDatabaseUrl,
    adminPiiDatabaseUrl: input.adminPiiDatabaseUrl,
    ...(input.createDatabase ? { createDatabase: input.createDatabase } : {}),
    async assertReady() {
      runtime.env();
      if (!databases) throw new Error('aws_admin_runtime_closed');
      await Promise.all([assertAwsFreshAdminDatabasesReady(databases), input.assertStateReady()]);
    },
    compose(config, opened) {
      const env = createAwsFreshAdminEnv({
        config,
        environmentName: input.environmentName,
        databases: opened,
        state: input.state,
        auth: input.auth,
        audit: input.audit,
        lookupReadKeys: input.lookupReadKeys,
        loggingCursorHmacSecret: input.loggingCursorHmacSecret,
      });
      databases = opened;
      return env;
    },
  });
  return runtime;
}
