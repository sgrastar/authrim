/**
 * The administrator console of a new environment as part of the plan (the guided path):
 * `freshEnvironment.console` and its two stacks.
 *
 * - `console` (deploy/admin-console-workload.yaml): the console itself, deployed by the operator
 *   through change sets with the console CloudFormation service role.
 * - `consoleRoles` (deploy/admin-console-roles.yaml): that service role, the console function's
 *   role and the operator's console policy, deployed by the bootstrap identity. The bootstrap roles
 *   template has no room left, so these live in their own stack, as the Aurora and KMS add-ons do.
 *
 * The console's CloudFront distribution is not in this stack: the edge stack
 * (deploy/public-host-edge.yaml, setup-guided-hosts.mjs) serves every public host, the console
 * host included, and holds the static bucket's policy.
 *
 * `freshEnvironment.console` is `{ certificateArn, webAdapterLayerArn, originVerifySecretArn,
 * originVerifySecretVersionId, package }`: the us-east-1 ACM certificate for the console host
 * (its distribution in the edge stack), the exact Lambda Web Adapter layer version, the console's own origin-verify
 * secret (one key, `awsAdminIngressVerifySecret`; never the job input secret, which also holds the
 * flow HMAC and lookup keys), and the console package's digests (`{ sha256, size,
 * staticFilesSha256, staticFileCount }`), taken before any AWS write, so a later rebuild of the
 * console cannot deploy different code under the same plan.
 * Absent, nothing changes: the low-level path keeps its manual console step.
 */
import { createHash } from 'node:crypto';
import { AwsSetupError } from './setup-aws-cli.mjs';

export const CONSOLE_STACK = 'console';
export const CONSOLE_ROLES_STACK = 'consoleRoles';
export const CONSOLE_TEMPLATE = 'admin-console-workload.yaml';
export const CONSOLE_ROLES_TEMPLATE = 'admin-console-roles.yaml';
/** The Lambda Web Adapter's publishing account (the console template's AllowedPattern). */
export const WEB_ADAPTER_ACCOUNT = '753240598075';

const fail = () => {
  throw new AwsSetupError('aws_setup_config_invalid');
};
const HASH = /^[a-f0-9]{64}$/u;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
/** The console origin-verify secret's name: the console stack's name and a fixed suffix. */
export const originVerifySecretName = (consoleStackName) => `${consoleStackName}-origin-verify`;

/**
 * The console static bucket's exact name. Generated names (`<stack>-staticbucket-<random>`) can
 * only be granted by prefix, and another environment named `<name>-console-staticbucket` has a
 * bucket under that prefix; an exact name is granted exactly. Derived from the account, the Region
 * and the console stack, so it is stable across runs and distinct per environment; 16 hex digits
 * keep it within S3's 63 characters (stack name at most 36 + 8 + 16).
 */
export function consoleStaticBucketName({ accountId, region, consoleStackName }) {
  if (
    !/^\d{12}$/u.test(accountId ?? '') ||
    !/^[a-z]{2}(?:-[a-z]+)+-\d$/u.test(region ?? '') ||
    !/^[a-z][a-z0-9-]{0,35}$/u.test(consoleStackName ?? '')
  )
    fail();
  const digest = createHash('sha256')
    .update(`authrim-console-static\n${accountId}\n${region}\n${consoleStackName}`)
    .digest('hex');
  return `${consoleStackName}-static-${digest.slice(0, 16)}`;
}

/**
 * The console function's role: an exact name, so its rights name exactly one role. Created by the
 * bootstrap identity in the console roles stack (admin-console-roles.yaml), never by the console
 * stack, which therefore holds no IAM resource.
 */
export const consoleRoleName = (consoleStackName) => `${consoleStackName}-function`;
/** That role's ARN, derived from the account and the console stack (path `/`). */
export function consoleRoleArn({ accountId, consoleStackName }) {
  if (!/^\d{12}$/u.test(accountId ?? '') || !/^[a-z][a-z0-9-]{0,35}$/u.test(consoleStackName ?? ''))
    fail();
  return `arn:aws:iam::${accountId}:role/${consoleRoleName(consoleStackName)}`;
}

/**
 * Every resource type of deploy/admin-console-workload.yaml. Sent as the console change set's
 * ResourceTypes, which CloudFormation enforces against the template, and required by the
 * operator's policy (cloudformation:ResourceTypes): no custom resource, nested stack or other
 * type can be added to the console stack. No IAM type: CloudFormation accepts ResourceTypes or
 * Capabilities, never both, and an IAM resource would need a capability.
 */
export const CONSOLE_RESOURCE_TYPES = Object.freeze([
  'AWS::ApiGatewayV2::Api',
  'AWS::ApiGatewayV2::Integration',
  'AWS::ApiGatewayV2::Route',
  'AWS::ApiGatewayV2::Stage',
  'AWS::Lambda::Function',
  'AWS::Lambda::Permission',
  'AWS::Logs::LogGroup',
  'AWS::S3::Bucket',
]);

/** The console package pins (packageGuidedConsole's result without its local paths). */
export function normalizeConsolePackage(value) {
  if (
    !value ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).sort().join() !== 'sha256,size,staticFileCount,staticFilesSha256' ||
    !HASH.test(value.sha256 ?? '') ||
    !HASH.test(value.staticFilesSha256 ?? '') ||
    !Number.isSafeInteger(value.size) ||
    value.size < 1 ||
    !Number.isSafeInteger(value.staticFileCount) ||
    value.staticFileCount < 1
  )
    fail();
  return {
    sha256: value.sha256,
    size: value.size,
    staticFilesSha256: value.staticFilesSha256,
    staticFileCount: value.staticFileCount,
  };
}

/** The pinned arm64 Web Adapter layer version ARN in the target Region. */
export function webAdapterLayerArn(region, version) {
  if (!Number.isSafeInteger(version) || version < 1 || version > 99_999) fail();
  return `arn:aws:lambda:${region}:${WEB_ADAPTER_ACCOUNT}:layer:LambdaAdapterLayerArm64:${version}`;
}

/** `freshEnvironment.console` checked against the target, or undefined when absent. */
export function normalizeSetupConsole(input) {
  const value = input.freshEnvironment?.console;
  if (value === undefined) return undefined;
  const { accountId, region } = input.target ?? {};
  if (
    !value ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).sort().join() !==
      'certificateArn,originVerifySecretArn,originVerifySecretVersionId,package,webAdapterLayerArn' ||
    typeof value.originVerifySecretArn !== 'string' ||
    !new RegExp(
      `^arn:aws:secretsmanager:${region}:${accountId}:secret:${originVerifySecretName(
        input.stacks?.[CONSOLE_STACK]?.name ?? ''
      )}-[A-Za-z0-9]{6}$`,
      'u'
    ).test(value.originVerifySecretArn) ||
    !UUID.test(value.originVerifySecretVersionId ?? '') ||
    typeof value.certificateArn !== 'string' ||
    !new RegExp(`^arn:aws:acm:us-east-1:${accountId}:certificate/[A-Za-z0-9-]{1,64}$`, 'u').test(
      value.certificateArn
    ) ||
    typeof value.webAdapterLayerArn !== 'string' ||
    !new RegExp(
      `^arn:aws:lambda:${region}:${WEB_ADAPTER_ACCOUNT}:layer:LambdaAdapterLayerArm64:[1-9][0-9]{0,4}$`,
      'u'
    ).test(value.webAdapterLayerArn)
  )
    fail();
  return {
    certificateArn: value.certificateArn,
    webAdapterLayerArn: value.webAdapterLayerArn,
    originVerifySecretArn: value.originVerifySecretArn,
    originVerifySecretVersionId: value.originVerifySecretVersionId,
    package: normalizeConsolePackage(value.package),
  };
}
