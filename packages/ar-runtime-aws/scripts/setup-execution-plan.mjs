import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { AwsSetupError } from './setup-aws-cli.mjs';
import {
  canonicalSetupJson,
  readSetupFile,
  readSetupJson,
  setupDigest,
} from './setup-execution-state.mjs';
import { captureExecutionBuild, readExecutionBuildPins } from './setup-build.mjs';
import { validateServingCaBundle } from './package-serving.mjs';
import { normalizeSetupUi } from './setup-ui-config.mjs';
import { normalizeSetupAuthState } from './setup-auth-state.mjs';
import { normalizeSetupAdminDatabase } from './setup-admin-database.mjs';
import { normalizeSetupControlDatabase } from './setup-control-database.mjs';
import { normalizeSetupAdminAudit } from './setup-admin-audit.mjs';
import {
  normalizeSetupSigningKeyStore,
  SIGNING_KEY_STACK,
  SIGNING_KEY_TEMPLATE,
} from './setup-signing-key-store.mjs';
import {
  executionAdminApi,
  normalizeSetupAdminApi,
  SETUP_USERS_REQUIRES_NEW_ENVIRONMENT,
} from './setup-admin-api.mjs';
import {
  ADMIN_TASK_ROLES_STACK,
  ADMIN_TASK_ROLES_TEMPLATE,
  AURORA_ROLES_STACK,
  AURORA_ROLES_TEMPLATE,
  normalizeDatabaseEngineParameters,
  planDatabaseEngine,
} from './setup-database-engine.mjs';
import {
  CONSOLE_ROLES_STACK,
  CONSOLE_ROLES_TEMPLATE,
  CONSOLE_STACK,
  CONSOLE_TEMPLATE,
  normalizeSetupConsole,
} from './setup-console-config.mjs';
import {
  EDGE_STACK,
  EDGE_TEMPLATE,
  normalizeSetupOidc,
  TENANT_EDGE_STACK,
  TENANT_EDGE_TEMPLATE,
} from './setup-guided-hosts.mjs';
import {
  LOGIN_UI_ROLES_STACK,
  LOGIN_UI_ROLES_TEMPLATE,
  LOGIN_UI_STACK,
  LOGIN_UI_TEMPLATE,
  normalizeSetupLoginUi,
} from './setup-login-ui-config.mjs';
import { isSesEmailEnabled, normalizeSetupEmail } from './setup-email-delivery.mjs';
import { normalizeSetupLogArchive } from './setup-log-archive.mjs';
import {
  EGRESS_RELAY_STACK,
  EGRESS_RELAY_STAGE,
  EGRESS_RELAY_TEMPLATE,
  ENVIRONMENT_PREDATES_EGRESS_RELAY,
  hasEgressRelay,
} from './setup-egress-relay.mjs';
import {
  ENVIRONMENT_PREDATES_TEMPLATE_STORE,
  TEMPLATE_STORE_STACK,
  TEMPLATE_STORE_STAGE,
  TEMPLATE_STORE_TEMPLATE,
  templateMaxBytes,
} from './setup-template-store.mjs';

/**
 * Every stack of an environment is named `<name>` (the foundation) or `<name><suffix>`. A name
 * that itself ends with one of these suffixes would give its foundation stack the name of another
 * environment's stack in the same account and Region (`x-console` is environment `x`'s console
 * stack), and every right scoped to that stack name would then reach it. So those names are
 * refused: no two environment names can produce the same stack name.
 */
export const ENVIRONMENT_STACK_SUFFIXES = Object.freeze([
  '-bootstrap',
  '-bootstrap-aurora',
  '-bootstrap-kms',
  '-bootstrap-task',
  '-access',
  '-db',
  '-workload',
  '-console',
  '-console-roles',
  '-edge',
  '-tenant-edge',
  '-login',
  '-login-roles',
  '-templates',
  '-relay',
]);
const environmentName = (reserved) =>
  new RegExp(`^(?!.*(?:${reserved.join('|')})$)[a-z][a-z0-9-]{0,27}$`, 'u');
/** A new environment's name: the foundation stack's name rule, without the reserved suffixes. */
export const ENVIRONMENT_NAME = environmentName(ENVIRONMENT_STACK_SUFFIXES);
/**
 * A name accepted when reading an environment that exists: one created before the template store or
 * the egress relay may end in that stack's suffix, which was not reserved then.
 */
const nameReadableWithout = (...suffixes) =>
  environmentName(ENVIRONMENT_STACK_SUFFIXES.filter((suffix) => !suffixes.includes(suffix)));
export const EXISTING_ENVIRONMENT_NAME = nameReadableWithout('-templates', '-relay');
const NAME_BEFORE_EGRESS_RELAY = nameReadableWithout('-relay');

export const EXECUTION_TEMPLATES = Object.freeze({
  bootstrap: 'saml-idp-bootstrap-roles.yaml',
  foundation: 'saml-idp-foundation.yaml',
  access: 'saml-browser-access.yaml',
  database: 'saml-idp-db-bootstrap.yaml',
  browser: 'saml-browser-workload.yaml',
  workload: 'saml-idp-workload.yaml',
});
/** The mode with no restored backup: the first administrator enrols on the console host. */
export const NEW_ENVIRONMENT_MODE = 'new-environment';
/**
 * The guided path's operator identity marker (`identities.operator.source`, in place of
 * `profile`): no AWS CLI profile, the bootstrap identity assumes the operator role and the
 * temporary credentials stay in memory. A new environment only; configs without it are unchanged.
 */
export const OPERATOR_ASSUME_ROLE = 'bootstrap-assume-role';
export const EXECUTION_STAGES = Object.freeze([
  // First: every later stack's template is read from the store it creates.
  TEMPLATE_STORE_STAGE,
  'bootstrap',
  'foundation',
  'access',
  'endpoint',
  'access-bind',
  'prepare',
  'upload',
  // After the upload of its package, before the job that is told of it.
  EGRESS_RELAY_STAGE,
  'database',
  'initialize',
  'restore',
  'verify',
  'sp-prepare',
  'manifest',
  'runtime-bind',
  'workload',
  'complete',
]);
const HASH = /^[a-f0-9]{64}$/u;
const fail = () => {
  throw new AwsSetupError('aws_setup_config_invalid');
};
function keys(value, allowed) {
  if (
    !value ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).some((key) => !allowed.includes(key))
  )
    fail();
}
function text(value, pattern) {
  if (typeof value !== 'string' || !pattern.test(value)) fail();
  return value;
}
const PARAMETERS = {
  bootstrap: ['OperatorPrincipalArn', 'OperatorPrincipalMode'],
  foundation: [
    'VpcCidr',
    'PrivateSubnetACidr',
    'PrivateSubnetBCidr',
    'S3GatewayPrefixListId',
    'DynamoDbGatewayPrefixListId',
    'DatabaseInstanceClass',
    'AllocatedStorageGiB',
    'BackupRetentionDays',
    'DatabaseEngine',
    'AuroraMinCapacity',
    'AuroraMaxCapacity',
  ],
  access: ['InputSecretName', 'SpSecretName'],
  database: [],
  [TEMPLATE_STORE_STACK]: [],
  [EGRESS_RELAY_STACK]: [],
  workload: ['ReservedConcurrency', 'ApiRateLimit', 'ApiBurstLimit', 'AlarmTopicArn'],
  [AURORA_ROLES_STACK]: [],
  [ADMIN_TASK_ROLES_STACK]: [],
  [SIGNING_KEY_STACK]: [],
  [CONSOLE_STACK]: ['ReservedConcurrency'],
  [CONSOLE_ROLES_STACK]: [],
  [EDGE_STACK]: [],
  [TENANT_EDGE_STACK]: [],
  [LOGIN_UI_STACK]: ['ReservedConcurrency'],
  [LOGIN_UI_ROLES_STACK]: [],
};

/**
 * The templates a plan pins: the template store's own (absent from a config older than the store,
 * which createExecutionPlan refuses), the Aurora roles template only for an Aurora plan, the admin task
 * roles template only for a new environment, the egress relay template only for one configured with
 * it, the signing-key template only with the signing-key
 * store, the console templates only with the console.
 */
export function executionTemplates(config) {
  const aurora = planDatabaseEngine(config) === 'aurora-postgresql';
  // Absent from a new environment configured before the admin task existed (it cannot take users).
  const taskRoles = config.stacks?.[ADMIN_TASK_ROLES_STACK] !== undefined;
  const signingKeys = config.signingKeyStore !== undefined;
  const withConsole = config.freshEnvironment?.console !== undefined;
  const tenantEdge = config.stacks?.[TENANT_EDGE_STACK] !== undefined;
  return {
    ...EXECUTION_TEMPLATES,
    ...(config.stacks?.[TEMPLATE_STORE_STACK] === undefined
      ? {}
      : { [TEMPLATE_STORE_STACK]: TEMPLATE_STORE_TEMPLATE }),
    ...(aurora ? { [AURORA_ROLES_STACK]: AURORA_ROLES_TEMPLATE } : {}),
    ...(taskRoles ? { [ADMIN_TASK_ROLES_STACK]: ADMIN_TASK_ROLES_TEMPLATE } : {}),
    ...(hasEgressRelay(config) ? { [EGRESS_RELAY_STACK]: EGRESS_RELAY_TEMPLATE } : {}),
    ...(signingKeys ? { [SIGNING_KEY_STACK]: SIGNING_KEY_TEMPLATE } : {}),
    ...(withConsole
      ? { [CONSOLE_STACK]: CONSOLE_TEMPLATE, [CONSOLE_ROLES_STACK]: CONSOLE_ROLES_TEMPLATE }
      : {}),
    // The public hosts' distributions: with the console, whose own distribution they replace.
    ...(withConsole ? { [EDGE_STACK]: EDGE_TEMPLATE } : {}),
    ...(tenantEdge ? { [TENANT_EDGE_STACK]: TENANT_EDGE_TEMPLATE } : {}),
    // The login UI comes with the console (and the public hosts): the edge serves it.
    ...(withConsole
      ? { [LOGIN_UI_STACK]: LOGIN_UI_TEMPLATE, [LOGIN_UI_ROLES_STACK]: LOGIN_UI_ROLES_TEMPLATE }
      : {}),
  };
}

/** Configuration contains locations and public parameters only. Credentials stay in AWS profiles/secrets. */
export function normalizeExecutionConfig(input) {
  keys(input, [
    'formatVersion',
    'backend',
    'role',
    'mode',
    'target',
    'identities',
    'stacks',
    'assets',
    'fixture',
    'databasePrefix',
    'issuer',
    'components',
    'ui',
    'authState',
    'adminDatabase',
    'adminApi',
    'freshEnvironment',
    'controlDatabase',
    'adminAudit',
    'signingKeyStore',
    'logArchive',
  ]);
  if (
    input.formatVersion !== 1 ||
    input.backend !== 'aws' ||
    !['primary', 'secondary'].includes(input.role) ||
    !['browser-rehearsal', 'existing-issuer', NEW_ENVIRONMENT_MODE].includes(input.mode)
  )
    fail();
  const fresh = input.mode === NEW_ENVIRONMENT_MODE;
  normalizeSetupUi(input.components, input.ui, input.mode);
  const authentication = normalizeSetupAuthState(input.authState);
  const adminDatabase = normalizeSetupAdminDatabase(input.adminDatabase);
  // A new environment only (refused by name otherwise); `{}` and `{ profile: 'read_only' }` agree.
  const controlDatabase = normalizeSetupControlDatabase(input);
  // `{}` only; a new environment with the Admin database (refused by name otherwise).
  const adminAudit = normalizeSetupAdminAudit(input);
  // `{}` only; a new environment (refused by name otherwise).
  const signingKeyStore = normalizeSetupSigningKeyStore(input);
  const logArchive = normalizeSetupLogArchive(input);
  // With the public hosts, the serving function reads its signing keys through KMS: the store
  // (and so the foundation's private KMS endpoint) is required. Refused by its own name, before
  // the store's stacks are compared.
  if (input.freshEnvironment?.oidc !== undefined && signingKeyStore === undefined)
    throw new AwsSetupError('aws_kms_endpoint_required');
  const adminApi = normalizeSetupAdminApi(input);
  if (fresh) {
    // A new environment exists for its console: the Admin API (hence the external console and
    // the Admin database) is required. It restores nothing and serves no login, so it has no
    // fixture, issuer, login UI or DynamoDB state.
    if (
      adminApi === undefined ||
      input.fixture !== undefined ||
      input.issuer !== undefined ||
      input.ui?.login?.mode !== 'disabled' ||
      authentication.backend !== 'postgresql'
    )
      fail();
  } else if (input.freshEnvironment !== undefined) fail();
  const dynamoPrefix = input.stacks?.foundation?.parameters?.DynamoDbGatewayPrefixListId;
  if (authentication.backend === 'dynamodb') text(dynamoPrefix, /^pl-[a-f0-9]{8,17}$/u);
  else if (dynamoPrefix !== undefined) fail();
  keys(input.target, ['accountId', 'region']);
  const account = text(input.target.accountId, /^\d{12}$/u);
  text(input.target.region, /^[a-z]{2}(?:-[a-z]+)+-\d$/u);
  if (input.mode === 'browser-rehearsal' && input.target.region !== 'ap-northeast-1') fail();
  keys(input.identities, ['bootstrap', 'operator']);
  for (const name of ['bootstrap', 'operator']) {
    const identity = input.identities[name];
    if (name === 'operator' && identity && Object.hasOwn(identity, 'source')) {
      keys(identity, ['source', 'principalArn']);
      if (identity.source !== OPERATOR_ASSUME_ROLE || !fresh) fail();
    } else {
      keys(identity, ['profile', 'principalArn']);
      text(identity.profile, /^[A-Za-z0-9_+=,.@-]{1,128}$/u);
    }
    text(
      identity.principalArn,
      new RegExp(`^arn:aws:iam::${account}:(?:role|user)/[A-Za-z0-9/+=,.@_-]+$`, 'u')
    );
    if (name === 'operator' && !identity.principalArn.includes(':role/')) fail();
  }
  keys(input.stacks, [
    TEMPLATE_STORE_STACK,
    'bootstrap',
    'foundation',
    'access',
    'database',
    'workload',
    AURORA_ROLES_STACK,
    ADMIN_TASK_ROLES_STACK,
    SIGNING_KEY_STACK,
    EGRESS_RELAY_STACK,
    CONSOLE_STACK,
    CONSOLE_ROLES_STACK,
    EDGE_STACK,
    TENANT_EDGE_STACK,
    LOGIN_UI_STACK,
    LOGIN_UI_ROLES_STACK,
  ]);
  // The console, its roles stack, the edge stack and the login UI's two stacks exist exactly when
  // freshEnvironment.console is set (and with them the public hosts, freshEnvironment.oidc).
  const withConsole = fresh && input.freshEnvironment?.console !== undefined;
  for (const name of [
    CONSOLE_STACK,
    CONSOLE_ROLES_STACK,
    EDGE_STACK,
    LOGIN_UI_STACK,
    LOGIN_UI_ROLES_STACK,
  ])
    if (withConsole !== (input.stacks[name] !== undefined)) fail();
  const tenantEdge = input.stacks[TENANT_EDGE_STACK] !== undefined;
  if (tenantEdge && (!withConsole || input.stacks[TENANT_EDGE_STACK].disposition !== 'create'))
    fail();
  const aurora =
    normalizeDatabaseEngineParameters(input.stacks.foundation?.parameters ?? {}, fail) ===
    'aurora-postgresql';
  // The Aurora roles stack exists exactly when the foundation is Aurora.
  if (!aurora && input.stacks[AURORA_ROLES_STACK] !== undefined) fail();
  // The admin task roles stack exists only in a new environment, and is always created there; a
  // new environment configured before it existed has none (it keeps running, without `users`).
  const taskRoles = input.stacks[ADMIN_TASK_ROLES_STACK] !== undefined;
  if (taskRoles && (!fresh || input.stacks[ADMIN_TASK_ROLES_STACK].disposition !== 'create'))
    fail();
  // The egress relay exists only in a new environment, and is always created there. Absent from a
  // config older than the relay: still readable, never deployable (createExecutionPlan).
  const relay = hasEgressRelay(input);
  if (relay && (!fresh || input.stacks[EGRESS_RELAY_STACK].disposition !== 'create')) fail();
  // The `users` grant profile (with or without the Admin API) only in a new environment that has
  // the admin task roles stack: refused by name before any AWS change, not at a later stage.
  if ((adminDatabase?.profile === 'users' || adminDatabase?.profile === 'tenants') && !taskRoles)
    throw new AwsSetupError(SETUP_USERS_REQUIRES_NEW_ENVIRONMENT);
  // The signing-key stack exists exactly when the signing-key store is selected.
  if ((signingKeyStore !== undefined) !== (input.stacks[SIGNING_KEY_STACK] !== undefined)) fail();
  // A reused stack is checked against its recorded parameters only, so it could not be told to
  // add the KMS endpoint or the job's KMS permission: with the store, these stacks are created.
  if (
    signingKeyStore !== undefined &&
    ['bootstrap', 'foundation', 'database'].some(
      (name) => input.stacks[name]?.disposition !== 'create'
    )
  )
    fail();
  // A new environment has no browser access stack (nothing to sign in to).
  if (fresh && input.stacks.access !== undefined) fail();
  const names = [];
  for (const name of [
    // Absent only from a config older than the store: still readable (a finished environment
    // answers `status`), never deployable.
    ...(input.stacks[TEMPLATE_STORE_STACK] === undefined ? [] : [TEMPLATE_STORE_STACK]),
    'bootstrap',
    'foundation',
    'database',
    'workload',
    ...(input.mode === 'browser-rehearsal' ? ['access'] : []),
    ...(aurora ? [AURORA_ROLES_STACK] : []),
    ...(taskRoles ? [ADMIN_TASK_ROLES_STACK] : []),
    ...(relay ? [EGRESS_RELAY_STACK] : []),
    ...(signingKeyStore === undefined ? [] : [SIGNING_KEY_STACK]),
    ...(withConsole
      ? [
          CONSOLE_STACK,
          CONSOLE_ROLES_STACK,
          EDGE_STACK,
          ...(tenantEdge ? [TENANT_EDGE_STACK] : []),
          LOGIN_UI_STACK,
          LOGIN_UI_ROLES_STACK,
        ]
      : []),
  ]) {
    const stack = input.stacks[name];
    keys(stack, ['name', 'disposition', 'stackId', 'templateSha256', 'parameters']);
    text(stack.name, /^[A-Za-z][A-Za-z0-9-]{0,44}$/u);
    // The foundation name is the environment name, used verbatim in its S3 bucket's physical name
    // and as the prefix of every other stack's name (ENVIRONMENT_NAME). A config without the
    // template store or the egress relay is an older environment's.
    if (
      name === 'foundation' &&
      !(
        input.stacks[TEMPLATE_STORE_STACK] === undefined
          ? EXISTING_ENVIRONMENT_NAME
          : fresh && !relay
            ? NAME_BEFORE_EGRESS_RELAY
            : ENVIRONMENT_NAME
      ).test(stack.name)
    )
      fail();
    names.push(stack.name);
    if (!['create', 'reuse'].includes(stack.disposition)) fail();
    // The console stack's name is also the prefix of its static bucket's generated name.
    if (name === CONSOLE_STACK && !/^[a-z][a-z0-9-]{0,35}$/u.test(stack.name)) fail();
    // The same for the login UI stack (its static bucket's and its secret's names).
    if (name === LOGIN_UI_STACK && !/^[a-z][a-z0-9-]{0,35}$/u.test(stack.name)) fail();
    if (stack.disposition === 'reuse') {
      if (!['bootstrap', 'foundation', TEMPLATE_STORE_STACK].includes(name)) fail();
      text(
        stack.stackId,
        new RegExp(
          `^arn:aws:cloudformation:${input.target.region}:${account}:stack/${stack.name}/[a-f0-9-]+$`,
          'u'
        )
      );
      text(stack.templateSha256, HASH);
    } else if (stack.stackId !== undefined || stack.templateSha256 !== undefined) fail();
    keys(stack.parameters ?? {}, PARAMETERS[name]);
    for (const value of Object.values(stack.parameters ?? {}))
      text(value, /^[A-Za-z0-9/:_.,=+@-]{1,2048}$/u);
  }
  if (new Set(names).size !== names.length) fail();
  if (input.stacks.bootstrap.disposition === 'create') {
    const parameters = input.stacks.bootstrap.parameters;
    text(
      parameters?.OperatorPrincipalArn,
      new RegExp(`^arn:aws:iam::${account}:(?:user|role)/[A-Za-z0-9/+=,.@_-]+$`, 'u')
    );
    if (
      parameters.OperatorPrincipalMode !==
      (parameters.OperatorPrincipalArn.includes(':user/') ? 'iam-user' : 'federated-role')
    )
      fail();
  }
  const expectedOperator = `arn:aws:iam::${account}:role/authrim-dr/operator/${input.stacks.bootstrap.name}-operator`;
  if (input.identities.operator.principalArn !== expectedOperator) fail();
  keys(input.assets, ['prefix', 'caBundlePath']);
  text(input.assets.prefix, /^[A-Za-z0-9!_.()-]+(?:\/[A-Za-z0-9!_.()-]+)*\/$/u);
  text(input.assets.caBundlePath, /^\/.+/u);
  if (!fresh) {
    keys(input.fixture, ['directory', 'generate', 'descriptorSha256']);
    text(input.fixture.directory, /^\/.+/u);
    if (typeof input.fixture.generate !== 'boolean') fail();
    if (input.fixture.generate) {
      if (input.mode !== 'browser-rehearsal' || input.fixture.descriptorSha256 !== undefined)
        fail();
    } else text(input.fixture.descriptorSha256, HASH);
  }
  text(input.databasePrefix, /^authrim_dr_[a-z0-9_]{1,30}$/u);
  if (fresh) {
    const environment = input.freshEnvironment;
    keys(environment, [
      'environmentName',
      'certificateArn',
      'inputSecretArn',
      'inputSecretVersionId',
      'console',
      'oidc',
      'loginUi',
      'email',
    ]);
    const email = normalizeSetupEmail(input);
    if (
      isSesEmailEnabled(input) &&
      ['bootstrap', 'foundation'].some((name) => input.stacks[name]?.disposition !== 'create')
    )
      fail();
    if (email !== undefined) environment.email = email;
    normalizeSetupConsole(input);
    normalizeSetupLoginUi(input);
    // The public hosts and the login UI come with the console, and only with it.
    if ((environment.console === undefined) !== (environment.oidc === undefined)) fail();
    if ((environment.console === undefined) !== (environment.loginUi === undefined)) fail();
    const oidc = normalizeSetupOidc(input, adminApi.origin);
    // Public hosts sign end users in, and only the scheduled admin task sweeps the sign-in state
    // they leave (its schedule role is the admin task roles stack's). Environments that provision
    // the platform maintenance roles (`adminDatabase` + `adminAudit` + `controlDatabase`) or S3
    // log archive also require the scheduled admin task so hot-only log expiry, notice delivery,
    // and session/permit sweeps run even without OIDC public hosts.
    const platformMaintenance =
      adminDatabase !== undefined && adminAudit !== undefined && controlDatabase !== undefined;
    if (
      (oidc !== undefined || logArchive !== undefined || platformMaintenance) &&
      input.stacks[ADMIN_TASK_ROLES_STACK] === undefined
    )
      fail();
    // The serving manifest's environment name rule (parseAwsFreshEnvironmentManifest).
    text(environment.environmentName, /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u);
    // Regional (API Gateway) certificate of the public host the workload's custom domain serves
    // (the issuer host; the console host when there are no separate hosts), in this account and
    // Region.
    text(
      environment.certificateArn,
      new RegExp(`^arn:aws:acm:${input.target.region}:${account}:certificate/[a-f0-9-]+$`, 'u')
    );
    text(
      environment.inputSecretArn,
      new RegExp(
        `^arn:aws:secretsmanager:${input.target.region}:${account}:secret:[A-Za-z0-9/_+=.@!-]+$`,
        'u'
      )
    );
    text(environment.inputSecretVersionId, /^[A-Za-z0-9-]{32,64}$/u);
    // The console host is a valid issuer-style host.
    text(new URL(adminApi.origin).hostname, /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/u);
  } else if (input.mode === 'browser-rehearsal') {
    if (input.databasePrefix !== 'authrim_dr_browser' || input.issuer !== undefined) fail();
  } else {
    keys(input.issuer, ['host', 'certificateArn', 'inputSecretArn', 'inputSecretVersionId']);
    text(input.issuer.host, /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/u);
    text(
      input.issuer.certificateArn,
      new RegExp(`^arn:aws:acm:${input.target.region}:${account}:certificate/[a-f0-9-]+$`, 'u')
    );
    text(
      input.issuer.inputSecretArn,
      new RegExp(
        `^arn:aws:secretsmanager:${input.target.region}:${account}:secret:[A-Za-z0-9/_+=.@!-]+$`,
        'u'
      )
    );
    text(input.issuer.inputSecretVersionId, /^[A-Za-z0-9-]{32,64}$/u);
    // The issuer host is known now; a browser rehearsal's endpoint is checked once it exists.
    executionAdminApi(input, `https://${input.issuer.host}`);
  }
  // Normalised so that the default profile and an explicit one give the same plan.
  return JSON.parse(
    canonicalSetupJson({
      ...input,
      ...(adminDatabase === undefined ? {} : { adminDatabase }),
      ...(controlDatabase === undefined ? {} : { controlDatabase }),
      ...(adminAudit === undefined ? {} : { adminAudit }),
      ...(signingKeyStore === undefined ? {} : { signingKeyStore }),
      ...(logArchive === undefined ? {} : { logArchive }),
    })
  );
}

/** Build inputs are pinned before any AWS write, including shared handlers and migration SQL. */
export async function executionSourceDigest(root) {
  const records = [];
  async function visit(relative) {
    for (const entry of (await readdir(join(root, relative), { withFileTypes: true })).sort(
      (a, b) => a.name.localeCompare(b.name)
    )) {
      if (['node_modules', 'dist', '.turbo', 'coverage', '.svelte-kit'].includes(entry.name))
        continue;
      const path = join(relative, entry.name);
      if (entry.isSymbolicLink()) throw new AwsSetupError('aws_setup_source_symlink');
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile() && /\.(?:ts|js|mjs|json|sql|yaml)$/u.test(entry.name))
        records.push([
          path,
          setupDigest(await readSetupFile(join(root, path), { maxBytes: 16 * 1024 * 1024 })),
        ]);
    }
  }
  const packages = new Map();
  for (const entry of await readdir(join(root, 'packages'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join('packages', entry.name);
    try {
      const manifest = await readSetupJson(join(root, path, 'package.json'));
      packages.set(manifest.name, { path, manifest });
    } catch (error) {
      if (error.code !== 'aws_setup_file_missing') throw error;
    }
  }
  const selected = new Set();
  async function workspace(name) {
    if (selected.has(name)) return;
    const pkg = packages.get(name);
    if (!pkg) throw new AwsSetupError('aws_setup_workspace_dependency_missing');
    selected.add(name);
    await visit(pkg.path);
    for (const [dependency, version] of Object.entries({
      ...pkg.manifest.dependencies,
      ...pkg.manifest.devDependencies,
    }))
      if (version.startsWith('workspace:')) await workspace(dependency);
  }
  await workspace('@authrim/ar-runtime-aws');
  for (const directory of [
    'migrations/core/postgresql',
    'migrations/pii/postgresql',
    'migrations/admin/postgresql',
    'migrations/control/postgresql',
    'migrations/lookup/postgresql',
  ])
    await visit(directory);
  for (const file of (await readdir(root)).filter(
    (name) =>
      ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'].includes(name) ||
      /^tsconfig.*\.json$/u.test(name)
  ))
    records.push([file, setupDigest(await readSetupFile(join(root, file)))]);
  return setupDigest(canonicalSetupJson(records));
}

export async function createExecutionPlan(config, root, { rebuild = true } = {}) {
  config = normalizeExecutionConfig(config);
  if (config.stacks[TEMPLATE_STORE_STACK] === undefined)
    throw new AwsSetupError(ENVIRONMENT_PREDATES_TEMPLATE_STORE);
  if (config.mode === NEW_ENVIRONMENT_MODE && !hasEgressRelay(config))
    throw new AwsSetupError(ENVIRONMENT_PREDATES_EGRESS_RELAY);
  const templates = {};
  for (const [id, filename] of Object.entries(executionTemplates(config))) {
    const bytes = await readSetupFile(join(root, 'packages/ar-runtime-aws/deploy', filename), {
      maxBytes: templateMaxBytes(id),
    });
    templates[id] = { file: filename, sha256: setupDigest(bytes), bytes: bytes.length };
  }
  const ca = await readSetupFile(config.assets.caBundlePath, { maxBytes: 1024 * 1024 });
  try {
    validateServingCaBundle(ca.toString('utf8'));
  } catch {
    throw new AwsSetupError('aws_setup_ca_bundle_invalid');
  }
  const caSha256 = setupDigest(ca);
  const build = await (rebuild ? captureExecutionBuild : readExecutionBuildPins)(root);
  return {
    formatVersion: 3,
    config,
    sourceRoot: resolve(root),
    templates,
    sourceSha256: await executionSourceDigest(root),
    build,
    caSha256,
    stages: EXECUTION_STAGES,
  };
}

export async function verifyExecutionPlan(plan, expectedSha256, root) {
  if (!HASH.test(expectedSha256 ?? '') || setupDigest(canonicalSetupJson(plan)) !== expectedSha256)
    throw new AwsSetupError('aws_setup_plan_digest_mismatch');
  const current = await createExecutionPlan(plan.config, root, { rebuild: false });
  if (canonicalSetupJson(current) !== canonicalSetupJson(plan))
    throw new AwsSetupError('aws_setup_plan_inputs_changed');
  return plan;
}
