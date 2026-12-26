import { randomUUID } from 'node:crypto';
import { mkdir, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { AwsSetupError, createAwsSetupCli, notExecuted } from './setup-aws-cli.mjs';
import {
  assertSetupIdentity,
  executeSetupStack,
  withOperatorPolicyPropagation,
} from './setup-cloudformation.mjs';
import { normalizeSetupAuthState } from './setup-auth-state.mjs';
import { adminDatabaseEnvironment, adminDatabaseStackParameters } from './setup-admin-database.mjs';
import {
  controlDatabaseEnvironment,
  controlDatabaseStackParameters,
} from './setup-control-database.mjs';
import { adminAuditEnvironment, adminAuditStackParameters } from './setup-admin-audit.mjs';
import {
  normalizeSetupSigningKeyStore,
  SIGNING_KEY_ARN_OUTPUT,
  SIGNING_KEY_RECORD,
  SIGNING_KEY_STACK,
  signingKeyStoreBootstrapParameters,
  signingKeyStoreEnvironment,
  signingKeyStoreFoundationParameters,
  signingKeyStoreStackParameters,
} from './setup-signing-key-store.mjs';
import { executionAdminApi, normalizeSetupAdminApi } from './setup-admin-api.mjs';
import {
  EXECUTION_STAGES,
  NEW_ENVIRONMENT_MODE,
  verifyExecutionPlan,
} from './setup-execution-plan.mjs';
import {
  ADMIN_TASK_ROLES_RECORD,
  ADMIN_TASK_ROLES_STACK,
  AURORA_ROLES_RECORD,
  AURORA_ROLES_STACK,
  planDatabaseEngine,
} from './setup-database-engine.mjs';
import {
  canonicalSetupJson,
  lockSetupState,
  readSetupFile,
  readSetupJson,
  setupDigest,
  writeSetupState,
} from './setup-execution-state.mjs';
import {
  prepareExecutionArtifacts,
  readExecutionFixture,
  uploadExecutionArtifacts,
  uploadExecutionManifest,
  uploadExecutionTemplates,
} from './setup-artifacts.mjs';
import {
  EGRESS_RELAY_FUNCTION_OUTPUT,
  EGRESS_RELAY_STACK,
  EGRESS_RELAY_STAGE,
  egressRelayConcurrency,
  egressRelayDatabaseParameters,
  egressRelayJobEnvironment,
  egressRelayServingParameters,
} from './setup-egress-relay.mjs';
import {
  storedTemplates,
  storedTemplateSource,
  TEMPLATE_BUCKET_OUTPUT,
  TEMPLATE_STORE_STACK,
  TEMPLATE_STORE_STAGE,
  templateMaxBytes,
  templateStored,
} from './setup-template-store.mjs';
import {
  emailDeliveryFoundationParameters,
  emailDeliveryRuntimeBindParameters,
  emailDeliveryWorkloadParameters,
} from './setup-email-delivery.mjs';
import {
  isLogArchiveEnabled,
  logArchiveAdminTaskRolesParameters,
  logArchiveFoundationParameters,
  logArchiveWorkloadParameters,
} from './setup-log-archive.mjs';

const fail = (code) => {
  throw new AwsSetupError(`aws_setup_${code}`);
};
const countKeys = [
  'core.identity_accounts',
  'core.passkeys',
  'core.external_identity_providers',
  'pii.account_pii_records',
  'state.authrim_aws_account_auth_state',
  'state.authrim_aws_passkey_counters',
  'state.authrim_aws_saml_persistent_nameids',
  'state.authrim_aws_restore_activations',
];
const evidenceKeys = [
  'formatVersion',
  'restoreId',
  'activatedAtMs',
  'coreTargetId',
  'piiTargetId',
  'coreReceiptSha256',
  'piiReceiptSha256',
  'stateReceiptSha256',
  'configurationSha256',
  'tenantId',
  'issuer',
  'bundleId',
  'snapshotId',
  'inventoryDigestSha256',
  'boundaryUnixMs',
  'backupReceiptSha256',
  'supplementFileSha256',
  'maxSnapshotAgeMs',
];

const OIDC_KEY_PURPOSES = ['rsa', 'oidcEs256', 'oidcPs256', 'requestObjectEnc'];

/**
 * The `initialize-signing-keys` response: revisions, purposes and key ids only (no status field;
 * src/maintenance/db-bootstrap-handler.ts). Exact keys, the expected tenant, and bounded values.
 */
function signingKeysReceipt(value, expected) {
  const kid = (item) => typeof item === 'string' && /^[A-Za-z0-9._:-]{1,128}$/u.test(item);
  if (
    Object.keys(value).sort().join() !== 'changed,created,previousRevision,revision,tenantId' ||
    value.tenantId !== expected.tenantId ||
    typeof value.changed !== 'boolean' ||
    (value.previousRevision !== null &&
      (!Number.isSafeInteger(value.previousRevision) || value.previousRevision < 1)) ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1 ||
    !Array.isArray(value.created) ||
    value.created.length > OIDC_KEY_PURPOSES.length ||
    value.created.some(
      (item) =>
        !item ||
        Object.keys(item).sort().join() !== 'kid,purpose' ||
        !OIDC_KEY_PURPOSES.includes(item.purpose) ||
        !kid(item.kid)
    ) ||
    value.changed !== value.created.length > 0
  )
    fail('maintenance_response_invalid');
  return JSON.parse(canonicalSetupJson(value));
}

export function maintenanceReceipt(value, action, expected) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    fail('maintenance_response_invalid');
  if (action === 'initialize-signing-keys') return signingKeysReceipt(value, expected);
  const allowedStatuses = {
    initialize: 'initialized',
    restore: 'restored',
    verify: 'verified',
    'inspect-restore': 'verified',
    'prepare-browser-sp': 'browser-sp-prepared',
  };
  if (value.status !== allowedStatuses[action]) fail('maintenance_response_invalid');
  let receipt;
  if (action === 'initialize') {
    if (
      value.initializationId !== expected.initializationId ||
      value.runtimeSecretVersionId !== expected.initializationId
    )
      fail('maintenance_initialization_mismatch');
    receipt = {
      status: value.status,
      initializationId: value.initializationId,
      runtimeSecretVersionId: value.runtimeSecretVersionId,
    };
  } else if (action === 'prepare-browser-sp') {
    if (
      value.browserSpSecretVersionId !== expected.initializationId ||
      value.origin !== expected.origin ||
      !/^[a-f0-9]{64}$/u.test(value.certificateDerSha256 ?? '')
    )
      fail('maintenance_secret_version_mismatch');
    receipt = {
      status: value.status,
      browserSpSecretVersionId: value.browserSpSecretVersionId,
      origin: value.origin,
      certificateDerSha256: value.certificateDerSha256,
    };
  } else {
    const evidence = value.evidence;
    if (
      !evidence ||
      Object.keys(evidence).sort().join() !== [...evidenceKeys].sort().join() ||
      evidence.formatVersion !== 1 ||
      evidence.restoreId !== expected.restoreId ||
      evidence.issuer !== expected.origin ||
      value.runtimeSecretVersionId !== expected.initializationId ||
      value.readinessStatus !== 200 ||
      value.coldReloadVerified !== true
    )
      fail('maintenance_evidence_mismatch');
    for (const [key, item] of Object.entries(evidence)) {
      if (key.endsWith('Sha256') && !/^[a-f0-9]{64}$/u.test(item))
        fail('maintenance_evidence_mismatch');
      if (
        !['string', 'number'].includes(typeof item) ||
        (typeof item === 'string' && item.length > 2048)
      )
        fail('maintenance_evidence_mismatch');
    }
    for (const key of [
      'backupReceiptSha256',
      'supplementFileSha256',
      'coreTargetId',
      'piiTargetId',
      'maxSnapshotAgeMs',
    ])
      if (expected[key] !== undefined && evidence[key] !== expected[key])
        fail('maintenance_source_mismatch');
    if (
      !value.rowCounts ||
      Object.keys(value.rowCounts).sort().join() !== [...countKeys].sort().join() ||
      Object.values(value.rowCounts).some((count) => !Number.isSafeInteger(count) || count < 0)
    )
      fail('maintenance_counts_invalid');
    receipt = {
      status: value.status,
      evidence: value.evidence,
      runtimeSecretVersionId: value.runtimeSecretVersionId,
      readinessStatus: 200,
      coldReloadVerified: true,
      rowCounts: value.rowCounts,
    };
  }
  return JSON.parse(canonicalSetupJson(receipt));
}

/** The database job's refusal of `users` in an environment whose runtime secret predates it. */
export const DB_BOOTSTRAP_USERS_REQUIRES_NEW_ENVIRONMENT =
  'aws_db_bootstrap_users_requires_new_environment';
// The job names the stage it stopped in (`read_runtime_secret` for this refusal); any stage name
// is accepted, the code must be exactly this one.
const USERS_REFUSED_MESSAGE = new RegExp(
  `^aws_database_maintenance_failed:[a-z_-]{1,40}:${DB_BOOTSTRAP_USERS_REQUIRES_NEW_ENVIRONMENT}$`,
  'u'
);

/** Whether a failed initialize answered exactly that refusal (an unreadable answer is not). */
async function usersRefused(response) {
  try {
    const value = await readSetupJson(response, { privateFile: true });
    return (
      typeof value?.errorMessage === 'string' && USERS_REFUSED_MESSAGE.test(value.errorMessage)
    );
  } catch {
    return false;
  }
}

export async function executeSetupMaintenance({
  aws,
  state,
  stage,
  save,
  directory,
  functionArn,
  configuration,
  artifact,
  expected,
}) {
  const config = await aws('lambda', 'get-function-configuration', { FunctionName: functionArn });
  if (
    config.FunctionArn !== functionArn ||
    config.State !== 'Active' ||
    config.LastUpdateStatus !== 'Successful' ||
    config.CodeSha256 !== Buffer.from(artifact.sha256, 'hex').toString('base64')
  )
    fail('maintenance_function_changed');
  for (const [key, value] of Object.entries(configuration))
    if (config.Environment?.Variables?.[key] !== value) fail('maintenance_configuration_changed');
  const prior = state.stages[stage];
  if (prior?.status === 'complete') return prior.receipt;
  // Restore is not replay-safe. Any prior attempt, including a lost response, is inspection-only.
  const action =
    stage === 'restore' && prior
      ? 'inspect-restore'
      : stage === 'sp-prepare'
        ? 'prepare-browser-sp'
        : stage;
  const event = {
    action,
    ...(['verify', 'prepare-browser-sp'].includes(action)
      ? { evidence: state.stages.restore.receipt.evidence }
      : {}),
  };
  const inputHash = setupDigest(
    canonicalSetupJson({ functionArn, configuration, artifact, expected })
  );
  if (prior && prior.inputHash !== inputHash) fail('maintenance_inputs_changed');
  state.stages[stage] = { status: 'invoking', inputHash, action };
  await save();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const payload = join(directory, `${stage}.request.json`);
  const response = join(directory, `${stage}.response.json`);
  try {
    await writeSetupState(payload, event);
    await writeSetupState(response, {});
    const metadata = await aws(
      'lambda',
      'invoke',
      { FunctionName: functionArn, InvocationType: 'RequestResponse', LogType: 'None' },
      { payload, response }
    );
    if (metadata.StatusCode !== 200 || metadata.FunctionError) {
      // The one refusal setup names a remedy for (an environment older than the users write set);
      // any other failure text is never read.
      if (metadata.FunctionError && (await usersRefused(response)))
        throw new AwsSetupError(DB_BOOTSTRAP_USERS_REQUIRES_NEW_ENVIRONMENT);
      fail('maintenance_invocation_failed');
    }
    const result = maintenanceReceipt(
      await readSetupJson(response, { privateFile: true }),
      action,
      expected
    );
    state.stages[stage] = {
      status: 'complete',
      inputHash,
      receipt: result,
      ...(action === 'inspect-restore' ? { recoveredByInspection: true } : {}),
    };
    await save();
    return result;
  } catch (error) {
    // Certainly not run (refused before sending, or by AWS before running): back to the record as
    // it was, so a restore is not turned into an inspection by a call that never happened.
    if (notExecuted(error)) {
      if (prior === undefined) delete state.stages[stage];
      else state.stages[stage] = prior;
      await save();
      throw error;
    }
    state.stages[stage].status = stage === 'restore' ? 'requiresInspection' : 'failed';
    state.stages[stage].code =
      error instanceof AwsSetupError ? error.code : 'aws_setup_maintenance_response_invalid';
    await save();
    throw error instanceof AwsSetupError
      ? error
      : new AwsSetupError('aws_setup_maintenance_response_invalid');
  } finally {
    for (const path of [payload, response])
      await unlink(path).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
  }
}

/**
 * A new environment's maintenance job environment as the template sets it for the fresh kind (no
 * fixture), from the plan's config and the state's stack outputs. The executor compares it before
 * every invocation; the guided commands compare it before theirs.
 */
export function freshJobConfiguration(config, state) {
  const output = (stage, key) =>
    state.stages[stage]?.outputs?.[key] ?? fail(`output_missing_${stage}_${key}`);
  const foundation = (key) => output('foundation', key);
  return {
    AUTHRIM_AWS_DEPLOYMENT_KIND: 'fresh_environment',
    AUTHRIM_AWS_DB_HOST: foundation('DatabaseEndpointAddress'),
    AUTHRIM_AWS_DB_PORT: '5432',
    AUTHRIM_AWS_MASTER_SECRET_ARN: foundation('DatabaseMasterSecretArn'),
    AUTHRIM_AWS_JOB_CONFIG_SECRET_ARN: config.freshEnvironment.inputSecretArn,
    AUTHRIM_AWS_JOB_CONFIG_SECRET_VERSION_ID: config.freshEnvironment.inputSecretVersionId,
    AUTHRIM_AWS_RUNTIME_SECRET_ARN: output('database', 'RuntimeSecretArn'),
    AUTHRIM_AWS_INITIALIZATION_ID: state.initializationId,
    AUTHRIM_AWS_DATABASE_PREFIX: config.databasePrefix,
    AUTHRIM_AWS_ASSETS_BUCKET: foundation('AssetsBucketName'),
    AUTHRIM_AWS_BUCKET_OWNER: config.target.accountId,
    AUTHRIM_AWS_ASSET_PREFIX: config.assets.prefix,
    NODE_EXTRA_CA_CERTS: '/var/task/certs/rds-ca.pem',
    ...adminDatabaseEnvironment(config),
    ...controlDatabaseEnvironment(config),
    ...adminAuditEnvironment(config),
    ...signingKeyStoreEnvironment(config, () => output(SIGNING_KEY_RECORD, SIGNING_KEY_ARN_OUTPUT)),
    ...egressRelayJobEnvironment(config),
  };
}

/** Backend-specific execution; primary/secondary is intent and never changes traffic or writer authority. */
export async function executeAwsSetup(
  { mode, plan, planSha256, statePath, root, through = 'complete' },
  dependencies = {}
) {
  if (!['apply', 'resume'].includes(mode) || !EXECUTION_STAGES.includes(through))
    fail('arguments_invalid');
  await (dependencies.verifyPlan ?? verifyExecutionPlan)(plan, planSha256, root);
  const unlock = await lockSetupState(statePath);
  try {
    let state;
    try {
      state = await readSetupJson(statePath, { privateFile: true });
    } catch (error) {
      if (error.code !== 'aws_setup_file_missing') throw error;
    }
    if ((mode === 'apply' && state) || (mode === 'resume' && !state)) fail('state_mode_mismatch');
    if (!state)
      state = {
        formatVersion: 1,
        operationId: randomUUID(),
        planSha256,
        target: plan.config.target,
        backend: 'aws',
        role: plan.config.role,
        initializationId: randomUUID(),
        inputVersion: randomUUID(),
        stages: {},
        status: 'inProgress',
      };
    if (
      state.formatVersion !== 1 ||
      state.planSha256 !== planSha256 ||
      canonicalSetupJson(state.target) !== canonicalSetupJson(plan.config.target)
    )
      fail('state_plan_mismatch');
    const save = () => writeSetupState(statePath, state);
    await save();
    const config = plan.config;
    const authentication = normalizeSetupAuthState(config.authState);
    const browser = config.mode === 'browser-rehearsal';
    // A new environment: no fixture, nothing restored, the console host is its only public host.
    const fresh = config.mode === NEW_ENVIRONMENT_MODE;
    // Aurora: the bootstrap stage also attaches the foundation role's Aurora rights (its own
    // stack, recorded as AURORA_ROLES_RECORD), so the foundation never starts without them.
    const aurora = planDatabaseEngine(config) === 'aurora-postgresql';
    // Signing-key store: the bootstrap stage also creates the KMS key (its own stack, recorded as
    // SIGNING_KEY_RECORD), whose ARN the access stage and the database stack then bind.
    const signingKeys = normalizeSetupSigningKeyStore(config) !== undefined;
    // Configured for every new environment since the admin task exists (an older one has none).
    const taskRoles = config.stacks[ADMIN_TASK_ROLES_STACK] !== undefined;
    // A new environment: the bootstrap stage also creates the admin task's schedule role (its own
    // stack, recorded as ADMIN_TASK_ROLES_RECORD), whose ARN the workload stage passes when the
    // Admin API writes users.
    // A reused roles stack keeps the parameters it was deployed with: without this bucket, its
    // operator role could not read any template. Its record is saved before this is known, so it is
    // part of what makes the bootstrap stage complete.
    const operatorReadsTemplates = () =>
      config.stacks.bootstrap.disposition !== 'reuse' ||
      state.stages.bootstrap?.parameters?.TemplateBucketName ===
        state.stages[TEMPLATE_STORE_STAGE]?.outputs?.[TEMPLATE_BUCKET_OUTPUT];
    // The template store's stack record is complete before its uploads are: both are required, so
    // an interrupted upload (or a template adopted since) runs the stage again.
    const stageComplete = (stage) =>
      state.stages[stage]?.status === 'complete' &&
      (stage !== TEMPLATE_STORE_STAGE ||
        storedTemplates(plan).every(([id, pin]) => templateStored(state, id, pin))) &&
      (stage !== 'bootstrap' ||
        (operatorReadsTemplates() &&
          (!aurora || state.stages[AURORA_ROLES_RECORD]?.status === 'complete') &&
          (!signingKeys || state.stages[SIGNING_KEY_RECORD]?.status === 'complete') &&
          (!taskRoles || state.stages[ADMIN_TASK_ROLES_RECORD]?.status === 'complete')));
    const consoleOrigin = () => normalizeSetupAdminApi(config).origin;
    // A new environment with public hosts (freshEnvironment.oidc): the workload's custom domain is
    // the issuer host's, and a console host of its own gets a second one. Without them, the
    // console host is the only public host.
    const oidc = fresh ? config.freshEnvironment.oidc : undefined;
    const publicHost = () =>
      fresh ? new URL(oidc?.issuerOrigin ?? consoleOrigin()).hostname : config.issuer.host;
    const separateAdminHost = () => {
      if (oidc === undefined) return undefined;
      const admin = new URL(oidc.adminUiOrigin).hostname;
      return admin === publicHost() ? undefined : admin;
    };
    // A login host of its own (neither the issuer nor the console host) gets a third custom domain:
    // its distribution forwards the login UI's API paths there with the login host as Host.
    const separateLoginHost = () => {
      if (oidc === undefined) return undefined;
      const login = new URL(oidc.loginUiOrigin).hostname;
      return login === publicHost() || login === new URL(oidc.adminUiOrigin).hostname
        ? undefined
        : login;
    };
    const hostParams = () => {
      if (oidc === undefined) return {};
      const admin = separateAdminHost();
      const login = separateLoginHost();
      return {
        ...(admin === undefined
          ? {}
          : { AdminHost: admin, AdminCertificateArn: oidc.certificates.admin.regional }),
        ...(login === undefined
          ? {}
          : { LoginHost: login, LoginCertificateArn: oidc.certificates.login.regional }),
        ...(config.stacks.tenantEdge === undefined ? {} : { TenantWildcardEnabled: 'true' }),
        // The serving function opens the sealed signing-key state through the foundation's
        // private KMS endpoint (the store turns it on).
        SigningKeyKmsKeyArn: signingKeyArn(),
        KmsEndpointSecurityGroupId: foundation('KmsEndpointSecurityGroupId'),
      };
    };
    const directory = `${resolve(statePath)}.assets`;
    const clients = new Map();
    async function client(name) {
      if (!clients.has(name)) {
        const identity = config.identities[name];
        // The guided path's operator has no profile: its caller hands over a transport on the
        // in-memory session the bootstrap identity assumed (OPERATOR_ASSUME_ROLE).
        const aws =
          identity.profile === undefined
            ? await (dependencies.assumedOperator ?? (() => fail('operator_session_required')))()
            : (dependencies.createAws ?? createAwsSetupCli)({
                region: config.target.region,
                profile: identity.profile,
              });
        await assertSetupIdentity(aws, identity, config.target);
        clients.set(name, aws);
      }
      return clients.get(name);
    }
    const output = (stage, key) =>
      state.stages[stage]?.outputs?.[key] ?? fail(`output_missing_${stage}_${key}`);
    const foundation = (key) => output('foundation', key);
    const authStateParams = () =>
      authentication.backend === 'dynamodb'
        ? { AuthStateTableArn: foundation('AuthStateTableArn') }
        : {};
    const dynamoNetworkParams = () =>
      authentication.backend === 'dynamodb'
        ? { DynamoDbGatewayPrefixListId: foundation('DynamoDbGatewayPrefixListId') }
        : {};
    const boot = (key) => output('bootstrap', key);
    const templateBucket = () => output(TEMPLATE_STORE_STAGE, TEMPLATE_BUCKET_OUTPUT);
    // The scheduled admin task runs where the Admin API writes users (its recovery stages) and
    // wherever end users sign in (the public hosts, freshEnvironment.oidc): the expired codes,
    // revocations and session clients of the state database are swept only by it, whatever the
    // Admin API writes. A state without the schedule role predates the admin task: it cannot take
    // `users` (nor public hosts, which the plan already refuses without the task roles stack),
    // refused at the database stage (before the phase's first stack update) and at the workload.
    const adminTaskParams = () => {
      if (!fresh) return {};
      const profile = normalizeSetupAdminApi(config)?.profile;
      const users = profile === 'm5_users' || profile === 'm6_tenants';
      const signIn = config.freshEnvironment.oidc !== undefined;
      const archive = isLogArchiveEnabled(config);
      const platformMaintenance =
        config.adminDatabase !== undefined &&
        config.adminAudit !== undefined &&
        config.controlDatabase !== undefined;
      if (!users && !signIn && !archive && !platformMaintenance) return {};
      const roleArn = state.stages[ADMIN_TASK_ROLES_RECORD]?.outputs?.AdminTaskScheduleRoleArn;
      if (typeof roleArn !== 'string' || roleArn === '')
        fail(users ? 'users_requires_new_environment' : 'sign_in_requires_admin_task');
      return { AdminTaskEnabled: 'true', AdminTaskScheduleRoleArn: roleArn };
    };
    const signingKeyArn = () => output(SIGNING_KEY_RECORD, SIGNING_KEY_ARN_OUTPUT);
    const relay = (key) => output(EGRESS_RELAY_STAGE, key);
    const access = (key) => output('access-bind', key);
    const origin = () =>
      browser
        ? output('endpoint', 'IssuerOrigin')
        : fresh
          ? consoleOrigin()
          : `https://${config.issuer.host}`;
    const asset = (name) => state.stages.upload.receipt.artifacts[name];
    const inputSecret = () =>
      browser
        ? output('access', 'BrowserInputSecretArn')
        : fresh
          ? config.freshEnvironment.inputSecretArn
          : config.issuer.inputSecretArn;
    const inputVersion = () =>
      browser
        ? state.inputVersion
        : fresh
          ? config.freshEnvironment.inputSecretVersionId
          : config.issuer.inputSecretVersionId;
    const network = () => ({
      PrivateSubnetIds: foundation('PrivateSubnetIds'),
      BootstrapSecurityGroupId: foundation('BootstrapSecurityGroupId'),
      DatabaseHost: foundation('DatabaseEndpointAddress'),
    });
    const bucketParams = () => ({
      AssetsBucketName: foundation('AssetsBucketName'),
      AssetPrefix: config.assets.prefix,
      BucketOwnerAccountId: config.target.accountId,
    });
    const bootstrapParams = () => ({
      ...(config.stacks.bootstrap.parameters ?? {}),
      FoundationStackName: config.stacks.foundation.name,
      WorkloadStackName: config.stacks.workload.name,
      DbBootstrapStackName: config.stacks.database.name,
      TemplateBucketName: templateBucket(),
    });
    const accessParams = (bound) => ({
      ...(config.stacks.access.parameters ?? {}),
      ...authStateParams(),
      BrowserStackName: config.stacks.workload.name,
      DbBootstrapStackName: config.stacks.database.name,
      OperatorRoleName: config.identities.operator.principalArn.split('/').at(-1),
      AssetsBucketName: foundation('AssetsBucketName'),
      AssetPrefix: config.assets.prefix,
      MasterSecretArn: foundation('DatabaseMasterSecretArn'),
      VpcId: foundation('VpcId'),
      PrivateSubnetIds: foundation('PrivateSubnetIds'),
      BootstrapSecurityGroupId: foundation('BootstrapSecurityGroupId'),
      ApiId: bound ? output('endpoint', 'ApiId') : '',
      InputSecretName:
        config.stacks.access.parameters?.InputSecretName ?? `${config.stacks.database.name}-input`,
      SpSecretName:
        config.stacks.access.parameters?.SpSecretName ?? `${config.stacks.workload.name}-sp`,
    });
    async function stack(stage, kind, parameters, identity, roleArn, previous) {
      const spec = config.stacks[kind];
      const templateId = kind === 'workload' && browser ? 'browser' : kind;
      const body = (
        await readSetupFile(
          join(root, 'packages/ar-runtime-aws/deploy', plan.templates[templateId].file),
          { maxBytes: templateMaxBytes(templateId) }
        )
      ).toString();
      if (setupDigest(body) !== plan.templates[templateId].sha256) fail('template_changed');
      // A successor state (the guided finalize) names the existing stacks its stages update.
      const update = previous ? state.stages[previous].stackId : state.stackUpdates?.[stage];
      return executeSetupStack({
        aws: await client(identity),
        state,
        stage,
        save,
        spec,
        body,
        templateSource:
          templateId === TEMPLATE_STORE_STACK
            ? { inline: true }
            : storedTemplateSource({ plan, state, id: templateId }),
        parameters: { ...(previous ? state.stages[previous]?.parameters : {}), ...parameters },
        roleArn,
        allowUpdate: Boolean(update),
        expectedStackId: update,
        propagationWait:
          identity === 'operator'
            ? {
                ...(dependencies.now ? { now: dependencies.now } : {}),
                ...(dependencies.sleep ? { sleep: dependencies.sleep } : {}),
              }
            : undefined,
      });
    }
    async function run(stage) {
      if (stage === TEMPLATE_STORE_STAGE) {
        // The bootstrap identity, the only one that exists yet, creates the store and fills it.
        // Once created, a later run only uploads what is missing.
        const store =
          state.stages[stage]?.status === 'complete'
            ? state.stages[stage]
            : await stack(
                stage,
                TEMPLATE_STORE_STACK,
                { FoundationStackName: config.stacks.foundation.name },
                'bootstrap'
              );
        if (store.status !== 'complete') return store;
        await uploadExecutionTemplates({
          aws: await client('bootstrap'),
          plan,
          state,
          save,
          root,
        });
        return state.stages[stage];
      }
      if (stage === 'bootstrap') {
        const roles = await stack(stage, 'bootstrap', bootstrapParams(), 'bootstrap');
        if (roles.status !== 'complete') return roles;
        if (!operatorReadsTemplates()) fail('reuse_template_access_missing');
        if (aurora) {
          const auroraRoles = await stack(
            AURORA_ROLES_RECORD,
            AURORA_ROLES_STACK,
            {
              FoundationStackName: config.stacks.foundation.name,
              FoundationCfnServiceRoleName: boot('FoundationCfnServiceRoleArn').split('/').at(-1),
            },
            'bootstrap'
          );
          if (auroraRoles.status !== 'complete') return auroraRoles;
        }
        if (taskRoles) {
          const taskStack = await stack(
            ADMIN_TASK_ROLES_RECORD,
            ADMIN_TASK_ROLES_STACK,
            {
              WorkloadStackName: config.stacks.workload.name,
              WorkloadCfnServiceRoleName: boot('WorkloadCfnServiceRoleArn').split('/').at(-1),
              // The wildcard tenant domain (*.IssuerHost) on the workload API.
              ...(oidc === undefined || config.stacks.tenantEdge === undefined
                ? {}
                : { IssuerHost: publicHost() }),
              // A console host of its own: the workload service role's right to that one
              // API Gateway domain (the bootstrap roles template has no room for it).
              ...(separateAdminHost() === undefined ? {} : { AdminHost: separateAdminHost() }),
              // The same for a login host of its own.
              ...(separateLoginHost() === undefined ? {} : { LoginHost: separateLoginHost() }),
              ...logArchiveAdminTaskRolesParameters(config, {
                foundationStackName: config.stacks.foundation.name,
                foundationCfnServiceRoleName: boot('FoundationCfnServiceRoleArn').split('/').at(-1),
                runtimePermissionsBoundaryArn: boot('RuntimePermissionsBoundaryArn'),
              }),
            },
            'bootstrap'
          );
          if (taskStack.status !== 'complete') return taskStack;
        }
        if (signingKeys) {
          // Depends on nothing but its name; the bootstrap identity creates it.
          const key = await stack(SIGNING_KEY_RECORD, SIGNING_KEY_STACK, {}, 'bootstrap');
          if (key.status !== 'complete') return key;
        }
        return roles;
      }
      if (stage === 'foundation')
        return stack(
          stage,
          'foundation',
          {
            ...(config.stacks.foundation.parameters ?? {}),
            ...(config.authState === undefined ? {} : { AuthStateBackend: authentication.backend }),
            ...signingKeyStoreFoundationParameters(config),
            ...emailDeliveryFoundationParameters(config),
            ...logArchiveFoundationParameters(config),
          },
          'operator',
          boot('FoundationCfnServiceRoleArn')
        );
      if (stage === 'access') {
        if (browser) return stack(stage, 'access', accessParams(false), 'bootstrap');
        return stack(
          stage,
          'bootstrap',
          {
            ...bootstrapParams(),
            DbBootstrapAssetsBucketName: foundation('AssetsBucketName'),
            DbBootstrapAssetPrefix: config.assets.prefix,
            DbBootstrapMasterSecretArn: foundation('DatabaseMasterSecretArn'),
            DbBootstrapJobConfigSecretArn: inputSecret(),
            DbBootstrapVpcId: foundation('VpcId'),
            DbBootstrapSubnetIds: foundation('PrivateSubnetIds'),
            DbBootstrapSecurityGroupId: foundation('BootstrapSecurityGroupId'),
            ...authStateParams(),
            ...signingKeyStoreBootstrapParameters(config, signingKeyArn),
          },
          'bootstrap',
          undefined,
          'bootstrap'
        );
      }
      if (stage === 'endpoint')
        return browser
          ? stack(
              stage,
              'workload',
              { ...network(), ...bucketParams(), DeployWorkload: 'false' },
              'operator',
              output('access', 'BrowserCfnServiceRoleArn')
            )
          : { skipped: true };
      if (stage === 'access-bind') {
        if (!browser) return { skipped: true };
        // The rehearsal's issuer origin exists from the endpoint stage on: refuse a console on
        // its host before the next AWS write.
        executionAdminApi(config, origin());
        return stack(stage, 'access', accessParams(true), 'bootstrap', undefined, 'access');
      }
      if (stage === 'prepare')
        return {
          receipt: await (dependencies.prepare ?? prepareExecutionArtifacts)({
            config,
            root,
            directory,
            origin: origin(),
            state,
            save,
            build: plan.build,
          }),
        };
      if (stage === 'upload')
        return {
          receipt: await withOperatorPolicyPropagation(
            {
              ...(dependencies.now ? { now: dependencies.now } : {}),
              ...(dependencies.sleep ? { sleep: dependencies.sleep } : {}),
            },
            async () =>
              uploadExecutionArtifacts({
                aws: await client('operator'),
                config,
                state,
                save,
                directory,
                bucket: foundation('AssetsBucketName'),
                origin: origin(),
                inputSecretArn: inputSecret(),
              })
          ),
        };
      if (stage === EGRESS_RELAY_STAGE) {
        if (!fresh) return { skipped: true };
        const artifact = asset('relay');
        return stack(
          stage,
          EGRESS_RELAY_STACK,
          {
            WorkloadStackName: config.stacks.workload.name,
            VpcId: foundation('VpcId'),
            PrivateSubnetIds: foundation('PrivateSubnetIds'),
            ArtifactBucket: foundation('AssetsBucketName'),
            ArtifactKey: artifact.key,
            ArtifactObjectVersion: artifact.versionId,
            ReservedConcurrency: egressRelayConcurrency(config),
          },
          'bootstrap'
        );
      }
      if (stage === 'database') {
        // `users` without the schedule role is refused before the first stack update of the
        // phase that grants it (the database stack's profile), not only at the workload.
        adminTaskParams();
        const pin = state.stages.upload.receipt.fixture;
        // The restored kind passes the fixture pin, as before; the fresh kind names itself and
        // leaves the three Fixture parameters at their empty defaults (the template's rules).
        const fixtureParams = fresh
          ? { DeploymentKind: 'fresh_environment' }
          : { FixtureKey: pin.key, FixtureVersionId: pin.versionId, FixtureSha256: pin.sha256 };
        return stack(
          stage,
          'database',
          {
            ...network(),
            ...bucketParams(),
            DatabasePort: '5432',
            DatabasePrefix: config.databasePrefix,
            InitializationId: state.initializationId,
            MasterSecretArn: foundation('DatabaseMasterSecretArn'),
            JobConfigSecretArn: inputSecret(),
            JobConfigSecretVersionId: inputVersion(),
            ...authStateParams(),
            ...adminDatabaseStackParameters(config),
            ...controlDatabaseStackParameters(config),
            ...adminAuditStackParameters(config),
            ...signingKeyStoreStackParameters(config, signingKeyArn),
            ...egressRelayDatabaseParameters(config),
            BrowserSpSecretArn: browser ? output('access', 'BrowserSpSecretArn') : '',
            JobPermissionsBoundaryArn: browser
              ? access('DbBootstrapPermissionsBoundaryArn')
              : output('access', 'DbBootstrapPermissionsBoundaryArn'),
            ArtifactKey: asset('job').key,
            ArtifactObjectVersion: asset('job').versionId,
            ...fixtureParams,
          },
          'operator',
          browser
            ? access('DbBootstrapCfnServiceRoleArn')
            : output('access', 'DbBootstrapCfnServiceRoleArn')
        );
      }
      if (['initialize', 'restore', 'verify', 'sp-prepare'].includes(stage)) {
        if (stage === 'sp-prepare' && !browser) return { skipped: true };
        // Nothing to restore or verify in a new environment; `initialize` alone runs.
        if (fresh && stage !== 'initialize') return { skipped: true };
        if (fresh) {
          const configuration = freshJobConfiguration(config, state);
          return {
            receipt: await executeSetupMaintenance({
              aws: await client('operator'),
              state,
              stage,
              save,
              directory,
              functionArn: output('database', 'JobFunctionArn'),
              configuration,
              artifact: asset('job'),
              expected: { initializationId: state.initializationId, origin: origin() },
            }),
          };
        }
        const fixture = await readExecutionFixture(
          config.fixture.directory,
          state.stages.prepare.receipt.fixtureSha256
        );
        const pin = state.stages.upload.receipt.fixture;
        const configuration = {
          AUTHRIM_AWS_DB_HOST: foundation('DatabaseEndpointAddress'),
          AUTHRIM_AWS_DB_PORT: '5432',
          AUTHRIM_AWS_MASTER_SECRET_ARN: foundation('DatabaseMasterSecretArn'),
          AUTHRIM_AWS_JOB_CONFIG_SECRET_ARN: inputSecret(),
          AUTHRIM_AWS_JOB_CONFIG_SECRET_VERSION_ID: inputVersion(),
          AUTHRIM_AWS_RUNTIME_SECRET_ARN: output('database', 'RuntimeSecretArn'),
          AUTHRIM_AWS_INITIALIZATION_ID: state.initializationId,
          AUTHRIM_AWS_DATABASE_PREFIX: config.databasePrefix,
          AUTHRIM_AWS_ASSETS_BUCKET: foundation('AssetsBucketName'),
          AUTHRIM_AWS_BUCKET_OWNER: config.target.accountId,
          AUTHRIM_AWS_ASSET_PREFIX: config.assets.prefix,
          AUTHRIM_AWS_FIXTURE_KEY: pin.key,
          AUTHRIM_AWS_FIXTURE_VERSION_ID: pin.versionId,
          AUTHRIM_AWS_FIXTURE_SHA256: pin.sha256,
          NODE_EXTRA_CA_CERTS: '/var/task/certs/rds-ca.pem',
          ...adminDatabaseEnvironment(config),
          ...(browser
            ? { AUTHRIM_AWS_BROWSER_SP_SECRET_ARN: output('access', 'BrowserSpSecretArn') }
            : {}),
        };
        return {
          receipt: await executeSetupMaintenance({
            aws: await client('operator'),
            state,
            stage,
            save,
            directory,
            functionArn: output('database', 'JobFunctionArn'),
            configuration,
            artifact: asset('job'),
            expected: {
              initializationId: state.initializationId,
              restoreId: fixture.descriptor.restoreId,
              origin: origin(),
              backupReceiptSha256: setupDigest(
                canonicalSetupJson(fixture.descriptor.backup.receipt)
              ),
              supplementFileSha256: fixture.descriptor.supplement.sha256,
              coreTargetId: fixture.descriptor.core.targetId,
              piiTargetId: fixture.descriptor.pii.targetId,
              maxSnapshotAgeMs: fixture.descriptor.backup.maxSnapshotAgeMs,
            },
          }),
        };
      }
      if (stage === 'manifest')
        return {
          receipt: await uploadExecutionManifest({
            aws: await client('operator'),
            config,
            state,
            directory,
            bucket: foundation('AssetsBucketName'),
          }),
        };
      if (stage === 'runtime-bind')
        return browser
          ? { skipped: true }
          : stack(
              stage,
              'bootstrap',
              {
                ...bootstrapParams(),
                AssetsBucketName: foundation('AssetsBucketName'),
                AssetObjectPrefix: config.assets.prefix,
                RuntimeSecretArn: output('database', 'RuntimeSecretArn'),
                FoundationVpcId: foundation('VpcId'),
                DatabaseSecurityGroupId: foundation('DatabaseSecurityGroupId'),
                SecretsEndpointSecurityGroupId: foundation('SecretsEndpointSecurityGroupId'),
                HttpApiId: foundation('HttpApiId'),
                // With the public hosts, the workload adds the serving function's ingress to the
                // foundation's private KMS endpoint group (hostParams passes the same group).
                ...(oidc === undefined
                  ? {}
                  : { KmsEndpointSecurityGroupId: foundation('KmsEndpointSecurityGroupId') }),
                ...emailDeliveryRuntimeBindParameters(config, () =>
                  foundation('SesEndpointSecurityGroupId')
                ),
                ...egressRelayServingParameters(config, relay),
                // The API Gateway domain the workload may create: the issuer host (a new
                // environment without public hosts: its console host).
                IssuerHost: publicHost(),
                ...authStateParams(),
              },
              'bootstrap',
              undefined,
              'access'
            );
      if (stage === 'workload') {
        const manifest = state.stages.manifest.receipt;
        const common = {
          ...(config.stacks.workload.parameters ?? {}),
          ...authStateParams(),
          RuntimeSecretArn: output('database', 'RuntimeSecretArn'),
          RuntimeSecretVersionId: state.initializationId,
          ManifestKey: manifest.key,
          ManifestVersionId: manifest.versionId,
          ManifestSha256: manifest.sha256,
          BucketOwnerAccountId: config.target.accountId,
        };
        if (browser)
          return stack(
            stage,
            'workload',
            {
              ...network(),
              ...bucketParams(),
              ...common,
              DeployWorkload: 'true',
              BrowserSpSecretArn: output('access', 'BrowserSpSecretArn'),
              BrowserSpSecretVersionId: state.initializationId,
              IdpPermissionsBoundaryArn: access('BrowserIdpPermissionsBoundaryArn'),
              SpPermissionsBoundaryArn: access('BrowserSpPermissionsBoundaryArn'),
              IdpArtifactKey: asset('idp').key,
              IdpArtifactObjectVersion: asset('idp').versionId,
              SpArtifactKey: asset('sp').key,
              SpArtifactObjectVersion: asset('sp').versionId,
            },
            'operator',
            access('BrowserCfnServiceRoleArn'),
            'endpoint'
          );
        return stack(
          stage,
          'workload',
          {
            ...common,
            // A new environment's workload serves its public hosts (see the template's
            // DeploymentKind); a restored tenant's parameters are unchanged.
            ...(fresh ? { DeploymentKind: 'fresh_environment' } : {}),
            // Admin API user writes or public hosts: the scheduled admin task, invoked with the
            // schedule role the bootstrap stage created. Otherwise the template defaults (no task).
            ...adminTaskParams(),
            ...hostParams(),
            ...emailDeliveryWorkloadParameters(config, () =>
              foundation('SesEndpointSecurityGroupId')
            ),
            ...egressRelayServingParameters(config, relay),
            ...logArchiveWorkloadParameters(config, () => foundation('LogArchiveBucketName')),
            IssuerHost: publicHost(),
            CertificateArn: fresh
              ? config.freshEnvironment.certificateArn
              : config.issuer.certificateArn,
            HttpApiId: foundation('HttpApiId'),
            VpcId: foundation('VpcId'),
            PrivateSubnetIds: foundation('PrivateSubnetIds'),
            DatabaseSecurityGroupId: foundation('DatabaseSecurityGroupId'),
            DatabasePort: '5432',
            SecretsEndpointSecurityGroupId: foundation('SecretsEndpointSecurityGroupId'),
            S3GatewayPrefixListId: foundation('S3GatewayPrefixListId'),
            ...dynamoNetworkParams(),
            RuntimePermissionsBoundaryArn: output('runtime-bind', 'RuntimePermissionsBoundaryArn'),
            ManifestBucket: foundation('AssetsBucketName'),
            BackupObjectPrefix: config.assets.prefix,
            ArtifactBucket: foundation('AssetsBucketName'),
            ArtifactKey: asset('idp').key,
            ArtifactObjectVersion: asset('idp').versionId,
          },
          'operator',
          output('runtime-bind', 'WorkloadCfnServiceRoleArn')
        );
      }
      if (stage === 'complete') {
        const aws = await client('operator');
        for (const [key, name] of browser
          ? [
              ['IdpFunctionArn', 'idp'],
              ['SpFunctionArn', 'sp'],
            ]
          : [['LambdaFunctionArn', 'idp']]) {
          const result = await aws('lambda', 'get-function-configuration', {
            FunctionName: output('workload', key),
          });
          if (
            result.FunctionArn !== output('workload', key) ||
            result.State !== 'Active' ||
            result.LastUpdateStatus !== 'Successful' ||
            result.CodeSha256 !== Buffer.from(asset(name).sha256, 'hex').toString('base64')
          )
            fail('serving_function_changed');
        }
        if (fresh) {
          // Read by the identity that created it: the operator role has no right to the relay.
          const functionArn = relay(EGRESS_RELAY_FUNCTION_OUTPUT);
          const result = await (
            await client('bootstrap')
          )('lambda', 'get-function-configuration', { FunctionName: functionArn });
          if (
            result.FunctionArn !== functionArn ||
            result.State !== 'Active' ||
            result.LastUpdateStatus !== 'Successful' ||
            result.CodeSha256 !== Buffer.from(asset('relay').sha256, 'hex').toString('base64') ||
            // In the VPC it would reach no identity provider.
            result.VpcConfig?.VpcId
          )
            fail('egress_relay_changed');
        }
        return {
          receipt: {
            deploymentStatus: 'configured',
            mode: config.mode,
            origin: origin(),
            ...(browser ? { testSpUrl: `${origin()}/test-sp/start` } : {}),
            databaseReadinessVerified: true,
            browserLoginVerified: false,
            trafficSwitched: false,
            writerAuthorityChanged: false,
          },
        };
      }
      fail('stage_unknown');
    }
    for (const stage of EXECUTION_STAGES.slice(0, EXECUTION_STAGES.indexOf(through) + 1)) {
      if (stageComplete(stage)) continue;
      state.currentStage = stage;
      state.status = 'inProgress';
      await save();
      dependencies.progress?.({ stage, status: 'running' });
      try {
        const result = await run(stage);
        if (result.status === 'inProgress')
          return { status: 'inProgress', stage, operationId: state.operationId };
        state.stages[stage] = { ...state.stages[stage], ...result, status: 'complete' };
        await save();
      } catch (error) {
        state.status = 'blocked';
        state.code = error instanceof AwsSetupError ? error.code : 'aws_setup_execution_failed';
        await save();
        throw error instanceof AwsSetupError
          ? error
          : new AwsSetupError('aws_setup_execution_failed');
      }
    }
    state.status = through === 'complete' ? 'complete' : 'inProgress';
    delete state.code;
    await save();
    return {
      status: state.status,
      stage: through,
      operationId: state.operationId,
      ...(state.stages.complete?.receipt ?? {}),
    };
  } finally {
    await unlock();
  }
}
