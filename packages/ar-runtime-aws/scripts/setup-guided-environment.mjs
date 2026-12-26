/**
 * The guided path's first two steps: `derive` (read-only facts about the bootstrap identity's
 * account) and `configure` (a small answers object to the strict execution configuration, and the
 * maintenance job's input secret).
 *
 * The input secret: the job reads exactly the values generateInputSecretValues makes
 * (db-bootstrap-handler.ts freshEnvironmentSeed): the flow HMAC, the lookup read keys, the
 * CloudFront origin-verify value and the login UI's proxy and origin-verify values. The guided path generates them with node:crypto and the bootstrap
 * identity creates the secret once (`secretsmanager create-secret`, version id = the client
 * request token chosen here), before the plan: the config pins its ARN and version, and the
 * access stage binds that ARN into the job and operator policies. The operator role cannot create
 * secrets and the bootstrap roles template has no room left to give it that right; no stack that
 * exists before planning could generate this shape.
 *
 * The console origin-verify secret: the console stack's CloudFront distribution sends the
 * `awsAdminIngressVerifySecret` value to the Admin API origin, and CloudFormation resolves it with
 * a dynamic reference. That reference must not name the input secret: the console service role
 * would then be able to read the flow HMAC and lookup keys too, and the operator (who creates the
 * console stack's change sets) could route them into a header of its own. So the same value also
 * goes into a second, one-key secret (`<console stack>-origin-verify`), created right after the
 * input secret, and only that one is readable by the console service role.
 *
 * The login UI secret: the login UI's start entry needs the two login UI values the input secret
 * gives the API (`awsLoginUiProxySecret`, `awsLoginUiOriginVerifySecret`), and the login UI
 * function must not read the input secret. So they also go into a third secret (`<login
 * stack>-ui-secret`, exactly `loginUiProxySecret` and `loginUiOriginVerifySecret`), the only one
 * the login UI function's role can read; the edge stack resolves the origin-verify field from it.
 *
 * No value ever touches disk: they are generated in memory and passed to `create-secret` on the
 * CLI's stdin. Should configure stop between the two creations (or lose the input secret's
 * response), the next run reads the value back from the input secret's pinned version (in memory,
 * bootstrap identity) instead of generating a different one.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { AwsSetupError, createAwsSetupCli, readAwsProfileRegion } from './setup-aws-cli.mjs';
import { capacityFor, DEFAULT_DATABASE_CLASS } from './setup-capacity.mjs';
import { createSetupConfiguration } from './setup-config.mjs';
import {
  NEW_ENVIRONMENT_MODE,
  normalizeExecutionConfig,
  OPERATOR_ASSUME_ROLE,
} from './setup-execution-plan.mjs';
import { EXISTING_ENVIRONMENT_NAME } from './setup-execution-plan.mjs';
import {
  EDGE_STACK,
  GUIDED_TENANT_ID,
  guidedHostLayout,
  TENANT_EDGE_STACK,
} from './setup-guided-hosts.mjs';
import {
  LOGIN_UI_ROLES_STACK,
  LOGIN_UI_STACK,
  loginUiSecretName,
} from './setup-login-ui-config.mjs';
import {
  CONSOLE_ROLES_STACK,
  CONSOLE_STACK,
  normalizeConsolePackage,
  originVerifySecretName,
  webAdapterLayerArn,
} from './setup-console-config.mjs';
import { normalizeSetupEmailValue } from './setup-email-delivery.mjs';

const fail = (code) => {
  throw new AwsSetupError(`aws_setup_guided_${code}`);
};
const REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/u;
const PROFILE = /^[A-Za-z0-9_+=,.@-]{1,128}$/u;
const base64url = (bytes) => bytes.toString('base64url');

/**
 * Read-only: the account, the bootstrap principal in the form the config wants (an assumed role
 * resolved to its IAM role ARN, path included), the Region, and its S3 gateway prefix list.
 */
export async function deriveGuidedTarget({ bootstrapProfile, region }, dependencies = {}) {
  if (!PROFILE.test(bootstrapProfile ?? '') || (region !== undefined && !REGION.test(region)))
    fail('arguments_invalid');
  const resolvedRegion = region ?? (await readAwsProfileRegion(bootstrapProfile, dependencies));
  if (!resolvedRegion) fail('region_required');
  const aws = (dependencies.createAws ?? createAwsSetupCli)({
    region: resolvedRegion,
    profile: bootstrapProfile,
  });
  const identity = await aws('sts', 'get-caller-identity');
  const accountId = identity.Account;
  if (!/^\d{12}$/u.test(accountId ?? '')) fail('identity_invalid');
  let principalArn;
  const assumed = new RegExp(
    `^arn:aws:sts::${accountId}:assumed-role/([A-Za-z0-9+=,.@_-]{1,64})/[A-Za-z0-9+=,.@_-]{2,64}$`,
    'u'
  ).exec(identity.Arn ?? '');
  if (assumed) {
    const role = (await aws('iam', 'get-role', { RoleName: assumed[1] })).Role;
    if (
      typeof role?.Arn !== 'string' ||
      // The role's ARN is this account's, ends in the assumed name, and has a plain path.
      !role.Arn.startsWith(`arn:aws:iam::${accountId}:role/`) ||
      !role.Arn.endsWith(`/${assumed[1]}`) ||
      !/^(?:[A-Za-z0-9+=,.@_-]+\/)*$/u.test(
        role.Arn.slice(`arn:aws:iam::${accountId}:role/`.length, -assumed[1].length)
      ) ||
      !role.RoleId ||
      !identity.UserId?.startsWith(`${role.RoleId}:`)
    )
      fail('identity_invalid');
    principalArn = role.Arn;
  } else if (
    new RegExp(`^arn:aws:iam::${accountId}:user/[A-Za-z0-9/+=,.@_-]+$`, 'u').test(identity.Arn)
  )
    principalArn = identity.Arn;
  // The account root and federated users cannot be the operator role's trusted principal.
  else fail('bootstrap_principal_unsupported');
  const name = `com.amazonaws.${resolvedRegion}.s3`;
  const lists = (
    await aws('ec2', 'describe-managed-prefix-lists', {
      Filters: [{ Name: 'prefix-list-name', Values: [name] }],
    })
  ).PrefixLists;
  if (
    !Array.isArray(lists) ||
    lists.length !== 1 ||
    lists[0].PrefixListName !== name ||
    !/^pl-[a-f0-9]{8,17}$/u.test(lists[0].PrefixListId ?? '')
  )
    fail('prefix_list_invalid');
  return {
    status: 'derived',
    accountId,
    region: resolvedRegion,
    bootstrapPrincipalArn: principalArn,
    s3GatewayPrefixListId: lists[0].PrefixListId,
  };
}

/**
 * The answers object: exact keys, plain values; everything else is a fresh environment's default.
 *
 * `certificateArn` (target Region, for the API custom domain) and `consoleCertificateArn`
 * (us-east-1, for CloudFront) are the console host's and optional: absent, `configure` requests
 * them in ACM. Given, they are used as is. `webAdapterLayerVersion` is the exact Lambda Web Adapter
 * arm64 layer version the console runs on; there is no default on purpose (the console template's
 * rule).
 *
 * The hosts (setup-guided-hosts.mjs): `consoleOrigin` is the console (admin) origin;
 * `issuerOrigin` defaults to it and `loginUiOrigin` to the issuer origin. The result always
 * carries both, so a re-run compares equal whether they were given or defaulted. `certificates`
 * optionally gives a host other than the console host its ARNs (`{ regional?, global? }`;
 * `regional` only where the host needs one). `tenantId`, when given, must be `default`: a new
 * environment serves exactly that tenant.
 *
 * `databaseClass` (`postgresql` only) sizes the environment (setup-capacity.mjs) and defaults to
 * DEFAULT_DATABASE_CLASS. `saved` is the environment's earlier answers, if any: saved answers
 * without a class belong to an environment that runs on the template defaults, and a re-run
 * without one keeps it that way instead of changing its class or concurrency.
 *
 * `alarmTopicArn` is an existing SNS topic in the target account and Region for the workload's
 * alarms; absent, the alarms have no action.
 */
export function normalizeGuidedAnswers(answers, saved) {
  const allowed = [
    'name',
    'region',
    'bootstrapProfile',
    'consoleOrigin',
    'issuerOrigin',
    'loginUiOrigin',
    'certificateArn',
    'consoleCertificateArn',
    'certificates',
    'tenantId',
    'webAdapterLayerVersion',
    'database',
    'aurora',
    'databaseClass',
    'alarmTopicArn',
    'caBundlePath',
    'email',
  ];
  const required = ['name', 'region', 'bootstrapProfile', 'consoleOrigin'];
  const arn = (value, region) =>
    value === undefined ||
    (typeof value === 'string' &&
      new RegExp(`^arn:aws:acm:${region}:\\d{12}:certificate/[A-Za-z0-9-]{1,64}$`, 'u').test(
        value
      ));
  const plain = (value) => value && Object.getPrototypeOf(value) === Object.prototype;
  // Anything that names more than the one tenant is refused by its own name.
  if (
    plain(answers) &&
    (Object.hasOwn(answers, 'tenants') ||
      (answers.tenantId !== undefined && answers.tenantId !== GUIDED_TENANT_ID))
  )
    fail('multi_tenant_unsupported');
  if (
    !plain(answers) ||
    Object.keys(answers).some((key) => !allowed.includes(key)) ||
    required.some((key) => typeof answers[key] !== 'string') ||
    // `configure` applies the narrower rule for new names.
    !EXISTING_ENVIRONMENT_NAME.test(answers.name) ||
    !REGION.test(answers.region) ||
    !PROFILE.test(answers.bootstrapProfile) ||
    !arn(answers.certificateArn, answers.region) ||
    !arn(answers.consoleCertificateArn, 'us-east-1') ||
    !Number.isSafeInteger(answers.webAdapterLayerVersion) ||
    answers.webAdapterLayerVersion < 1 ||
    answers.webAdapterLayerVersion > 99_999 ||
    (answers.database !== undefined &&
      !['postgresql', 'aurora-postgresql'].includes(answers.database)) ||
    (answers.aurora !== undefined && answers.database !== 'aurora-postgresql') ||
    (answers.databaseClass !== undefined && answers.database === 'aurora-postgresql') ||
    (answers.alarmTopicArn !== undefined &&
      (typeof answers.alarmTopicArn !== 'string' ||
        !new RegExp(`^arn:aws:sns:${answers.region}:\\d{12}:[A-Za-z0-9_-]{1,256}$`, 'u').test(
          answers.alarmTopicArn
        ))) ||
    typeof answers.caBundlePath !== 'string' ||
    !answers.caBundlePath.startsWith('/') ||
    (answers.issuerOrigin !== undefined && typeof answers.issuerOrigin !== 'string') ||
    (answers.loginUiOrigin !== undefined && typeof answers.loginUiOrigin !== 'string')
  )
    fail('answers_invalid');
  const issuerOrigin = answers.issuerOrigin ?? answers.consoleOrigin;
  const loginUiOrigin = answers.loginUiOrigin ?? issuerOrigin;
  // https origins without a port.
  const layout = guidedHostLayout({
    consoleOrigin: answers.consoleOrigin,
    issuerOrigin,
    loginUiOrigin,
  });
  if (answers.certificates !== undefined) {
    if (!plain(answers.certificates)) fail('answers_invalid');
    for (const [host, given] of Object.entries(answers.certificates)) {
      const item = layout.hosts.find((entry) => entry.host === host);
      if (
        !item ||
        host === layout.admin ||
        !plain(given) ||
        Object.keys(given).some((which) => !item.certificates.includes(which)) ||
        !arn(given.regional, answers.region) ||
        !arn(given.global, 'us-east-1')
      )
        fail('answers_invalid');
    }
  }
  let normalizedEmail;
  if (answers.email !== undefined) {
    try {
      normalizedEmail = normalizeSetupEmailValue(answers.email);
    } catch {
      fail('answers_invalid');
    }
  }
  const database = answers.database ?? 'postgresql';
  const legacy = saved !== undefined && saved.databaseClass === undefined;
  const databaseClass =
    database === 'postgresql'
      ? (answers.databaseClass ?? (legacy ? undefined : DEFAULT_DATABASE_CLASS))
      : undefined;
  // Refuses an unsupported class by its own code.
  if (databaseClass !== undefined) capacityFor(databaseClass);
  return {
    ...answers,
    issuerOrigin,
    loginUiOrigin,
    database,
    ...(databaseClass !== undefined ? { databaseClass } : {}),
    ...(normalizedEmail !== undefined ? { email: normalizedEmail } : {}),
  };
}

/**
 * The strict configuration of a fresh environment whose first phase is open enrolment, with the
 * operator by assume-role (OPERATOR_ASSUME_ROLE, no profile) and the console as part of the plan.
 * `derived` is deriveGuidedTarget's result; `inputSecret` the created secret's
 * `{ arn, versionId }`; `certificates` the console host's `{ regional, global }` ARNs
 * (prepareGuidedDomain); `consoleInputs` `{ originVerifySecret: { arn, versionId }, package }`
 * (ensureGuidedSecrets and the console package pins); `oidcInputs` `{ tokenFamilyId, hosts }`,
 * the family id kept in guided.json and the other hosts' ARNs (prepareGuidedHosts:
 * `{ issuer?: {regional, global}, login?: {regional, global} }`); `loginUiInputs`
 * `{ secret: { arn, versionId }, package }` (ensureGuidedSecrets and the login UI package pins).
 *
 * The hosts go into `freshEnvironment.oidc` (setup-guided-hosts.mjs); the workload's custom domain
 * (`freshEnvironment.certificateArn`) is the issuer host's. The signing-key store is always on: the
 * serving function reads its keys through the foundation's private KMS endpoint, which the store
 * turns on (`aws_kms_endpoint_required` otherwise). The login UI stays `disabled` in the low-level
 * `ui` block: that block describes the Cloudflare-style UI deployment, while here the login UI is
 * the guided path's own stacks (`freshEnvironment.loginUi`), and the runtime takes the login
 * origin from the manifest's `oidc` block.
 */
export function guidedConfiguration(
  answers,
  derived,
  inputSecret,
  certificates,
  outputPath,
  consoleInputs,
  oidcInputs,
  loginUiInputs
) {
  if (derived.region !== answers.region) fail('region_mismatch');
  const layout = guidedHostLayout(answers);
  const hosts = oidcInputs?.hosts ?? {};
  const separateAdmin = layout.admin !== layout.issuer;
  const oidcCertificates = {
    issuer: separateAdmin ? hosts.issuer : certificates,
    ...(separateAdmin ? { admin: certificates } : {}),
    ...(hosts.login ? { login: hosts.login } : {}),
  };
  const config = createSetupConfiguration(
    {
      database: answers.database,
      ...(answers.aurora === undefined ? {} : { aurora: answers.aurora }),
      accountId: derived.accountId,
      region: answers.region,
      name: answers.name,
      role: 'primary',
      mode: NEW_ENVIRONMENT_MODE,
      bootstrapProfile: answers.bootstrapProfile,
      bootstrapPrincipalArn: derived.bootstrapPrincipalArn,
      // Replaced below by the assume-role marker; the low-level input requires a profile name.
      operatorProfile: answers.bootstrapProfile,
      caBundlePath: answers.caBundlePath,
      s3GatewayPrefixListId: derived.s3GatewayPrefixListId,
      components: { loginUi: false, adminUi: false },
      ui: {
        login: { mode: 'disabled' },
        admin: { mode: 'external', baseUrl: answers.consoleOrigin },
      },
      adminDatabase: { profile: 'setup' },
      adminApi: { enabled: true, setupEnrolment: 'open' },
      freshEnvironment: {
        environmentName: answers.name,
        certificateArn: oidcCertificates.issuer?.regional,
        inputSecretArn: inputSecret.arn,
        inputSecretVersionId: inputSecret.versionId,
      },
      controlDatabase: {},
      adminAudit: {},
      signingKeyStore: {},
      logArchive: {},
    },
    outputPath
  );
  if (config.signingKeyStore === undefined) throw new AwsSetupError('aws_kms_endpoint_required');
  if (
    answers.alarmTopicArn !== undefined &&
    answers.alarmTopicArn.split(':')[4] !== derived.accountId
  )
    fail('answers_invalid');
  // Written out in full, so that the plan shows what was chosen.
  const capacity =
    answers.databaseClass === undefined ? undefined : capacityFor(answers.databaseClass);
  const sized = (stack, parameters) =>
    Object.keys(parameters).length === 0
      ? stack
      : { ...stack, parameters: { ...stack.parameters, ...parameters } };
  const uiParameters = capacity ? { ReservedConcurrency: String(capacity.uiConcurrency) } : {};
  return normalizeExecutionConfig({
    ...config,
    identities: {
      ...config.identities,
      operator: {
        source: OPERATOR_ASSUME_ROLE,
        principalArn: config.identities.operator.principalArn,
      },
    },
    stacks: {
      ...config.stacks,
      foundation: sized(
        config.stacks.foundation,
        capacity ? { DatabaseInstanceClass: capacity.databaseClass } : {}
      ),
      workload: sized(config.stacks.workload, {
        ...(capacity
          ? {
              ReservedConcurrency: String(capacity.servingConcurrency),
              ApiRateLimit: String(capacity.apiRateLimit),
              ApiBurstLimit: String(capacity.apiBurstLimit),
            }
          : {}),
        ...(answers.alarmTopicArn ? { AlarmTopicArn: answers.alarmTopicArn } : {}),
      }),
      [CONSOLE_STACK]: sized(
        { name: `${answers.name}-console`, disposition: 'create' },
        uiParameters
      ),
      [CONSOLE_ROLES_STACK]: { name: `${answers.name}-console-roles`, disposition: 'create' },
      [EDGE_STACK]: { name: `${answers.name}-edge`, disposition: 'create' },
      [TENANT_EDGE_STACK]: { name: `${answers.name}-tenant-edge`, disposition: 'create' },
      [LOGIN_UI_STACK]: sized(
        { name: `${answers.name}-login`, disposition: 'create' },
        uiParameters
      ),
      [LOGIN_UI_ROLES_STACK]: { name: `${answers.name}-login-roles`, disposition: 'create' },
    },
    freshEnvironment: {
      ...config.freshEnvironment,
      console: {
        certificateArn: certificates.global,
        webAdapterLayerArn: webAdapterLayerArn(answers.region, answers.webAdapterLayerVersion),
        originVerifySecretArn: consoleInputs?.originVerifySecret?.arn,
        originVerifySecretVersionId: consoleInputs?.originVerifySecret?.versionId,
        package: normalizeConsolePackage(consoleInputs?.package),
      },
      oidc: {
        issuerOrigin: answers.issuerOrigin,
        loginUiOrigin: answers.loginUiOrigin,
        adminUiOrigin: answers.consoleOrigin,
        tokenFamilyId: oidcInputs?.tokenFamilyId,
        certificates: oidcCertificates,
      },
      loginUi: {
        secretArn: loginUiInputs?.secret?.arn,
        secretVersionId: loginUiInputs?.secret?.versionId,
        package: normalizeConsolePackage(loginUiInputs?.package),
      },
      ...(answers.email !== undefined ? { email: answers.email } : {}),
    },
  });
}

/**
 * The values in the shapes the job accepts: 256 random bits each, base64url. The three ingress
 * secrets (CloudFront to the API, the login UI's proxy and origin-verify values) must all differ;
 * the runtime refuses a secret where two are equal.
 */
export function generateInputSecretValues() {
  const values = {
    awsFlowRuntimeHmacSecret: base64url(randomBytes(32)),
    awsLookupReadKeys: [{ generation: 1, secret: base64url(randomBytes(32)) }],
    awsAdminIngressVerifySecret: base64url(randomBytes(32)),
    awsLoginUiProxySecret: base64url(randomBytes(32)),
    awsLoginUiOriginVerifySecret: base64url(randomBytes(32)),
  };
  const ingress = [
    values.awsAdminIngressVerifySecret,
    values.awsLoginUiProxySecret,
    values.awsLoginUiOriginVerifySecret,
  ];
  if (new Set(ingress).size !== ingress.length) fail('input_secret_values_invalid');
  return values;
}

export const inputSecretName = (name) => `${name}-db-input`;
const ORIGIN_VERIFY = /^[A-Za-z0-9_-]{43}$/u;

/**
 * One secret, created once with the bootstrap identity, resumably: the name and version id are
 * recorded (`creating`) before the request, and a later run adopts a secret of that name only when
 * it holds that version. `value()` gives the SecretString (in memory) only when a request is sent.
 */
async function ensureGuidedSecret({
  aws,
  record,
  key,
  save,
  target,
  secretName,
  description,
  value,
}) {
  if (!record[key]) {
    record[key] = { name: secretName, versionId: randomUUID(), status: 'creating' };
    await save();
  }
  const entry = record[key];
  if (entry.name !== secretName) refuseSecret(key, 'conflict');
  const arnPattern = new RegExp(
    `^arn:aws:secretsmanager:${target.region}:${target.accountId}:secret:${secretName}-[A-Za-z0-9]{6}$`,
    'u'
  );
  const result = () => ({ name: entry.name, arn: entry.arn, versionId: entry.versionId });
  const created = async (arn) => {
    if (!arnPattern.test(arn ?? '')) refuseSecret(key, 'responseInvalid');
    entry.arn = arn;
    entry.status = 'created';
    await save();
    return result();
  };
  if (entry.status === 'created') return result();
  let existing;
  try {
    existing = await aws('secretsmanager', 'describe-secret', { SecretId: secretName });
  } catch (error) {
    if (error.code !== 'aws_setup_not_found') throw error;
  }
  if (existing) {
    // Only the secret an earlier attempt of this record created: same name, our version.
    if (
      existing.Name !== secretName ||
      existing.DeletedDate ||
      !Object.hasOwn(existing.VersionIdsToStages ?? {}, entry.versionId)
    )
      refuseSecret(key, 'conflict');
    return created(existing.ARN);
  }
  const response = await aws(
    'secretsmanager',
    'create-secret',
    { Name: secretName, ClientRequestToken: entry.versionId, Description: description },
    { secretValue: await value() }
  );
  if (response.Name !== secretName || response.VersionId !== entry.versionId)
    refuseSecret(key, 'responseInvalid');
  return created(response.ARN);
}
/** Written out whole so that the setup wizard's wording test finds every one of them. */
const SECRET_CODES = {
  inputSecret: {
    conflict: 'aws_setup_guided_input_secret_conflict',
    responseInvalid: 'aws_setup_guided_input_secret_response_invalid',
  },
  originVerifySecret: {
    conflict: 'aws_setup_guided_origin_verify_secret_conflict',
    responseInvalid: 'aws_setup_guided_origin_verify_secret_response_invalid',
  },
  loginUiSecret: {
    conflict: 'aws_setup_guided_login_ui_secret_conflict',
    responseInvalid: 'aws_setup_guided_login_ui_secret_response_invalid',
  },
};
const refuseSecret = (key, kind) => {
  throw new AwsSetupError(SECRET_CODES[key][kind]);
};

/**
 * The job input secret, then the console origin-verify secret holding the same
 * `awsAdminIngressVerifySecret`, then the login UI secret holding the same two login UI values.
 * Returns `{ input, originVerify, loginUi }`, each `{ name, arn, versionId }`; never a value.
 * Values are generated in memory once per run and only sent on stdin.
 */
export async function ensureGuidedSecrets({ aws, record, save, target, name }) {
  let values;
  const input = await ensureGuidedSecret({
    aws,
    record,
    key: 'inputSecret',
    save,
    target,
    secretName: inputSecretName(name),
    description: 'Authrim new environment: maintenance job input (generated values)',
    value: async () => JSON.stringify((values = generateInputSecretValues())),
  });
  // Created by an earlier run: the values read back from the input secret's pinned version, in
  // memory, once (never a second, different value).
  const created = async () => {
    if (values !== undefined) return values;
    const response = await aws('secretsmanager', 'get-secret-value', {
      SecretId: input.arn,
      VersionId: input.versionId,
    });
    let parsed;
    try {
      parsed = JSON.parse(response.SecretString);
    } catch {
      parsed = undefined;
    }
    values = response.VersionId === input.versionId ? (parsed ?? {}) : {};
    return values;
  };
  const originVerify = await ensureGuidedSecret({
    aws,
    record,
    key: 'originVerifySecret',
    save,
    target,
    secretName: originVerifySecretName(`${name}-console`),
    description: 'Authrim new environment: console origin verify value (CloudFront to Admin API)',
    value: async () => {
      const verify = (await created()).awsAdminIngressVerifySecret;
      if (!ORIGIN_VERIFY.test(verify ?? '')) fail('origin_verify_secret_source_invalid');
      return JSON.stringify({ awsAdminIngressVerifySecret: verify });
    },
  });
  const loginUi = await ensureGuidedSecret({
    aws,
    record,
    key: 'loginUiSecret',
    save,
    target,
    secretName: loginUiSecretName(`${name}-login`),
    description: 'Authrim new environment: login UI proxy and origin verify values',
    value: async () => {
      const source = await created();
      const proxy = source.awsLoginUiProxySecret;
      const verify = source.awsLoginUiOriginVerifySecret;
      // The start entry refuses equal values; so does the API.
      if (!ORIGIN_VERIFY.test(proxy ?? '') || !ORIGIN_VERIFY.test(verify ?? '') || proxy === verify)
        fail('login_ui_secret_source_invalid');
      return JSON.stringify({ loginUiProxySecret: proxy, loginUiOriginVerifySecret: verify });
    },
  });
  return { input, originVerify, loginUi };
}
