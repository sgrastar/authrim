// Test-only: an in-memory AWS behind the real fixed-argv transport (createAwsSetupCli with a fake
// child process), extending the approach of setup-new-environment.test.mjs to the guided path:
// two identities (a bootstrap profile, an operator on environment credentials), sts assume-role,
// the S3 prefix list, Secrets Manager create/describe, CloudFormation CREATE and UPDATE change
// sets, the job function's environment from the database stack, and the maintenance actions;
// and the public hosts: Route 53 (one public zone, or none), ACM in two Regions, the console
// roles, console, login UI roles, login UI and edge stacks, the static buckets, DNS resolution, the
// readiness probes and the tenant's bootstrap actions. The public host stacks' change sets (and the
// admin task roles') have their parameters checked against the template as CloudFormation would:
// declared, matching AllowedPattern, the ones without a default given, and ResourceTypes covering
// every type of the template. (The other stacks' fixture outputs are placeholders, not real ids.)
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AwsSetupError, createAwsSetupCli } from './setup-aws-cli.mjs';
import { canonicalSetupJson, readSetupFile, setupDigest } from './setup-execution-state.mjs';
import {
  EXECUTION_STAGES,
  executionTemplates,
  normalizeExecutionConfig,
} from './setup-execution-plan.mjs';
import { parse } from 'yaml';
import { createFakeTemplateStore } from './setup-template-store.test-fake.mjs';
import { templateMaxBytes } from './setup-template-store.mjs';
import { consolePackagePaths, LOGIN_UI_COPY, staticDigest } from './setup-guided-console.mjs';

export const ACCOUNT = '123456789012';
export const REGION = 'ap-northeast-1';
export const NAME = 'fresh-test';
export const CONSOLE = 'https://console.example.test';
export const TOKEN = `SETUP_TOKEN_${'x'.repeat(31)}`;
export const SECRET_ACCESS_KEY = 'OperatorSecretKeyNeverOnDisk0000000000000';
export const SESSION_TOKEN = 'OperatorSessionTokenNeverOnDisk00000000000000000000';
export const ACCESS_KEY_ID = 'ASIAOPERATORTEST0001';
export const HOST = 'console.example.test';
export const ZONE_ID = 'Z0123456789ABCDEFGHIJ';
export const DISTRIBUTION = 'd111111abcdef8.cloudfront.net';
/** The edge stack's distribution of a separate console host (the issuer host's is DISTRIBUTION). */
export const ADMIN_DISTRIBUTION = 'd222222abcdef8.cloudfront.net';
/** The edge stack's distribution of a separate login host. */
export const LOGIN_DISTRIBUTION = 'd333333abcdef8.cloudfront.net';
/** The wildcard tenant edge stack's distribution (*.IssuerHost). */
export const TENANT_DISTRIBUTION = 'd444444abcdef8.cloudfront.net';
export const TOKEN_FAMILY_ID = 'TokenFamilyIdFixture00';
export const VALIDATION = {
  name: `_a1b2c3.${HOST}`,
  value: '_d4e5f6.abcdefghij.acm-validations.aws',
};
const uuid = '11111111-1111-4111-8111-111111111111';
const SIGNING_KEY_ARN = `arn:aws:kms:${REGION}:${ACCOUNT}:key/0123abcd-0123-4abc-8def-0123456789ab`;

const TEMPLATE_TAGS = [
  { tag: '!Ref', resolve: (value) => ({ Ref: value }) },
  { tag: '!Sub', resolve: (value) => ({ 'Fn::Sub': value }) },
  { tag: '!GetAtt', resolve: (value) => ({ 'Fn::GetAtt': value.split('.') }) },
  ...['!If', '!Equals', '!Not', '!And', '!Or', '!Join', '!Select', '!Split', '!FindInMap'].map(
    (tag) => ({ tag, collection: 'seq', resolve: (value) => ({ [tag]: value }) })
  ),
  { tag: '!Condition', resolve: (value) => ({ Condition: value }) },
  { tag: '!ImportValue', resolve: (value) => ({ 'Fn::ImportValue': value }) },
  { tag: '!GetAZs', resolve: (value) => ({ 'Fn::GetAZs': value }) },
  { tag: '!Base64', resolve: (value) => ({ 'Fn::Base64': value }) },
  { tag: '!Cidr', collection: 'seq', resolve: (value) => ({ 'Fn::Cidr': value }) },
];

/**
 * What CloudFormation checks of a change set's parameters before it builds anything: each is a
 * parameter of the template, matches its AllowedPattern / AllowedValues, every one without a
 * default is given; with ResourceTypes, every resource type of the template is listed.
 */
const CHECKED_KINDS = [
  'console-roles',
  'console',
  'login-roles',
  'login',
  'edge',
  'tenant-edge',
  'bootstrap-task',
  'templates',
  'relay',
];
function checkTemplateParameters(input, body) {
  const template = parse(body, { customTags: TEMPLATE_TAGS });
  const declared = template.Parameters ?? {};
  const given = Object.fromEntries(
    (input.Parameters ?? []).map((item) => [item.ParameterKey, item.ParameterValue])
  );
  const refuse = (why) => {
    throw new Error(`fake CloudFormation: ${input.StackName}: ${why}`);
  };
  for (const [key, value] of Object.entries(given)) {
    const spec = declared[key] ?? refuse(`unknown parameter ${key}`);
    if (spec.AllowedPattern && !new RegExp(spec.AllowedPattern, 'u').test(value))
      refuse(`${key} does not match its pattern`);
    if (spec.AllowedValues && !spec.AllowedValues.map(String).includes(value))
      refuse(`${key} is not an allowed value`);
  }
  for (const [key, spec] of Object.entries(declared))
    if (spec.Default === undefined && given[key] === undefined) refuse(`${key} is required`);
  if (input.ResourceTypes) {
    const types = new Set(Object.values(template.Resources).map((item) => item.Type));
    for (const type of types)
      if (!input.ResourceTypes.includes(type)) refuse(`${type} is not in ResourceTypes`);
  }
}

export function createFakeAws(root, { bootstrap = 'role', zone = true } = {}) {
  const operatorRole = `arn:aws:iam::${ACCOUNT}:role/authrim-dr/operator/${NAME}-bootstrap-operator`;
  const bootstrapRole = `arn:aws:iam::${ACCOUNT}:role/aws-reserved/sso.amazonaws.com/Admin`;
  const bootstrapUser = `arn:aws:iam::${ACCOUNT}:user/admin`;
  const templateStore = createFakeTemplateStore({ name: NAME, account: ACCOUNT, region: REGION });
  const world = {
    templateStore,
    stacks: new Map(),
    changes: new Map(),
    secrets: new Map(),
    calls: [],
    secretValues: [],
    secretReads: [],
    historyChecks: [],
    admin: { enrolled: false, pending: null, grant: undefined, keysRevision: 0 },
    failOnce: undefined,
    failIf: undefined,
    sourceChanged: false,
    // What get-function-configuration answers for the relay beyond the ordinary fields.
    relayConfiguration: {},
    bootstrapPrincipalArn: bootstrap === 'role' ? bootstrapRole : bootstrapUser,
    assumeRequests: [],
    // Route 53: the account's public zone for example.test (absent: the manual mode).
    zone: zone ? { Id: `/hostedzone/${ZONE_ID}`, Name: 'example.test.', records: [] } : undefined,
    certificates: new Map(),
    // The manual mode: what the owner's DNS provider holds.
    externalDns: { validation: false, host: undefined },
    readyRequests: [],
    // The address check's requests, and a status given for one of them (`(url) => 404`).
    addressRequests: [],
    addressStatus: undefined,
    packaged: 0,
    loginPackaged: [],
    // The tenant `default` as the job function sees it.
    // `deployment` is what the first tenant-bootstrap recorded (no phase row before it).
    tenant: {
      phase: 'bootstrapping',
      readiness: 'ready',
      layout: undefined,
      deployment: undefined,
      calls: [],
    },
    jwks: { keys: [{ kty: 'EC', kid: 'sig-1', use: 'sig', alg: 'ES256' }] },
  };
  const hasRecord = (name, type) =>
    world.zone?.records.some(
      (record) => record.Name.replace(/\.$/u, '') === name && record.Type === type
    ) ?? false;
  world.validated = (host = HOST) =>
    world.externalDns.validation || hasRecord(`${VALIDATION.name.split('.')[0]}.${host}`, 'CNAME');
  world.hostPointed = (host = HOST) =>
    (world.externalDns[host] ?? (host === HOST ? world.externalDns.host : undefined)) !==
      undefined ||
    (hasRecord(host, 'A') && hasRecord(host, 'AAAA'));
  const role = (name) => `arn:aws:iam::${ACCOUNT}:role/authrim-dr/${name}`;
  const secret = (name) => `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:${name}-abcdef`;
  const outputs = {
    templates: templateStore.outputs,
    bootstrap: {
      OperatorRoleArn: operatorRole,
      FoundationCfnServiceRoleArn: `arn:aws:iam::${ACCOUNT}:role/authrim-dr/cfn/${NAME}-bootstrap-foundation-cfn`,
      // The bootstrap template's own name (CloudFormation checks it against the task roles
      // template's pattern).
      WorkloadCfnServiceRoleArn: `arn:aws:iam::${ACCOUNT}:role/authrim-dr/cfn/${NAME}-bootstrap-workload-cfn`,
      RuntimePermissionsBoundaryArn: `arn:aws:iam::${ACCOUNT}:policy/authrim-dr/boundary/${NAME}-bootstrap-runtime-boundary`,
      DbBootstrapCfnServiceRoleArn: role('job'),
      DbBootstrapPermissionsBoundaryArn: role('job-boundary'),
    },
    'bootstrap-kms': { SigningKeyKmsKeyArn: SIGNING_KEY_ARN },
    'bootstrap-task': {
      AdminTaskScheduleRoleArn: `arn:aws:iam::${ACCOUNT}:role/authrim-dr/workload/${NAME}-workload-admin-schedule`,
    },
    foundation: {
      AssetsBucketName: 'fresh-assets',
      LogArchiveBucketName: 'fresh-logs',
      VpcId: 'vpc-123',
      PrivateSubnetIds: 'subnet-a,subnet-b',
      BootstrapSecurityGroupId: 'sg-123',
      DatabaseSecurityGroupId: 'sg-db',
      SecretsEndpointSecurityGroupId: 'sg-secrets',
      S3GatewayPrefixListId: 'pl-12345678',
      KmsEndpointSecurityGroupId: 'sg-kms',
      HttpApiId: 'abcdefghij',
      DatabaseEndpointAddress: `fresh.${REGION}.rds.amazonaws.com`,
      DatabaseMasterSecretArn: secret('master'),
    },
    relay: {
      EgressRelayFunctionArn: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:relay`,
      LambdaEndpointSecurityGroupId: 'sg-0e1a7',
    },
    db: {
      JobFunctionArn: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:job`,
      RuntimeSecretArn: secret('runtime'),
      InitializationId: uuid,
    },
    workload: {
      LambdaFunctionArn: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:idp`,
      RegionalDomainName: `d-abc123.execute-api.${REGION}.amazonaws.com`,
      TenantWildcardRegionalDomainName: `d-tenant1.execute-api.${REGION}.amazonaws.com`,
      ApiId: 'abcdefghij',
    },
    edge: {
      IssuerDistributionId: 'E1234567890ABC',
      IssuerDistributionDomainName: DISTRIBUTION,
    },
    'tenant-edge': {
      TenantDistributionId: 'E4234567890ABC',
      TenantDistributionDomainName: TENANT_DISTRIBUTION,
    },
    'console-roles': {
      ConsoleCfnServiceRoleArn: `arn:aws:iam::${ACCOUNT}:role/authrim-dr/cfn/${NAME}-console-roles-cfn`,
      ConsoleFunctionRoleArn: `arn:aws:iam::${ACCOUNT}:role/${NAME}-console-function`,
    },
    'login-roles': {
      LoginCfnServiceRoleArn: `arn:aws:iam::${ACCOUNT}:role/authrim-dr/cfn/${NAME}-login-roles-cfn`,
      LoginFunctionRoleArn: `arn:aws:iam::${ACCOUNT}:role/${NAME}-login-function`,
    },
    login: {
      ApiId: 'loginapi',
      LoginOriginDomainName: `loginapi.execute-api.${REGION}.amazonaws.com`,
      StaticBucketDomainName: `${NAME}-login-static.s3.${REGION}.amazonaws.com`,
      LoginFunctionArn: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:${NAME}-login`,
    },
    console: {
      ApiId: 'consoleapi',
      ConsoleOrigin: CONSOLE,
      ConsoleOriginDomainName: `consoleapi.execute-api.${REGION}.amazonaws.com`,
      StaticBucketDomainName: `${NAME}-console-static.s3.${REGION}.amazonaws.com`,
      StaticBucketName: `${NAME}-console-staticbucket-abc123def456`,
      StaticAssetsPrefix: '',
      ConsoleFunctionArn: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:${NAME}-console`,
    },
  };
  const lookup = (name) =>
    [...world.stacks.values()].find((stack) => [stack.StackName, stack.StackId].includes(name));
  const parameters = (name) =>
    Object.fromEntries(
      (lookup(name)?.Parameters ?? []).map((x) => [x.ParameterKey, x.ParameterValue])
    );
  const okay = (value) => ({ exitCode: 0, stdout: JSON.stringify(value) });
  const missing = () => ({ exitCode: 1, stderr: 'ResourceNotFoundException does not exist' });
  const metadata = (extra = {}) =>
    `\n${JSON.stringify({ StatusCode: 200, ...extra, ExecutedVersion: '$LATEST' }, null, 4)}\n`;
  const jobEnvironment = () => {
    const p = parameters(`${NAME}-db`);
    return {
      AUTHRIM_AWS_DEPLOYMENT_KIND: p.DeploymentKind,
      AUTHRIM_AWS_DB_HOST: p.DatabaseHost,
      AUTHRIM_AWS_DB_PORT: p.DatabasePort,
      AUTHRIM_AWS_MASTER_SECRET_ARN: p.MasterSecretArn,
      AUTHRIM_AWS_JOB_CONFIG_SECRET_ARN: p.JobConfigSecretArn,
      AUTHRIM_AWS_JOB_CONFIG_SECRET_VERSION_ID: p.JobConfigSecretVersionId,
      AUTHRIM_AWS_RUNTIME_SECRET_ARN: secret('runtime'),
      AUTHRIM_AWS_INITIALIZATION_ID: p.InitializationId,
      AUTHRIM_AWS_DATABASE_PREFIX: p.DatabasePrefix,
      AUTHRIM_AWS_ASSETS_BUCKET: p.AssetsBucketName,
      AUTHRIM_AWS_BUCKET_OWNER: p.BucketOwnerAccountId,
      AUTHRIM_AWS_ASSET_PREFIX: p.AssetPrefix,
      NODE_EXTRA_CA_CERTS: '/var/task/certs/rds-ca.pem',
      AUTHRIM_AWS_ADMIN_DATABASE: 'enabled',
      ...(p.AdminDatabaseProfile !== 'read_only'
        ? { AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: p.AdminDatabaseProfile }
        : {}),
      ...(p.ControlDatabase === 'enabled' ? { AUTHRIM_AWS_CONTROL_DATABASE: 'enabled' } : {}),
      ...(p.AdminAuditStore === 'enabled' ? { AUTHRIM_AWS_ADMIN_AUDIT_STORE: 'enabled' } : {}),
      ...(p.SigningKeyKmsKeyArn
        ? { AUTHRIM_AWS_SIGNING_KEY_KMS_KEY_ARN: p.SigningKeyKmsKeyArn }
        : {}),
      ...(p.EgressRelay === 'enabled' ? { AUTHRIM_AWS_EGRESS_RELAY: 'enabled' } : {}),
    };
  };
  const exactKeys = (value, required, optional = []) =>
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
  const httpsOrigin = (value) => {
    try {
      const url = new URL(value);
      return typeof value === 'string' && url.protocol === 'https:' && url.origin === value;
    } catch {
      return false;
    }
  };
  const tenantInputValid = (event) => {
    if (event.tenantId !== 'default') return false;
    if (event.action === 'tenant-enable' || event.action === 'tenant-status')
      return exactKeys(event, ['action', 'tenantId']);
    return (
      event.action === 'tenant-bootstrap' &&
      exactKeys(event, ['action', 'tenantId', 'layout', 'tokenFamilyId'], ['regionShard']) &&
      exactKeys(event.layout, ['issuerOrigin', 'loginUiOrigin']) &&
      httpsOrigin(event.layout.issuerOrigin) &&
      httpsOrigin(event.layout.loginUiOrigin) &&
      typeof event.tokenFamilyId === 'string' &&
      /^[A-Za-z0-9_-]{22}$/u.test(event.tokenFamilyId)
    );
  };
  const functionError = (stage, name) => ({
    errorType: 'Error',
    errorMessage: `aws_database_maintenance_failed:${stage}${name ? `:${name}` : ''}`,
    trace: [],
  });
  function maintenance(event) {
    const p = parameters(`${NAME}-db`);
    const admin = world.admin;
    if (event.action === 'initialize') {
      // A job that refuses the initialize with a named code (an older runtime secret, say).
      if (world.initializeRefusal)
        // The real job refuses while it reads the runtime secret (db-bootstrap-handler.ts).
        return { error: functionError('read_runtime_secret', world.initializeRefusal) };
      admin.grant =
        p.AdminDatabaseProfile === 'setup' && admin.enrolled ? 'read_only' : p.AdminDatabaseProfile;
      return {
        status: 'initialized',
        initializationId: p.InitializationId,
        runtimeSecretVersionId: p.InitializationId,
      };
    }
    if (event.action === 'initialize-signing-keys') {
      const first = admin.keysRevision === 0;
      admin.keysRevision = 1;
      return {
        tenantId: event.tenantId,
        changed: first,
        previousRevision: first ? null : 1,
        revision: 1,
        created: first
          ? ['rsa', 'oidcEs256', 'oidcPs256', 'requestObjectEnc'].map((purpose, index) => ({
              purpose,
              kid: `key-${index}`,
            }))
          : [],
      };
    }
    const tenant = world.tenant;
    if (event.action.startsWith('tenant-')) {
      // The job's own input check (tenant-bootstrap.ts parseTenantBootstrapActionInput): exact
      // keys, the tenant `default`, HTTPS origins and one token family id; refused while
      // validating, before anything is read.
      if (!tenantInputValid(event)) return { error: functionError('validate') };
      tenant.calls.push(event.action);
      if (world.tenantRefusal?.[event.action])
        return { error: functionError(event.action, world.tenantRefusal[event.action]) };
    }
    if (event.action === 'tenant-status')
      // No phase row before the first tenant-bootstrap: `bootstrapping`, not ready.
      return tenant.deployment === undefined
        ? {
            tenantId: 'default',
            phase: 'bootstrapping',
            readiness: 'aws_tenant_bootstrap_incomplete',
          }
        : { tenantId: 'default', phase: tenant.phase, readiness: tenant.readiness };
    if (event.action === 'tenant-bootstrap') {
      const deployment = JSON.stringify({
        issuerOrigin: event.layout.issuerOrigin,
        loginUiOrigin: event.layout.loginUiOrigin,
        tokenFamilyId: event.tokenFamilyId,
      });
      if (tenant.deployment !== undefined && tenant.deployment !== deployment)
        return { error: functionError('tenant-bootstrap', 'aws_tenant_layout_immutable') };
      const first = tenant.deployment === undefined;
      tenant.deployment = deployment;
      tenant.layout = JSON.stringify(event.layout);
      tenant.tokenFamilyId = event.tokenFamilyId;
      const moved = tenant.phase === 'bootstrapping';
      if (moved) tenant.phase = 'prepared';
      return {
        tenantId: 'default',
        phase: tenant.phase,
        changed: {
          phase: moved,
          signingKeys: first,
          tenantSecrets: first,
          settings: first ? ['oauth', 'login-ui'] : [],
          loginClient: first,
          approvedOrigin: first,
          loginFlow: first,
          signUpFlow: first,
          regionShard: first,
        },
      };
    }
    if (event.action === 'tenant-enable') {
      if (tenant.deployment === undefined || tenant.phase === 'bootstrapping')
        return { error: functionError('tenant-enable', 'aws_tenant_bootstrap_incomplete') };
      const changed = tenant.phase !== 'enabled';
      tenant.phase = 'enabled';
      return { tenantId: 'default', phase: tenant.phase, changed };
    }
    if (event.action === 'issue-admin-setup') {
      if (p.AdminDatabaseProfile !== 'setup')
        return { error: functionError('issue-admin-setup', 'aws_admin_setup_profile_not_setup') };
      if (admin.enrolled)
        return { error: functionError('issue-admin-setup', 'aws_admin_setup_closed') };
      admin.pending = { expiresAt: Date.now() + 3_600_000 };
      return {
        status: 'admin-setup-issued',
        adminUserId: 'admin-1',
        email: event.email.toLowerCase(),
        createdAdminUser: true,
        token: TOKEN,
        expiresAt: admin.pending.expiresAt,
      };
    }
    if (event.action === 'admin-setup-status')
      return {
        status: 'admin-setup-status',
        enrolled: admin.enrolled,
        pendingToken: admin.pending !== null,
        pendingExpiresAt: admin.pending?.expiresAt ?? null,
      };
    if (event.action === 'close-admin-setup') {
      if (!admin.enrolled)
        return { error: functionError('close-admin-setup', 'aws_admin_setup_not_enrolled') };
      admin.grant = 'read_only';
      const revokedTokens = admin.pending ? 1 : 0;
      admin.pending = null;
      return { status: 'admin-setup-closed', runtimeProfile: 'read_only', revokedTokens };
    }
    throw new Error(`unexpected maintenance action ${event.action}`);
  }
  const runProcess = async (_binary, args, options) => {
    const [service, action] = args;
    // The CLI's history setting (aws configure get cli_history), unless a test enables it.
    if (service === 'configure' && args[2] === 'cli_history') {
      world.historyChecks.push(args[args.indexOf('--profile') + 1]);
      return world.cliHistory
        ? { exitCode: 0, stdout: `${world.cliHistory}\n` }
        : { exitCode: 1, stdout: '' };
    }
    if (service === 'configure') return { exitCode: 0, stdout: `${REGION}\n` };
    const operation = `${service}/${action}`;
    const input =
      operation === 'lambda/invoke'
        ? { FunctionName: args[args.indexOf('--function-name') + 1] }
        : JSON.parse(args[args.indexOf('--cli-input-json') + 1]);
    const profile = args.includes('--profile') ? args[args.indexOf('--profile') + 1] : undefined;
    const env = options.env;
    const asOperator = profile === undefined;
    world.calls.push({
      service,
      action,
      args,
      input,
      profile,
      credentials: asOperator
        ? {
            AWS_ACCESS_KEY_ID: env.AWS_ACCESS_KEY_ID,
            AWS_SECRET_ACCESS_KEY: env.AWS_SECRET_ACCESS_KEY,
            AWS_SESSION_TOKEN: env.AWS_SESSION_TOKEN,
            AWS_PROFILE: env.AWS_PROFILE,
          }
        : undefined,
    });
    if (world.failOnce?.(world.calls.at(-1))) {
      world.failOnce = undefined;
      return { exitCode: 255, stderr: 'AccessDenied: injected interruption' };
    }
    if (world.failIf?.(world.calls.at(-1))) {
      return { exitCode: 255, stderr: 'AccessDenied: injected policy propagation lag' };
    }
    if (asOperator && env.AWS_SESSION_TOKEN !== SESSION_TOKEN)
      return { exitCode: 255, stderr: 'InvalidClientTokenId' };
    if (operation === 'sts/get-caller-identity')
      return okay(
        asOperator
          ? {
              Account: ACCOUNT,
              Arn: `arn:aws:sts::${ACCOUNT}:assumed-role/${NAME}-bootstrap-operator/session`,
              UserId: 'AROAOPERATOR:session',
            }
          : bootstrap === 'role'
            ? {
                Account: ACCOUNT,
                Arn: `arn:aws:sts::${ACCOUNT}:assumed-role/Admin/me@example.test`,
                UserId: 'AROABOOTSTRAP:me@example.test',
              }
            : { Account: ACCOUNT, Arn: bootstrapUser, UserId: 'AIDABOOTSTRAP' }
      );
    if (operation === 'iam/get-role')
      return okay({
        Role:
          input.RoleName === 'Admin'
            ? { Arn: bootstrapRole, RoleId: 'AROABOOTSTRAP' }
            : { Arn: operatorRole, RoleId: 'AROAOPERATOR' },
      });
    if (operation === 'sts/assume-role') {
      world.assumeRequests.push(input);
      if (bootstrap === 'user' && (!input.SerialNumber || input.TokenCode !== '908172'))
        return { exitCode: 254, stderr: 'AccessDenied: MultiFactorAuthentication failed' };
      return okay({
        Credentials: {
          AccessKeyId: ACCESS_KEY_ID,
          SecretAccessKey: SECRET_ACCESS_KEY,
          SessionToken: SESSION_TOKEN,
          Expiration: new Date(Date.now() + 3_600_000).toISOString(),
        },
        AssumedRoleUser: {
          Arn: `arn:aws:sts::${ACCOUNT}:assumed-role/${NAME}-bootstrap-operator/${input.RoleSessionName}`,
          AssumedRoleId: `AROAOPERATOR:${input.RoleSessionName}`,
        },
      });
    }
    if (operation === 'ec2/describe-managed-prefix-lists')
      return okay({
        PrefixLists: [{ PrefixListId: 'pl-12345678', PrefixListName: input.Filters[0].Values[0] }],
      });
    if (operation === 'secretsmanager/create-secret') {
      // The value arrives on stdin only (`--secret-string file:///dev/stdin`).
      if (args[args.indexOf('--secret-string') + 1] !== 'file:///dev/stdin')
        throw new Error('create-secret without stdin');
      const value = JSON.parse(options.input);
      world.secretValues.push(value);
      if (world.secrets.has(input.Name))
        return { exitCode: 254, stderr: 'ResourceExistsException: exists' };
      const arn = `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:${input.Name}-AbCdEf`;
      world.secrets.set(input.Name, {
        ARN: arn,
        Name: input.Name,
        version: input.ClientRequestToken,
        value: options.input,
      });
      if (world.loseCreate?.(input)) return { exitCode: 255, stderr: 'Read timeout on endpoint' };
      return okay({ ARN: arn, Name: input.Name, VersionId: input.ClientRequestToken });
    }
    if (operation === 'secretsmanager/get-secret-value') {
      const found = [...world.secrets.values()].find((item) => item.ARN === input.SecretId);
      if (!found || found.version !== input.VersionId) return missing();
      world.secretReads.push(input.SecretId);
      return okay({ ARN: found.ARN, VersionId: found.version, SecretString: found.value });
    }
    if (operation === 'secretsmanager/describe-secret') {
      const found = [...world.secrets.values()].find((item) =>
        [item.ARN, item.Name].includes(input.SecretId)
      );
      return found
        ? okay({
            ARN: found.ARN,
            Name: found.Name,
            VersionIdsToStages: { [found.version]: ['AWSCURRENT'] },
          })
        : missing();
    }
    if (service === 'route53' || service === 'acm') {
      // DNS and certificates are the bootstrap identity's only.
      if (asOperator) return { exitCode: 255, stderr: 'AccessDenied: operator' };
      const region = args[args.indexOf('--region') + 1];
      if (operation === 'route53/list-hosted-zones-by-name') {
        const name = `${input.DNSName.replace(/\.$/u, '')}.`;
        const zones = world.zone && world.zone.Name >= name ? [world.zone] : [];
        return okay({
          HostedZones: zones.map((z) => ({
            Id: z.Id,
            Name: z.Name,
            Config: { PrivateZone: false },
          })),
        });
      }
      if (operation === 'route53/list-resource-record-sets')
        return okay({ ResourceRecordSets: world.zone.records.slice(0, 20) });
      if (operation === 'route53/change-resource-record-sets') {
        for (const change of input.ChangeBatch.Changes) {
          const set = change.ResourceRecordSet;
          if (hasRecord(set.Name.replace(/\.$/u, ''), set.Type))
            return { exitCode: 254, stderr: 'InvalidChangeBatch: but it already exists' };
        }
        for (const change of input.ChangeBatch.Changes)
          world.zone.records.push(change.ResourceRecordSet);
        return okay({ ChangeInfo: { Id: '/change/C1', Status: 'PENDING' } });
      }
      // In sync at once unless a test asks for some PENDING answers first.
      if (operation === 'route53/get-change') {
        if ((world.changePending ?? 0) > 0) {
          world.changePending -= 1;
          return okay({ ChangeInfo: { Id: input.Id, Status: 'PENDING' } });
        }
        return okay({ ChangeInfo: { Id: input.Id, Status: 'INSYNC' } });
      }
      if (operation === 'acm/request-certificate') {
        const existing = [...world.certificates.values()].find(
          (c) => c.token === input.IdempotencyToken && c.region === region
        );
        if (existing) return okay({ CertificateArn: existing.arn });
        const arn = `arn:aws:acm:${region}:${ACCOUNT}:certificate/${region === 'us-east-1' ? 'e' : 'a'}${world.certificates.size}c0ffee-0000-4000-8000-000000000000`;
        world.certificates.set(arn, {
          arn,
          region,
          token: input.IdempotencyToken,
          host: input.DomainName,
          tags: input.Tags,
        });
        if (world.loseCertificate?.(region)) return { exitCode: 255, stderr: 'Read timeout' };
        return okay({ CertificateArn: arn });
      }
      if (operation === 'acm/list-certificates')
        return okay({
          CertificateSummaryList: [...world.certificates.values()]
            .filter((c) => c.region === region)
            .map((c) => ({ CertificateArn: c.arn, DomainName: c.host })),
        });
      if (operation === 'acm/list-tags-for-certificate')
        return okay({ Tags: world.certificates.get(input.CertificateArn)?.tags ?? [] });
      if (operation === 'acm/describe-certificate') {
        const found = world.certificates.get(input.CertificateArn) ?? {
          arn: input.CertificateArn,
          host: HOST,
          given: true,
        };
        return okay({
          Certificate: {
            CertificateArn: found.arn,
            DomainName: found.host,
            Status:
              world.certificateStatus?.(found) ??
              (found.given || world.validated(found.host) ? 'ISSUED' : 'PENDING_VALIDATION'),
            DomainValidationOptions: [
              {
                DomainName: found.host,
                ValidationStatus: 'PENDING_VALIDATION',
                ResourceRecord: {
                  Name: `${VALIDATION.name.split('.')[0]}.${found.host}.`,
                  Type: 'CNAME',
                  Value: `${VALIDATION.value}.`,
                },
              },
            ],
          },
        });
      }
    }
    if (service === 's3api' && templateStore.owns(input))
      return templateStore.s3(action, input, args);
    let sentTemplate;
    if (['validate-template', 'create-change-set'].includes(action)) {
      const { body, refused } = templateStore.resolve(input);
      if (refused) return refused;
      sentTemplate = body;
    }
    if (action === 'describe-stacks') {
      const stack = lookup(input.StackName);
      return stack ? okay({ Stacks: [stack] }) : missing();
    }
    if (action === 'describe-change-set') {
      const change =
        world.changes.get(input.ChangeSetName) ??
        [...world.changes.values()].find((x) => x.ChangeSetId === input.ChangeSetName);
      return change ? okay(change) : missing();
    }
    if (action === 'create-change-set') {
      const name = lookup(input.StackName)?.StackName ?? input.StackName;
      if (CHECKED_KINDS.includes(name.replace(`${NAME}-`, '')))
        checkTemplateParameters(input, sentTemplate);
      const stack = lookup(name) ?? {
        StackName: name,
        StackId: `arn:aws:cloudformation:${REGION}:${ACCOUNT}:stack/${name}/${uuid}`,
        StackStatus: 'REVIEW_IN_PROGRESS',
      };
      world.stacks.set(name, stack);
      const change = {
        ...input,
        TemplateBody: sentTemplate,
        StackId: stack.StackId,
        ChangeSetId: `change-${world.changes.size}`,
        Status: 'CREATE_COMPLETE',
        ExecutionStatus: 'AVAILABLE',
        Changes: [],
        kind: name === NAME ? 'foundation' : name.replace(`${NAME}-`, ''),
      };
      world.changes.set(input.ChangeSetName, change);
      return okay({ Id: change.ChangeSetId, StackId: stack.StackId });
    }
    if (action === 'get-template')
      return okay({
        TemplateBody: input.ChangeSetName
          ? [...world.changes.values()].find((x) => x.ChangeSetId === input.ChangeSetName)
              .TemplateBody
          : lookup(input.StackName).TemplateBody,
      });
    if (action === 'execute-change-set') {
      const change = [...world.changes.values()].find((x) => x.ChangeSetId === input.ChangeSetName);
      change.ExecutionStatus = 'EXECUTE_COMPLETE';
      Object.assign(lookup(input.StackName), {
        StackStatus: change.ChangeSetType === 'CREATE' ? 'CREATE_COMPLETE' : 'UPDATE_COMPLETE',
        Parameters: change.Parameters,
        RoleARN: change.RoleARN,
        TemplateBody: change.TemplateBody,
        Outputs: Object.entries({
          ...outputs[change.kind],
          // A separate console host gets its own distribution in the edge stack (the login host's
          // when they are one host) and its own API custom domain in the workload.
          ...(change.kind === 'edge' &&
          !['IssuerHost', 'LoginHost'].some(
            (key) =>
              change.Parameters.find((p) => p.ParameterKey === key).ParameterValue ===
              change.Parameters.find((p) => p.ParameterKey === 'AdminHost').ParameterValue
          )
            ? {
                AdminDistributionId: 'E2234567890ABC',
                AdminDistributionDomainName: ADMIN_DISTRIBUTION,
              }
            : {}),
          ...(change.kind === 'edge' &&
          change.Parameters.find((p) => p.ParameterKey === 'LoginHost').ParameterValue !==
            change.Parameters.find((p) => p.ParameterKey === 'IssuerHost').ParameterValue
            ? {
                LoginDistributionId: 'E3234567890ABC',
                LoginDistributionDomainName: LOGIN_DISTRIBUTION,
              }
            : {}),
          ...(change.kind === 'workload' &&
          change.Parameters.some((p) => p.ParameterKey === 'AdminHost')
            ? { AdminRegionalDomainName: `d-admin1.execute-api.${REGION}.amazonaws.com` }
            : {}),
          ...(change.kind === 'workload' &&
          change.Parameters.some((p) => p.ParameterKey === 'LoginHost')
            ? { LoginRegionalDomainName: `d-login1.execute-api.${REGION}.amazonaws.com` }
            : {}),
          // The static buckets are the exact names the plan passed (StaticBucketName).
          ...(change.kind === 'console' || change.kind === 'login'
            ? {
                StaticBucketName: change.Parameters.find(
                  (p) => p.ParameterKey === 'StaticBucketName'
                ).ParameterValue,
              }
            : {}),
        }).map(([OutputKey, OutputValue]) => ({
          OutputKey,
          OutputValue,
        })),
      });
      return okay({});
    }
    if (action === 'get-bucket-versioning') return okay({ Status: 'Enabled' });
    if (action === 'head-object')
      return okay({ ContentLength: 0, ChecksumSHA256: '', VersionId: 'v' });
    if (action === 'validate-template') return okay({});
    if (action === 'put-object')
      return okay({
        VersionId: `version-${world.calls.length}`,
        ChecksumSHA256: input.ChecksumSHA256,
      });
    if (action === 'get-function-configuration') {
      const name = input.FunctionName.split(':').at(-1);
      // The relay is the bootstrap administrator's: the operator role may not read it.
      if (name === 'relay' && asOperator) return { exitCode: 254, stderr: 'AccessDenied: relay' };
      const stackOf = { job: 'db', relay: 'relay' }[name] ?? 'workload';
      const key = parameters(`${NAME}-${stackOf}`).ArtifactKey;
      return okay({
        FunctionArn: input.FunctionName,
        State: 'Active',
        LastUpdateStatus: 'Successful',
        CodeSha256: Buffer.from(key.split('/')[1], 'hex').toString('base64'),
        Environment: { Variables: name === 'job' ? jobEnvironment() : {} },
        ...(name === 'relay' ? world.relayConfiguration : {}),
      });
    }
    if (operation === 'lambda/invoke') {
      const payloadPath = args[args.indexOf('--payload') + 1].slice('fileb://'.length);
      const event = JSON.parse(await readFile(payloadPath, 'utf8'));
      const result = maintenance(event);
      const response = args.at(-1);
      if (response === '/dev/stdout')
        return result.error
          ? {
              exitCode: 0,
              stdout: `${JSON.stringify(result.error)}${metadata({ FunctionError: 'Unhandled' })}`,
            }
          : { exitCode: 0, stdout: `${JSON.stringify(result)}${metadata()}` };
      await writeFile(response, JSON.stringify(result.error ?? result));
      return {
        exitCode: 0,
        stdout: JSON.stringify(
          result.error ? { StatusCode: 200, FunctionError: 'Unhandled' } : { StatusCode: 200 }
        ),
      };
    }
    throw new Error(`unexpected ${operation}`);
  };

  async function createPlan(config) {
    const normalized = normalizeExecutionConfig(config);
    const templates = {};
    for (const [id, file] of Object.entries(executionTemplates(normalized))) {
      const bytes = await readSetupFile(join(root, 'packages/ar-runtime-aws/deploy', file), {
        maxBytes: templateMaxBytes(id),
      });
      templates[id] = { file, sha256: setupDigest(bytes), bytes: bytes.length };
    }
    return {
      formatVersion: 3,
      config: normalized,
      templates,
      sourceSha256: (world.sourceChanged ? 'b' : 'a').repeat(64),
      stages: EXECUTION_STAGES,
    };
  }
  async function verifyPlan(plan, planSha256) {
    if (setupDigest(canonicalSetupJson(plan)) !== planSha256)
      throw new AwsSetupError('aws_setup_plan_digest_mismatch');
    if (canonicalSetupJson(await createPlan(plan.config)) !== canonicalSetupJson(plan))
      throw new AwsSetupError('aws_setup_plan_inputs_changed');
  }
  const dependencies = (home, progress = []) => ({
    createAws: (target, options = {}) => createAwsSetupCli(target, { ...options, runProcess }),
    runProcess,
    createPlan,
    verifyPlan,
    prepare: async () => {
      const artifacts = {};
      for (const name of ['job', 'idp', 'relay']) {
        const path = join(home, `${name}.zip`);
        await writeFile(path, name);
        artifacts[name] = { path, sha256: setupDigest(name), size: name.length };
      }
      return { artifacts };
    },
    // The packaging lock of the checkout is taken under this test's home, not the repository:
    // test files run side by side.
    packageBuildLockRoot: home,
    // Writes the private copies where packageGuidedConsole does (consolePackagePaths).
    packageConsole: async ({ directory }) => {
      world.packaged += 1;
      const build = world.consoleBuild ?? 'console';
      const staging = join(directory, 'staging');
      const files = join(staging, '_authrim_admin/immutable');
      await mkdir(join(files, 'entry'), { recursive: true, mode: 0o700 });
      await writeFile(join(files, 'entry/app.js'), `app ${build}`, { mode: 0o600 });
      await writeFile(join(files, 'app.css'), 'css', { mode: 0o600 });
      const pin = await staticDigest(staging);
      const paths = consolePackagePaths(directory, {
        sha256: setupDigest(build),
        staticFilesSha256: pin.filesSha256,
      });
      await rm(paths.static, { recursive: true, force: true });
      await rename(staging, paths.static);
      await writeFile(paths.zip, build, { mode: 0o600 });
      return {
        zip: { path: paths.zip, sha256: setupDigest(build), size: build.length },
        static: { path: paths.static, filesSha256: pin.filesSha256, fileCount: pin.files.length },
      };
    },
    // The login UI the same way (LOGIN_UI_COPY); the build environment is recorded.
    packageLoginUi: async ({ directory, buildEnvironment }) => {
      world.loginPackaged.push(buildEnvironment);
      const build = world.loginBuild ?? 'login';
      const staging = join(directory, 'login-staging');
      const files = join(staging, '_authrim_login/immutable');
      await mkdir(join(files, 'entry'), { recursive: true, mode: 0o700 });
      await writeFile(join(files, 'entry/app.js'), `app ${build}`, { mode: 0o600 });
      // Vite emits empty chunks in the real build.
      await writeFile(join(files, 'entry/empty.js'), '', { mode: 0o600 });
      const pin = await staticDigest(staging, LOGIN_UI_COPY);
      const paths = consolePackagePaths(
        directory,
        { sha256: setupDigest(build), staticFilesSha256: pin.filesSha256 },
        LOGIN_UI_COPY
      );
      await rm(paths.static, { recursive: true, force: true });
      await rename(staging, paths.static);
      await writeFile(paths.zip, build, { mode: 0o600 });
      return {
        zip: { path: paths.zip, sha256: setupDigest(build), size: build.length },
        static: { path: paths.static, filesSha256: pin.filesSha256, fileCount: pin.files.length },
      };
    },
    generateTokenFamilyId: () => TOKEN_FAMILY_ID,
    resolver: {
      resolveCname: async (host) => {
        const target = world.externalDns[host] ?? (host === HOST ? world.externalDns.host : '');
        return target ? [target] : [];
      },
      resolve4: async () => [],
      resolve6: async () => [],
    },
    httpsGet: async (url, { statusOnly = false } = {}) => {
      const { hostname, pathname, searchParams } = new URL(url);
      if (statusOnly) {
        world.addressRequests.push(url);
        if (!world.hostPointed(hostname)) return { statusCode: 0, body: '' };
        const refused = ['/device', '/ciba'];
        // The discovery page opens an invitation link only.
        if (!searchParams.get('invite_token')) refused.push('/discover');
        // An issuer host apart from the login UI's has no enrolment page.
        const built = world.loginPackaged.at(-1);
        if (
          built &&
          built.PUBLIC_API_BASE_URL !== built.PUBLIC_AUTHRIM_ISSUER &&
          new URL(built.PUBLIC_AUTHRIM_ISSUER).hostname === hostname
        )
          refused.push('/enroll/passkey');
        const statusCode = world.addressStatus?.(url) ?? (refused.includes(pathname) ? 404 : 200);
        return { statusCode, body: '' };
      }
      world.readyRequests.push(url);
      if (!world.hostPointed(hostname)) return { statusCode: 0, body: '' };
      if (pathname === '/.well-known/jwks.json')
        return world.tenant.phase === 'enabled'
          ? { statusCode: 200, body: JSON.stringify(world.jwks) }
          : { statusCode: 503, body: '{"error":"temporarily_unavailable"}' };
      const tenant = world.tenant.phase === 'enabled' ? 'ready' : 'bootstrapping';
      return { statusCode: 200, body: JSON.stringify({ status: 'ready', admin: 'ready', tenant }) };
    },
    sleep: async () => undefined,
    progress: (event) => progress.push(event),
  });
  return { world, runProcess, parameters, lookup, dependencies, createPlan };
}
