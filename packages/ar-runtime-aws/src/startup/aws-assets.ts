import { createHash } from 'node:crypto';
import { mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { canonicalRestoreJson } from '../import/restore-evidence';
import { normalizeAwsAuthStateConfig } from '../storage/auth-state-config';
import {
  AWS_ADMIN_API_AUDIT_STORE_REQUIRED,
  AWS_ADMIN_API_CONTROL_DATABASE_REQUIRED,
  AWS_ADMIN_API_CORE_WRITER_DATABASE_URL_REQUIRED,
  AWS_ADMIN_API_LOOKUP_WRITER_DATABASE_URL_REQUIRED,
  AWS_ADMIN_API_MODE_PROFILE_MISMATCH,
  AWS_ADMIN_API_PROFILE_WRITES_CORE,
  AWS_ADMIN_API_PROFILE_WRITES_LOOKUP,
  AWS_ADMIN_API_PROFILE_WRITES_PII,
  AWS_ADMIN_API_PII_WRITER_DATABASE_URL_REQUIRED,
  assertAwsAdminApiDeployment,
  assertAwsAdminAuditComposition,
  assertAwsAdminApiSecrets,
  assertAwsAdminControlComposition,
  awsAdminApiComposesWrites,
} from '../admin/admin-api-config';
import { PLATFORM_TENANT_ID } from '../admin/admin-setup-state';
import { AWS_ADMIN_API_USERS_LOOKUP_KEY_ROTATION_UNSUPPORTED } from '../admin/admin-lookup-keys';
import type { AwsLogArchiveConfig } from '../logging/aws-log-archive';
import {
  loadActivatedAwsSamlTenant,
  type LoadActivatedAwsSamlTenantInput,
} from './load-activated-tenant';
import { loadAwsFreshEnvironment, type LoadedAwsFreshEnvironment } from './load-fresh-environment';
import {
  AWS_RUNTIME_STAGE_MISMATCH,
  MAX_AWS_STARTUP_MANIFEST_BYTES,
  TOKEN_FAMILY_ID_INVALID,
  parseAwsFreshEnvironmentManifest,
  parseAwsSamlDeploymentManifest,
  type AwsFreshEnvironmentLocation,
  parseAwsSamlDeploymentSecrets,
  type AwsSamlDeploymentLocation,
  type AwsS3ObjectPin,
} from './deployment-config';

export interface AwsAssetReader {
  getSecret(input: { arn: string; versionId: string; signal: AbortSignal }): Promise<{
    arn: string | undefined;
    versionId: string | undefined;
    value: string | undefined;
  }>;
  getObject(input: {
    bucket: string;
    owner: string;
    key: string;
    versionId: string;
    signal: AbortSignal;
  }): Promise<{
    versionId: string | undefined;
    size: number | undefined;
    body: AsyncIterable<Uint8Array>;
    close(): void;
  }>;
  close(): void;
}

function invalid(): never {
  throw new Error('aws_deployment_assets_invalid');
}

/** SDK clients are reused for warm invocations; only pinned read APIs are exposed. */
export function createAwsSdkAssetReader(region: string | undefined): AwsAssetReader {
  const clientConfig = {
    region,
    maxAttempts: 2,
    ignoreConfiguredEndpointUrls: true,
    requestHandler: {
      connectionTimeout: 3_000,
      requestTimeout: 15_000,
      httpsAgent: { maxSockets: 4 },
    },
  };
  const s3 = new S3Client(clientConfig);
  const secrets = new SecretsManagerClient(clientConfig);
  return {
    async getSecret(input) {
      const value = await secrets.send(
        new GetSecretValueCommand({ SecretId: input.arn, VersionId: input.versionId }),
        { abortSignal: input.signal }
      );
      return { arn: value.ARN, versionId: value.VersionId, value: value.SecretString };
    },
    async getObject(input) {
      const value = await s3.send(
        new GetObjectCommand({
          Bucket: input.bucket,
          Key: input.key,
          VersionId: input.versionId,
          ExpectedBucketOwner: input.owner,
        }),
        { abortSignal: input.signal }
      );
      const body = value.Body;
      if (!(body instanceof Readable)) {
        if (body && 'cancel' in body && typeof body.cancel === 'function') await body.cancel();
        invalid();
      }
      const abort = () => body.destroy(new Error('aws_asset_read_aborted'));
      input.signal.addEventListener('abort', abort, { once: true });
      if (input.signal.aborted) abort();
      return {
        versionId: value.VersionId,
        size: value.ContentLength,
        body: body as AsyncIterable<Uint8Array>,
        close() {
          input.signal.removeEventListener('abort', abort);
          body.destroy();
        },
      };
    },
    close() {
      s3.destroy();
      secrets.destroy();
    },
  };
}

async function consumeObject(input: {
  reader: AwsAssetReader;
  location: Pick<AwsSamlDeploymentLocation, 'bucket' | 'bucketOwner'>;
  key: string;
  versionId: string;
  expectedSize?: number;
  expectedSha256: string;
  maxBytes: number;
  signal: AbortSignal;
  write(chunk: Uint8Array): Promise<void>;
}) {
  const object = await input.reader.getObject({
    bucket: input.location.bucket,
    owner: input.location.bucketOwner,
    key: input.key,
    versionId: input.versionId,
    signal: input.signal,
  });
  try {
    if (
      object.versionId !== input.versionId ||
      !Number.isSafeInteger(object.size) ||
      (object.size ?? 0) < 1 ||
      (object.size ?? 0) > input.maxBytes ||
      (input.expectedSize !== undefined && object.size !== input.expectedSize)
    )
      invalid();
    let size = 0;
    const hash = createHash('sha256');
    for await (const chunk of object.body) {
      input.signal.throwIfAborted();
      if (!(chunk instanceof Uint8Array)) invalid();
      size += chunk.byteLength;
      if (size > input.maxBytes || size > (object.size ?? 0)) invalid();
      hash.update(chunk);
      await input.write(chunk);
    }
    if (size !== object.size || hash.digest('hex') !== input.expectedSha256) invalid();
  } finally {
    object.close();
  }
}

async function downloadAsset(
  reader: AwsAssetReader,
  location: AwsSamlDeploymentLocation,
  pin: AwsS3ObjectPin,
  path: string,
  signal: AbortSignal
) {
  const file = await open(path, 'wx', 0o600);
  try {
    await consumeObject({
      reader,
      location,
      key: pin.key,
      versionId: pin.versionId,
      expectedSize: pin.size,
      expectedSha256: pin.sha256,
      maxBytes: pin.size,
      signal,
      write: async (chunk) => {
        await file.writeFile(chunk);
      },
    });
  } finally {
    await file.close();
  }
}

/** The pinned manifest document's text (version, size and SHA-256 checked while reading). */
async function readPinnedManifest(
  reader: AwsAssetReader,
  location: AwsFreshEnvironmentLocation,
  signal: AbortSignal
): Promise<string> {
  const chunks: Uint8Array[] = [];
  await consumeObject({
    reader,
    location,
    key: location.manifestKey,
    versionId: location.manifestVersionId,
    expectedSha256: location.manifestSha256,
    maxBytes: MAX_AWS_STARTUP_MANIFEST_BYTES,
    signal,
    write: async (chunk) => {
      chunks.push(chunk.slice());
    },
  });
  const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/** The pinned deployment secret version's text. */
async function readPinnedSecret(
  reader: AwsAssetReader,
  location: AwsFreshEnvironmentLocation,
  signal: AbortSignal
): Promise<string> {
  const secret = await reader.getSecret({
    arn: location.secretArn,
    versionId: location.secretVersionId,
    signal,
  });
  if (
    secret.arn !== location.secretArn ||
    secret.versionId !== location.secretVersionId ||
    secret.value === undefined
  )
    invalid();
  return secret.value;
}

/** Download trusted inputs for one issuer; never execute SQL imports during a cold start. */
export async function loadAwsSamlDeployment(input: {
  location: AwsSamlDeploymentLocation;
  reader: AwsAssetReader;
  /** Test seam; production always uses the verified published-state loader. */
  loadTenant?: typeof loadActivatedAwsSamlTenant;
  /** See LoadActivatedAwsSamlTenantOptions; only the Lambda serving entries pass 'serving'. */
  startupReadiness?: 'full' | 'serving';
}): Promise<Awaited<ReturnType<typeof loadActivatedAwsSamlTenant>>> {
  const location = structuredClone(input.location);
  const signal = AbortSignal.timeout(25_000);
  let directory: string | undefined;
  let loaded: Awaited<ReturnType<typeof loadActivatedAwsSamlTenant>> | undefined;
  try {
    const raw = await readPinnedManifest(input.reader, location, signal);
    const manifest = parseAwsSamlDeploymentManifest(raw);
    normalizeAwsAuthStateConfig(manifest.authState, {
      accountId: location.bucketOwner,
      region: location.region,
      restoreId: manifest.evidence.restoreId,
    });
    if (
      raw !== canonicalRestoreJson(manifest) ||
      manifest.evidence.issuer !== location.issuerOrigin
    )
      invalid();
    const config = parseAwsSamlDeploymentSecrets(
      await readPinnedSecret(input.reader, location, signal),
      manifest.evidence.tenantId
    );
    if (
      (manifest.replicationWriter === undefined) !==
        (config.replicationWriterSecret === undefined) ||
      // A restored tenant has no CloudFront admin ingress yet: its secret must not carry one.
      config.adminIngressVerifySecret !== undefined ||
      // Nor a Control database (provisioned for fresh environments only).
      config.controlDatabaseUrl !== undefined ||
      config.controlDatabaseOwnerUrl !== undefined ||
      // Nor an admin audit log store, nor (so) a writing Admin API or its Core writer role.
      config.adminAuditLogStore !== undefined ||
      config.adminCoreWriterDatabaseUrl !== undefined ||
      // Nor the Lookup database of a fresh environment's client writes.
      config.lookupDatabaseOwnerUrl !== undefined ||
      config.adminLookupWriterDatabaseUrl !== undefined ||
      // Nor the PII writer, tombstone keyring and OTP HMAC secret of a fresh environment's user writes.
      config.adminPiiWriterDatabaseUrl !== undefined ||
      config.tombstoneHmacKeyring !== undefined ||
      config.otpHmacSecret !== undefined ||
      // Nor the tenant runtime readers of a fresh environment.
      config.tenantCoreEndUserDatabaseUrl !== undefined ||
      config.adminSettingsReaderDatabaseUrl !== undefined ||
      config.tenantPiiEndUserDatabaseUrl !== undefined ||
      config.tenantCoreEndUserPublicationDatabaseUrl !== undefined ||
      config.tenantLookupEndUserPublicationDatabaseUrl !== undefined ||
      config.adminIdentityMappingReaderDatabaseUrl !== undefined ||
      config.adminIdentityMappingReviewWriterDatabaseUrl !== undefined ||
      config.adminMaintenanceDatabaseUrl !== undefined ||
      config.coreMaintenanceDatabaseUrl !== undefined ||
      config.piiMaintenanceDatabaseUrl !== undefined ||
      config.controlMaintenanceDatabaseUrl !== undefined ||
      (manifest.adminApi !== undefined && awsAdminApiComposesWrites(manifest.adminApi))
    )
      invalid();
    assertAwsAdminApiDeployment(manifest.adminApi, config, location.issuerOrigin);
    directory = await mkdtemp(join(await realpath(tmpdir()), 'authrim-aws-startup-'));
    const partPaths: string[] = [];
    for (let index = 0; index < manifest.backup.parts.length; index++) {
      const path = join(directory, `part-${index}.authrim`);
      await downloadAsset(input.reader, location, manifest.backup.parts[index], path, signal);
      partPaths.push(path);
    }
    const supplementPath = join(directory, 'supplement.json');
    await downloadAsset(input.reader, location, manifest.supplement, supplementPath, signal);
    signal.throwIfAborted();
    const tenantInput: LoadActivatedAwsSamlTenantInput = {
      backup: {
        partPaths,
        receipt: manifest.backup.receipt,
        selection: manifest.backup.selection,
        datasets: manifest.backup.datasets,
        maxSnapshotAgeMs: manifest.backup.maxSnapshotAgeMs,
        passphrase: config.backupPassphrase,
        signal,
      },
      supplement: { path: supplementPath, expectedSha256: manifest.supplement.sha256 },
      evidence: manifest.evidence,
      core: { ...manifest.core, connectionString: config.coreDatabaseUrl },
      pii: { ...manifest.pii, connectionString: config.piiDatabaseUrl },
      state: { connectionString: config.stateDatabaseUrl },
      environmentName: manifest.environmentName,
      spEntityIds: manifest.spEntityIds,
      allocationScope: manifest.allocationScope,
      ...(manifest.destinationUi === undefined ? {} : { destinationUi: manifest.destinationUi }),
      ...(manifest.authState === undefined ? {} : { authState: manifest.authState }),
      awsFlowRuntimeHmacSecret: config.flowHmacSecret,
      awsLookupReadKeys: config.lookupReadKeys,
      ...(manifest.adminApi === undefined
        ? {}
        : {
            adminApi: {
              config: manifest.adminApi,
              // Present: assertAwsAdminApiDeployment above refused the deployment otherwise.
              adminDatabaseUrl: config.adminDatabaseUrl as string,
              adminCoreDatabaseUrl: config.adminCoreDatabaseUrl as string,
              adminPiiDatabaseUrl: config.adminPiiDatabaseUrl as string,
              loggingCursorHmacSecret: config.loggingCursorHmacSecret as string,
            },
          }),
    };
    const loadTenant = input.loadTenant ?? loadActivatedAwsSamlTenant;
    loaded = await (input.startupReadiness === 'serving'
      ? loadTenant(tenantInput, {}, { startupReadiness: 'serving' })
      : loadTenant(tenantInput));
    if (manifest.replicationWriter !== undefined) {
      loaded.runtime.env.AUTHRIM_REPLICATION_WRITER = canonicalRestoreJson(
        manifest.replicationWriter
      );
      loaded.runtime.env.AUTHRIM_REPLICATION_WRITER_SECRET = config.replicationWriterSecret;
    }
    signal.throwIfAborted();
    await rm(directory, { recursive: true });
    directory = undefined;
    return loaded;
  } catch {
    await loaded?.close().catch(() => undefined);
    throw new Error('aws_deployment_load_failed');
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

function databaseUser(url: string | undefined): string | undefined {
  try {
    return url === undefined ? undefined : decodeURIComponent(new URL(url).username);
  } catch {
    return undefined;
  }
}

function databaseTarget(url: string): string {
  const parsed = new URL(url);
  return JSON.stringify([parsed.hostname, parsed.port, parsed.pathname]);
}

/**
 * Download and check a fresh environment's inputs (no backup, nothing restored), then build its
 * console runtime, and with the manifest's `oidc` block its tenant runtime too (the tenant's two
 * SELECT-only readers, the flow secret and the login UI's shared secret are handed on for it). The secret has the same shape a restored tenant's has, for the platform
 * tenant `default`; of its URLs only the Admin runtime role's, the Core and PII readers' and the
 * state database's are handed on. There is no issuer, so the console-host rule of
 * assertAwsAdminApiDeployment has nothing to compare with: only its secret half applies.
 */
export async function loadAwsFreshEnvironmentDeployment(input: {
  location: AwsFreshEnvironmentLocation;
  reader: AwsAssetReader;
  /** Optional S3 Iceberg cold log archive configuration (`AUTHRIM_AWS_LOG_ARCHIVE_BUCKET`). */
  logArchive?: AwsLogArchiveConfig;
  /** Set on `AdminTaskFunction` so `<family>_maintenance` roles are used when stored in the secret. */
  maintenanceTaskMode?: boolean;
  /** Test seam; production always uses the fresh-environment loader. */
  loadEnvironment?: typeof loadAwsFreshEnvironment;
}): Promise<LoadedAwsFreshEnvironment> {
  const location = structuredClone(input.location);
  const signal = AbortSignal.timeout(25_000);
  try {
    const raw = await readPinnedManifest(input.reader, location, signal);
    const manifest = parseAwsFreshEnvironmentManifest(raw);
    if (raw !== canonicalRestoreJson(manifest)) invalid();
    const config = parseAwsSamlDeploymentSecrets(
      await readPinnedSecret(input.reader, location, signal),
      PLATFORM_TENANT_ID
    );
    // Nothing is replicated from a fresh environment; its console host is behind CloudFront only.
    if (
      config.replicationWriterSecret !== undefined ||
      config.adminIngressVerifySecret === undefined
    )
      invalid();
    assertAwsAdminApiSecrets(config);
    // The Control database's runtime role and its owner are stored together or not at all.
    const controlDatabaseUrl = config.controlDatabaseUrl;
    if ((controlDatabaseUrl === undefined) !== (config.controlDatabaseOwnerUrl === undefined))
      invalid();
    assertAwsAdminControlComposition({
      composesWrites: awsAdminApiComposesWrites(manifest.adminApi),
      controlDatabaseUrl,
    });
    assertAwsAdminAuditComposition({
      composesWrites: awsAdminApiComposesWrites(manifest.adminApi),
      auditStorePresent: config.adminAuditLogStore !== undefined,
    });
    const adminDatabaseUrl = config.adminDatabaseUrl as string;
    const adminCoreDatabaseUrl = config.adminCoreDatabaseUrl as string;
    const adminPiiDatabaseUrl = config.adminPiiDatabaseUrl as string;
    // The Core writer role: stored only beside the audit store, connected only by a profile that
    // writes the Core database, which refuses to start without it (named, below).
    const adminCoreWriterDatabaseUrl = config.adminCoreWriterDatabaseUrl;
    if (adminCoreWriterDatabaseUrl !== undefined && config.adminAuditLogStore === undefined)
      invalid();
    if (
      AWS_ADMIN_API_PROFILE_WRITES_CORE[manifest.adminApi.profile] &&
      adminCoreWriterDatabaseUrl === undefined
    )
      throw new Error(AWS_ADMIN_API_CORE_WRITER_DATABASE_URL_REQUIRED);
    const servedCoreWriter = AWS_ADMIN_API_PROFILE_WRITES_CORE[manifest.adminApi.profile]
      ? adminCoreWriterDatabaseUrl
      : undefined;
    // The Lookup database: its owner and writer stored together beside the audit store, or not at
    // all; the writer connected only by a profile that writes the Lookup database, which refuses
    // to start without it (named, below).
    const adminLookupWriterDatabaseUrl = config.adminLookupWriterDatabaseUrl;
    if (
      (adminLookupWriterDatabaseUrl === undefined) !==
        (config.lookupDatabaseOwnerUrl === undefined) ||
      (adminLookupWriterDatabaseUrl !== undefined && config.adminAuditLogStore === undefined)
    )
      invalid();
    if (
      AWS_ADMIN_API_PROFILE_WRITES_LOOKUP[manifest.adminApi.profile] &&
      adminLookupWriterDatabaseUrl === undefined
    )
      throw new Error(AWS_ADMIN_API_LOOKUP_WRITER_DATABASE_URL_REQUIRED);
    const servedLookupWriter = AWS_ADMIN_API_PROFILE_WRITES_LOOKUP[manifest.adminApi.profile]
      ? adminLookupWriterDatabaseUrl
      : undefined;
    // The PII writer and the tombstone keyring: stored together beside the Lookup writer, or not
    // at all; connected (the keyring given) only by a profile that writes the PII database, which
    // refuses to start without them (named, below).
    const adminPiiWriterDatabaseUrl = config.adminPiiWriterDatabaseUrl;
    if (
      (adminPiiWriterDatabaseUrl === undefined) !== (config.tombstoneHmacKeyring === undefined) ||
      (adminPiiWriterDatabaseUrl !== undefined && adminLookupWriterDatabaseUrl === undefined)
    )
      invalid();
    const writesPii: boolean = AWS_ADMIN_API_PROFILE_WRITES_PII[manifest.adminApi.profile];
    if (writesPii && adminPiiWriterDatabaseUrl === undefined)
      throw new Error(AWS_ADMIN_API_PII_WRITER_DATABASE_URL_REQUIRED);
    // Account writes take exactly one Lookup key (no rotation on AWS yet): refused at start-up,
    // by name, rather than on the first user write.
    if (writesPii && config.lookupReadKeys.length !== 1)
      throw new Error(AWS_ADMIN_API_USERS_LOOKUP_KEY_ROTATION_UNSUPPORTED);
    const servedPiiWriter = writesPii
      ? { adminPiiWriterDatabaseUrl, tombstoneHmacKeyring: config.tombstoneHmacKeyring }
      : undefined;
    // The restricted runtime roles are never an owner, and the served connections are all
    // different databases (a reader URL naming the Admin database would be refused here).
    const owners = [
      config.adminDatabaseOwnerUrl,
      config.coreDatabaseUrl,
      config.piiDatabaseUrl,
      config.stateDatabaseUrl,
      config.controlDatabaseOwnerUrl,
      config.lookupDatabaseOwnerUrl,
    ].map(databaseUser);
    for (const url of [
      adminDatabaseUrl,
      ...(controlDatabaseUrl ? [controlDatabaseUrl] : []),
      ...(adminCoreWriterDatabaseUrl ? [adminCoreWriterDatabaseUrl] : []),
      ...(adminLookupWriterDatabaseUrl ? [adminLookupWriterDatabaseUrl] : []),
      ...(adminPiiWriterDatabaseUrl ? [adminPiiWriterDatabaseUrl] : []),
    ]) {
      const runtimeUser = databaseUser(url);
      if (!runtimeUser || owners.includes(runtimeUser)) invalid();
    }
    // The writer is its own role, on the Core reader's database.
    if (
      adminCoreWriterDatabaseUrl !== undefined &&
      ([adminDatabaseUrl, adminCoreDatabaseUrl, adminPiiDatabaseUrl, controlDatabaseUrl]
        .filter((url): url is string => url !== undefined)
        .map(databaseUser)
        .includes(databaseUser(adminCoreWriterDatabaseUrl)) ||
        databaseTarget(adminCoreWriterDatabaseUrl) !== databaseTarget(adminCoreDatabaseUrl))
    )
      invalid();
    // The Lookup writer is its own role, on its owner's database (no other served one).
    if (
      adminLookupWriterDatabaseUrl !== undefined &&
      ([
        adminDatabaseUrl,
        adminCoreDatabaseUrl,
        adminPiiDatabaseUrl,
        controlDatabaseUrl,
        adminCoreWriterDatabaseUrl,
      ]
        .filter((url): url is string => url !== undefined)
        .map(databaseUser)
        .includes(databaseUser(adminLookupWriterDatabaseUrl)) ||
        databaseTarget(adminLookupWriterDatabaseUrl) !==
          databaseTarget(config.lookupDatabaseOwnerUrl as string))
    )
      invalid();
    // The PII writer is its own role, on the PII reader's database.
    if (
      adminPiiWriterDatabaseUrl !== undefined &&
      ([
        adminDatabaseUrl,
        adminCoreDatabaseUrl,
        adminPiiDatabaseUrl,
        controlDatabaseUrl,
        adminCoreWriterDatabaseUrl,
        adminLookupWriterDatabaseUrl,
      ]
        .filter((url): url is string => url !== undefined)
        .map(databaseUser)
        .includes(databaseUser(adminPiiWriterDatabaseUrl)) ||
        databaseTarget(adminPiiWriterDatabaseUrl) !== databaseTarget(adminPiiDatabaseUrl))
    )
      invalid();
    if (controlDatabaseUrl && databaseUser(controlDatabaseUrl) === databaseUser(adminDatabaseUrl))
      invalid();
    // The tenant runtime of the manifest's `oidc` block needs its seven roles and the login UI
    // secrets; without the block they may be stored but nothing connects with them.
    if (
      manifest.oidc !== undefined &&
      (config.tenantCoreEndUserDatabaseUrl === undefined ||
        config.adminSettingsReaderDatabaseUrl === undefined ||
        config.tenantPiiEndUserDatabaseUrl === undefined ||
        config.tenantCoreEndUserPublicationDatabaseUrl === undefined ||
        config.tenantLookupEndUserPublicationDatabaseUrl === undefined ||
        config.adminIdentityMappingReaderDatabaseUrl === undefined ||
        config.adminIdentityMappingReviewWriterDatabaseUrl === undefined ||
        adminLookupWriterDatabaseUrl === undefined ||
        config.loginUiProxySecret === undefined ||
        config.loginUiOriginVerifySecret === undefined)
    )
      invalid();
    // The tenant runtime roles (all seven or none, checked with the secret): each its own role,
    // never an owner nor any other stored role, on the Core reader's, the Admin runtime role's,
    // the PII reader's, the Core reader's, the Lookup writer's and (the two mapping roles) the
    // Admin runtime role's database.
    const tenantReaders = [
      { url: config.tenantCoreEndUserDatabaseUrl, database: adminCoreDatabaseUrl },
      { url: config.adminSettingsReaderDatabaseUrl, database: adminDatabaseUrl },
      { url: config.tenantPiiEndUserDatabaseUrl, database: adminPiiDatabaseUrl },
      { url: config.tenantCoreEndUserPublicationDatabaseUrl, database: adminCoreDatabaseUrl },
      {
        url: config.tenantLookupEndUserPublicationDatabaseUrl,
        database: adminLookupWriterDatabaseUrl,
      },
      { url: config.adminIdentityMappingReaderDatabaseUrl, database: adminDatabaseUrl },
      { url: config.adminIdentityMappingReviewWriterDatabaseUrl, database: adminDatabaseUrl },
    ].filter(
      (entry): entry is { url: string; database: string } =>
        entry.url !== undefined && entry.database !== undefined
    );
    if (
      tenantReaders.length !==
      [
        config.tenantCoreEndUserDatabaseUrl,
        config.adminSettingsReaderDatabaseUrl,
        config.tenantPiiEndUserDatabaseUrl,
        config.tenantCoreEndUserPublicationDatabaseUrl,
        config.tenantLookupEndUserPublicationDatabaseUrl,
        config.adminIdentityMappingReaderDatabaseUrl,
        config.adminIdentityMappingReviewWriterDatabaseUrl,
      ].filter((url) => url !== undefined).length
    )
      invalid();
    const storedUsers = [
      ...owners,
      ...[
        adminDatabaseUrl,
        adminCoreDatabaseUrl,
        adminPiiDatabaseUrl,
        controlDatabaseUrl,
        adminCoreWriterDatabaseUrl,
        adminLookupWriterDatabaseUrl,
        adminPiiWriterDatabaseUrl,
      ].map(databaseUser),
    ];
    for (const { url, database } of tenantReaders) {
      const user = databaseUser(url);
      if (!user || storedUsers.includes(user) || databaseTarget(url) !== databaseTarget(database))
        invalid();
    }
    if (new Set(tenantReaders.map(({ url }) => databaseUser(url))).size !== tenantReaders.length)
      invalid();
    const maintenanceUrls = [
      { url: config.adminMaintenanceDatabaseUrl, database: adminDatabaseUrl },
      { url: config.coreMaintenanceDatabaseUrl, database: adminCoreDatabaseUrl },
      { url: config.piiMaintenanceDatabaseUrl, database: adminPiiDatabaseUrl },
      { url: config.controlMaintenanceDatabaseUrl, database: controlDatabaseUrl },
    ].filter(
      (entry): entry is { url: string; database: string } =>
        entry.url !== undefined && entry.database !== undefined
    );
    if (
      maintenanceUrls.length !==
      [
        config.adminMaintenanceDatabaseUrl,
        config.coreMaintenanceDatabaseUrl,
        config.piiMaintenanceDatabaseUrl,
        config.controlMaintenanceDatabaseUrl,
      ].filter((url) => url !== undefined).length
    )
      invalid();
    const preMaintenanceUsers = [
      ...storedUsers,
      ...tenantReaders.map(({ url }) => databaseUser(url)),
    ];
    for (const { url, database } of maintenanceUrls) {
      const user = databaseUser(url);
      if (
        !user ||
        preMaintenanceUsers.includes(user) ||
        databaseTarget(url) !== databaseTarget(database)
      )
        invalid();
    }
    if (
      new Set(maintenanceUrls.map(({ url }) => databaseUser(url))).size !== maintenanceUrls.length
    )
      invalid();
    const targets = [
      adminDatabaseUrl,
      adminCoreDatabaseUrl,
      adminPiiDatabaseUrl,
      config.stateDatabaseUrl,
      ...(controlDatabaseUrl ? [controlDatabaseUrl] : []),
      ...(adminLookupWriterDatabaseUrl ? [adminLookupWriterDatabaseUrl] : []),
    ].map(databaseTarget);
    if (new Set(targets).size !== targets.length) invalid();
    const maintenanceDatabases =
      input.maintenanceTaskMode === true &&
      config.adminMaintenanceDatabaseUrl !== undefined &&
      config.coreMaintenanceDatabaseUrl !== undefined &&
      config.piiMaintenanceDatabaseUrl !== undefined &&
      config.controlMaintenanceDatabaseUrl !== undefined
        ? {
            adminDatabaseUrl: config.adminMaintenanceDatabaseUrl,
            coreDatabaseUrl: config.coreMaintenanceDatabaseUrl,
            piiDatabaseUrl: config.piiMaintenanceDatabaseUrl,
            controlDatabaseUrl: config.controlMaintenanceDatabaseUrl,
          }
        : undefined;
    signal.throwIfAborted();
    return await (input.loadEnvironment ?? loadAwsFreshEnvironment)({
      environmentName: manifest.environmentName,
      adminApi: {
        config: manifest.adminApi,
        adminDatabaseUrl,
        adminCoreDatabaseUrl,
        adminPiiDatabaseUrl,
        ...(servedCoreWriter !== undefined ? { adminCoreWriterDatabaseUrl: servedCoreWriter } : {}),
        ...(servedLookupWriter !== undefined
          ? { adminLookupWriterDatabaseUrl: servedLookupWriter }
          : {}),
        ...(servedPiiWriter?.adminPiiWriterDatabaseUrl !== undefined &&
        servedPiiWriter.tombstoneHmacKeyring !== undefined
          ? {
              adminPiiWriterDatabaseUrl: servedPiiWriter.adminPiiWriterDatabaseUrl,
              tombstoneHmacKeyring: servedPiiWriter.tombstoneHmacKeyring,
            }
          : {}),
        loggingCursorHmacSecret: config.loggingCursorHmacSecret as string,
      },
      state: { connectionString: config.stateDatabaseUrl },
      lookupReadKeys: config.lookupReadKeys,
      ingress: { originVerifySecret: config.adminIngressVerifySecret },
      ...(controlDatabaseUrl ? { control: { connectionString: controlDatabaseUrl } } : {}),
      ...(config.adminAuditLogStore ? { adminAuditLogStore: config.adminAuditLogStore } : {}),
      ...(config.otpHmacSecret !== undefined ? { otpHmacSecret: config.otpHmacSecret } : {}),
      ...(manifest.email !== undefined ? { email: manifest.email } : {}),
      ...(input.logArchive ? { logArchive: input.logArchive } : {}),
      ...(maintenanceDatabases ? { maintenanceDatabases } : {}),
      ...(manifest.oidc !== undefined
        ? {
            tenant: {
              manifest: manifest.oidc,
              coreEndUserDatabaseUrl: config.tenantCoreEndUserDatabaseUrl as string,
              settingsReaderDatabaseUrl: config.adminSettingsReaderDatabaseUrl as string,
              piiEndUserDatabaseUrl: config.tenantPiiEndUserDatabaseUrl as string,
              coreEndUserPublicationDatabaseUrl:
                config.tenantCoreEndUserPublicationDatabaseUrl as string,
              lookupEndUserPublicationDatabaseUrl:
                config.tenantLookupEndUserPublicationDatabaseUrl as string,
              identityMappingReaderDatabaseUrl:
                config.adminIdentityMappingReaderDatabaseUrl as string,
              identityMappingReviewWriterDatabaseUrl:
                config.adminIdentityMappingReviewWriterDatabaseUrl as string,
              flowHmacSecret: config.flowHmacSecret,
              loginUiProxySecret: config.loginUiProxySecret as string,
            },
          }
        : {}),
    });
  } catch (error) {
    // The composition rules' refusals carry no secret and name the inconsistency.
    if (
      error instanceof Error &&
      [
        AWS_ADMIN_API_CONTROL_DATABASE_REQUIRED,
        AWS_ADMIN_API_AUDIT_STORE_REQUIRED,
        AWS_ADMIN_API_MODE_PROFILE_MISMATCH,
        AWS_ADMIN_API_CORE_WRITER_DATABASE_URL_REQUIRED,
        AWS_ADMIN_API_LOOKUP_WRITER_DATABASE_URL_REQUIRED,
        AWS_ADMIN_API_PII_WRITER_DATABASE_URL_REQUIRED,
        AWS_ADMIN_API_USERS_LOOKUP_KEY_ROTATION_UNSUPPORTED,
        TOKEN_FAMILY_ID_INVALID,
        AWS_RUNTIME_STAGE_MISMATCH,
      ].includes(error.message)
    )
      throw error;
    throw new Error('aws_deployment_load_failed');
  }
}
