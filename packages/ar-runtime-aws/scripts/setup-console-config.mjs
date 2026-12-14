/**
 * The administrator console of a new environment as part of the plan (the guided path):
 * `freshEnvironment.console` and its two stacks.
 *
 * - `console` (deploy/admin-console-workload.yaml): the console itself, deployed by the operator
 *   through change sets with the console CloudFormation service role.
 * - `consoleRoles` (deploy/admin-console-roles.yaml): that service role, its permissions boundary
 *   and the operator's console policy, deployed by the bootstrap identity. The bootstrap roles
 *   template has no room left, so these live in their own stack, as the Aurora and KMS add-ons do.
 *
 * `freshEnvironment.console` is `{ certificateArn, webAdapterLayerArn }`: the us-east-1 ACM
 * certificate for the console host (CloudFront) and the exact Lambda Web Adapter layer version.
 * Absent, nothing changes: the low-level path keeps its manual console step.
 */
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
    Object.keys(value).sort().join() !== 'certificateArn,webAdapterLayerArn' ||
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
  return { certificateArn: value.certificateArn, webAdapterLayerArn: value.webAdapterLayerArn };
}
