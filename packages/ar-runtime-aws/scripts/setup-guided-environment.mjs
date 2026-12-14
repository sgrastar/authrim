/**
 * The guided path's first two steps: `derive` (read-only facts about the bootstrap identity's
 * account) and `configure` (a small answers object to the strict execution configuration, and the
 * maintenance job's input secret).
 *
 * The input secret: the job reads exactly three values from it (db-bootstrap-handler.ts
 * freshEnvironmentSeed). The guided path generates them with node:crypto and the bootstrap
 * identity creates the secret once (`secretsmanager create-secret`, version id = the client
 * request token chosen here), before the plan: the config pins its ARN and version, and the
 * access stage binds that ARN into the job and operator policies. The operator role cannot create
 * secrets and the bootstrap roles template has no room left to give it that right; no stack that
 * exists before planning could generate this three-key shape. The values exist only in memory and
 * in the request temp file (0600, deleted in `finally`), as the browser rehearsal's input does.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { unlink } from 'node:fs/promises';
import { AwsSetupError, createAwsSetupCli, readAwsProfileRegion } from './setup-aws-cli.mjs';
import { createSetupConfiguration } from './setup-config.mjs';
import {
  NEW_ENVIRONMENT_MODE,
  normalizeExecutionConfig,
  OPERATOR_ASSUME_ROLE,
} from './setup-execution-plan.mjs';
import { writeSetupState } from './setup-execution-state.mjs';
import { ENVIRONMENT_NAME } from './setup-guided-layout.mjs';
import { CONSOLE_ROLES_STACK, CONSOLE_STACK, webAdapterLayerArn } from './setup-console-config.mjs';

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
      !new RegExp(
        `^arn:aws:iam::${accountId}:role/(?:[A-Za-z0-9+=,.@_-]+/)*${assumed[1].replace(/[.+]/gu, '\\$&')}$`,
        'u'
      ).test(role.Arn) ||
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
 * (us-east-1, for CloudFront) are optional: absent, `configure` requests them in ACM. Given, they
 * are used as is. `webAdapterLayerVersion` is the exact Lambda Web Adapter arm64 layer version the
 * console runs on; there is no default on purpose (the console template's rule).
 */
export function normalizeGuidedAnswers(answers) {
  const allowed = [
    'name',
    'region',
    'bootstrapProfile',
    'consoleOrigin',
    'certificateArn',
    'consoleCertificateArn',
    'webAdapterLayerVersion',
    'database',
    'aurora',
    'caBundlePath',
  ];
  const required = ['name', 'region', 'bootstrapProfile', 'consoleOrigin'];
  const arn = (value, region) =>
    value === undefined ||
    (typeof value === 'string' &&
      new RegExp(`^arn:aws:acm:${region}:\\d{12}:certificate/[A-Za-z0-9-]{1,64}$`, 'u').test(
        value
      ));
  if (
    !answers ||
    Object.getPrototypeOf(answers) !== Object.prototype ||
    Object.keys(answers).some((key) => !allowed.includes(key)) ||
    required.some((key) => typeof answers[key] !== 'string') ||
    !ENVIRONMENT_NAME.test(answers.name) ||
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
    typeof answers.caBundlePath !== 'string' ||
    !answers.caBundlePath.startsWith('/')
  )
    fail('answers_invalid');
  let origin;
  try {
    origin = new URL(answers.consoleOrigin);
  } catch {
    fail('answers_invalid');
  }
  if (origin.protocol !== 'https:' || origin.origin !== answers.consoleOrigin || origin.port)
    fail('answers_invalid');
  return { ...answers, database: answers.database ?? 'postgresql' };
}

/**
 * The strict configuration of a fresh environment whose first phase is open enrolment, with the
 * operator by assume-role (OPERATOR_ASSUME_ROLE, no profile) and the console as part of the plan.
 * `derived` is deriveGuidedTarget's result; `inputSecret` the created secret's
 * `{ arn, versionId }`; `certificates` the `{ regional, global }` ARNs (prepareGuidedDomain).
 */
export function guidedConfiguration(answers, derived, inputSecret, certificates, outputPath) {
  if (derived.region !== answers.region) fail('region_mismatch');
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
        certificateArn: certificates.regional,
        inputSecretArn: inputSecret.arn,
        inputSecretVersionId: inputSecret.versionId,
      },
      controlDatabase: {},
      adminAudit: {},
      signingKeyStore: {},
    },
    outputPath
  );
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
      [CONSOLE_STACK]: { name: `${answers.name}-console`, disposition: 'create' },
      [CONSOLE_ROLES_STACK]: { name: `${answers.name}-console-roles`, disposition: 'create' },
    },
    freshEnvironment: {
      ...config.freshEnvironment,
      console: {
        certificateArn: certificates.global,
        webAdapterLayerArn: webAdapterLayerArn(answers.region, answers.webAdapterLayerVersion),
      },
    },
  });
}

/** The three values in the shapes the job accepts: 256 random bits each, base64url. */
export function generateInputSecretValues() {
  return {
    awsFlowRuntimeHmacSecret: base64url(randomBytes(32)),
    awsLookupReadKeys: [{ generation: 1, secret: base64url(randomBytes(32)) }],
    awsAdminIngressVerifySecret: base64url(randomBytes(32)),
  };
}

export const inputSecretName = (name) => `${name}-db-input`;

/**
 * Creates the input secret once with the bootstrap identity, resumably: the name and version id
 * are recorded (`creating`) before the request, and a later run adopts a secret of that name only
 * when it holds that version. Returns `{ name, arn, versionId }`; never any value.
 */
export async function ensureGuidedInputSecret({ aws, record, save, directory, target, name }) {
  const secretName = inputSecretName(name);
  if (!record.inputSecret) {
    record.inputSecret = { name: secretName, versionId: randomUUID(), status: 'creating' };
    await save();
  }
  const entry = record.inputSecret;
  if (entry.name !== secretName) fail('input_secret_conflict');
  const arnPattern = new RegExp(
    `^arn:aws:secretsmanager:${target.region}:${target.accountId}:secret:${secretName}-[A-Za-z0-9]{6}$`,
    'u'
  );
  const created = async (arn) => {
    if (!arnPattern.test(arn ?? '')) fail('input_secret_response_invalid');
    entry.arn = arn;
    entry.status = 'created';
    await save();
    return { name: entry.name, arn: entry.arn, versionId: entry.versionId };
  };
  if (entry.status === 'created')
    return { name: entry.name, arn: entry.arn, versionId: entry.versionId };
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
      fail('input_secret_conflict');
    return created(existing.ARN);
  }
  const path = join(directory, 'input-secret.pending.json');
  try {
    await writeSetupState(path, generateInputSecretValues());
    const response = await aws(
      'secretsmanager',
      'create-secret',
      {
        Name: secretName,
        ClientRequestToken: entry.versionId,
        Description: 'Authrim new environment: maintenance job input (three generated values)',
      },
      { secret: path }
    );
    if (response.Name !== secretName || response.VersionId !== entry.versionId)
      fail('input_secret_response_invalid');
    return await created(response.ARN);
  } finally {
    await unlink(path).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}
