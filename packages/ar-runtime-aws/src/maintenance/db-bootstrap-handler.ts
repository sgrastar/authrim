import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GetSecretValueCommand,
  PutSecretValueCommand,
  ResourceNotFoundException,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { KMSClient } from '@aws-sdk/client-kms';
import { createAwsSamlRuntime } from '../http-runtime';
import {
  restoreOfflineAwsSamlTenant,
  type RestoreOfflineAwsSamlTenantInput,
} from '../import/restore-offline';
import { canonicalRestoreJson, restoreEvidenceDigest } from '../import/restore-evidence';
import type { AwsRestoreActivationEvidence } from '../import/restore-coordinator';
import { createAwsSdkAssetReader, type AwsAssetReader } from '../startup/aws-assets';
import {
  parseAwsSamlDeploymentSecrets,
  type AwsSamlDeploymentSecrets,
  type AwsS3ObjectPin,
} from '../startup/deployment-config';
import { PLATFORM_TENANT_ID } from '../admin/admin-setup-state';
import { generateAwsAdminAuditLogStore } from '../admin/admin-audit-store';
import { loadActivatedAwsSamlTenant } from '../startup/load-activated-tenant';
import { runSyntheticAwsAuthenticationRehearsal } from './authentication-rehearsal';
import { prepareBrowserSp } from './prepare-browser-sp';
import { readBrowserRehearsalSnapshot } from './browser-rehearsal-snapshot';
import { readCommittedMaintenanceActivation } from './inspect-restore';
import {
  adminSetupStatus,
  closeAdminSetup,
  issueAdminSetup,
  parseIssueAdminSetupInput,
  type IssueAdminSetupInput,
} from './admin-setup';
import {
  createMaintenanceCoreAdapter,
  initializeSigningKeys,
  parseSigningKeyActionInput,
  rotateSigningKeys,
  SIGNING_KEY_ACTIONS,
  SigningKeyMaintenanceError,
  signingKeyFailureName,
  type SigningKeyActionInput,
} from './signing-keys';
import { createKmsKeyStateDataKeys, KMS_KEY_ARN } from '../keys/kms-data-keys';
import {
  openTenantBootstrapContext,
  parseTenantBootstrapActionInput,
  runTenantBootstrapAction,
  TENANT_BOOTSTRAP_ACTIONS,
  TenantBootstrapError,
  tenantBootstrapFailureCode,
  type TenantBootstrapActionInput,
} from './tenant-bootstrap';
import {
  countLegacyAuditSessionIds,
  repairLegacyAuditSessionIds,
} from '../storage/repair-audit-session-ids';
import { servingSignInCapabilities } from './serving-sign-in';
import { normalizeAwsRuntimeUiConfig, type AwsRuntimeUiConfig } from '../ui/runtime-ui-config';
import { normalizeAwsAuthStateConfig, type AwsAuthStateConfig } from '../storage/auth-state-config';
import {
  countMaintenanceRows,
  createMaintenanceSqlClient,
  assertMaintenanceTls,
  DATABASE_FAMILIES,
  initializeMaintenanceDatabases,
  inspectMaintenanceTargets,
  loadMaintenanceMigrations,
  maintenanceDatabaseUrl,
  withMaintenanceLock,
  ADMIN_DATABASE_PROFILES,
  ADMIN_READER_FAMILIES,
  MAINTENANCE_TASK_FAMILIES,
  MAINTENANCE_TASK_ROLE_SUFFIX,
  TENANT_MAPPING_READER_SUFFIX,
  TENANT_MAPPING_REVIEW_SUFFIX,
  type AdminDatabaseProfile,
  type MaintenanceAdminReaders,
  type MaintenanceDatabaseFamily,
  type MaintenanceDatabases,
  type MaintenanceMigrations,
  type MaintenanceReaderRole,
  type MaintenanceTaskRoles,
  type MaintenanceTenantRuntimeReaders,
  type MaintenanceRuntimeRole,
} from './database';

const HASH = /^[a-f0-9]{64}$/u;
/** The serving side's AWS_FRESH_ENVIRONMENT_KIND (deployment-config.ts); a test keeps them equal. */
export const MAINTENANCE_FRESH_ENVIRONMENT_KIND = 'fresh_environment';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const MAX_ASSET_BYTES = 256 * 1024 * 1024;
export interface MaintenanceConfiguration {
  region: string;
  host: string;
  port: number;
  masterSecretArn: string;
  configSecretArn: string;
  configSecretVersionId: string;
  runtimeSecretArn: string;
  browserSpSecretArn?: string;
  /** Opt-in for the separate Admin database; absent keeps the three-database bootstrap. */
  adminDatabase?: true;
  /** Rights of the Admin runtime role; set exactly when adminDatabase is, default read_only. */
  adminDatabaseProfile?: AdminDatabaseProfile;
  /**
   * Opt-in for the separate Control database (fresh environments only): its schema, and a runtime
   * role that may only read the release rollout fence's tables. Absent keeps the bootstrap as before.
   */
  controlDatabase?: true;
  /**
   * Opt-in for the admin audit log store (fresh environments with the Admin database only): the
   * first initialise generates its keys, storage generation and activation time into the runtime
   * secret (`adminAuditLogStore`), never again. Absent keeps the bootstrap as before.
   */
  adminAuditStore?: true;
  /**
   * The KMS key (a key ARN) that wraps the data keys of the sealed signing-key state
   * (`AUTHRIM_AWS_SIGNING_KEY_KMS_KEY_ARN`, fresh environments only). Absent: the signing-key
   * actions refuse with `aws_signing_keys_kms_key_not_configured`.
   */
  signingKeyKmsKeyArn?: string;
  /**
   * The environment has the relay external sign-in goes out through
   * (`AUTHRIM_AWS_EGRESS_RELAY=enabled`, fresh environments only). The tenant actions' readiness
   * then accepts external providers, as the serving function's does; the job never calls the relay.
   */
  egressRelay?: true;
  initializationId: string;
  databasePrefix: string;
  bucket: string;
  bucketOwner: string;
  assetPrefix: string;
  /**
   * Set (from `AUTHRIM_AWS_DEPLOYMENT_KIND=fresh_environment`) for a brand-new environment with no
   * restored backup: there is no fixture, the platform tenant `default` owns the runtime secret,
   * the Admin database family is required, and only FRESH_ENVIRONMENT_ACTIONS run.
   */
  freshEnvironment?: true;
  /** The pinned fixture; present exactly when `freshEnvironment` is not. */
  fixtureKey?: string;
  fixtureVersionId?: string;
  fixtureSha256?: string;
}
interface MaintenanceFixture {
  formatVersion: 1;
  manifest: { source: { tenantId: string; issuer: string } };
  backup: Omit<RestoreOfflineAwsSamlTenantInput['backup'], 'partPaths' | 'passphrase'> & {
    parts: AwsS3ObjectPin[];
  };
  supplement: AwsS3ObjectPin;
  restoreId: string;
  core: { targetId: string; bindingRefs: string[] };
  pii: { targetId: string; bindingRefs: string[] };
  environmentName: string;
  spEntityIds: string[];
  allocationScope: 'shared_pool' | 'tenant_exclusive';
  destinationUi?: AwsRuntimeUiConfig;
  authState?: AwsAuthStateConfig;
}
function invalid(): never {
  throw new Error('aws_maintenance_configuration_invalid');
}
function exactKeys(value: object, keys: string[]) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(',') !== keys.sort().join(',')
  )
    invalid();
}
export function parseMaintenanceConfiguration(
  environment: Readonly<Record<string, string | undefined>>
): MaintenanceConfiguration {
  const read = (key: string) => environment[`AUTHRIM_AWS_${key}`] || invalid();
  // An explicit switch, never inferred from a missing fixture: absent is the restored kind (the
  // original shape, unchanged); any other value is refused.
  const kind = environment.AUTHRIM_AWS_DEPLOYMENT_KIND;
  if (kind !== undefined && kind !== MAINTENANCE_FRESH_ENVIRONMENT_KIND) invalid();
  const fresh = kind === MAINTENANCE_FRESH_ENVIRONMENT_KIND;
  if (fresh) {
    // A fresh environment has no fixture and no browser rehearsal, and exists for the console:
    // the Admin database family (with its readers) is required. Every inconsistent combination
    // is refused rather than ignored.
    if (
      environment.AUTHRIM_AWS_FIXTURE_KEY !== undefined ||
      environment.AUTHRIM_AWS_FIXTURE_VERSION_ID !== undefined ||
      environment.AUTHRIM_AWS_FIXTURE_SHA256 !== undefined ||
      environment.AUTHRIM_AWS_BROWSER_SP_SECRET_ARN !== undefined ||
      environment.AUTHRIM_AWS_ADMIN_DATABASE !== 'enabled'
    )
      invalid();
  }
  const fixture = fresh
    ? { freshEnvironment: true as const }
    : {
        fixtureKey: read('FIXTURE_KEY'),
        fixtureVersionId: read('FIXTURE_VERSION_ID'),
        fixtureSha256: read('FIXTURE_SHA256'),
      };
  const value: MaintenanceConfiguration = {
    region: environment.AWS_REGION || invalid(),
    host: read('DB_HOST'),
    port: Number(read('DB_PORT')),
    masterSecretArn: read('MASTER_SECRET_ARN'),
    configSecretArn: read('JOB_CONFIG_SECRET_ARN'),
    configSecretVersionId: read('JOB_CONFIG_SECRET_VERSION_ID'),
    runtimeSecretArn: read('RUNTIME_SECRET_ARN'),
    ...(environment.AUTHRIM_AWS_BROWSER_SP_SECRET_ARN
      ? { browserSpSecretArn: environment.AUTHRIM_AWS_BROWSER_SP_SECRET_ARN }
      : {}),
    ...(environment.AUTHRIM_AWS_ADMIN_DATABASE
      ? {
          adminDatabase: true as const,
          adminDatabaseProfile: (environment.AUTHRIM_AWS_ADMIN_DATABASE_PROFILE ||
            'read_only') as AdminDatabaseProfile,
        }
      : {}),
    ...(environment.AUTHRIM_AWS_CONTROL_DATABASE ? { controlDatabase: true as const } : {}),
    ...(environment.AUTHRIM_AWS_ADMIN_AUDIT_STORE ? { adminAuditStore: true as const } : {}),
    ...(environment.AUTHRIM_AWS_SIGNING_KEY_KMS_KEY_ARN
      ? { signingKeyKmsKeyArn: environment.AUTHRIM_AWS_SIGNING_KEY_KMS_KEY_ARN }
      : {}),
    ...(environment.AUTHRIM_AWS_EGRESS_RELAY ? { egressRelay: true as const } : {}),
    initializationId: read('INITIALIZATION_ID'),
    databasePrefix: read('DATABASE_PREFIX'),
    bucket: read('ASSETS_BUCKET'),
    bucketOwner: read('BUCKET_OWNER'),
    assetPrefix: read('ASSET_PREFIX'),
    ...fixture,
  };
  if (
    !/^[a-z]{2}-[a-z]+-\d$/u.test(value.region) ||
    !/^\d{12}$/u.test(value.bucketOwner) ||
    !/^[a-z][a-z0-9_]{0,49}$/u.test(value.databasePrefix) ||
    !UUID.test(value.initializationId) ||
    !/^[a-z0-9.-]+\.rds\.amazonaws\.com$/u.test(value.host) ||
    value.port !== 5432 ||
    !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u.test(value.bucket) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_./-]*\/$/u.test(value.assetPrefix) ||
    value.assetPrefix.includes('..') ||
    (!fresh &&
      (!value.fixtureKey?.startsWith(value.assetPrefix) ||
        value.fixtureKey.includes('..') ||
        !HASH.test(value.fixtureSha256 ?? '') ||
        !value.fixtureVersionId ||
        value.fixtureVersionId === 'null')) ||
    !/^[A-Za-z0-9-]{32,64}$/u.test(value.configSecretVersionId) ||
    environment.NODE_EXTRA_CA_CERTS !== '/var/task/certs/rds-ca.pem' ||
    ![undefined, '', 'enabled'].includes(environment.AUTHRIM_AWS_ADMIN_DATABASE) ||
    ![undefined, '', ...ADMIN_DATABASE_PROFILES].includes(
      environment.AUTHRIM_AWS_ADMIN_DATABASE_PROFILE
    ) ||
    // A profile without the opt-in would be silently ignored.
    (!value.adminDatabase && Boolean(environment.AUTHRIM_AWS_ADMIN_DATABASE_PROFILE)) ||
    ![undefined, '', 'enabled'].includes(environment.AUTHRIM_AWS_CONTROL_DATABASE) ||
    // The Control database serves the fresh environment's Admin API only: a restored tenant has
    // no use for it, so the opt-in there is refused rather than provisioned for nothing.
    (value.controlDatabase && !fresh) ||
    ![undefined, '', 'enabled'].includes(environment.AUTHRIM_AWS_ADMIN_AUDIT_STORE) ||
    // The audit store's records live in the Admin database of a fresh environment.
    (value.adminAuditStore && (!fresh || !value.adminDatabase)) ||
    ![undefined, '', 'enabled'].includes(environment.AUTHRIM_AWS_EGRESS_RELAY) ||
    // Only a fresh environment serves external sign-in.
    (value.egressRelay && !fresh) ||
    // The settings, administration, directory, clients, users and tenants grants serve writes that commit
    // only with their audit record and pass the release rollout fence: both families must be there.
    ((value.adminDatabaseProfile === 'settings' ||
      value.adminDatabaseProfile === 'administration' ||
      value.adminDatabaseProfile === 'directory' ||
      value.adminDatabaseProfile === 'clients' ||
      value.adminDatabaseProfile === 'users' ||
      value.adminDatabaseProfile === 'tenants') &&
      (!value.adminAuditStore || !value.controlDatabase)) ||
    // The signing-key store serves the fresh environment's own tenant only, with a key of this
    // account and Region.
    (value.signingKeyKmsKeyArn !== undefined &&
      (!fresh ||
        !KMS_KEY_ARN.test(value.signingKeyKmsKeyArn) ||
        value.signingKeyKmsKeyArn.split(':')[3] !== value.region ||
        value.signingKeyKmsKeyArn.split(':')[4] !== value.bucketOwner))
  )
    invalid();
  const prefix = `arn:aws:secretsmanager:${value.region}:${value.bucketOwner}:secret:`;
  const arns = [value.masterSecretArn, value.configSecretArn, value.runtimeSecretArn];
  if (new Set(arns).size !== 3 || arns.some((arn) => !arn.startsWith(prefix) || arn.length > 2048))
    invalid();
  if (
    value.browserSpSecretArn &&
    (!value.browserSpSecretArn.startsWith(prefix) ||
      value.browserSpSecretArn.length > 2048 ||
      arns.includes(value.browserSpSecretArn) ||
      value.databasePrefix !== 'authrim_dr_browser' ||
      value.region !== 'ap-northeast-1')
  )
    invalid();
  return value;
}
const MAINTENANCE_ACTIONS = [
  'initialize',
  'restore',
  'inspect-restore',
  'verify',
  'authenticate',
  'prepare-browser-sp',
  'inspect-audit-session-ids',
  'repair-audit-session-ids',
  'issue-admin-setup',
  'close-admin-setup',
  'admin-setup-status',
  ...SIGNING_KEY_ACTIONS,
  'tenant-bootstrap',
  'tenant-enable',
  'tenant-status',
] as const;
export type MaintenanceAction = (typeof MAINTENANCE_ACTIONS)[number];
/** Actions on the Admin database family; refused unless the environment opted into it. */
const ADMIN_SETUP_ACTIONS: ReadonlySet<string> = new Set([
  'issue-admin-setup',
  'close-admin-setup',
  'admin-setup-status',
]);
/**
 * What a fresh environment (no fixture) may run: initialization, the first administrator's setup,
 * the signing-key actions and the state-only audit repair. Restore, inspection, verification,
 * authentication and browser SP preparation all read the fixture and are refused with a named
 * error.
 */
const FRESH_ENVIRONMENT_ACTIONS: ReadonlySet<string> = new Set([
  'initialize',
  'issue-admin-setup',
  'close-admin-setup',
  'admin-setup-status',
  ...SIGNING_KEY_ACTIONS,
  'inspect-audit-session-ids',
  'repair-audit-session-ids',
  ...TENANT_BOOTSTRAP_ACTIONS,
]);
/**
 * Actions that prepare, enable and report a fresh environment's tenant runtime
 * (tenant-bootstrap.ts): a fresh environment only (a restored tenant came ready with its restore),
 * with the Admin database, the admin audit log store and the signing-key KMS key configured.
 */
const TENANT_BOOTSTRAP_ACTION_SET: ReadonlySet<string> = new Set(TENANT_BOOTSTRAP_ACTIONS);
/**
 * Actions on the sealed signing-key state of the core database; a fresh environment only (a
 * restored tenant keeps the keys its restore brought), and only with the KMS key configured.
 */
const SIGNING_KEY_ACTION_SET: ReadonlySet<string> = new Set(SIGNING_KEY_ACTIONS);
/**
 * A fresh environment's job input secret: the Flow HMAC and Lookup read keys, and the CloudFront
 * origin-verify secret of its console host (the operator also gives that value to the console
 * stack's NoEcho parameter), and, for an environment that serves the login UI, the login UI's
 * proxy and origin-verify secrets (both or neither; a console-only environment has neither).
 * Nothing to decrypt, so no backup passphrase. Exact keys; anything else, a restored
 * environment's input secret included, is refused.
 */
const INGRESS_SECRET = /^[A-Za-z0-9_-]{43,128}$/u;
function freshEnvironmentSeed(raw: string): {
  awsFlowRuntimeHmacSecret: string;
  awsLookupReadKeys: AwsSamlDeploymentSecrets['lookupReadKeys'];
  awsAdminIngressVerifySecret: string;
  awsLoginUiProxySecret?: string;
  awsLoginUiOriginVerifySecret?: string;
} {
  const value = JSON.parse(raw) as {
    awsFlowRuntimeHmacSecret: string;
    awsLookupReadKeys: AwsSamlDeploymentSecrets['lookupReadKeys'];
    awsAdminIngressVerifySecret: string;
    awsLoginUiProxySecret?: unknown;
    awsLoginUiOriginVerifySecret?: unknown;
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const loginUi = Object.hasOwn(value, 'awsLoginUiProxySecret');
  if (loginUi !== Object.hasOwn(value, 'awsLoginUiOriginVerifySecret')) invalid();
  exactKeys(value, [
    'awsFlowRuntimeHmacSecret',
    'awsLookupReadKeys',
    'awsAdminIngressVerifySecret',
    ...(loginUi ? ['awsLoginUiProxySecret', 'awsLoginUiOriginVerifySecret'] : []),
  ]);
  if (
    typeof value.awsAdminIngressVerifySecret !== 'string' ||
    !INGRESS_SECRET.test(value.awsAdminIngressVerifySecret)
  )
    invalid();
  if (!loginUi) {
    return {
      awsFlowRuntimeHmacSecret: value.awsFlowRuntimeHmacSecret,
      awsLookupReadKeys: value.awsLookupReadKeys,
      awsAdminIngressVerifySecret: value.awsAdminIngressVerifySecret,
    };
  }
  const proxy = value.awsLoginUiProxySecret;
  const originVerify = value.awsLoginUiOriginVerifySecret;
  if (
    typeof proxy !== 'string' ||
    typeof originVerify !== 'string' ||
    !INGRESS_SECRET.test(proxy) ||
    !INGRESS_SECRET.test(originVerify) ||
    new Set([value.awsAdminIngressVerifySecret, proxy, originVerify]).size !== 3
  )
    invalid();
  return {
    awsFlowRuntimeHmacSecret: value.awsFlowRuntimeHmacSecret,
    awsLookupReadKeys: value.awsLookupReadKeys,
    awsAdminIngressVerifySecret: value.awsAdminIngressVerifySecret,
    awsLoginUiProxySecret: proxy,
    awsLoginUiOriginVerifySecret: originVerify,
  };
}
export function parseMaintenanceAction(event: unknown): {
  action: MaintenanceAction;
  evidence?: AwsRestoreActivationEvidence;
  adminSetup?: IssueAdminSetupInput;
  signingKeys?: SigningKeyActionInput;
  tenant?: TenantBootstrapActionInput;
} {
  if (!event || typeof event !== 'object' || Array.isArray(event)) invalid();
  const input = event as { action?: unknown; evidence?: AwsRestoreActivationEvidence };
  if (!(MAINTENANCE_ACTIONS as readonly string[]).includes(String(input.action))) invalid();
  const action = input.action as MaintenanceAction;
  if (action === 'issue-admin-setup') {
    return { action, adminSetup: parseIssueAdminSetupInput(input) };
  }
  if (SIGNING_KEY_ACTION_SET.has(action)) {
    return { action, signingKeys: parseSigningKeyActionInput(input) };
  }
  if (TENANT_BOOTSTRAP_ACTION_SET.has(action)) {
    return { action, tenant: parseTenantBootstrapActionInput(input) };
  }
  const requiresEvidence = ['verify', 'authenticate', 'prepare-browser-sp'].includes(action);
  exactKeys(input, requiresEvidence ? ['action', 'evidence'] : ['action']);
  if (requiresEvidence && (!input.evidence || typeof input.evidence !== 'object')) invalid();
  return input as { action: MaintenanceAction; evidence?: AwsRestoreActivationEvidence };
}

async function assetBytes(
  reader: AwsAssetReader,
  config: MaintenanceConfiguration,
  pin: Omit<AwsS3ObjectPin, 'size'> & { size?: number },
  maxBytes: number
): Promise<Uint8Array> {
  if (
    !pin.key.startsWith(config.assetPrefix) ||
    pin.key.includes('..') ||
    !pin.versionId ||
    pin.versionId === 'null' ||
    !HASH.test(pin.sha256) ||
    maxBytes < 1 ||
    maxBytes > MAX_ASSET_BYTES
  )
    invalid();
  const object = await reader.getObject({
    bucket: config.bucket,
    owner: config.bucketOwner,
    key: pin.key,
    versionId: pin.versionId,
    signal: AbortSignal.timeout(120_000),
  });
  try {
    if (
      object.versionId !== pin.versionId ||
      !Number.isSafeInteger(object.size) ||
      (object.size ?? 0) < 1 ||
      (object.size ?? 0) > maxBytes ||
      (pin.size !== undefined && pin.size !== object.size)
    )
      invalid();
    const chunks: Uint8Array[] = [];
    let length = 0;
    const hash = createHash('sha256');
    for await (const chunk of object.body) {
      length += chunk.byteLength;
      if (length > maxBytes || length > (object.size ?? 0)) invalid();
      chunks.push(chunk);
      hash.update(chunk);
    }
    if (length !== object.size || hash.digest('hex') !== pin.sha256) invalid();
    const combined = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return combined;
  } finally {
    object.close();
  }
}
function parseFixture(raw: Uint8Array): MaintenanceFixture {
  const fixture = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(raw)
  ) as MaintenanceFixture;
  if (
    fixture.formatVersion !== 1 ||
    !fixture.manifest?.source?.tenantId ||
    !fixture.manifest.source.issuer ||
    !UUID.test(fixture.restoreId) ||
    !UUID.test(fixture.core?.targetId) ||
    !UUID.test(fixture.pii?.targetId) ||
    fixture.core.targetId === fixture.pii.targetId ||
    !Array.isArray(fixture.backup?.parts) ||
    fixture.backup.parts.length < 1 ||
    fixture.backup.parts.length > 128 ||
    !fixture.supplement ||
    !Array.isArray(fixture.spEntityIds) ||
    !fixture.environmentName ||
    !['shared_pool', 'tenant_exclusive'].includes(fixture.allocationScope)
  )
    invalid();
  const pins = [...fixture.backup.parts, fixture.supplement];
  if (
    pins.some((pin) => !Number.isSafeInteger(pin.size) || pin.size < 1) ||
    pins.reduce((sum, pin) => sum + pin.size, 0) > MAX_ASSET_BYTES
  )
    invalid();
  if (fixture.destinationUi !== undefined)
    fixture.destinationUi = normalizeAwsRuntimeUiConfig(fixture.destinationUi);
  if (fixture.authState !== undefined)
    fixture.authState = normalizeAwsAuthStateConfig(fixture.authState, {
      restoreId: fixture.restoreId,
    });
  return fixture;
}
/**
 * The families this environment initializes: the three required ones, plus admin and control on
 * opt-in, and lookup where the runtime secret has its credentials. Those are generated beside the
 * admin audit log store when the secret is first written (`lookupFor`), so an environment whose
 * secret was written before they existed keeps initializing exactly as before (and cannot take the
 * `clients` profile).
 */
function maintenanceFamilies(
  config: MaintenanceConfiguration,
  lookup: boolean
): MaintenanceDatabaseFamily[] {
  return [
    ...DATABASE_FAMILIES,
    ...(config.adminDatabase ? (['admin'] as const) : []),
    ...(config.controlDatabase ? (['control'] as const) : []),
    ...(lookup ? (['lookup'] as const) : []),
  ];
}
/** Whether a written runtime secret has the Lookup database (its owner URL). */
/** The runtime secret's keys of the tenant runtime's seven login roles: all present or none. */
const TENANT_RUNTIME_SECRET_KEYS = [
  'tenantCoreEndUserDatabaseUrl',
  'adminSettingsReaderDatabaseUrl',
  'tenantPiiEndUserDatabaseUrl',
  'tenantCoreEndUserPublicationDatabaseUrl',
  'tenantLookupEndUserPublicationDatabaseUrl',
  'adminIdentityMappingReaderDatabaseUrl',
  'adminIdentityMappingReviewWriterDatabaseUrl',
] as const;
const MAINTENANCE_TASK_SECRET_KEYS = [
  'adminMaintenanceDatabaseUrl',
  'coreMaintenanceDatabaseUrl',
  'piiMaintenanceDatabaseUrl',
  'controlMaintenanceDatabaseUrl',
] as const;
function lookupFor(secret: AwsSamlDeploymentSecrets): boolean {
  return Object.hasOwn(secret, 'lookupDatabaseOwnerUrl');
}
function databases(
  config: MaintenanceConfiguration,
  secret: AwsSamlDeploymentSecrets
): MaintenanceDatabases {
  // The opt-in and the stored admin credentials must agree: never adopt or drop one silently.
  if (
    Boolean(config.adminDatabase) !== Object.hasOwn(secret, 'adminDatabaseUrl') ||
    Boolean(config.adminDatabase) !== Object.hasOwn(secret, 'adminDatabaseOwnerUrl') ||
    Boolean(config.adminDatabase) !== Object.hasOwn(secret, 'adminCoreDatabaseUrl') ||
    Boolean(config.adminDatabase) !== Object.hasOwn(secret, 'adminPiiDatabaseUrl') ||
    Boolean(config.adminDatabase) !== Object.hasOwn(secret, 'loggingCursorHmacSecret') ||
    Boolean(config.controlDatabase) !== Object.hasOwn(secret, 'controlDatabaseUrl') ||
    Boolean(config.controlDatabase) !== Object.hasOwn(secret, 'controlDatabaseOwnerUrl') ||
    // The audit store's keys exist exactly when it was opted into (never generated later).
    Boolean(config.adminAuditStore) !== Object.hasOwn(secret, 'adminAuditLogStore') ||
    // The Core writer role is generated only beside the audit store (an environment initialized
    // before it existed has none, and cannot take the `directory` profile).
    (Object.hasOwn(secret, 'adminCoreWriterDatabaseUrl') && !config.adminAuditStore) ||
    // The Lookup database's owner and its Admin API writer are generated together beside the Core
    // writer, or not at all.
    Object.hasOwn(secret, 'lookupDatabaseOwnerUrl') !==
      Object.hasOwn(secret, 'adminLookupWriterDatabaseUrl') ||
    (Object.hasOwn(secret, 'lookupDatabaseOwnerUrl') &&
      !Object.hasOwn(secret, 'adminCoreWriterDatabaseUrl')) ||
    // The PII writer and the tombstone keyring of user deletions are generated together, beside
    // the Lookup writer, in a fresh environment only, or not at all.
    Object.hasOwn(secret, 'adminPiiWriterDatabaseUrl') !==
      Object.hasOwn(secret, 'tombstoneHmacKeyring') ||
    (Object.hasOwn(secret, 'adminPiiWriterDatabaseUrl') &&
      (!Object.hasOwn(secret, 'adminLookupWriterDatabaseUrl') || !config.freshEnvironment)) ||
    // The ingress secret exists exactly in a fresh environment's runtime secret.
    Boolean(config.freshEnvironment) !== Object.hasOwn(secret, 'adminIngressVerifySecret') ||
    // The tenant runtime's five roles are generated together, in a fresh environment with the
    // Admin database and the Lookup database only, or not at all (a secret written before they
    // existed has none).
    TENANT_RUNTIME_SECRET_KEYS.some(
      (key) => Object.hasOwn(secret, key) !== Object.hasOwn(secret, 'tenantCoreEndUserDatabaseUrl')
    ) ||
    (Object.hasOwn(secret, 'tenantCoreEndUserDatabaseUrl') &&
      (!config.freshEnvironment || !config.adminDatabase || !lookupFor(secret))) ||
    MAINTENANCE_TASK_SECRET_KEYS.some(
      (key) => Object.hasOwn(secret, key) !== Object.hasOwn(secret, 'adminMaintenanceDatabaseUrl')
    ) ||
    (Object.hasOwn(secret, 'adminMaintenanceDatabaseUrl') &&
      (!config.freshEnvironment ||
        !config.adminDatabase ||
        !config.controlDatabase ||
        !config.adminAuditStore))
  )
    invalid();
  const urls: Partial<Record<MaintenanceDatabaseFamily, string>> = {
    core: secret.coreDatabaseUrl,
    pii: secret.piiDatabaseUrl,
    state: secret.stateDatabaseUrl,
    // The bootstrap migrates as the owner; adminDatabaseUrl is the restricted runtime role's.
    ...(config.adminDatabase ? { admin: secret.adminDatabaseOwnerUrl } : {}),
    // Likewise: controlDatabaseUrl is the Control database's SELECT-only runtime role.
    ...(config.controlDatabase ? { control: secret.controlDatabaseOwnerUrl } : {}),
    // Likewise: adminLookupWriterDatabaseUrl is the Lookup database's Admin API writer.
    ...(lookupFor(secret) ? { lookup: secret.lookupDatabaseOwnerUrl } : {}),
  };
  return Object.fromEntries(
    maintenanceFamilies(config, lookupFor(secret)).map((family) => {
      const name = `${config.databasePrefix}_${family}`;
      const connectionString = urls[family];
      if (typeof connectionString !== 'string') invalid();
      const url = new URL(connectionString);
      if (
        url.hostname !== config.host ||
        Number(url.port) !== config.port ||
        url.pathname !== `/${name}` ||
        decodeURIComponent(url.username) !== name ||
        !/^[A-Za-z0-9_-]{43}$/u.test(decodeURIComponent(url.password))
      )
        invalid();
      return [
        family,
        {
          name,
          user: name,
          password: decodeURIComponent(url.password),
          connectionString,
        },
      ];
    })
  ) as MaintenanceDatabases;
}
/** The Admin runtime role stored as adminDatabaseUrl: same database, `<database>_runtime` user. */
function adminRuntimeRole(
  config: MaintenanceConfiguration,
  secret: AwsSamlDeploymentSecrets
): MaintenanceRuntimeRole | undefined {
  if (!config.adminDatabase) return undefined;
  const name = `${config.databasePrefix}_admin`;
  const connectionString = secret.adminDatabaseUrl;
  if (typeof connectionString !== 'string' || !config.adminDatabaseProfile) invalid();
  const url = new URL(connectionString);
  if (
    url.hostname !== config.host ||
    Number(url.port) !== config.port ||
    url.pathname !== `/${name}` ||
    decodeURIComponent(url.username) !== `${name}_runtime` ||
    !/^[A-Za-z0-9_-]{43}$/u.test(decodeURIComponent(url.password))
  )
    invalid();
  return {
    user: `${name}_runtime`,
    password: decodeURIComponent(url.password),
    connectionString,
    profile: config.adminDatabaseProfile,
  };
}
/**
 * The admin console's SELECT-only readers stored as adminCoreDatabaseUrl / adminPiiDatabaseUrl:
 * the tenant's Core or PII database, `<database>_reader` user. Only with the Admin database.
 */
function adminReaderRoles(
  config: MaintenanceConfiguration,
  secret: AwsSamlDeploymentSecrets
): MaintenanceAdminReaders | undefined {
  if (!config.adminDatabase) return undefined;
  const stored = { core: secret.adminCoreDatabaseUrl, pii: secret.adminPiiDatabaseUrl };
  return Object.fromEntries(
    ADMIN_READER_FAMILIES.map((family) => {
      const name = `${config.databasePrefix}_${family}`;
      const connectionString = stored[family];
      if (typeof connectionString !== 'string') invalid();
      const url = new URL(connectionString);
      if (
        url.hostname !== config.host ||
        Number(url.port) !== config.port ||
        url.pathname !== `/${name}` ||
        decodeURIComponent(url.username) !== `${name}_reader` ||
        !/^[A-Za-z0-9_-]{43}$/u.test(decodeURIComponent(url.password))
      )
        invalid();
      return [
        family,
        {
          user: `${name}_reader`,
          password: decodeURIComponent(url.password),
          connectionString,
        },
      ];
    })
  ) as MaintenanceAdminReaders;
}
/**
 * The Admin API's Core writer role stored as adminCoreWriterDatabaseUrl: the tenant's Core
 * database, `<database>_admin_writer` user. Required by the `directory` profile.
 */
function adminCoreWriterRole(
  config: MaintenanceConfiguration,
  secret: AwsSamlDeploymentSecrets
): MaintenanceReaderRole | undefined {
  const connectionString = secret.adminCoreWriterDatabaseUrl;
  if (connectionString === undefined) {
    if (
      config.adminDatabaseProfile === 'directory' ||
      config.adminDatabaseProfile === 'clients' ||
      config.adminDatabaseProfile === 'users' ||
      config.adminDatabaseProfile === 'tenants'
    )
      invalid();
    return undefined;
  }
  if (!config.adminDatabase || !config.adminAuditStore) invalid();
  const name = `${config.databasePrefix}_core`;
  const url = new URL(connectionString);
  if (
    url.hostname !== config.host ||
    Number(url.port) !== config.port ||
    url.pathname !== `/${name}` ||
    decodeURIComponent(url.username) !== `${name}_admin_writer` ||
    !/^[A-Za-z0-9_-]{43}$/u.test(decodeURIComponent(url.password))
  )
    invalid();
  return {
    user: `${name}_admin_writer`,
    password: decodeURIComponent(url.password),
    connectionString,
  };
}
/**
 * The Admin API's Lookup writer role stored as adminLookupWriterDatabaseUrl: the Lookup database,
 * `<database>_admin_writer` user. Required by the `clients` profile.
 */
function adminLookupWriterRole(
  config: MaintenanceConfiguration,
  secret: AwsSamlDeploymentSecrets
): MaintenanceReaderRole | undefined {
  const connectionString = secret.adminLookupWriterDatabaseUrl;
  if (connectionString === undefined) {
    if (
      config.adminDatabaseProfile === 'clients' ||
      config.adminDatabaseProfile === 'users' ||
      config.adminDatabaseProfile === 'tenants'
    )
      invalid();
    return undefined;
  }
  if (!config.adminDatabase || !config.adminAuditStore) invalid();
  const name = `${config.databasePrefix}_lookup`;
  const url = new URL(connectionString);
  if (
    url.hostname !== config.host ||
    Number(url.port) !== config.port ||
    url.pathname !== `/${name}` ||
    decodeURIComponent(url.username) !== `${name}_admin_writer` ||
    !/^[A-Za-z0-9_-]{43}$/u.test(decodeURIComponent(url.password))
  )
    invalid();
  return {
    user: `${name}_admin_writer`,
    password: decodeURIComponent(url.password),
    connectionString,
  };
}
/** The refusal of the `users` profile for a runtime secret written before it existed. */
export const AWS_DB_BOOTSTRAP_USERS_REQUIRES_NEW_ENVIRONMENT =
  'aws_db_bootstrap_users_requires_new_environment';
/**
 * The Admin API's PII writer role stored as adminPiiWriterDatabaseUrl: the tenant's PII database,
 * `<database>_admin_writer` user. Required by the `users` profile: a runtime secret written before
 * it existed has none (nor the tombstone keyring beside it), and is refused with
 * AWS_DB_BOOTSTRAP_USERS_REQUIRES_NEW_ENVIRONMENT before anything is granted.
 */
function adminPiiWriterRole(
  config: MaintenanceConfiguration,
  secret: AwsSamlDeploymentSecrets
): MaintenanceReaderRole | undefined {
  const connectionString = secret.adminPiiWriterDatabaseUrl;
  if (connectionString === undefined) {
    if (config.adminDatabaseProfile === 'users' || config.adminDatabaseProfile === 'tenants')
      throw new Error(AWS_DB_BOOTSTRAP_USERS_REQUIRES_NEW_ENVIRONMENT);
    return undefined;
  }
  if (!config.adminDatabase || !config.adminAuditStore || !config.freshEnvironment) invalid();
  const name = `${config.databasePrefix}_pii`;
  const url = new URL(connectionString);
  if (
    url.hostname !== config.host ||
    Number(url.port) !== config.port ||
    url.pathname !== `/${name}` ||
    decodeURIComponent(url.username) !== `${name}_admin_writer` ||
    !/^[A-Za-z0-9_-]{43}$/u.test(decodeURIComponent(url.password))
  )
    invalid();
  return {
    user: `${name}_admin_writer`,
    password: decodeURIComponent(url.password),
    connectionString,
  };
}
/**
 * The Control database's runtime role stored as controlDatabaseUrl: same database,
 * `<database>_runtime` user. Only with the Control database.
 */
function controlRuntimeRole(
  config: MaintenanceConfiguration,
  secret: AwsSamlDeploymentSecrets
): MaintenanceReaderRole | undefined {
  if (!config.controlDatabase) return undefined;
  const name = `${config.databasePrefix}_control`;
  const connectionString = secret.controlDatabaseUrl;
  if (typeof connectionString !== 'string') invalid();
  const url = new URL(connectionString);
  if (
    url.hostname !== config.host ||
    Number(url.port) !== config.port ||
    url.pathname !== `/${name}` ||
    decodeURIComponent(url.username) !== `${name}_runtime` ||
    !/^[A-Za-z0-9_-]{43}$/u.test(decodeURIComponent(url.password))
  )
    invalid();
  return {
    user: `${name}_runtime`,
    password: decodeURIComponent(url.password),
    connectionString,
  };
}
/**
 * The tenant runtime's roles stored as tenantCoreEndUserDatabaseUrl (the Core database,
 * `<database>_end_user` user), adminSettingsReaderDatabaseUrl (the Admin database,
 * `<database>_settings_reader` user), tenantPiiEndUserDatabaseUrl (the PII database,
 * `<database>_end_user` user), tenantCoreEndUserPublicationDatabaseUrl (the Core database,
 * `<database>_end_user_route` user), tenantLookupEndUserPublicationDatabaseUrl (the
 * Lookup database, `<database>_end_user_route` user), adminIdentityMappingReaderDatabaseUrl and
 * adminIdentityMappingReviewWriterDatabaseUrl (the Admin database, `<database>_mapping_reader` and
 * `<database>_mapping_review` users). A fresh environment's secret written before they existed
 * has none: nothing is created for it.
 */
function tenantRuntimeReaderRoles(
  config: MaintenanceConfiguration,
  secret: AwsSamlDeploymentSecrets
): MaintenanceTenantRuntimeReaders | undefined {
  if (TENANT_RUNTIME_SECRET_KEYS.every((key) => secret[key] === undefined)) return undefined;
  if (!config.freshEnvironment || !config.adminDatabase || !lookupFor(secret)) invalid();
  const role = (
    family: 'core' | 'admin' | 'pii' | 'lookup',
    suffix: string,
    connectionString: string | undefined
  ): MaintenanceReaderRole => {
    const name = `${config.databasePrefix}_${family}`;
    if (typeof connectionString !== 'string') invalid();
    const url = new URL(connectionString);
    if (
      url.hostname !== config.host ||
      Number(url.port) !== config.port ||
      url.pathname !== `/${name}` ||
      decodeURIComponent(url.username) !== `${name}${suffix}` ||
      !/^[A-Za-z0-9_-]{43}$/u.test(decodeURIComponent(url.password))
    )
      invalid();
    return {
      user: `${name}${suffix}`,
      password: decodeURIComponent(url.password),
      connectionString,
    };
  };
  return {
    coreEndUser: role('core', '_end_user', secret.tenantCoreEndUserDatabaseUrl),
    settingsReader: role('admin', '_settings_reader', secret.adminSettingsReaderDatabaseUrl),
    piiEndUser: role('pii', '_end_user', secret.tenantPiiEndUserDatabaseUrl),
    coreEndUserPublication: role(
      'core',
      '_end_user_route',
      secret.tenantCoreEndUserPublicationDatabaseUrl
    ),
    lookupEndUserPublication: role(
      'lookup',
      '_end_user_route',
      secret.tenantLookupEndUserPublicationDatabaseUrl
    ),
    identityMappingReader: role(
      'admin',
      TENANT_MAPPING_READER_SUFFIX,
      secret.adminIdentityMappingReaderDatabaseUrl
    ),
    identityMappingReviewWriter: role(
      'admin',
      TENANT_MAPPING_REVIEW_SUFFIX,
      secret.adminIdentityMappingReviewWriterDatabaseUrl
    ),
  };
}
function maintenanceTaskRoles(
  config: MaintenanceConfiguration,
  secret: AwsSamlDeploymentSecrets
): MaintenanceTaskRoles | undefined {
  if (MAINTENANCE_TASK_SECRET_KEYS.every((key) => secret[key] === undefined)) return undefined;
  if (
    !config.freshEnvironment ||
    !config.adminDatabase ||
    !config.controlDatabase ||
    !config.adminAuditStore
  )
    invalid();
  const role = (
    family: 'admin' | 'core' | 'pii' | 'control',
    connectionString: string | undefined
  ): MaintenanceReaderRole => {
    const name = `${config.databasePrefix}_${family}`;
    if (typeof connectionString !== 'string') invalid();
    const url = new URL(connectionString);
    if (
      url.hostname !== config.host ||
      Number(url.port) !== config.port ||
      url.pathname !== `/${name}` ||
      decodeURIComponent(url.username) !== `${name}${MAINTENANCE_TASK_ROLE_SUFFIX}` ||
      !/^[A-Za-z0-9_-]{43}$/u.test(decodeURIComponent(url.password))
    )
      invalid();
    return {
      user: `${name}${MAINTENANCE_TASK_ROLE_SUFFIX}`,
      password: decodeURIComponent(url.password),
      connectionString,
    };
  };
  return {
    admin: role('admin', secret.adminMaintenanceDatabaseUrl),
    core: role('core', secret.coreMaintenanceDatabaseUrl),
    pii: role('pii', secret.piiMaintenanceDatabaseUrl),
    control: role('control', secret.controlMaintenanceDatabaseUrl),
  };
}
const sdkConfiguration = () => ({
  region: process.env.AWS_REGION,
  maxAttempts: 2,
  ignoreConfiguredEndpointUrls: true,
  requestHandler: { connectionTimeout: 3_000, requestTimeout: 30_000 },
});
let secretClient: SecretsManagerClient | undefined;
let kmsClient: KMSClient | undefined;
let assetReader: AwsAssetReader | undefined;

/** Manual-only private maintenance entry. It accepts no SQL, URLs, credentials or database names. */
export async function handler(event: unknown) {
  let stage = 'validate';
  let directory: string | undefined;
  try {
    const action = parseMaintenanceAction(event);
    const config = parseMaintenanceConfiguration(process.env);
    if (config.freshEnvironment && !FRESH_ENVIRONMENT_ACTIONS.has(action.action)) {
      stage = 'fresh_environment_action_refused';
      invalid();
    }
    if (action.action === 'prepare-browser-sp' && !config.browserSpSecretArn) invalid();
    if (ADMIN_SETUP_ACTIONS.has(action.action) && !config.adminDatabase) invalid();
    // A token is only redeemable while the runtime role holds the `setup` grant; refuse to issue
    // one the configured profile could not consume. (The grant itself is what `initialize`
    // applied last; this checks the stack's parameter, which `initialize` applies.)
    if (action.action === 'issue-admin-setup' && config.adminDatabaseProfile !== 'setup') {
      stage = 'issue-admin-setup';
      throw new Error('aws_admin_setup_profile_not_setup');
    }
    if (SIGNING_KEY_ACTION_SET.has(action.action)) {
      // Fresh environments only: a restored tenant's keys came with its restore.
      if (!config.freshEnvironment) invalid();
      if (!config.signingKeyKmsKeyArn) {
        stage = action.action;
        throw new SigningKeyMaintenanceError('kms_key_not_configured');
      }
    }
    if (TENANT_BOOTSTRAP_ACTION_SET.has(action.action)) {
      stage = action.action;
      if (!config.freshEnvironment)
        throw new TenantBootstrapError('aws_tenant_bootstrap_fresh_only');
      if (!config.adminDatabase || !config.adminAuditStore || !config.signingKeyKmsKeyArn)
        throw new TenantBootstrapError('aws_tenant_bootstrap_prerequisites_missing');
    }
    // Fail before any secret/database access if the reviewed CA file was omitted from the ZIP.
    if (!(await readFile('/var/task/certs/rds-ca.pem', 'utf8')).includes('BEGIN CERTIFICATE'))
      invalid();
    const secrets = (secretClient ??= new SecretsManagerClient(sdkConfiguration()));
    const reader = (assetReader ??= createAwsSdkAssetReader(config.region));
    const getSecret = async (arn: string, versionId?: string) => {
      const response = await secrets.send(
        new GetSecretValueCommand({ SecretId: arn, ...(versionId ? { VersionId: versionId } : {}) })
      );
      if (
        response.ARN !== arn ||
        !response.SecretString ||
        (versionId && response.VersionId !== versionId)
      )
        invalid();
      return response.SecretString;
    };
    // A fresh environment has no fixture: its runtime secret belongs to the platform tenant.
    let fixture: MaintenanceFixture | undefined;
    if (!config.freshEnvironment) {
      stage = 'read_fixture';
      fixture = parseFixture(
        await assetBytes(
          reader,
          config,
          {
            key: config.fixtureKey ?? invalid(),
            versionId: config.fixtureVersionId ?? invalid(),
            sha256: config.fixtureSha256 ?? invalid(),
          },
          2 * 1024 * 1024
        )
      );
    }
    const tenantId = fixture ? fixture.manifest.source.tenantId : PLATFORM_TENANT_ID;
    stage = 'read_master';
    const master = JSON.parse(await getSecret(config.masterSecretArn)) as {
      username: string;
      password: string;
      host?: string;
      port?: number;
      engine?: string;
    };
    if (
      (master.host && master.host !== config.host) ||
      (master.port && master.port !== config.port) ||
      // RDS-managed secrets carry only username and password; a self-described engine must be
      // PostgreSQL (an RDS instance or an Aurora PostgreSQL cluster).
      (master.engine && !['postgres', 'aurora-postgresql'].includes(master.engine)) ||
      typeof master.username !== 'string' ||
      typeof master.password !== 'string'
    )
      invalid();
    const masterUrl = maintenanceDatabaseUrl({
      host: config.host,
      port: config.port,
      database: 'postgres',
      username: master.username,
      password: master.password,
    });
    stage = 'connect_master';
    return await withMaintenanceLock(masterUrl, config.initializationId, async (admin) => {
      let runtime: AwsSamlDeploymentSecrets;
      stage = 'read_runtime_secret';
      try {
        runtime = parseAwsSamlDeploymentSecrets(
          await getSecret(config.runtimeSecretArn, config.initializationId),
          tenantId
        );
      } catch (error) {
        if (!(error instanceof ResourceNotFoundException) || action.action !== 'initialize')
          throw error;
        // Never replace an existing current secret or adopt pre-existing databases silently.
        const current = JSON.parse(await getSecret(config.runtimeSecretArn)) as object;
        exactKeys(current, ['formatVersion', 'uninitialized']);
        if (
          (current as { formatVersion: unknown }).formatVersion !== 1 ||
          (current as { uninitialized: unknown }).uninitialized !== true
        )
          invalid();
        const targets = await inspectMaintenanceTargets(admin, [
          ...maintenanceFamilies(config, Boolean(config.adminAuditStore)).map(
            (family) => `${config.databasePrefix}_${family}`
          ),
          ...(config.adminDatabase
            ? [
                `${config.databasePrefix}_admin_runtime`,
                ...ADMIN_READER_FAMILIES.map(
                  (family) => `${config.databasePrefix}_${family}_reader`
                ),
              ]
            : []),
          ...(config.adminAuditStore
            ? [
                `${config.databasePrefix}_core_admin_writer`,
                `${config.databasePrefix}_lookup_admin_writer`,
                `${config.databasePrefix}_pii_admin_writer`,
              ]
            : []),
          ...(config.controlDatabase ? [`${config.databasePrefix}_control_runtime`] : []),
          ...(config.freshEnvironment && config.adminDatabase && config.adminAuditStore
            ? [
                `${config.databasePrefix}_core_end_user`,
                `${config.databasePrefix}_admin_settings_reader`,
                `${config.databasePrefix}_pii_end_user`,
                `${config.databasePrefix}_core_end_user_route`,
                `${config.databasePrefix}_lookup_end_user_route`,
                `${config.databasePrefix}_admin${TENANT_MAPPING_READER_SUFFIX}`,
                `${config.databasePrefix}_admin${TENANT_MAPPING_REVIEW_SUFFIX}`,
                ...(config.controlDatabase
                  ? MAINTENANCE_TASK_FAMILIES.map(
                      (family) =>
                        `${config.databasePrefix}_${family}${MAINTENANCE_TASK_ROLE_SUFFIX}`
                    )
                  : []),
              ]
            : []),
        ]);
        if (targets.databases.length || targets.roles.length) invalid();
        const seedText = await getSecret(config.configSecretArn, config.configSecretVersionId);
        const password = () =>
          btoa(String.fromCharCode(...randomBytes(32)))
            .replaceAll('+', '-')
            .replaceAll('/', '_')
            .replaceAll('=', '');
        const seed = config.freshEnvironment
          ? {
              ...freshEnvironmentSeed(seedText),
              // The secret's shape requires a passphrase; a fresh environment never decrypts a
              // backup with it. 256 random bits, never derived from another secret.
              backupPassphrase: password(),
            }
          : (JSON.parse(seedText) as {
              backupPassphrase: string;
              awsFlowRuntimeHmacSecret: string;
              awsLookupReadKeys: AwsSamlDeploymentSecrets['lookupReadKeys'];
            });
        const urls = Object.fromEntries(
          maintenanceFamilies(config, Boolean(config.adminAuditStore)).map((family) => [
            family,
            maintenanceDatabaseUrl({
              host: config.host,
              port: config.port,
              database: `${config.databasePrefix}_${family}`,
              username: `${config.databasePrefix}_${family}`,
              password: password(),
            }),
          ])
        );
        runtime = parseAwsSamlDeploymentSecrets(
          JSON.stringify({
            formatVersion: 1,
            tenantId,
            backupPassphrase: seed.backupPassphrase,
            coreDatabaseUrl: urls.core,
            piiDatabaseUrl: urls.pii,
            stateDatabaseUrl: urls.state,
            ...(config.adminDatabase
              ? {
                  adminDatabaseUrl: maintenanceDatabaseUrl({
                    host: config.host,
                    port: config.port,
                    database: `${config.databasePrefix}_admin`,
                    username: `${config.databasePrefix}_admin_runtime`,
                    password: password(),
                  }),
                  adminDatabaseOwnerUrl: urls.admin,
                  adminCoreDatabaseUrl: maintenanceDatabaseUrl({
                    host: config.host,
                    port: config.port,
                    database: `${config.databasePrefix}_core`,
                    username: `${config.databasePrefix}_core_reader`,
                    password: password(),
                  }),
                  adminPiiDatabaseUrl: maintenanceDatabaseUrl({
                    host: config.host,
                    port: config.port,
                    database: `${config.databasePrefix}_pii`,
                    username: `${config.databasePrefix}_pii_reader`,
                    password: password(),
                  }),
                  // The Admin API's cursor HMAC key: 256 random bits, base64url (43 characters).
                  loggingCursorHmacSecret: password(),
                  // A fresh environment's tenant runtime roles: the Core end-user role (reads,
                  // consuming a passkey enrolment link and signing in), the Admin settings reader,
                  // the PII end-user role, the two roles that publish an enrolled passkey's Lookup
                  // route, and the identity mapping reader and review writer. The Lookup database
                  // exists beside the audit store only.
                  ...(config.freshEnvironment && config.adminAuditStore
                    ? {
                        tenantCoreEndUserDatabaseUrl: maintenanceDatabaseUrl({
                          host: config.host,
                          port: config.port,
                          database: `${config.databasePrefix}_core`,
                          username: `${config.databasePrefix}_core_end_user`,
                          password: password(),
                        }),
                        adminSettingsReaderDatabaseUrl: maintenanceDatabaseUrl({
                          host: config.host,
                          port: config.port,
                          database: `${config.databasePrefix}_admin`,
                          username: `${config.databasePrefix}_admin_settings_reader`,
                          password: password(),
                        }),
                        tenantPiiEndUserDatabaseUrl: maintenanceDatabaseUrl({
                          host: config.host,
                          port: config.port,
                          database: `${config.databasePrefix}_pii`,
                          username: `${config.databasePrefix}_pii_end_user`,
                          password: password(),
                        }),
                        tenantCoreEndUserPublicationDatabaseUrl: maintenanceDatabaseUrl({
                          host: config.host,
                          port: config.port,
                          database: `${config.databasePrefix}_core`,
                          username: `${config.databasePrefix}_core_end_user_route`,
                          password: password(),
                        }),
                        tenantLookupEndUserPublicationDatabaseUrl: maintenanceDatabaseUrl({
                          host: config.host,
                          port: config.port,
                          database: `${config.databasePrefix}_lookup`,
                          username: `${config.databasePrefix}_lookup_end_user_route`,
                          password: password(),
                        }),
                        adminIdentityMappingReaderDatabaseUrl: maintenanceDatabaseUrl({
                          host: config.host,
                          port: config.port,
                          database: `${config.databasePrefix}_admin`,
                          username: `${config.databasePrefix}_admin${TENANT_MAPPING_READER_SUFFIX}`,
                          password: password(),
                        }),
                        adminIdentityMappingReviewWriterDatabaseUrl: maintenanceDatabaseUrl({
                          host: config.host,
                          port: config.port,
                          database: `${config.databasePrefix}_admin`,
                          username: `${config.databasePrefix}_admin${TENANT_MAPPING_REVIEW_SUFFIX}`,
                          password: password(),
                        }),
                      }
                    : {}),
                }
              : {}),
            ...(config.controlDatabase
              ? {
                  controlDatabaseUrl: maintenanceDatabaseUrl({
                    host: config.host,
                    port: config.port,
                    database: `${config.databasePrefix}_control`,
                    username: `${config.databasePrefix}_control_runtime`,
                    password: password(),
                  }),
                  controlDatabaseOwnerUrl: urls.control,
                }
              : {}),
            // Generated once, here, with the rest of the runtime secret; a later initialise reads it
            // back from the pinned version and never regenerates it.
            ...(config.adminAuditStore
              ? {
                  adminAuditLogStore: generateAwsAdminAuditLogStore(),
                  // The Admin API's Core writer role: created with the rest, granted writes only
                  // while the Admin database is at the `directory` profile.
                  adminCoreWriterDatabaseUrl: maintenanceDatabaseUrl({
                    host: config.host,
                    port: config.port,
                    database: `${config.databasePrefix}_core`,
                    username: `${config.databasePrefix}_core_admin_writer`,
                    password: password(),
                  }),
                  // The Lookup database (the clients' discovery aliases) and the Admin API's
                  // Lookup writer: created with the rest, the writer granted writes only while the
                  // Admin database is at the `clients` profile.
                  lookupDatabaseOwnerUrl: urls.lookup,
                  adminLookupWriterDatabaseUrl: maintenanceDatabaseUrl({
                    host: config.host,
                    port: config.port,
                    database: `${config.databasePrefix}_lookup`,
                    username: `${config.databasePrefix}_lookup_admin_writer`,
                    password: password(),
                  }),
                  // The Admin API's PII writer (granted writes only while the Admin database is at
                  // the `users` profile) and the keyring of deleted accounts' email fingerprints
                  // (TOMBSTONE_HMAC_KEYRING): one generation of 256 random bits.
                  ...(config.freshEnvironment
                    ? {
                        adminPiiWriterDatabaseUrl: maintenanceDatabaseUrl({
                          host: config.host,
                          port: config.port,
                          database: `${config.databasePrefix}_pii`,
                          username: `${config.databasePrefix}_pii_admin_writer`,
                          password: password(),
                        }),
                        tombstoneHmacKeyring: JSON.stringify({
                          current: 1,
                          keys: { '1': password() },
                        }),
                        otpHmacSecret: password(),
                        ...(config.controlDatabase
                          ? {
                              adminMaintenanceDatabaseUrl: maintenanceDatabaseUrl({
                                host: config.host,
                                port: config.port,
                                database: `${config.databasePrefix}_admin`,
                                username: `${config.databasePrefix}_admin${MAINTENANCE_TASK_ROLE_SUFFIX}`,
                                password: password(),
                              }),
                              coreMaintenanceDatabaseUrl: maintenanceDatabaseUrl({
                                host: config.host,
                                port: config.port,
                                database: `${config.databasePrefix}_core`,
                                username: `${config.databasePrefix}_core${MAINTENANCE_TASK_ROLE_SUFFIX}`,
                                password: password(),
                              }),
                              piiMaintenanceDatabaseUrl: maintenanceDatabaseUrl({
                                host: config.host,
                                port: config.port,
                                database: `${config.databasePrefix}_pii`,
                                username: `${config.databasePrefix}_pii${MAINTENANCE_TASK_ROLE_SUFFIX}`,
                                password: password(),
                              }),
                              controlMaintenanceDatabaseUrl: maintenanceDatabaseUrl({
                                host: config.host,
                                port: config.port,
                                database: `${config.databasePrefix}_control`,
                                username: `${config.databasePrefix}_control${MAINTENANCE_TASK_ROLE_SUFFIX}`,
                                password: password(),
                              }),
                            }
                          : {}),
                      }
                    : {}),
                }
              : {}),
            ...('awsAdminIngressVerifySecret' in seed
              ? { adminIngressVerifySecret: seed.awsAdminIngressVerifySecret }
              : {}),
            // The login UI's secrets come with the input secret, once: a later initialise reads
            // the runtime secret back from its pinned version and never writes them again.
            ...('awsLoginUiProxySecret' in seed &&
            'awsLoginUiOriginVerifySecret' in seed &&
            seed.awsLoginUiProxySecret !== undefined
              ? {
                  loginUiProxySecret: seed.awsLoginUiProxySecret,
                  loginUiOriginVerifySecret: seed.awsLoginUiOriginVerifySecret,
                }
              : {}),
            flowHmacSecret: seed.awsFlowRuntimeHmacSecret,
            lookupReadKeys: seed.awsLookupReadKeys,
          }),
          tenantId
        );
        stage = 'persist_credentials';
        const saved = await secrets.send(
          new PutSecretValueCommand({
            SecretId: config.runtimeSecretArn,
            ClientRequestToken: config.initializationId,
            SecretString: canonicalRestoreJson(runtime),
          })
        );
        if (saved.ARN !== config.runtimeSecretArn || saved.VersionId !== config.initializationId)
          invalid();
      }
      const targets = databases(config, runtime);
      const adminRuntime = adminRuntimeRole(config, runtime);
      const adminReaders = adminReaderRoles(config, runtime);
      const adminCoreWriter = adminCoreWriterRole(config, runtime);
      const adminLookupWriter = adminLookupWriterRole(config, runtime);
      const adminPiiWriter = adminPiiWriterRole(config, runtime);
      const controlRuntime = controlRuntimeRole(config, runtime);
      const tenantRuntimeReaders = tenantRuntimeReaderRoles(config, runtime);
      const taskRoles = maintenanceTaskRoles(config, runtime);
      if (
        action.action === 'inspect-audit-session-ids' ||
        action.action === 'repair-audit-session-ids'
      ) {
        stage = action.action;
        const stateDb = createMaintenanceSqlClient(runtime.stateDatabaseUrl);
        await stateDb.connect();
        try {
          await assertMaintenanceTls(stateDb);
          const before = await countLegacyAuditSessionIds(stateDb);
          if (action.action === 'inspect-audit-session-ids') {
            return { status: 'audit-session-ids-inspected', before };
          }
          const result = await repairLegacyAuditSessionIds(stateDb);
          if (result.remaining !== 0) throw new Error('aws_audit_repair_incomplete');
          return { status: 'audit-session-ids-repaired', before, ...result };
        } finally {
          await stateDb.end();
        }
      }
      if (ADMIN_SETUP_ACTIONS.has(action.action)) {
        stage = action.action;
        // As the Admin database's owner: the runtime role cannot create users or assignments.
        const owner = targets.admin;
        if (!owner || !adminRuntime) invalid();
        const adminDb = createMaintenanceSqlClient(owner.connectionString);
        await adminDb.connect();
        try {
          await assertMaintenanceTls(adminDb);
          if (action.action === 'close-admin-setup')
            return await closeAdminSetup(adminDb, adminRuntime.user, adminRuntime.profile);
          // Read-only: no secret, email or user id in the response.
          if (action.action === 'admin-setup-status') return await adminSetupStatus(adminDb);
          return await issueAdminSetup(adminDb, action.adminSetup ?? invalid());
        } finally {
          await adminDb.end();
        }
      }
      if (TENANT_BOOTSTRAP_ACTION_SET.has(action.action)) {
        stage = action.action;
        const input = action.tenant ?? invalid();
        // As the owners of the Core, Admin, PII and Lookup databases (writes, and the tenant
        // roles' grants), and the tenant runtime's own roles (its readiness, checked exactly as the
        // serving runtime checks it).
        if (!targets.admin || !runtime.adminAuditLogStore || !tenantRuntimeReaders)
          throw new TenantBootstrapError('aws_tenant_bootstrap_prerequisites_missing');
        const opened = openTenantBootstrapContext({
          tenantId: input.tenantId,
          coreOwnerUrl: targets.core.connectionString,
          adminOwnerUrl: targets.admin.connectionString,
          piiOwnerUrl: targets.pii.connectionString,
          lookupOwnerUrl: (targets.lookup ?? invalid()).connectionString,
          readers: tenantRuntimeReaders,
          runtime,
          adminAuditLogStore: runtime.adminAuditLogStore,
          kmsClient: (kmsClient ??= new KMSClient(sdkConfiguration())),
          kmsKeyArn: config.signingKeyKmsKeyArn ?? invalid(),
          signIn: servingSignInCapabilities(config),
        });
        try {
          return await runTenantBootstrapAction(opened.context, input);
        } finally {
          await opened.close();
        }
      }
      if (action.action === 'initialize-signing-keys' || action.action === 'rotate-signing-keys') {
        stage = action.action;
        const input = action.signingKeys ?? invalid();
        const dataKeys = createKmsKeyStateDataKeys({
          client: (kmsClient ??= new KMSClient(sdkConfiguration())),
          keyId: config.signingKeyKmsKeyArn ?? invalid(),
        });
        // As the core database's owner (the restricted roles cannot write key state or audit),
        // the connection `initialize` migrated it with.
        const coreDb = createMaintenanceCoreAdapter(targets.core.connectionString);
        try {
          if (input.action === 'initialize-signing-keys') {
            const result = await initializeSigningKeys({
              adapter: coreDb,
              dataKeys,
              tenantId: input.tenantId,
              now: Date.now(),
            });
            return {
              tenantId: result.tenantId,
              changed: result.changed,
              previousRevision: result.previousRevision,
              revision: result.revision,
              created: result.created,
            };
          }
          const result = await rotateSigningKeys({
            adapter: coreDb,
            dataKeys,
            tenantId: input.tenantId,
            now: Date.now(),
            mode: input.mode,
            ...(input.purposes ? { purposes: input.purposes } : {}),
            ...(input.reason !== undefined ? { reason: input.reason } : {}),
          });
          return {
            tenantId: result.tenantId,
            changed: result.changed,
            previousRevision: result.previousRevision,
            revision: result.revision,
            rotated: result.rotated,
            tombstoned: result.tombstoned,
          };
        } finally {
          await coreDb.close();
        }
      }
      if (action.action === 'initialize') {
        stage = 'initialize_databases';
        const migrations = Object.fromEntries(
          await Promise.all(
            maintenanceFamilies(config, lookupFor(runtime)).map(async (family) => [
              family,
              await loadMaintenanceMigrations(family),
            ])
          )
        ) as MaintenanceMigrations;
        let adminRuntimeProfile: AdminDatabaseProfile | undefined;
        const schema = await initializeMaintenanceDatabases({
          master: admin,
          initializationId: config.initializationId,
          databases: targets,
          migrations,
          ...(adminRuntime
            ? {
                adminRuntime,
                onAdminRuntimeProfile: (profile: AdminDatabaseProfile) => {
                  adminRuntimeProfile = profile;
                },
              }
            : {}),
          ...(adminReaders ? { adminReaders } : {}),
          ...(adminCoreWriter ? { adminCoreWriter } : {}),
          ...(adminLookupWriter ? { adminLookupWriter } : {}),
          ...(adminPiiWriter ? { adminPiiWriter } : {}),
          ...(controlRuntime ? { controlRuntime } : {}),
          ...(tenantRuntimeReaders ? { tenantRuntimeReaders } : {}),
          ...(taskRoles ? { maintenanceTaskRoles: taskRoles } : {}),
        });
        // The profile actually granted (`read_only` instead of the configured `setup` once setup
        // is closed), as an extra result field: the setup executor's initialize receipt copies
        // only the fields it checks and ignores others, so its receipt is unchanged.
        return {
          status: 'initialized',
          initializationId: config.initializationId,
          runtimeSecretVersionId: config.initializationId,
          schema,
          ...(adminRuntimeProfile !== undefined ? { adminRuntimeProfile } : {}),
        };
      }
      // Everything below reads the fixture (FRESH_ENVIRONMENT_ACTIONS has returned above).
      if (!fixture) invalid();
      stage = 'download_backup';
      directory = await mkdtemp(join(tmpdir(), 'authrim-maintenance-'));
      const partPaths: string[] = [];
      for (const [index, pin] of fixture.backup.parts.entries()) {
        const path = join(directory, `part-${index}.bin`);
        await writeFile(path, await assetBytes(reader, config, pin, pin.size), {
          mode: 0o600,
          flag: 'wx',
        });
        partPaths.push(path);
      }
      const supplementPath = join(directory, 'supplement.json');
      await writeFile(
        supplementPath,
        await assetBytes(reader, config, fixture.supplement, fixture.supplement.size),
        { mode: 0o600, flag: 'wx' }
      );
      const { parts: _parts, ...backup } = fixture.backup;
      const input: RestoreOfflineAwsSamlTenantInput = {
        backup: { ...backup, partPaths, passphrase: runtime.backupPassphrase },
        supplement: { path: supplementPath, expectedSha256: fixture.supplement.sha256 },
        restoreId: fixture.restoreId,
        core: { ...fixture.core, connectionString: runtime.coreDatabaseUrl },
        pii: { ...fixture.pii, connectionString: runtime.piiDatabaseUrl },
        state: { connectionString: runtime.stateDatabaseUrl, initializeEmptySchema: false },
        environmentName: fixture.environmentName,
        spEntityIds: fixture.spEntityIds,
        allocationScope: fixture.allocationScope,
        ...(fixture.destinationUi ? { destinationUi: fixture.destinationUi } : {}),
        ...(fixture.authState
          ? {
              authState: normalizeAwsAuthStateConfig(fixture.authState, {
                accountId: config.bucketOwner,
                region: config.region,
                restoreId: fixture.restoreId,
              }),
            }
          : {}),
        awsFlowRuntimeHmacSecret: runtime.flowHmacSecret,
        awsLookupReadKeys: runtime.lookupReadKeys,
      };
      stage = action.action === 'restore' ? 'restore' : 'verify';
      let evidence: AwsRestoreActivationEvidence;
      if (action.action === 'restore') {
        const restored = await restoreOfflineAwsSamlTenant(input);
        try {
          await restored.runtime.assertReady();
          evidence = restored.evidence;
        } finally {
          await restored.close();
        }
      } else if (action.action === 'inspect-restore') {
        stage = 'inspect_restore';
        evidence = await readCommittedMaintenanceActivation({
          connectionString: runtime.stateDatabaseUrl,
          expected: {
            restoreId: fixture.restoreId,
            tenantId: fixture.manifest.source.tenantId,
            issuer: fixture.manifest.source.issuer,
            backupReceiptSha256: restoreEvidenceDigest(fixture.backup.receipt),
            supplementFileSha256: fixture.supplement.sha256,
            coreTargetId: fixture.core.targetId,
            piiTargetId: fixture.pii.targetId,
            maxSnapshotAgeMs: fixture.backup.maxSnapshotAgeMs,
          },
        });
        // This candidate is not trusted merely because it was stored. The common cold_reload
        // path below verifies source hashes, every committed target, configuration and readiness.
      } else {
        if (!action.evidence || action.evidence.restoreId !== fixture.restoreId) invalid();
        evidence = action.evidence;
      }
      if (action.action === 'authenticate') {
        stage = 'authenticate';
        const inspected = await loadActivatedAwsSamlTenant({ ...input, evidence });
        const authState = inspected.authState;
        await inspected.close();
        const authentication = await runSyntheticAwsAuthenticationRehearsal({
          load: () => loadActivatedAwsSamlTenant({ ...input, evidence }),
          databases: targets,
          fixture,
          authState,
          seed: JSON.parse(await getSecret(config.configSecretArn, config.configSecretVersionId)),
        });
        return {
          status: 'authenticated',
          evidence,
          runtimeSecretVersionId: config.initializationId,
          authentication,
          rowCounts: await countMaintenanceRows(targets, fixture.manifest.source.tenantId),
        };
      }
      stage = 'cold_reload';
      const loaded = await loadActivatedAwsSamlTenant({ ...input, evidence });
      try {
        await loaded.runtime.assertReady();
        const app = createAwsSamlRuntime({ tenants: [loaded.runtime] });
        if (action.action === 'prepare-browser-sp') {
          stage = 'prepare_browser_sp';
          const secretArn = config.browserSpSecretArn || invalid();
          const prepared = await prepareBrowserSp({
            onStage: (substage) => {
              stage = `prepare_browser_sp_${substage}`;
            },
            databasePrefix: config.databasePrefix,
            environmentName: fixture.environmentName,
            tenantId: fixture.manifest.source.tenantId,
            issuer: fixture.manifest.source.issuer,
            spEntityIds: fixture.spEntityIds,
            host: config.host,
            stateDatabaseUrl: runtime.stateDatabaseUrl,
            authState: loaded.authState,
            seed: JSON.parse(await getSecret(config.configSecretArn, config.configSecretVersionId)),
            metadata: async () =>
              app.app.request(`${fixture.manifest.source.issuer}/saml/idp/metadata`, undefined, {
                requestContext: { http: { sourceIp: '203.0.113.8' } },
              }),
            currentSecret: () => getSecret(secretArn),
            saveSecret: async (value) => {
              const saved = await secrets.send(
                new PutSecretValueCommand({
                  SecretId: secretArn,
                  ClientRequestToken: config.initializationId,
                  SecretString: value,
                })
              );
              if (saved.ARN !== secretArn || saved.VersionId !== config.initializationId) invalid();
            },
          });
          return {
            status: 'browser-sp-prepared',
            ...prepared,
            browserSpSecretVersionId: config.initializationId,
          };
        }
        const response = await app.app.request(`${fixture.manifest.source.issuer}/health/ready`);
        if (response.status !== 200) throw new Error('aws_maintenance_readiness_failed');
        const rowCounts = await countMaintenanceRows(targets, fixture.manifest.source.tenantId);
        return {
          status: action.action === 'restore' ? 'restored' : 'verified',
          evidence,
          runtimeSecretVersionId: config.initializationId,
          readinessStatus: response.status,
          coldReloadVerified: true,
          rowCounts,
          ...(fixture.environmentName === 'aws-browser-rehearsal' &&
          config.databasePrefix === 'authrim_dr_browser'
            ? {
                browserSnapshot: await readBrowserRehearsalSnapshot(
                  targets,
                  undefined,
                  loaded.authState
                ),
              }
            : {}),
        };
      } finally {
        await loaded.close();
      }
    });
  } catch (error) {
    // Raw SDK/SQL messages may contain secret material; never log, wrap or return those errors.
    if (
      ADMIN_SETUP_ACTIONS.has(stage) &&
      error instanceof Error &&
      /^aws_admin_setup_[a-z_]{1,40}$/u.test(error.message)
    ) {
      throw new Error(`aws_database_maintenance_failed:${stage}:${error.message}`);
    }
    // A fixed code with no secret in it: setup names the remedy (a new environment).
    if (error instanceof Error && error.message === AWS_DB_BOOTSTRAP_USERS_REQUIRES_NEW_ENVIRONMENT)
      throw new Error(`aws_database_maintenance_failed:${stage}:${error.message}`);
    const signingKeyFailure = SIGNING_KEY_ACTION_SET.has(stage)
      ? signingKeyFailureName(error)
      : undefined;
    if (signingKeyFailure && /^aws_signing_keys_[a-z_]{1,60}$/u.test(signingKeyFailure)) {
      throw new Error(`aws_database_maintenance_failed:${stage}:${signingKeyFailure}`);
    }
    if (TENANT_BOOTSTRAP_ACTION_SET.has(stage)) {
      // A named refusal (the action's own, or the tenant readiness code), else a signing-key one.
      const named = tenantBootstrapFailureCode(error) ?? signingKeyFailureName(error);
      if (named && /^[a-z][a-z0-9_]{1,80}$/u.test(named))
        throw new Error(`aws_database_maintenance_failed:${stage}:${named}`);
    }
    if (
      stage === 'authenticate' &&
      error instanceof Error &&
      /^aws_synthetic_authentication_rehearsal_failed:[a-z_0-9-]{1,40}(?::[a-z_0-9-]{1,40})?$/u.test(
        error.message
      )
    ) {
      throw new Error(
        `aws_database_maintenance_failed:authenticate:${error.message.split(':').slice(1).join(':')}`
      );
    }
    throw new Error(`aws_database_maintenance_failed:${stage}`);
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}
