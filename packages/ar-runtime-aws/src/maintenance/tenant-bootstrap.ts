/**
 * Maintenance actions that prepare and enable a new environment's tenant runtime (tenant
 * `default`), run by the database owner. A restored tenant never runs them.
 *
 * - `tenant-bootstrap`: records what the tenant runtime is prepared for (its issuer and login UI
 *   origins and its token family id: fixed by the first run, `aws_tenant_layout_immutable` for any
 *   other value later), creates its signing keys and the secrets its sign-in path reads
 *   (keys/tenant-secrets.ts: made once, never replaced), writes its settings, its login client with the
 *   approved origin and its region shard document (tenant-bootstrap-writes.ts), assigns the
 *   passkey-only login Flow while the baseline's is still assigned (tenant-bootstrap-login-flow.ts),
 *   re-applies the rights of its own roles, then checks its readiness exactly as the
 *   serving runtime does, through those roles and the job's own KMS client. Only then is the phase
 *   moved to `prepared`. A failure leaves the phase as it was and is reported by its code.
 * - `tenant-enable`: from `prepared` only (`aws_tenant_bootstrap_incomplete` otherwise), after a
 *   fresh readiness pass, moves the phase to `enabled`.
 * - `tenant-status`: the phase and the readiness code (`ready` when ready), read only.
 *
 * Every run is idempotent: what is already stored is kept, and an audit record is written only
 * with a change. Responses carry phases, booleans, category names and codes only: never a secret,
 * URL, role name or key material.
 */
import { Client } from 'pg';
import { PostgresAdapter, type DatabaseAdapter, type Env } from '@authrim/ar-lib-core';
import type { LogIcebergRuntimeEnv } from '@authrim/ar-lib-core/services/log-iceberg-runtime';
import type { KeyStateDataKeyPort } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import {
  commitTenantRuntimeBootstrapWrites,
  isTenantRuntimeBootstrapConflict,
  readTenantRuntimeBootstrapPhase,
  tenantRuntimeBootstrapPhaseWriteStatement,
  TENANT_RUNTIME_BOOTSTRAP_INVALID,
  type TenantRuntimeBootstrapDeployment,
  type TenantRuntimeBootstrapPhase,
  type TenantRuntimeBootstrapPhaseRow,
} from '@authrim/ar-lib-core/services/tenant-runtime-bootstrap';
import {
  validateRegionShardResidencyStrict,
  type RegionShardConfigV2,
} from '@authrim/ar-lib-core/utils/region-sharding';
import { tokenFamilyIds } from '@authrim/ar-lib-core/utils/token-family';
import { awsAdminAuditLogStoreEnv, type AwsAdminAuditLogStore } from '../admin/admin-audit-store';
import { createAwsAdminDatabaseAdapter, createAwsAdminTypeParsers } from '../admin/admin-database';
import { assertAwsRuntimeSchemaReady } from '../import/aws-schema-bootstrap';
import {
  createKmsKeyStateDataKeys,
  type AbortableKeyStateDataKeyPort,
  type KmsKeyStateClient,
} from '../keys/kms-data-keys';
import { initializeTenantSecrets } from '../keys/tenant-secrets';
import { AWS_RUNTIME_STAGE } from '../stage';
import type { AwsSamlDeploymentSecrets } from '../startup/deployment-config';
import type { AwsSignInCapabilities } from '../startup/sign-in-capabilities';
import { createAwsStateStores } from '../storage/create-state-stores';
import { createPostgresAuditRuntimePorts } from '../storage/postgres-audit';
import { createAwsFreshTenantEnv } from '../tenant/fresh-tenant-env';
import {
  assertAwsFreshTenantReady,
  TenantReadinessError,
  type AwsTenantReadinessInput,
} from '../tenant/tenant-readiness';
import {
  assertMaintenanceTls,
  createMaintenanceSqlClient,
  tenantCoreEndUserGrantStatements,
  adminSettingsReaderGrantStatements,
  tenantPiiEndUserGrantStatements,
  tenantCorePublicationGrantStatements,
  tenantLookupPublicationGrantStatements,
  adminIdentityMappingReaderGrantStatements,
  adminIdentityMappingReviewWriterGrantStatements,
  type MaintenanceTenantRuntimeReaders,
} from './database';
import { createMaintenanceCoreAdapter, initializeSigningKeys } from './signing-keys';
import {
  TenantBootstrapError,
  writeTenantLoginClient,
  writeTenantRegionShard,
  writeTenantRuntimeSettings,
  adminAuditStatements,
  type TenantBootstrapWriteContext,
} from './tenant-bootstrap-writes';
import { writeTenantPasskeyLoginFlow } from './tenant-bootstrap-login-flow';
import { writeTenantSignUpFlow } from '../tenant/sign-up-flow';

export { TenantBootstrapError };
export const TENANT_BOOTSTRAP_ACTIONS = ['tenant-bootstrap', 'tenant-enable', 'tenant-status'];
const TENANT_ID = 'default';
const MAX_REGION_SHARD_BYTES = 64 * 1024;

export type TenantBootstrapActionInput =
  | {
      action: 'tenant-bootstrap';
      tenantId: typeof TENANT_ID;
      layout: { issuerOrigin: string; loginUiOrigin: string };
      tokenFamilyId: string;
      regionShard?: RegionShardConfigV2;
    }
  | { action: 'tenant-enable' | 'tenant-status'; tenantId: typeof TENANT_ID };

function invalid(): never {
  throw new Error('aws_maintenance_configuration_invalid');
}

function exactKeys(value: object, required: string[], optional: string[] = []): void {
  const keys = Object.keys(value);
  if (
    required.some((key) => !keys.includes(key)) ||
    keys.some((key) => !required.includes(key) && !optional.includes(key))
  )
    invalid();
}

function httpsOrigin(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048) invalid();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return invalid();
  }
  if (url.protocol !== 'https:' || url.origin !== value) invalid();
  return value;
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function regionShardInput(value: unknown): RegionShardConfigV2 {
  if (!plainObject(value) || value.version !== 2) invalid();
  const json = JSON.stringify(value);
  if (new TextEncoder().encode(json).byteLength > MAX_REGION_SHARD_BYTES) invalid();
  const document = JSON.parse(json) as RegionShardConfigV2;
  try {
    validateRegionShardResidencyStrict(document);
  } catch {
    invalid();
  }
  return document;
}

/**
 * The event of a tenant action, exact keys. `tenant-bootstrap`: `action`, `tenantId` (`default`),
 * `layout` (`issuerOrigin`, `loginUiOrigin`: HTTPS origins), `tokenFamilyId` (one valid token
 * family id) and optionally `regionShard` (a region shard document, version 2, with a valid
 * residency). `tenant-enable` and `tenant-status`: `action` and `tenantId`.
 */
export function parseTenantBootstrapActionInput(
  event: Record<string, unknown>
): TenantBootstrapActionInput {
  if (event.tenantId !== TENANT_ID) invalid();
  if (event.action === 'tenant-enable' || event.action === 'tenant-status') {
    exactKeys(event, ['action', 'tenantId']);
    return { action: event.action, tenantId: TENANT_ID };
  }
  if (event.action !== 'tenant-bootstrap') invalid();
  exactKeys(event, ['action', 'tenantId', 'layout', 'tokenFamilyId'], ['regionShard']);
  if (!plainObject(event.layout)) invalid();
  exactKeys(event.layout, ['issuerOrigin', 'loginUiOrigin']);
  const tokenFamilyId = event.tokenFamilyId;
  if (typeof tokenFamilyId !== 'string') invalid();
  try {
    const family = tokenFamilyIds({ AUTHRIM_TOKEN_FAMILY_ID: tokenFamilyId });
    if (family.kind !== 'configured' || family.ids.length !== 1) invalid();
  } catch {
    invalid();
  }
  return {
    action: 'tenant-bootstrap',
    tenantId: TENANT_ID,
    layout: {
      issuerOrigin: httpsOrigin(event.layout.issuerOrigin),
      loginUiOrigin: httpsOrigin(event.layout.loginUiOrigin),
    },
    tokenFamilyId,
    ...(event.regionShard !== undefined
      ? { regionShard: regionShardInput(event.regionShard) }
      : {}),
  };
}

export interface TenantBootstrapContext extends TenantBootstrapWriteContext {
  /** The job's KMS data key port (sealing new signing-key state). */
  signingKeyDataKeys: KeyStateDataKeyPort;
  /** Re-apply the rights of the tenant runtime's roles. */
  reapplyReaderGrants(this: void): Promise<void>;
  /** The tenant runtime's readiness for `deployment`; throws a TenantReadinessError. */
  assertTenantReady(this: void, deployment: TenantRuntimeBootstrapDeployment): Promise<void>;
}

export interface TenantBootstrapResult {
  tenantId: string;
  phase: TenantRuntimeBootstrapPhase;
  changed: {
    phase: boolean;
    signingKeys: boolean;
    /** Whether a sign-in secret the key state lacked was written. */
    tenantSecrets: boolean;
    settings: string[];
    loginClient: boolean;
    approvedOrigin: boolean;
    loginFlow: boolean;
    signUpFlow: boolean;
    regionShard: boolean;
  };
}

async function readPhase(
  context: TenantBootstrapContext
): Promise<TenantRuntimeBootstrapPhaseRow | null> {
  try {
    return await readTenantRuntimeBootstrapPhase(context.adminOwner, context.tenantId);
  } catch (error) {
    if (error instanceof Error && error.message === TENANT_RUNTIME_BOOTSTRAP_INVALID)
      throw new TenantBootstrapError('aws_tenant_bootstrap_state_invalid');
    throw error;
  }
}

function recordedDeployment(row: TenantRuntimeBootstrapPhaseRow): TenantRuntimeBootstrapDeployment {
  // Every row this job writes records it; one without it was not written here.
  if (!row.value.deployment) throw new TenantBootstrapError('aws_tenant_bootstrap_state_invalid');
  return row.value.deployment;
}

/** One phase write (CAS on what was read) with its admin audit record. */
async function writePhase(
  context: TenantBootstrapContext,
  row: TenantRuntimeBootstrapPhaseRow | null,
  phase: TenantRuntimeBootstrapPhase,
  deployment: TenantRuntimeBootstrapDeployment
): Promise<void> {
  const now = context.now();
  const preparedAt = phase === 'bootstrapping' ? undefined : (row?.value.preparedAt ?? now);
  try {
    await commitTenantRuntimeBootstrapWrites(context.adminOwner, {
      writes: [
        tenantRuntimeBootstrapPhaseWriteStatement({
          tenantId: context.tenantId,
          phase,
          value: {
            formatVersion: 1,
            surfaceStage: row?.value.surfaceStage ?? AWS_RUNTIME_STAGE,
            ...(preparedAt !== undefined ? { preparedAt } : {}),
            ...(phase === 'enabled' ? { enabledAt: now } : {}),
            deployment,
          },
          now,
          expectedVersion: row?.version ?? null,
        }),
      ],
      companions: await adminAuditStatements(context, {
        action: `tenant_runtime.phase.${phase}`,
        resourceType: 'tenant_runtime',
        resourceId: context.tenantId,
        metadata: {
          tenant_id: context.tenantId,
          previous_phase: row?.phase ?? null,
          phase,
        },
        severity: phase === 'enabled' ? 'warn' : 'info',
      }),
    });
  } catch (error) {
    if (isTenantRuntimeBootstrapConflict(error))
      throw new TenantBootstrapError('aws_tenant_bootstrap_conflict');
    throw error;
  }
}

function sameDeployment(
  left: TenantRuntimeBootstrapDeployment,
  right: TenantRuntimeBootstrapDeployment
): boolean {
  return (
    left.issuerOrigin === right.issuerOrigin &&
    left.loginUiOrigin === right.loginUiOrigin &&
    left.tokenFamilyId === right.tokenFamilyId
  );
}

export async function tenantBootstrap(
  context: TenantBootstrapContext,
  input: Extract<TenantBootstrapActionInput, { action: 'tenant-bootstrap' }>
): Promise<TenantBootstrapResult> {
  const deployment: TenantRuntimeBootstrapDeployment = {
    issuerOrigin: input.layout.issuerOrigin,
    loginUiOrigin: input.layout.loginUiOrigin,
    tokenFamilyId: input.tokenFamilyId,
  };
  let row = await readPhase(context);
  let phaseChanged = false;
  if (row) {
    if (!sameDeployment(recordedDeployment(row), deployment))
      throw new TenantBootstrapError('aws_tenant_layout_immutable');
  } else {
    // Recorded before anything else is written: no row of another layout is ever left behind.
    await writePhase(context, null, 'bootstrapping', deployment);
    phaseChanged = true;
    row = await readPhase(context);
    if (!row) throw new TenantBootstrapError('aws_tenant_bootstrap_state_invalid');
  }
  const keys = await initializeSigningKeys({
    adapter: context.coreOwner,
    dataKeys: context.signingKeyDataKeys,
    tenantId: context.tenantId,
    now: context.now(),
  });
  const secrets = await initializeTenantSecrets({
    adapter: context.coreOwner,
    dataKeys: context.signingKeyDataKeys,
    tenantId: context.tenantId,
    now: context.now(),
  });
  const settings = await writeTenantRuntimeSettings(context);
  const login = await writeTenantLoginClient(context, deployment.loginUiOrigin);
  const loginFlow = await writeTenantPasskeyLoginFlow(context);
  const signUpFlow = await writeTenantSignUpFlow(context);
  const regionShard = await writeTenantRegionShard(context, input.regionShard);
  await context.reapplyReaderGrants();
  await context.assertTenantReady(deployment);
  if (row.phase === 'bootstrapping') {
    await writePhase(context, row, 'prepared', deployment);
    phaseChanged = true;
  }
  return {
    tenantId: context.tenantId,
    phase: row.phase === 'bootstrapping' ? 'prepared' : row.phase,
    changed: {
      phase: phaseChanged,
      signingKeys: keys.changed,
      tenantSecrets: secrets.changed,
      settings,
      loginClient: login.loginClient,
      approvedOrigin: login.approvedOrigin,
      loginFlow,
      signUpFlow,
      regionShard,
    },
  };
}

export async function tenantEnable(
  context: TenantBootstrapContext
): Promise<{ tenantId: string; phase: 'enabled'; changed: boolean }> {
  const row = await readPhase(context);
  if (!row || row.phase === 'bootstrapping')
    throw new TenantBootstrapError('aws_tenant_bootstrap_incomplete');
  if (row.phase === 'enabled')
    return { tenantId: context.tenantId, phase: 'enabled', changed: false };
  const deployment = recordedDeployment(row);
  await context.assertTenantReady(deployment);
  await writePhase(context, row, 'enabled', deployment);
  return { tenantId: context.tenantId, phase: 'enabled', changed: true };
}

export async function tenantStatus(
  context: TenantBootstrapContext
): Promise<{ tenantId: string; phase: TenantRuntimeBootstrapPhase; readiness: string }> {
  const row = await readPhase(context);
  if (!row)
    return {
      tenantId: context.tenantId,
      phase: 'bootstrapping',
      readiness: 'aws_tenant_bootstrap_incomplete',
    };
  let readiness = 'ready';
  try {
    await context.assertTenantReady(recordedDeployment(row));
  } catch (error) {
    readiness =
      error instanceof TenantReadinessError || error instanceof TenantBootstrapError
        ? error.code
        : 'aws_tenant_readiness_failed';
  }
  return { tenantId: context.tenantId, phase: row.phase, readiness };
}

export function runTenantBootstrapAction(
  context: TenantBootstrapContext,
  input: TenantBootstrapActionInput
): Promise<unknown> {
  if (input.action === 'tenant-bootstrap') return tenantBootstrap(context, input);
  if (input.action === 'tenant-enable') return tenantEnable(context);
  return tenantStatus(context);
}

/**
 * The stable code of a failed tenant action the handler may report, or undefined for an error
 * whose message must not leave the job (SDK and SQL errors may carry secret material).
 */
export function tenantBootstrapFailureCode(error: unknown): string | undefined {
  const code =
    error instanceof TenantBootstrapError || error instanceof TenantReadinessError
      ? error.code
      : undefined;
  return code !== undefined && /^[a-z][a-z0-9_]{1,80}$/u.test(code) ? code : undefined;
}

// ---------------------------------------------------------------------------------------------
// The job's own connections.

/**
 * A DatabaseAdapter on one connection string with the maintenance client's timeouts, TLS
 * confirmed by the server, and int8 read as numbers (as the serving runtime reads them).
 */
export function createTenantMaintenanceAdapter(connectionString: string): PostgresAdapter {
  const types = createAwsAdminTypeParsers();
  return new PostgresAdapter({
    connectionString,
    clientFactory: async (url) => {
      const client = new Client({
        connectionString: url,
        connectionTimeoutMillis: 10_000,
        query_timeout: 120_000,
        types,
      });
      await client.connect();
      try {
        await assertMaintenanceTls({
          connect: async () => undefined,
          query: (sql, values) => client.query(sql, values),
          end: () => client.end(),
        });
      } catch (error) {
        await client.end().catch(() => undefined);
        throw error;
      }
      return {
        async query<T = unknown>(sql: string, params?: unknown[]) {
          const result = await client.query(sql, params);
          return { rows: result.rows as T[], rowCount: result.rowCount ?? result.rows.length };
        },
        end: () => client.end(),
      };
    },
  });
}

/** Run `statements` in one transaction on the owner connection `connectionString`. */
async function inOwnerTransaction(
  connectionString: string,
  statements: readonly string[]
): Promise<void> {
  const client = createMaintenanceSqlClient(connectionString);
  await client.connect();
  try {
    await assertMaintenanceTls(client);
    await client.query('BEGIN');
    try {
      for (const sql of statements) await client.query(sql);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  } finally {
    await client.end();
  }
}

/**
 * The admin audit log store's environment as the Admin API composes it (admin/admin-env.ts): the
 * store's fields, the Admin database (`DB_ADMIN`) and the Core database's tenant directory (`DB`,
 * whose `tenants` row names the tenant's log key).
 */
export function tenantAdminAuditLogEnv(
  store: AwsAdminAuditLogStore,
  databases: { adminOwner: DatabaseAdapter; coreOwner: DatabaseAdapter }
): LogIcebergRuntimeEnv {
  return {
    ...awsAdminAuditLogStoreEnv(store),
    DB: databases.coreOwner,
    DB_ADMIN: databases.adminOwner,
  };
}

export interface OpenTenantBootstrapInput {
  tenantId: string;
  /** Owner connection strings (`<prefix>_core`, `<prefix>_admin`, `<prefix>_pii`, `<prefix>_lookup`). */
  coreOwnerUrl: string;
  adminOwnerUrl: string;
  piiOwnerUrl: string;
  lookupOwnerUrl: string;
  readers: MaintenanceTenantRuntimeReaders;
  runtime: Pick<AwsSamlDeploymentSecrets, 'stateDatabaseUrl' | 'flowHmacSecret' | 'lookupReadKeys'>;
  adminAuditLogStore: AwsAdminAuditLogStore;
  /** The job's KMS client and the signing-key KMS key. */
  kmsClient?: KmsKeyStateClient;
  kmsKeyArn: string;
  /** Test seam: the data key port in place of KMS through `kmsClient`. */
  dataKeys?: AbortableKeyStateDataKeyPort;
  /** What the environment's serving runtime can do; the job itself does none of it. */
  signIn: AwsSignInCapabilities;
  /** Test seam: the readiness's grant check (default: the PostgreSQL catalogue check). */
  assertGrantsReady?: AwsTenantReadinessInput['assertGrantsReady'];
}

/**
 * The context of a tenant action over the job's own connections: the two owners for writes, the
 * tenant runtime's roles and the state database for its readiness, and the job's
 * KMS client (data keys for sealing; the readiness opens key state through the same key, unwrap
 * only). `close` ends every connection opened.
 */
export function openTenantBootstrapContext(input: OpenTenantBootstrapInput): {
  context: TenantBootstrapContext;
  close(): Promise<void>;
} {
  // The Admin owner as the Admin API connects (int8 as numbers, every transaction bounded, which
  // the admin audit log store's write fences rely on); the Core owner as signing keys connect.
  const adminOwner = createAwsAdminDatabaseAdapter(input.adminOwnerUrl);
  const coreOwner = createMaintenanceCoreAdapter(input.coreOwnerUrl);
  const coreEndUser = createTenantMaintenanceAdapter(input.readers.coreEndUser.connectionString);
  const settingsReader = createTenantMaintenanceAdapter(
    input.readers.settingsReader.connectionString
  );
  const piiEndUser = createTenantMaintenanceAdapter(input.readers.piiEndUser.connectionString);
  const coreEndUserPublication = createTenantMaintenanceAdapter(
    input.readers.coreEndUserPublication.connectionString
  );
  const lookupEndUserPublication = createTenantMaintenanceAdapter(
    input.readers.lookupEndUserPublication.connectionString
  );
  const identityMappingReader = createTenantMaintenanceAdapter(
    input.readers.identityMappingReader.connectionString
  );
  const identityMappingReviewWriter = createTenantMaintenanceAdapter(
    input.readers.identityMappingReviewWriter.connectionString
  );
  const dataKeys =
    input.dataKeys ??
    createKmsKeyStateDataKeys({
      client: input.kmsClient ?? invalid(),
      keyId: input.kmsKeyArn,
    });
  let stateDb: ReturnType<typeof createMaintenanceSqlClient> | undefined;
  const openState = async () => {
    if (stateDb) return stateDb;
    const client = createMaintenanceSqlClient(input.runtime.stateDatabaseUrl);
    await client.connect();
    stateDb = client;
    await assertMaintenanceTls(client);
    return client;
  };
  const context: TenantBootstrapContext = {
    tenantId: input.tenantId,
    adminOwner,
    coreOwner,
    adminAuditLogEnv: tenantAdminAuditLogEnv(input.adminAuditLogStore, { adminOwner, coreOwner }),
    signingKeyDataKeys: dataKeys,
    now: () => Date.now(),
    reapplyReaderGrants: async () => {
      await inOwnerTransaction(
        input.coreOwnerUrl,
        tenantCoreEndUserGrantStatements(input.readers.coreEndUser.user)
      );
      await inOwnerTransaction(
        input.adminOwnerUrl,
        adminSettingsReaderGrantStatements(input.readers.settingsReader.user)
      );
      await inOwnerTransaction(
        input.piiOwnerUrl,
        tenantPiiEndUserGrantStatements(input.readers.piiEndUser.user)
      );
      await inOwnerTransaction(
        input.coreOwnerUrl,
        tenantCorePublicationGrantStatements(input.readers.coreEndUserPublication.user)
      );
      await inOwnerTransaction(
        input.lookupOwnerUrl,
        tenantLookupPublicationGrantStatements(input.readers.lookupEndUserPublication.user)
      );
      await inOwnerTransaction(
        input.adminOwnerUrl,
        adminIdentityMappingReaderGrantStatements(input.readers.identityMappingReader.user)
      );
      await inOwnerTransaction(
        input.adminOwnerUrl,
        adminIdentityMappingReviewWriterGrantStatements(
          input.readers.identityMappingReviewWriter.user
        )
      );
    },
    assertTenantReady: async (deployment) => {
      const state = await openState();
      await assertOwnerSideTenantReady({
        tenantId: input.tenantId,
        deployment,
        coreEndUserDb: coreEndUser,
        settingsReaderDb: settingsReader,
        piiEndUserDb: piiEndUser,
        coreEndUserPublicationDb: coreEndUserPublication,
        lookupEndUserPublicationDb: lookupEndUserPublication,
        identityMappingReaderDb: identityMappingReader,
        identityMappingReviewWriterDb: identityMappingReviewWriter,
        stateDb: state,
        dataKeys,
        kmsKeyArn: input.kmsKeyArn,
        flowHmacSecret: input.runtime.flowHmacSecret,
        lookupReadKeys: input.runtime.lookupReadKeys,
        signIn: input.signIn,
        ...(input.assertGrantsReady ? { assertGrantsReady: input.assertGrantsReady } : {}),
      });
    },
  };
  return {
    context,
    async close() {
      await Promise.allSettled([
        adminOwner.close(),
        coreOwner.close(),
        coreEndUser.close(),
        settingsReader.close(),
        piiEndUser.close(),
        coreEndUserPublication.close(),
        lookupEndUserPublication.close(),
        identityMappingReader.close(),
        identityMappingReviewWriter.close(),
        ...(stateDb ? [stateDb.end()] : []),
      ]);
    },
  };
}

function notInMaintenance(): Promise<never> {
  return Promise.reject(new Error('aws_sign_in_unavailable_in_maintenance'));
}

/**
 * The readiness asks only whether the serving runtime has these ports, so the job has stand-ins
 * for the ones it has: a call through one fails.
 */
function servingPortStandIns(signIn: AwsSignInCapabilities): Partial<Env> {
  return {
    ...(signIn.provisionsAccounts
      ? { ACCOUNT_PROVISIONER: notInMaintenance as unknown as Env['ACCOUNT_PROVISIONER'] }
      : {}),
    ...(signIn.reachesExternalProviders
      ? { EXTERNAL_IDP: { fetch: notInMaintenance } as unknown as Env['EXTERNAL_IDP'] }
      : {}),
  };
}

/**
 * The serving runtime's readiness check (tenant/tenant-readiness.ts) on the tenant Env built as
 * the serving runtime builds it (tenant/fresh-tenant-env.ts), over the given connections: the
 * tenant runtime's roles, the state database and the KMS data key port (used to unwrap only).
 */
export async function assertOwnerSideTenantReady(input: {
  tenantId: string;
  deployment: TenantRuntimeBootstrapDeployment;
  coreEndUserDb: DatabaseAdapter;
  settingsReaderDb: DatabaseAdapter;
  piiEndUserDb: DatabaseAdapter;
  coreEndUserPublicationDb: DatabaseAdapter;
  lookupEndUserPublicationDb: DatabaseAdapter;
  identityMappingReaderDb: DatabaseAdapter;
  identityMappingReviewWriterDb: DatabaseAdapter;
  stateDb: Parameters<typeof assertAwsRuntimeSchemaReady>[0];
  dataKeys: Parameters<typeof createAwsFreshTenantEnv>[0]['dataKeys'];
  kmsKeyArn: string;
  flowHmacSecret: string;
  lookupReadKeys: AwsSamlDeploymentSecrets['lookupReadKeys'];
  signIn: AwsSignInCapabilities;
  assertGrantsReady?: AwsTenantReadinessInput['assertGrantsReady'];
}): Promise<void> {
  if (input.tenantId !== TENANT_ID) throw new TenantBootstrapError('aws_tenant_bootstrap_invalid');
  const stores = createAwsStateStores({ backend: 'postgresql', db: input.stateDb });
  const assertStateReady = () => assertAwsRuntimeSchemaReady(input.stateDb);
  const { env, kmsProbe } = createAwsFreshTenantEnv({
    manifest: {
      tenantId: TENANT_ID,
      issuerOrigin: input.deployment.issuerOrigin,
      loginUiOrigin: input.deployment.loginUiOrigin,
      tokenFamilyId: input.deployment.tokenFamilyId,
      keyState: { kmsKeyArn: input.kmsKeyArn },
      stage: AWS_RUNTIME_STAGE,
    },
    // Read by nothing the readiness checks.
    environmentName: 'maintenance',
    coreEndUserDb: input.coreEndUserDb,
    settingsReaderDb: input.settingsReaderDb,
    piiEndUserDb: input.piiEndUserDb,
    coreEndUserPublicationDb: input.coreEndUserPublicationDb,
    lookupEndUserPublicationDb: input.lookupEndUserPublicationDb,
    identityMappingReaderDb: input.identityMappingReaderDb,
    identityMappingReviewWriterDb: input.identityMappingReviewWriterDb,
    stateStores: stores,
    audit: createPostgresAuditRuntimePorts(input.stateDb, [TENANT_ID]),
    assertStateReady,
    lookupReadKeys: input.lookupReadKeys,
    dataKeys: input.dataKeys,
    flowHmacSecret: input.flowHmacSecret,
    // Every check reads afresh.
    options: { configCacheTtlMs: 0, keyStateCacheTtlMs: 0, kmsProbeSuccessTtlMs: 0 },
  });
  await assertAwsFreshTenantReady({
    tenantId: TENANT_ID,
    env: { ...env, ...servingPortStandIns(input.signIn) },
    coreEndUserDb: input.coreEndUserDb,
    settingsReaderDb: input.settingsReaderDb,
    piiEndUserDb: input.piiEndUserDb,
    coreEndUserPublicationDb: input.coreEndUserPublicationDb,
    lookupEndUserPublicationDb: input.lookupEndUserPublicationDb,
    identityMappingReaderDb: input.identityMappingReaderDb,
    identityMappingReviewWriterDb: input.identityMappingReviewWriterDb,
    loginUiOrigin: input.deployment.loginUiOrigin,
    assertStateReady,
    kmsProbe,
    ...(input.assertGrantsReady ? { assertGrantsReady: input.assertGrantsReady } : {}),
  });
}
