import {
  awsRuntimeUiConfigurationEvidence,
  type AwsRuntimeUiConfig,
} from '../ui/runtime-ui-config';
/** Reconstruct a published SAML IdP after a Lambda cold start without importing rows again. */
import { Client, Pool, types as pgTypes, type ClientConfig } from 'pg';
import { PostgresAdapter } from '@authrim/ar-lib-core';
import { createPostgresSafeInt8TypeParsers } from '@authrim/ar-lib-core/db/postgres-types';
import { withReplicationSqlQueries } from '@authrim/ar-lib-core/services/deployment-replication/write-effects';
import type { LookupBlindIndexKey } from '@authrim/ar-lib-core/services/lookup-directory/blind-index';
import { logDatabaseConnectionLost } from '../logging/diagnostics';
import { createPostgresAuditRuntimePorts } from '../storage/postgres-audit';
import { assertAwsRuntimeSchemaReady } from '../import/aws-schema-bootstrap';
import {
  openVerifiedTenantBackupV2,
  type OpenVerifiedTenantBackupV2Input,
} from '../import/backup-reader';
import {
  type PostgresFamilyRestoreReceipt,
  validatePostgresFamilyStagingReceiptRow,
} from '../import/postgres-restore';
import {
  assertAwsRestoreActivationReady,
  type AwsRestoreActivationEvidence,
} from '../import/restore-coordinator';
import { readVerifiedAwsSamlSupplement, restoreEvidenceDigest } from '../import/restore-evidence';
import { deriveAwsStateSourceExpectations } from '../import/restore-offline';
import { assembleAwsSamlTenantFromBackup } from '../import/runtime-assembly';
import type { AwsAuthStateConfig } from '../storage/auth-state-config';
import {
  awsAuthStateConfigurationEvidence,
  selectAwsAuthState,
  type AwsAuthStateDependencies,
  type AwsSelectedAuthStateEvidence,
} from '../import/selected-auth-state';
import type { AwsTenantRuntime } from '../http-runtime';
import type { AwsAdminApiConfig } from '../admin/admin-api-config';
import { verifyActivatedDatabaseRows } from './live-database-verification';

export interface LoadActivatedAwsSamlTenantInput {
  /** Trusted, independently pinned AUTHRIM2 receipt and local ciphertext files. */
  backup: OpenVerifiedTenantBackupV2Input;
  supplement: { path: string; expectedSha256: string };
  /** Trusted activation receipt, supplied from operator configuration, not from state DB alone. */
  evidence: AwsRestoreActivationEvidence;
  core: { connectionString: string; targetId: string; bindingRefs: readonly string[] };
  pii: { connectionString: string; targetId: string; bindingRefs: readonly string[] };
  state: { connectionString: string };
  authState?: AwsAuthStateConfig;
  environmentName: string;
  destinationUi?: AwsRuntimeUiConfig;
  spEntityIds: readonly string[];
  allocationScope: 'shared_pool' | 'tenant_exclusive';
  awsFlowRuntimeHmacSecret: string;
  awsLookupReadKeys: readonly LookupBlindIndexKey[];
  /**
   * The deployment's Admin API opt-in with its secrets. Deployment configuration like
   * replicationWriter, so not part of the activation evidence. Absent means no Admin API.
   */
  adminApi?: {
    config: AwsAdminApiConfig;
    adminDatabaseUrl: string;
    /** The admin console's SELECT-only Core and PII roles; never the owner URLs above. */
    adminCoreDatabaseUrl: string;
    adminPiiDatabaseUrl: string;
    loggingCursorHmacSecret: string;
  };
}

export interface LoadActivatedAwsSamlTenantOptions {
  /**
   * 'full' (default): the tenant's full readiness, SAML login included, must pass. Every
   * verification, rehearsal and evidence caller relies on that and must keep the default.
   * 'serving': set only by the Lambda serving entries. For a tenant with an Admin API the load
   * requires the admin readiness only, and the serving entry then checks the tenant's own
   * readiness (serving-startup-readiness.ts). Without an Admin API it is the same as 'full'.
   */
  startupReadiness?: 'full' | 'serving';
}

function invalid(): never {
  throw new Error('aws_activated_runtime_load_invalid');
}

/** `types` is for connections that need their own type parsers; the default leaves pg untouched. */
export function boundedClient(connectionString: string, types?: ClientConfig['types']): Client {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 5_000,
    ...(types ? { types } : {}),
  });
  client.on('error', logDatabaseConnectionLost('role'));
  return withReplicationSqlQueries(client);
}

async function adapterClient(connectionString: string) {
  const client = boundedClient(
    connectionString,
    typeof pgTypes?.getTypeParser === 'function'
      ? createPostgresSafeInt8TypeParsers(pgTypes)
      : undefined
  );
  await client.connect();
  return {
    async query<T = unknown>(sql: string, params?: unknown[]) {
      const result = await client.query(sql, params);
      return { rows: result.rows as T[], rowCount: result.rowCount ?? result.rows.length };
    },
    end: () => client.end(),
    on: (event: 'error', listener: (error: unknown) => void) => client.on(event, listener),
  };
}

async function databaseIdentity(connectionString: string): Promise<string> {
  const client = boundedClient(connectionString);
  await client.connect();
  try {
    const result = await client.query<{ identity: string; schema: string }>(
      `SELECT json_build_array(current_database(), inet_server_addr(), inet_server_port())::text AS identity,
              current_schema() AS schema`
    );
    if (result.rows.length !== 1 || result.rows[0].schema !== 'public') invalid();
    return result.rows[0].identity;
  } finally {
    await client.end();
  }
}

function bindings(refs: readonly string[], db: PostgresAdapter): Record<string, PostgresAdapter> {
  const isArray = (value: unknown): boolean => Array.isArray(value);
  if (
    !isArray(refs) ||
    refs.length === 0 ||
    new Set(refs).size !== refs.length ||
    refs.some((ref) => !ref || typeof ref !== 'string')
  )
    invalid();
  return Object.fromEntries(refs.map((ref) => [ref, db]));
}

function sameManifest(
  manifest: Awaited<ReturnType<typeof openVerifiedTenantBackupV2>>['manifest'],
  evidence: AwsRestoreActivationEvidence
): void {
  if (
    manifest.source.tenantId !== evidence.tenantId ||
    manifest.source.issuer !== evidence.issuer ||
    manifest.bundleId !== evidence.bundleId ||
    manifest.snapshotId !== evidence.snapshotId ||
    manifest.inventoryDigestSha256 !== evidence.inventoryDigestSha256 ||
    manifest.boundaryUnixMs !== evidence.boundaryUnixMs
  )
    invalid();
}

function assertReceipt(
  receipt: PostgresFamilyRestoreReceipt | null,
  family: 'core' | 'pii',
  evidence: AwsRestoreActivationEvidence,
  expectedSha256: string
): asserts receipt is PostgresFamilyRestoreReceipt {
  if (
    !receipt ||
    receipt.status !== 'committed_staging' ||
    receipt.family !== family ||
    receipt.targetId !== (family === 'core' ? evidence.coreTargetId : evidence.piiTargetId) ||
    receipt.tenantId !== evidence.tenantId ||
    receipt.bundleId !== evidence.bundleId ||
    receipt.snapshotId !== evidence.snapshotId ||
    receipt.inventoryDigestSha256 !== evidence.inventoryDigestSha256 ||
    restoreEvidenceDigest(receipt) !== expectedSha256
  )
    invalid();
}

async function load(
  input: LoadActivatedAwsSamlTenantInput,
  dependencies: AwsAuthStateDependencies,
  options: LoadActivatedAwsSamlTenantOptions
): Promise<{
  runtime: AwsTenantRuntime;
  authState: AwsSelectedAuthStateEvidence;
  close(): Promise<void>;
}> {
  const plan = structuredClone({ ...input, backup: { ...input.backup, signal: undefined } });
  const evidence = structuredClone(plan.evidence);
  if (
    evidence.coreTargetId !== plan.core.targetId ||
    evidence.piiTargetId !== plan.pii.targetId ||
    plan.backup.maxSnapshotAgeMs !== evidence.maxSnapshotAgeMs ||
    restoreEvidenceDigest(plan.backup.receipt) !== evidence.backupReceiptSha256 ||
    plan.supplement.expectedSha256 !== evidence.supplementFileSha256 ||
    restoreEvidenceDigest({
      environmentName: plan.environmentName,
      spEntityIds: plan.spEntityIds,
      allocationScope: plan.allocationScope,
      coreBindingRefs: plan.core.bindingRefs,
      piiBindingRefs: plan.pii.bindingRefs,
      awsLookupReadKeys: plan.awsLookupReadKeys,
      awsFlowRuntimeHmacSecret: plan.awsFlowRuntimeHmacSecret,
      ...awsRuntimeUiConfigurationEvidence(plan.destinationUi),
      ...awsAuthStateConfigurationEvidence(plan.authState, evidence.restoreId),
    }) !== evidence.configurationSha256
  )
    invalid();

  // The source's age was judged at activation. Recheck at that same boundary on every
  // cold start, not at the present time after a healthy DR runtime has run for days.
  const backup = await openVerifiedTenantBackupV2({
    ...plan.backup,
    signal: input.backup.signal,
    nowMs: evidence.activatedAtMs,
  });
  const cleanup: Array<() => Promise<void>> = [];
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await Promise.allSettled(cleanup.map((release) => release()));
  };
  try {
    sameManifest(backup.manifest, evidence);
    const supplement = await readVerifiedAwsSamlSupplement({
      ...plan.supplement,
      manifest: backup.manifest,
    });
    const targets = await Promise.all(
      [plan.core.connectionString, plan.pii.connectionString, plan.state.connectionString].map(
        databaseIdentity
      )
    );
    if (new Set(targets).size !== 3) invalid();
    const statePool = new Pool({
      connectionString: plan.state.connectionString,
      max: 2,
      connectionTimeoutMillis: 5_000,
    });
    statePool.on('error', logDatabaseConnectionLost('state'));
    const stateDb = withReplicationSqlQueries(statePool);
    cleanup.push(() => stateDb.end());
    const authenticationState = selectAwsAuthState(
      {
        manifest: backup.manifest,
        supplement: supplement.state,
        expected: await deriveAwsStateSourceExpectations(backup),
        authState: plan.authState,
        restoreId: evidence.restoreId,
        stateDb,
      },
      dependencies
    );
    cleanup.push(authenticationState.close);
    const state = authenticationState.receipt;
    if (restoreEvidenceDigest(state) !== evidence.stateReceiptSha256) invalid();
    const coreDb = new PostgresAdapter({
      connectionString: plan.core.connectionString,
      clientFactory: adapterClient,
      statementConsentClientFactory: adapterClient,
    });
    cleanup.push(() => coreDb.close());
    const piiDb = new PostgresAdapter({
      connectionString: plan.pii.connectionString,
      clientFactory: adapterClient,
      statementConsentClientFactory: adapterClient,
    });
    cleanup.push(() => piiDb.close());
    await assertAwsRuntimeSchemaReady(stateDb);
    const readFamilyReceipts = async () => {
      const [coreRow, piiRow] = await Promise.all([
        coreDb.queryOne(
          `SELECT target_id,tenant_id,family,receipt_json FROM authrim_aws_import_staging
           WHERE target_id = ?`,
          [plan.core.targetId]
        ),
        piiDb.queryOne(
          `SELECT target_id,tenant_id,family,receipt_json FROM authrim_aws_import_staging
           WHERE target_id = ?`,
          [plan.pii.targetId]
        ),
      ]);
      const core = validatePostgresFamilyStagingReceiptRow(coreRow, plan.core.targetId);
      const pii = validatePostgresFamilyStagingReceiptRow(piiRow, plan.pii.targetId);
      assertReceipt(core, 'core', evidence, evidence.coreReceiptSha256);
      assertReceipt(pii, 'pii', evidence, evidence.piiReceiptSha256);
      return { core, pii };
    };
    const assertSnapshotReady = () =>
      assertAwsRestoreActivationReady({
        stateDb,
        evidence,
        assertCommittedTargets: async () => {
          await readFamilyReceipts();
          await authenticationState.bound.assertReady();
        },
      });
    await assertSnapshotReady();
    const { core, pii } = await readFamilyReceipts();
    await authenticationState.assertLive();
    await verifyActivatedDatabaseRows({
      backup,
      core: plan.core,
      pii: plan.pii,
      stateDb,
      activatedAtMs: evidence.activatedAtMs,
      readPasskeyCounters: authenticationState.readPasskeyCounters,
    });
    const runtime = await assembleAwsSamlTenantFromBackup({
      backup,
      supplement,
      restored: {
        metadataCoreDb: coreDb,
        accountCoreByBindingRef: bindings(plan.core.bindingRefs, coreDb),
        accountPiiByBindingRef: bindings(plan.pii.bindingRefs, piiDb),
        stateDb,
        authenticationState: authenticationState.bound,
        committed: { core, pii, state },
      },
      environmentName: plan.environmentName,
      spEntityIds: plan.spEntityIds,
      allocationScope: plan.allocationScope,
      auditPorts: createPostgresAuditRuntimePorts(stateDb, [evidence.tenantId]),
      awsFlowRuntimeHmacSecret: plan.awsFlowRuntimeHmacSecret,
      ...awsRuntimeUiConfigurationEvidence(plan.destinationUi),
      awsLookupReadKeys: plan.awsLookupReadKeys,
      assertSnapshotReady,
      ...(plan.adminApi === undefined ? {} : { adminApi: plan.adminApi }),
    });
    // The admin connections (opened on first admin use) close with the tenant's own.
    const admin = runtime.admin;
    if (admin) cleanup.push(() => admin.close());
    if (admin && options.startupReadiness === 'serving') await admin.assertReady();
    else await runtime.assertReady();
    await backup.close();
    return { runtime, authState: authenticationState.evidence, close };
  } catch {
    await close();
    throw new Error('aws_activated_runtime_load_invalid');
  } finally {
    await backup.close().catch(() => undefined);
  }
}

/** No source import, bootstrap, or activation marker mutation occurs on this path. */
export async function loadActivatedAwsSamlTenant(
  input: LoadActivatedAwsSamlTenantInput,
  dependencies: AwsAuthStateDependencies = {},
  options: LoadActivatedAwsSamlTenantOptions = {}
) {
  try {
    return await load(input, dependencies, options);
  } catch {
    throw new Error('aws_activated_runtime_load_failed');
  }
}
