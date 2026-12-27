import { dirname, join } from 'node:path';
import { AwsSetupError } from './setup-aws-cli.mjs';
import {
  ENVIRONMENT_NAME,
  NEW_ENVIRONMENT_MODE,
  normalizeExecutionConfig,
} from './setup-execution-plan.mjs';
import {
  ADMIN_TASK_ROLES_STACK,
  AURORA_ROLES_STACK,
  databaseEngineInputParameters,
} from './setup-database-engine.mjs';
import { SIGNING_KEY_STACK } from './setup-signing-key-store.mjs';
import { EGRESS_RELAY_STACK } from './setup-egress-relay.mjs';
import { TEMPLATE_STORE_STACK } from './setup-template-store.mjs';

const fail = () => {
  throw new AwsSetupError('aws_setup_configuration_input_invalid');
};
function keys(value, allowed, required = allowed) {
  if (
    !value ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).some((key) => !allowed.includes(key)) ||
    required.some((key) => !Object.hasOwn(value, key))
  )
    fail();
}
function text(value, pattern) {
  if (typeof value !== 'string' || !pattern.test(value)) fail();
  return value;
}

/** Produce public, create-only configuration. No AWS calls, credentials, arbitrary templates or overwrite. */
export function createSetupConfiguration(input, outputPath) {
  const shared = ['database', 'accountId', 'region'];
  // The DSQL probe configuration has no mode; a full setup always has one. A full setup on DSQL
  // is refused by name (databaseEngineInputParameters), never read as a probe.
  if (input?.database === 'aurora-dsql' && !Object.hasOwn(input, 'mode')) {
    keys(input, [...shared, 'hostname', 'user']);
    text(input.accountId, /^\d{12}$/u);
    text(input.region, /^[a-z]{2}(?:-[a-z]+)+-\d$/u);
    text(input.hostname, /^[a-z0-9]{26}\.dsql\.[a-z0-9-]+\.on\.aws$/u);
    if (!input.hostname.endsWith(`.dsql.${input.region}.on.aws`)) fail();
    text(input.user, /^[a-z][a-z0-9_]{0,62}$/u);
    return { hostname: input.hostname, region: input.region, user: input.user };
  }
  const required = [
    ...shared,
    'name',
    'role',
    'mode',
    'bootstrapProfile',
    'bootstrapPrincipalArn',
    'operatorProfile',
    'caBundlePath',
    's3GatewayPrefixListId',
    'components',
    'ui',
  ];
  const fresh = input?.mode === NEW_ENVIRONMENT_MODE;
  // A new environment restores nothing: no fixture, issuer or DynamoDB state, and its console
  // (the Admin API on the Admin database) is the reason it exists.
  if (fresh)
    keys(
      input,
      [
        ...required,
        'freshEnvironment',
        'adminDatabase',
        'adminApi',
        'aurora',
        'controlDatabase',
        'adminAudit',
        'signingKeyStore',
        'logArchive',
      ],
      [...required, 'freshEnvironment', 'adminDatabase', 'adminApi']
    );
  else
    keys(
      input,
      [
        ...required,
        'issuer',
        'fixture',
        'authState',
        'dynamoDbGatewayPrefixListId',
        'adminDatabase',
        'adminApi',
        'aurora',
      ],
      required
    );
  const engineParameters = databaseEngineInputParameters(input.database, input.aurora, fail);
  const account = text(input.accountId, /^\d{12}$/u);
  const prefix = text(input.name, ENVIRONMENT_NAME);
  const principal = text(
    input.bootstrapPrincipalArn,
    new RegExp(`^arn:aws:iam::${account}:(?:user|role)/[A-Za-z0-9/+=,.@_-]+$`, 'u')
  );
  const principalMode = principal.includes(':user/') ? 'iam-user' : 'federated-role';
  text(input.s3GatewayPrefixListId, /^pl-[a-f0-9]{8,17}$/u);
  const bootstrap = `${prefix}-bootstrap`;
  let fixture;
  if (fresh) fixture = undefined;
  else if (input.mode === 'browser-rehearsal') {
    if (input.fixture !== undefined || input.issuer !== undefined) fail();
    fixture = { directory: join(dirname(outputPath), 'fixture'), generate: true };
  } else {
    keys(input.fixture, ['directory', 'descriptorSha256']);
    fixture = { ...input.fixture, generate: false };
  }
  return normalizeExecutionConfig({
    formatVersion: 1,
    backend: 'aws',
    role: input.role,
    mode: input.mode,
    target: { accountId: account, region: input.region },
    identities: {
      bootstrap: { profile: input.bootstrapProfile, principalArn: principal },
      operator: {
        profile: input.operatorProfile,
        principalArn: `arn:aws:iam::${account}:role/authrim-dr/operator/${bootstrap}-operator`,
      },
    },
    stacks: {
      [TEMPLATE_STORE_STACK]: { name: `${prefix}-templates`, disposition: 'create' },
      bootstrap: {
        name: bootstrap,
        disposition: 'create',
        parameters: {
          OperatorPrincipalArn: principal,
          OperatorPrincipalMode: principalMode,
        },
      },
      foundation: {
        name: prefix,
        disposition: 'create',
        parameters: {
          S3GatewayPrefixListId: input.s3GatewayPrefixListId,
          ...(input.dynamoDbGatewayPrefixListId === undefined
            ? {}
            : {
                DynamoDbGatewayPrefixListId: input.dynamoDbGatewayPrefixListId,
              }),
          ...engineParameters,
        },
      },
      ...(input.mode === 'browser-rehearsal'
        ? { access: { name: `${prefix}-access`, disposition: 'create' } }
        : {}),
      // Aurora only: the foundation service role's Aurora rights, before the foundation stage.
      ...(engineParameters.DatabaseEngine === 'aurora-postgresql'
        ? { [AURORA_ROLES_STACK]: { name: `${bootstrap}-aurora`, disposition: 'create' } }
        : {}),
      // A new environment: the admin task's schedule role, created by the bootstrap administrator.
      ...(fresh
        ? { [ADMIN_TASK_ROLES_STACK]: { name: `${bootstrap}-task`, disposition: 'create' } }
        : {}),
      // Signing-key store only: the KMS key, created by the bootstrap administrator.
      ...(fresh && input.signingKeyStore !== undefined
        ? { [SIGNING_KEY_STACK]: { name: `${bootstrap}-kms`, disposition: 'create' } }
        : {}),
      // A new environment: the function that reaches external identity providers.
      ...(fresh
        ? { [EGRESS_RELAY_STACK]: { name: `${prefix}-relay`, disposition: 'create' } }
        : {}),
      database: { name: `${prefix}-db`, disposition: 'create' },
      workload: { name: `${prefix}-workload`, disposition: 'create' },
    },
    assets: { prefix: `${prefix}/`, caBundlePath: input.caBundlePath },
    ...(fixture === undefined ? {} : { fixture }),
    databasePrefix:
      input.mode === 'browser-rehearsal' ? 'authrim_dr_browser' : 'authrim_dr_runtime',
    ...(input.issuer ? { issuer: input.issuer } : {}),
    components: input.components,
    ui: input.ui,
    ...(input.authState === undefined ? {} : { authState: input.authState }),
    ...(input.adminDatabase === undefined ? {} : { adminDatabase: input.adminDatabase }),
    ...(input.adminApi === undefined ? {} : { adminApi: input.adminApi }),
    ...(fresh ? { freshEnvironment: input.freshEnvironment } : {}),
    ...(fresh && input.controlDatabase !== undefined
      ? { controlDatabase: input.controlDatabase }
      : {}),
    ...(fresh && input.adminAudit !== undefined ? { adminAudit: input.adminAudit } : {}),
    ...(fresh && input.signingKeyStore !== undefined
      ? { signingKeyStore: input.signingKeyStore }
      : {}),
    ...(fresh && input.logArchive !== undefined ? { logArchive: input.logArchive } : {}),
  });
}
