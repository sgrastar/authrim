import { normalizeAwsRuntimeUiConfig, type AwsRuntimeUiConfig } from '../ui/runtime-ui-config';
import { normalizeAwsAuthStateConfig, type AwsAuthStateConfig } from '../storage/auth-state-config';
import { normalizeAwsAdminApiConfig, type AwsAdminApiConfig } from '../admin/admin-api-config';
import { parseAwsAdminAuditLogStore, type AwsAdminAuditLogStore } from '../admin/admin-audit-store';
import type { OpenVerifiedTenantBackupV2Input } from '../import/backup-reader';
import type { AwsRestoreActivationEvidence } from '../import/restore-coordinator';
import type { LoadActivatedAwsSamlTenantInput } from './load-activated-tenant';
import {
  parseReplicationWriterConfiguration,
  type ReplicationWriterConfiguration,
} from '@authrim/ar-lib-core/services/deployment-replication/writer';
import { assertReplicationSecret } from '@authrim/ar-lib-core/services/deployment-replication/transport';
import { parseTombstoneHmacKeyring } from '@authrim/ar-lib-core/services/tombstone-hmac-keyring';
import { TOKEN_FAMILY_ID_INVALID, tokenFamilyIds } from '@authrim/ar-lib-core/utils/token-family';
import { buildAwsHostMap } from '../ingress/host-map';
import { KMS_KEY_ARN } from '../keys/kms-data-keys';
import { AWS_RUNTIME_STAGE, isAwsRuntimeStage, type AwsRuntimeStage } from '../stage';

export interface AwsS3ObjectPin {
  key: string;
  versionId: string;
  size: number;
  sha256: string;
}

/** Immutable, deployment-owned S3 document. It contains no database passwords or signing keys. */
export interface AwsSamlDeploymentManifest {
  formatVersion: 1;
  evidence: AwsRestoreActivationEvidence;
  backup: Pick<
    OpenVerifiedTenantBackupV2Input,
    'receipt' | 'selection' | 'datasets' | 'maxSnapshotAgeMs'
  > & {
    parts: readonly AwsS3ObjectPin[];
  };
  supplement: AwsS3ObjectPin;
  core: { targetId: string; bindingRefs: readonly string[] };
  pii: { targetId: string; bindingRefs: readonly string[] };
  environmentName: string;
  destinationUi?: AwsRuntimeUiConfig;
  authState?: AwsAuthStateConfig;
  replicationWriter?: ReplicationWriterConfiguration;
  /**
   * Absent: no Admin API. Present: also needs adminDatabaseUrl, adminCoreDatabaseUrl,
   * adminPiiDatabaseUrl and loggingCursorHmacSecret.
   */
  adminApi?: AwsAdminApiConfig;
  spEntityIds: readonly string[];
  allocationScope: LoadActivatedAwsSamlTenantInput['allocationScope'];
}

/** One pinned Secrets Manager version per tenant deployment. */
export interface AwsSamlDeploymentSecrets {
  formatVersion: 1;
  tenantId: string;
  backupPassphrase: string;
  coreDatabaseUrl: string;
  piiDatabaseUrl: string;
  stateDatabaseUrl: string;
  /**
   * Present only where the environment opted in to the separate Admin database: the restricted
   * runtime role's URL. The bootstrap keeps the database owner's URL in adminDatabaseOwnerUrl.
   */
  adminDatabaseUrl?: string;
  adminDatabaseOwnerUrl?: string;
  /**
   * Present only with the separate Admin database: the admin console's SELECT-only login roles on
   * the tenant's Core and PII databases. The Admin API never uses the owner URLs above.
   */
  adminCoreDatabaseUrl?: string;
  adminPiiDatabaseUrl?: string;
  /**
   * A fresh environment with the admin audit log store only: the Admin API's Core writer login role
   * (`<core database>_admin_writer`). Its grants are given only under the `directory` Admin grant
   * profile; the admin Env connects with it only under the `m3_directory` route profile.
   */
  adminCoreWriterDatabaseUrl?: string;
  /**
   * A fresh environment with the admin audit log store only: the Lookup database's owner URL (the
   * bootstrap's, for its migrations and grants; serving never uses it) and the Admin API's Lookup
   * writer login role (`<lookup database>_admin_writer`). Its grants are given only under the
   * `clients` Admin grant profile; the admin Env connects with it only under `m4_clients`.
   */
  lookupDatabaseOwnerUrl?: string;
  adminLookupWriterDatabaseUrl?: string;
  /**
   * A fresh environment initialised with them only (both or neither, beside the Lookup writer):
   * the Admin API's PII writer login role (`<pii database>_admin_writer`), whose grants are given
   * only under the `users` Admin grant profile, and the keyring of deleted accounts' email
   * fingerprints (TOMBSTONE_HMAC_KEYRING's JSON). An environment initialised before they existed
   * cannot take the `users` profile.
   */
  adminPiiWriterDatabaseUrl?: string;
  tombstoneHmacKeyring?: string;
  /**
   * A fresh environment with the PII writer only (optional for pre-S7 environments): the 256-bit
   * base64url HMAC secret used to hash email OTP codes at rest (`OTP_HMAC_SECRET`). A restored
   * tenant's loader refuses it.
   */
  otpHmacSecret?: string;
  /**
   * The end-user credential claims-digest keyring (VC_CLAIMS_DIGEST_HMAC_KEYRING's JSON, the same
   * shape as the tombstone keyring). Contract only: the AWS runtime has no PAR, authorize, token
   * or credential code, so nothing reads it and it is never passed on to a runtime Env; it is
   * accepted and validated so a deployment secret carrying it is not refused as unknown, and the
   * key is kept with the rest of the environment's secrets.
   */
  vcClaimsDigestHmacKeyring?: string;
  /**
   * The Admin API's opaque cursor HMAC secret (Cloudflare: LOGGING_CURSOR_HMAC_SECRET from setup's
   * generated keys). Required when the manifest sets adminApi; never derived from another secret.
   */
  loggingCursorHmacSecret?: string;
  /**
   * A fresh environment only: the CloudFront origin-verify secret its console host requires
   * (base64url, 43-128 characters). A restored tenant's secret never has it (it has no admin
   * ingress yet), and its loader refuses one.
   */
  adminIngressVerifySecret?: string;
  /**
   * A fresh environment that opted in to the Control database only: its runtime role's URL (SELECT
   * on the release rollout fence's tables, nothing else). The bootstrap keeps the database owner's
   * URL in controlDatabaseOwnerUrl; serving never uses that one. A restored tenant's loader refuses
   * either.
   */
  controlDatabaseUrl?: string;
  controlDatabaseOwnerUrl?: string;
  /**
   * A fresh environment that opted in to the admin audit log store only: its keys, storage
   * generation and activation time (admin/admin-audit-store.ts), generated once by the bootstrap
   * and never changed. A restored tenant's loader refuses it.
   */
  adminAuditLogStore?: AwsAdminAuditLogStore;
  /**
   * A fresh environment with the Admin and Lookup databases only, all seven or none: the tenant
   * runtime's login roles, `<core database>_end_user` (every Core manifest table, and the writes
   * of consuming a passkey enrolment link and of signing in), `<admin database>_settings_reader`
   * (settings documents and coordination rows), `<pii database>_end_user` (the account PII record,
   * the identifier tables and a Flow screen's answers), the two roles that publish an enrolled
   * passkey's Lookup route, `<core database>_end_user_route` and
   * `<lookup database>_end_user_route`, and the two identity mapping roles,
   * `<admin database>_mapping_reader` (the mapping definitions' columns) and
   * `<admin database>_mapping_review` (the counts of mapping failures). A secret
   * written before they existed has none. Never an owner user, never another served role's
   * user; a restored tenant's loader refuses any.
   */
  tenantCoreEndUserDatabaseUrl?: string;
  adminSettingsReaderDatabaseUrl?: string;
  tenantPiiEndUserDatabaseUrl?: string;
  tenantCoreEndUserPublicationDatabaseUrl?: string;
  tenantLookupEndUserPublicationDatabaseUrl?: string;
  adminIdentityMappingReaderDatabaseUrl?: string;
  adminIdentityMappingReviewWriterDatabaseUrl?: string;
  /**
   * A fresh environment with Admin, Audit Store and Control only, all four or none: the scheduled
   * background task (`AdminTaskFunction`) login roles (`<family>_maintenance` on `admin`, `core`,
   * `pii`, `control`), keeping hot-log export/deletion and expired-row cleanup off the serving
   * runtime roles. A restored tenant's loader refuses any.
   */
  adminMaintenanceDatabaseUrl?: string;
  coreMaintenanceDatabaseUrl?: string;
  piiMaintenanceDatabaseUrl?: string;
  controlMaintenanceDatabaseUrl?: string;
  /**
   * A fresh environment only, both or neither: the login UI server's shared secret (the API
   * verifies the statements it signs) and the CloudFront origin-verify secret of the login UI's
   * own origin (base64url, 43-128 characters each, different from each other and from
   * adminIngressVerifySecret). Required, with the tenant runtime roles, when the manifest
   * has its `oidc` block. A restored tenant's loader refuses either.
   */
  loginUiProxySecret?: string;
  loginUiOriginVerifySecret?: string;
  flowHmacSecret: string;
  lookupReadKeys: LoadActivatedAwsSamlTenantInput['awsLookupReadKeys'];
  replicationWriterSecret?: string;
}

export interface AwsSamlDeploymentLocation {
  region: string;
  issuerOrigin: string;
  secretArn: string;
  secretVersionId: string;
  bucket: string;
  bucketOwner: string;
  manifestKey: string;
  manifestVersionId: string;
  manifestSha256: string;
}

/**
 * The serving Lambda's deployment kind, from `AUTHRIM_AWS_DEPLOYMENT_KIND`. Absent: a restored
 * tenant (the original shape, unchanged). `fresh_environment`: a brand-new environment with no
 * restored backup, which serves only the Admin API's console host for the platform tenant.
 */
export const AWS_FRESH_ENVIRONMENT_KIND = 'fresh_environment';
export type AwsDeploymentKind = 'restored_tenant' | typeof AWS_FRESH_ENVIRONMENT_KIND;
const DEPLOYMENT_KIND_VARIABLE = 'AUTHRIM_AWS_DEPLOYMENT_KIND';

/** Where a fresh environment's pinned secret and manifest are. It has no tenant issuer. */
export type AwsFreshEnvironmentLocation = Omit<AwsSamlDeploymentLocation, 'issuerOrigin'>;

/**
 * The deployment manifest of a fresh environment: nothing restored, so no evidence, backup,
 * supplement, SAML or UI material, and no replication. Its only purpose is the console, so
 * `adminApi` is required. The platform tenant is fixed (`default`, seeded by the Core baseline)
 * and the database URLs come from the pinned deployment secret, as for a restored tenant.
 */
export interface AwsFreshEnvironmentManifest {
  kind: typeof AWS_FRESH_ENVIRONMENT_KIND;
  formatVersion: 1;
  environmentName: string;
  adminApi: AwsAdminApiConfig;
  /** Absent: the console only. Present: the tenant runtime of tenant `default` too. */
  oidc?: AwsFreshOidcManifest;
  /** Absent or `disabled`: outbound email delivery is off (`0` extra cost). `ses`: Amazon SES v2. */
  email?: AwsFreshEmailManifest;
}

export type AwsFreshEmailManifest =
  | {
      formatVersion: 1;
      provider: 'disabled';
    }
  | {
      formatVersion: 1;
      provider: 'ses';
      fromAddress: string;
      fromName?: string;
      configurationSetName?: string;
    };

/**
 * The tenant runtime of a fresh environment, recorded once by setup: its three public origins
 * (the host layout, permanent for the environment), the deployment token family, the KMS key that
 * wraps its signing-key state and the runtime stage it was set up for.
 */
export interface AwsFreshOidcManifest {
  formatVersion: 1;
  tenantId: 'default';
  issuerOrigin: string;
  loginUiOrigin: string;
  /** Must be the Admin API's origin (`adminApi.origin`). */
  adminUiOrigin: string;
  /** AUTHRIM_TOKEN_FAMILY_ID: strictly validated; never `unset`. */
  tokenFamilyId: string;
  keyState: { kmsKeyArn: string };
  /** Must be the stage this build serves. */
  stage: AwsRuntimeStage;
}

/** The manifest's token family id is not a valid AUTHRIM_TOKEN_FAMILY_ID. */
export { TOKEN_FAMILY_ID_INVALID };
/** The manifest was written for another runtime stage than this build serves. */
export const AWS_RUNTIME_STAGE_MISMATCH = 'aws_runtime_stage_mismatch';

export const MAX_AWS_STARTUP_ASSET_BYTES = 256 * 1024 * 1024;
export const MAX_AWS_STARTUP_MANIFEST_BYTES = 2 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/u;

function invalid(): never {
  throw new Error('aws_deployment_config_invalid');
}

function exact(value: object, keys: readonly string[]) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(',') !== [...keys].sort().join(',')
  )
    invalid();
}

function nonEmpty(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max &&
    ![...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  );
}

export function assertS3Version(value: unknown): asserts value is string {
  if (!nonEmpty(value, 1024) || value === 'null') invalid();
}

/** Absent means a restored tenant; any value other than the fresh kind is refused. */
export function parseAwsDeploymentKind(
  environment: Readonly<Record<string, string | undefined>>
): AwsDeploymentKind {
  const kind = environment[DEPLOYMENT_KIND_VARIABLE];
  if (kind === undefined) return 'restored_tenant';
  if (kind !== AWS_FRESH_ENVIRONMENT_KIND) invalid();
  return kind;
}

/** A fresh environment names its kind and has no issuer origin (setting one is refused). */
export function parseAwsFreshEnvironmentLocation(
  environment: Readonly<Record<string, string | undefined>>
): AwsFreshEnvironmentLocation {
  if (
    parseAwsDeploymentKind(environment) !== AWS_FRESH_ENVIRONMENT_KIND ||
    environment.AUTHRIM_AWS_ISSUER_ORIGIN !== undefined
  )
    invalid();
  return parsePinnedLocation(environment);
}

export function parseAwsSamlDeploymentLocation(
  environment: Readonly<Record<string, string | undefined>>
): AwsSamlDeploymentLocation {
  if (parseAwsDeploymentKind(environment) !== 'restored_tenant') invalid();
  const read = (name: string) => environment[name] ?? invalid();
  const result = {
    ...parsePinnedLocation(environment),
    issuerOrigin: read('AUTHRIM_AWS_ISSUER_ORIGIN'),
  };
  let issuer: URL;
  try {
    issuer = new URL(result.issuerOrigin);
  } catch {
    return invalid();
  }
  if (
    issuer.protocol !== 'https:' ||
    issuer.origin !== result.issuerOrigin ||
    issuer.username ||
    issuer.password
  )
    invalid();
  return result;
}

/**
 * The relay external sign-in goes out through (egress/relay-invoker.ts), from
 * `AUTHRIM_AWS_EGRESS_RELAY_FUNCTION_ARN`: an unqualified function of this account and Region.
 * Absent: the deployment has no relay and external sign-in is not served.
 */
export function parseAwsEgressRelayFunctionArn(
  environment: Readonly<Record<string, string | undefined>>,
  location: Pick<AwsFreshEnvironmentLocation, 'region' | 'bucketOwner'>
): string | undefined {
  const arn = environment.AUTHRIM_AWS_EGRESS_RELAY_FUNCTION_ARN;
  if (arn === undefined) return undefined;
  const parts =
    /^arn:aws(?:-cn|-us-gov)?:lambda:([a-z0-9-]+):(\d{12}):function:[A-Za-z0-9_-]{1,64}$/u.exec(
      arn
    );
  if (!parts || parts[1] !== location.region || parts[2] !== location.bucketOwner) invalid();
  return arn;
}

/** The pinned secret and manifest every deployment kind reads; no issuer. */
function parsePinnedLocation(
  environment: Readonly<Record<string, string | undefined>>
): AwsFreshEnvironmentLocation {
  const read = (name: string) => environment[name] ?? invalid();
  const result = {
    region: read('AWS_REGION'),
    secretArn: read('AUTHRIM_AWS_RUNTIME_SECRET_ARN'),
    secretVersionId: read('AUTHRIM_AWS_RUNTIME_SECRET_VERSION_ID'),
    bucket: read('AUTHRIM_AWS_MANIFEST_BUCKET'),
    bucketOwner: read('AUTHRIM_AWS_BUCKET_OWNER'),
    manifestKey: read('AUTHRIM_AWS_MANIFEST_KEY'),
    manifestVersionId: read('AUTHRIM_AWS_MANIFEST_VERSION_ID'),
    manifestSha256: read('AUTHRIM_AWS_MANIFEST_SHA256'),
  };
  const arn =
    /^arn:(aws|aws-us-gov|aws-cn):secretsmanager:([a-z0-9-]+):(\d{12}):secret:([A-Za-z0-9/_+=.@-]+)$/u.exec(
      result.secretArn
    );
  if (
    !/^[a-z]{2}(?:-[a-z]+)+-\d$/u.test(result.region) ||
    !arn ||
    arn[2] !== result.region ||
    arn[3] !== result.bucketOwner ||
    !/^[A-Za-z0-9-]{32,64}$/u.test(result.secretVersionId) ||
    !/^\d{12}$/u.test(result.bucketOwner) ||
    !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u.test(result.bucket) ||
    /\.\.|\.-|-\./u.test(result.bucket) ||
    /^\d+\.\d+\.\d+\.\d+$/u.test(result.bucket) ||
    !nonEmpty(result.manifestKey, 1024) ||
    !HASH.test(result.manifestSha256)
  )
    invalid();
  assertS3Version(result.manifestVersionId);
  return result;
}

export function assertAwsDatabaseTlsUrl(value: unknown): asserts value is string {
  if (!nonEmpty(value, 8192)) invalid();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return invalid();
  }
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !url.hostname ||
    !url.username ||
    !url.password ||
    !url.pathname ||
    url.pathname === '/' ||
    url.hash ||
    url.hostname.includes('/') ||
    url.hostname.startsWith('[') ||
    url.searchParams.getAll('sslmode').length !== 1 ||
    url.searchParams.get('sslmode') !== 'verify-full' ||
    [...url.searchParams.keys()].some((key) => key !== 'sslmode')
  )
    invalid();
}

export function parseAwsSamlDeploymentSecrets(
  raw: string,
  expectedTenantId: string
): AwsSamlDeploymentSecrets {
  try {
    if (new TextEncoder().encode(raw).byteLength > 65_536) invalid();
    const value = JSON.parse(raw) as AwsSamlDeploymentSecrets;
    exact(value, [
      'formatVersion',
      'tenantId',
      'backupPassphrase',
      'coreDatabaseUrl',
      'piiDatabaseUrl',
      'stateDatabaseUrl',
      'flowHmacSecret',
      'lookupReadKeys',
      ...(Object.hasOwn(value, 'adminDatabaseUrl') ? ['adminDatabaseUrl'] : []),
      ...(Object.hasOwn(value, 'adminDatabaseOwnerUrl') ? ['adminDatabaseOwnerUrl'] : []),
      ...(Object.hasOwn(value, 'adminCoreDatabaseUrl') ? ['adminCoreDatabaseUrl'] : []),
      ...(Object.hasOwn(value, 'adminPiiDatabaseUrl') ? ['adminPiiDatabaseUrl'] : []),
      ...(Object.hasOwn(value, 'adminCoreWriterDatabaseUrl') ? ['adminCoreWriterDatabaseUrl'] : []),
      ...(Object.hasOwn(value, 'lookupDatabaseOwnerUrl') ? ['lookupDatabaseOwnerUrl'] : []),
      ...(Object.hasOwn(value, 'adminLookupWriterDatabaseUrl')
        ? ['adminLookupWriterDatabaseUrl']
        : []),
      ...(Object.hasOwn(value, 'adminPiiWriterDatabaseUrl') ? ['adminPiiWriterDatabaseUrl'] : []),
      ...(Object.hasOwn(value, 'tombstoneHmacKeyring') ? ['tombstoneHmacKeyring'] : []),
      ...(Object.hasOwn(value, 'otpHmacSecret') ? ['otpHmacSecret'] : []),
      ...(Object.hasOwn(value, 'vcClaimsDigestHmacKeyring') ? ['vcClaimsDigestHmacKeyring'] : []),
      ...(Object.hasOwn(value, 'loggingCursorHmacSecret') ? ['loggingCursorHmacSecret'] : []),
      ...(Object.hasOwn(value, 'adminIngressVerifySecret') ? ['adminIngressVerifySecret'] : []),
      ...(Object.hasOwn(value, 'controlDatabaseUrl') ? ['controlDatabaseUrl'] : []),
      ...(Object.hasOwn(value, 'controlDatabaseOwnerUrl') ? ['controlDatabaseOwnerUrl'] : []),
      ...(Object.hasOwn(value, 'adminAuditLogStore') ? ['adminAuditLogStore'] : []),
      ...(Object.hasOwn(value, 'replicationWriterSecret') ? ['replicationWriterSecret'] : []),
      ...(Object.hasOwn(value, 'tenantCoreEndUserDatabaseUrl')
        ? ['tenantCoreEndUserDatabaseUrl']
        : []),
      ...(Object.hasOwn(value, 'adminSettingsReaderDatabaseUrl')
        ? ['adminSettingsReaderDatabaseUrl']
        : []),
      ...(Object.hasOwn(value, 'tenantPiiEndUserDatabaseUrl')
        ? ['tenantPiiEndUserDatabaseUrl']
        : []),
      ...(Object.hasOwn(value, 'tenantCoreEndUserPublicationDatabaseUrl')
        ? ['tenantCoreEndUserPublicationDatabaseUrl']
        : []),
      ...(Object.hasOwn(value, 'tenantLookupEndUserPublicationDatabaseUrl')
        ? ['tenantLookupEndUserPublicationDatabaseUrl']
        : []),
      ...(Object.hasOwn(value, 'adminIdentityMappingReaderDatabaseUrl')
        ? ['adminIdentityMappingReaderDatabaseUrl']
        : []),
      ...(Object.hasOwn(value, 'adminIdentityMappingReviewWriterDatabaseUrl')
        ? ['adminIdentityMappingReviewWriterDatabaseUrl']
        : []),
      ...(Object.hasOwn(value, 'adminMaintenanceDatabaseUrl')
        ? ['adminMaintenanceDatabaseUrl']
        : []),
      ...(Object.hasOwn(value, 'coreMaintenanceDatabaseUrl') ? ['coreMaintenanceDatabaseUrl'] : []),
      ...(Object.hasOwn(value, 'piiMaintenanceDatabaseUrl') ? ['piiMaintenanceDatabaseUrl'] : []),
      ...(Object.hasOwn(value, 'controlMaintenanceDatabaseUrl')
        ? ['controlMaintenanceDatabaseUrl']
        : []),
      ...(Object.hasOwn(value, 'loginUiProxySecret') ? ['loginUiProxySecret'] : []),
      ...(Object.hasOwn(value, 'loginUiOriginVerifySecret') ? ['loginUiOriginVerifySecret'] : []),
    ]);
    if (Object.hasOwn(value, 'adminAuditLogStore'))
      value.adminAuditLogStore = parseAwsAdminAuditLogStore(value.adminAuditLogStore);
    if (
      Object.hasOwn(value, 'adminIngressVerifySecret') &&
      (typeof value.adminIngressVerifySecret !== 'string' ||
        !/^[A-Za-z0-9_-]{43,128}$/u.test(value.adminIngressVerifySecret))
    )
      invalid();
    // The login UI secrets: both or neither, each the ingress secret's shape, only in a fresh
    // environment's secret, and no two of the three CloudFront-facing secrets the same.
    if (
      Object.hasOwn(value, 'loginUiProxySecret') !==
        Object.hasOwn(value, 'loginUiOriginVerifySecret') ||
      (Object.hasOwn(value, 'loginUiProxySecret') &&
        (!Object.hasOwn(value, 'adminIngressVerifySecret') ||
          typeof value.loginUiProxySecret !== 'string' ||
          typeof value.loginUiOriginVerifySecret !== 'string' ||
          !/^[A-Za-z0-9_-]{43,128}$/u.test(value.loginUiProxySecret) ||
          !/^[A-Za-z0-9_-]{43,128}$/u.test(value.loginUiOriginVerifySecret) ||
          new Set([
            value.adminIngressVerifySecret,
            value.loginUiProxySecret,
            value.loginUiOriginVerifySecret,
          ]).size !== 3))
    )
      invalid();
    // The same shape setup generates for LOGGING_CURSOR_HMAC_SECRET (base64url, 32+ characters).
    if (
      Object.hasOwn(value, 'loggingCursorHmacSecret') &&
      (typeof value.loggingCursorHmacSecret !== 'string' ||
        value.loggingCursorHmacSecret.length < 32 ||
        value.loggingCursorHmacSecret.length > 4096 ||
        !/^[A-Za-z0-9_-]+$/u.test(value.loggingCursorHmacSecret))
    )
      invalid();
    if (
      Object.hasOwn(value, 'otpHmacSecret') &&
      (!Object.hasOwn(value, 'adminIngressVerifySecret') ||
        typeof value.otpHmacSecret !== 'string' ||
        value.otpHmacSecret.length < 32 ||
        value.otpHmacSecret.length > 4096 ||
        !/^[A-Za-z0-9_-]+$/u.test(value.otpHmacSecret))
    )
      invalid();
    if (Object.hasOwn(value, 'replicationWriterSecret'))
      assertReplicationSecret(value.replicationWriterSecret);
    // Both or neither, and only beside the Lookup writer they are generated with.
    if (
      Object.hasOwn(value, 'adminPiiWriterDatabaseUrl') !==
        Object.hasOwn(value, 'tombstoneHmacKeyring') ||
      (Object.hasOwn(value, 'adminPiiWriterDatabaseUrl') &&
        !Object.hasOwn(value, 'adminLookupWriterDatabaseUrl'))
    )
      invalid();
    // All seven or none, only beside the Admin database and its readers and the Lookup database,
    // and only in a fresh environment's secret (the one that has the console ingress secret).
    if (
      [
        'adminSettingsReaderDatabaseUrl',
        'tenantPiiEndUserDatabaseUrl',
        'tenantCoreEndUserPublicationDatabaseUrl',
        'tenantLookupEndUserPublicationDatabaseUrl',
        'adminIdentityMappingReaderDatabaseUrl',
        'adminIdentityMappingReviewWriterDatabaseUrl',
      ].some(
        (key) => Object.hasOwn(value, key) !== Object.hasOwn(value, 'tenantCoreEndUserDatabaseUrl')
      ) ||
      (Object.hasOwn(value, 'tenantCoreEndUserDatabaseUrl') &&
        (!Object.hasOwn(value, 'adminDatabaseUrl') ||
          !Object.hasOwn(value, 'adminDatabaseOwnerUrl') ||
          !Object.hasOwn(value, 'adminCoreDatabaseUrl') ||
          !Object.hasOwn(value, 'adminIngressVerifySecret') ||
          !Object.hasOwn(value, 'lookupDatabaseOwnerUrl') ||
          !Object.hasOwn(value, 'adminLookupWriterDatabaseUrl')))
    )
      invalid();
    // All four background-task maintenance roles or none, only in a fresh environment with Admin,
    // Control and the admin audit log store.
    if (
      [
        'coreMaintenanceDatabaseUrl',
        'piiMaintenanceDatabaseUrl',
        'controlMaintenanceDatabaseUrl',
      ].some(
        (key) => Object.hasOwn(value, key) !== Object.hasOwn(value, 'adminMaintenanceDatabaseUrl')
      ) ||
      (Object.hasOwn(value, 'adminMaintenanceDatabaseUrl') &&
        (!Object.hasOwn(value, 'adminDatabaseUrl') ||
          !Object.hasOwn(value, 'adminDatabaseOwnerUrl') ||
          !Object.hasOwn(value, 'adminCoreDatabaseUrl') ||
          !Object.hasOwn(value, 'adminPiiDatabaseUrl') ||
          !Object.hasOwn(value, 'controlDatabaseUrl') ||
          !Object.hasOwn(value, 'controlDatabaseOwnerUrl') ||
          !Object.hasOwn(value, 'adminAuditLogStore') ||
          !Object.hasOwn(value, 'adminIngressVerifySecret')))
    )
      invalid();
    if (Object.hasOwn(value, 'tombstoneHmacKeyring')) {
      if (
        typeof value.tombstoneHmacKeyring !== 'string' ||
        value.tombstoneHmacKeyring.length > 32_768
      )
        invalid();
      parseTombstoneHmacKeyring(value.tombstoneHmacKeyring);
    }
    if (Object.hasOwn(value, 'vcClaimsDigestHmacKeyring')) {
      if (
        typeof value.vcClaimsDigestHmacKeyring !== 'string' ||
        value.vcClaimsDigestHmacKeyring.length > 32_768
      )
        invalid();
      parseTombstoneHmacKeyring(value.vcClaimsDigestHmacKeyring);
    }
    const isArray = (input: unknown): boolean => Array.isArray(input);
    if (
      value.formatVersion !== 1 ||
      value.tenantId !== expectedTenantId ||
      typeof value.backupPassphrase !== 'string' ||
      value.backupPassphrase.length < 16 ||
      value.backupPassphrase.length > 1024 ||
      !nonEmpty(value.flowHmacSecret, 4096) ||
      value.flowHmacSecret.length < 32 ||
      !isArray(value.lookupReadKeys) ||
      value.lookupReadKeys.length < 1 ||
      value.lookupReadKeys.length > 2
    )
      invalid();
    for (const url of [
      value.coreDatabaseUrl,
      value.piiDatabaseUrl,
      value.stateDatabaseUrl,
      ...(Object.hasOwn(value, 'adminDatabaseUrl') ? [value.adminDatabaseUrl] : []),
      ...(Object.hasOwn(value, 'adminDatabaseOwnerUrl') ? [value.adminDatabaseOwnerUrl] : []),
      ...(Object.hasOwn(value, 'adminCoreDatabaseUrl') ? [value.adminCoreDatabaseUrl] : []),
      ...(Object.hasOwn(value, 'adminPiiDatabaseUrl') ? [value.adminPiiDatabaseUrl] : []),
      ...(Object.hasOwn(value, 'adminCoreWriterDatabaseUrl')
        ? [value.adminCoreWriterDatabaseUrl]
        : []),
      ...(Object.hasOwn(value, 'lookupDatabaseOwnerUrl') ? [value.lookupDatabaseOwnerUrl] : []),
      ...(Object.hasOwn(value, 'adminLookupWriterDatabaseUrl')
        ? [value.adminLookupWriterDatabaseUrl]
        : []),
      ...(Object.hasOwn(value, 'adminPiiWriterDatabaseUrl')
        ? [value.adminPiiWriterDatabaseUrl]
        : []),
      ...(Object.hasOwn(value, 'controlDatabaseUrl') ? [value.controlDatabaseUrl] : []),
      ...(Object.hasOwn(value, 'controlDatabaseOwnerUrl') ? [value.controlDatabaseOwnerUrl] : []),
      ...(Object.hasOwn(value, 'tenantCoreEndUserDatabaseUrl')
        ? [value.tenantCoreEndUserDatabaseUrl]
        : []),
      ...(Object.hasOwn(value, 'adminSettingsReaderDatabaseUrl')
        ? [value.adminSettingsReaderDatabaseUrl]
        : []),
      ...(Object.hasOwn(value, 'tenantPiiEndUserDatabaseUrl')
        ? [value.tenantPiiEndUserDatabaseUrl]
        : []),
      ...(Object.hasOwn(value, 'tenantCoreEndUserPublicationDatabaseUrl')
        ? [value.tenantCoreEndUserPublicationDatabaseUrl]
        : []),
      ...(Object.hasOwn(value, 'tenantLookupEndUserPublicationDatabaseUrl')
        ? [value.tenantLookupEndUserPublicationDatabaseUrl]
        : []),
      ...(Object.hasOwn(value, 'adminIdentityMappingReaderDatabaseUrl')
        ? [value.adminIdentityMappingReaderDatabaseUrl]
        : []),
      ...(Object.hasOwn(value, 'adminIdentityMappingReviewWriterDatabaseUrl')
        ? [value.adminIdentityMappingReviewWriterDatabaseUrl]
        : []),
      ...(Object.hasOwn(value, 'adminMaintenanceDatabaseUrl')
        ? [value.adminMaintenanceDatabaseUrl]
        : []),
      ...(Object.hasOwn(value, 'coreMaintenanceDatabaseUrl')
        ? [value.coreMaintenanceDatabaseUrl]
        : []),
      ...(Object.hasOwn(value, 'piiMaintenanceDatabaseUrl')
        ? [value.piiMaintenanceDatabaseUrl]
        : []),
      ...(Object.hasOwn(value, 'controlMaintenanceDatabaseUrl')
        ? [value.controlMaintenanceDatabaseUrl]
        : []),
    ])
      assertAwsDatabaseTlsUrl(url);
    const generations = new Set<number>();
    for (const key of value.lookupReadKeys) {
      exact(key, ['generation', 'secret']);
      if (
        !Number.isSafeInteger(key.generation) ||
        key.generation < 1 ||
        generations.has(key.generation) ||
        !nonEmpty(key.secret, 4096) ||
        key.secret.length < 32
      )
        invalid();
      generations.add(key.generation);
    }
    return value;
  } catch {
    return invalid();
  }
}

/**
 * Exact keys, the fresh kind and the Admin API opt-in. A restored-tenant manifest (or any key of
 * one) is refused here, and this manifest is refused by parseAwsSamlDeploymentManifest (`kind`
 * is not one of its keys): the two kinds never mix.
 */
export function parseAwsFreshEnvironmentManifest(raw: string): AwsFreshEnvironmentManifest {
  try {
    if (new TextEncoder().encode(raw).byteLength > MAX_AWS_STARTUP_MANIFEST_BYTES) invalid();
    const value = JSON.parse(raw) as AwsFreshEnvironmentManifest;
    exact(value, [
      'kind',
      'formatVersion',
      'environmentName',
      'adminApi',
      ...(Object.hasOwn(value, 'oidc') ? ['oidc'] : []),
      ...(Object.hasOwn(value, 'email') ? ['email'] : []),
    ]);
    if (
      value.kind !== AWS_FRESH_ENVIRONMENT_KIND ||
      value.formatVersion !== 1 ||
      typeof value.environmentName !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(value.environmentName)
    )
      invalid();
    value.adminApi = normalizeAwsAdminApiConfig(value.adminApi);
    if (Object.hasOwn(value, 'oidc'))
      value.oidc = parseFreshOidcManifest(value.oidc, value.adminApi);
    if (Object.hasOwn(value, 'email')) value.email = parseFreshEmailManifest(value.email);
    return value;
  } catch (error) {
    // The two refusals a setup mistake can cause are named; every other one is not.
    if (
      error instanceof Error &&
      (error.message === TOKEN_FAMILY_ID_INVALID || error.message === AWS_RUNTIME_STAGE_MISMATCH)
    )
      throw error;
    return invalid();
  }
}

/** An HTTPS origin exactly as `URL.origin` writes it: no path, query, fragment or credentials. */
function assertHttpsOrigin(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length > 2048) invalid();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return invalid();
  }
  if (url.protocol !== 'https:' || url.origin !== value || url.username || url.password) invalid();
}

function parseFreshEmailManifest(raw: unknown): AwsFreshEmailManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid();
  const value = raw as AwsFreshEmailManifest;
  if (value.formatVersion !== 1) invalid();
  if (value.provider === 'disabled') {
    exact(value, ['formatVersion', 'provider']);
    return value;
  }
  if (value.provider === 'ses') {
    exact(value, [
      'formatVersion',
      'provider',
      'fromAddress',
      ...(Object.hasOwn(value, 'fromName') ? ['fromName'] : []),
      ...(Object.hasOwn(value, 'configurationSetName') ? ['configurationSetName'] : []),
    ]);
    if (
      !nonEmpty(value.fromAddress, 320) ||
      !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/u.test(value.fromAddress)
    ) {
      invalid();
    }
    if (
      Object.hasOwn(value, 'fromName') &&
      (!nonEmpty(value.fromName, 128) ||
        value.fromName.trim().length === 0 ||
        /["<>\\]/u.test(value.fromName))
    ) {
      invalid();
    }
    if (
      Object.hasOwn(value, 'configurationSetName') &&
      (!nonEmpty(value.configurationSetName, 64) ||
        !/^[A-Za-z0-9_-]{1,64}$/u.test(value.configurationSetName))
    ) {
      invalid();
    }
    return value;
  }
  return invalid();
}

/**
 * The `oidc` block: exact keys, three HTTPS origins forming an accepted host layout with the
 * console at the Admin API's origin, a valid token family id (TOKEN_FAMILY_ID_INVALID) and the
 * stage this build serves (AWS_RUNTIME_STAGE_MISMATCH). Returned unchanged, so its canonical
 * bytes are the stored ones.
 */
function parseFreshOidcManifest(raw: unknown, adminApi: AwsAdminApiConfig): AwsFreshOidcManifest {
  const value = raw as AwsFreshOidcManifest;
  exact(value, [
    'formatVersion',
    'tenantId',
    'issuerOrigin',
    'loginUiOrigin',
    'adminUiOrigin',
    'tokenFamilyId',
    'keyState',
    'stage',
  ]);
  exact(value.keyState, ['kmsKeyArn']);
  if (value.formatVersion !== 1 || value.tenantId !== 'default') invalid();
  assertHttpsOrigin(value.issuerOrigin);
  assertHttpsOrigin(value.loginUiOrigin);
  assertHttpsOrigin(value.adminUiOrigin);
  if (value.adminUiOrigin !== adminApi.origin) invalid();
  try {
    buildAwsHostMap({
      issuerOrigin: value.issuerOrigin,
      loginUiOrigin: value.loginUiOrigin,
      adminUiOrigin: value.adminUiOrigin,
    });
  } catch {
    invalid();
  }
  if (typeof value.keyState.kmsKeyArn !== 'string' || !KMS_KEY_ARN.test(value.keyState.kmsKeyArn))
    invalid();
  if (
    typeof value.tokenFamilyId !== 'string' ||
    tokenFamilyIds({ AUTHRIM_TOKEN_FAMILY_ID: value.tokenFamilyId }).kind !== 'configured'
  )
    throw new Error(TOKEN_FAMILY_ID_INVALID);
  if (!isAwsRuntimeStage(value.stage)) invalid();
  if (value.stage !== AWS_RUNTIME_STAGE) throw new Error(AWS_RUNTIME_STAGE_MISMATCH);
  return value;
}

export function parseAwsSamlDeploymentManifest(raw: string): AwsSamlDeploymentManifest {
  try {
    if (new TextEncoder().encode(raw).byteLength > MAX_AWS_STARTUP_MANIFEST_BYTES) invalid();
    const value = JSON.parse(raw) as AwsSamlDeploymentManifest;
    exact(value, [
      'formatVersion',
      'evidence',
      'backup',
      'supplement',
      'core',
      'pii',
      'environmentName',
      'spEntityIds',
      'allocationScope',
      ...(Object.hasOwn(value, 'destinationUi') ? ['destinationUi'] : []),
      ...(Object.hasOwn(value, 'authState') ? ['authState'] : []),
      ...(Object.hasOwn(value, 'replicationWriter') ? ['replicationWriter'] : []),
      ...(Object.hasOwn(value, 'adminApi') ? ['adminApi'] : []),
    ]);
    if (Object.hasOwn(value, 'adminApi'))
      value.adminApi = normalizeAwsAdminApiConfig(value.adminApi);
    if (Object.hasOwn(value, 'replicationWriter')) {
      value.replicationWriter = parseReplicationWriterConfiguration(
        JSON.stringify(value.replicationWriter)
      );
      if (
        value.replicationWriter.tenantId !== value.evidence?.tenantId ||
        (value.replicationWriter.version === 1
          ? value.replicationWriter.generationId !== value.evidence?.restoreId
          : value.replicationWriter.restoreId !== value.evidence?.restoreId)
      )
        invalid();
    }
    if (Object.hasOwn(value, 'destinationUi'))
      value.destinationUi = normalizeAwsRuntimeUiConfig(value.destinationUi);
    if (Object.hasOwn(value, 'authState'))
      value.authState = normalizeAwsAuthStateConfig(value.authState, {
        restoreId: value.evidence?.restoreId,
      });
    exact(value.backup, ['receipt', 'selection', 'datasets', 'maxSnapshotAgeMs', 'parts']);
    exact(value.core, ['targetId', 'bindingRefs']);
    exact(value.pii, ['targetId', 'bindingRefs']);
    const isArray = (input: unknown): boolean => Array.isArray(input);
    if (
      value.formatVersion !== 1 ||
      !value.evidence ||
      !value.backup.receipt ||
      !isArray(value.backup.parts) ||
      value.backup.parts.length === 0 ||
      value.backup.parts.length > 128 ||
      !isArray(value.backup.receipt.parts) ||
      value.backup.receipt.parts.length !== value.backup.parts.length ||
      !Array.isArray(value.spEntityIds) ||
      value.spEntityIds.length === 0 ||
      !['shared_pool', 'tenant_exclusive'].includes(value.allocationScope)
    )
      invalid();
    let bytes = 0;
    const identities = new Set<string>();
    for (const pin of [...value.backup.parts, value.supplement]) {
      exact(pin, ['key', 'versionId', 'size', 'sha256']);
      assertS3Version(pin.versionId);
      if (
        !nonEmpty(pin.key, 1024) ||
        !Number.isSafeInteger(pin.size) ||
        pin.size < 1 ||
        !HASH.test(pin.sha256)
      )
        invalid();
      const identity = JSON.stringify([pin.key, pin.versionId]);
      if (identities.has(identity)) invalid();
      identities.add(identity);
      bytes += pin.size;
      if (!Number.isSafeInteger(bytes) || bytes > MAX_AWS_STARTUP_ASSET_BYTES) invalid();
    }
    for (let index = 0; index < value.backup.parts.length; index++) {
      const pin = value.backup.parts[index];
      const receipt = value.backup.receipt.parts[index];
      if (pin.size !== receipt.size || pin.sha256 !== receipt.sha256) invalid();
    }
    if (value.supplement.sha256 !== value.evidence.supplementFileSha256) invalid();
    return value;
  } catch {
    return invalid();
  }
}
