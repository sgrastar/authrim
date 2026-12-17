/**
 * The login UI of a new environment as part of the plan (the guided path):
 * `freshEnvironment.loginUi` and its two stacks.
 *
 * - `loginUi` (deploy/login-ui-workload.yaml): the login UI itself (function, HTTP API, static
 *   bucket), deployed by the operator through change sets with the login UI service role.
 * - `loginUiRoles` (deploy/login-ui-roles.yaml): that service role, the login UI function's role
 *   and the operator's login UI policy, deployed by the bootstrap identity (as the console's).
 *
 * The login host's CloudFront distribution (or the issuer host's, when they are one host) is the
 * edge stack's (deploy/public-host-edge.yaml); it holds the static bucket's policy and sends the
 * login UI's origin-verify value, which CloudFormation resolves from the login UI secret itself.
 *
 * `freshEnvironment.loginUi` is `{ secretArn, secretVersionId, package }`: the login UI secret
 * (`<login stack>-ui-secret`, exactly `loginUiProxySecret` and `loginUiOriginVerifySecret`, the
 * values the job input secret already gives the API) and the login UI package's digests (`{ sha256,
 * size, staticFilesSha256, staticFileCount }`), taken by `configure` from a build made with this
 * environment's values (loginUiBuildEnvironment), before any AWS write.
 */
import { createHash } from 'node:crypto';
import { AwsSetupError } from './setup-aws-cli.mjs';
import { normalizeConsolePackage } from './setup-console-config.mjs';

export const LOGIN_UI_STACK = 'loginUi';
export const LOGIN_UI_ROLES_STACK = 'loginUiRoles';
export const LOGIN_UI_TEMPLATE = 'login-ui-workload.yaml';
export const LOGIN_UI_ROLES_TEMPLATE = 'login-ui-roles.yaml';
/** The login UI's OAuth client, created by the tenant bootstrap (src/tenant/tenant-readiness.ts). */
export const LOGIN_UI_CLIENT_ID = 'login-ui';

const fail = () => {
  throw new AwsSetupError('aws_setup_config_invalid');
};
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const STACK_NAME = /^[a-z][a-z0-9-]{0,35}$/u;

/** The login UI secret's name: the login UI stack's name and a fixed suffix. */
export const loginUiSecretName = (loginStackName) => `${loginStackName}-ui-secret`;

/** The login UI static bucket's exact name (as the console's: granted exactly, never by prefix). */
export function loginStaticBucketName({ accountId, region, loginStackName }) {
  if (
    !/^\d{12}$/u.test(accountId ?? '') ||
    !/^[a-z]{2}(?:-[a-z]+)+-\d$/u.test(region ?? '') ||
    !STACK_NAME.test(loginStackName ?? '')
  )
    fail();
  const digest = createHash('sha256')
    .update(`authrim-login-static\n${accountId}\n${region}\n${loginStackName}`)
    .digest('hex');
  return `${loginStackName}-static-${digest.slice(0, 16)}`;
}

/** The login UI function's role: an exact name, created in the login UI roles stack. */
export const loginRoleName = (loginStackName) => `${loginStackName}-function`;
export function loginRoleArn({ accountId, loginStackName }) {
  if (!/^\d{12}$/u.test(accountId ?? '') || !STACK_NAME.test(loginStackName ?? '')) fail();
  return `arn:aws:iam::${accountId}:role/${loginRoleName(loginStackName)}`;
}

/**
 * Every resource type of deploy/login-ui-workload.yaml: the change set's ResourceTypes, and what
 * the operator's login UI policy requires (no IAM type, so no capability).
 */
export const LOGIN_UI_RESOURCE_TYPES = Object.freeze([
  'AWS::ApiGatewayV2::Api',
  'AWS::ApiGatewayV2::Integration',
  'AWS::ApiGatewayV2::Route',
  'AWS::ApiGatewayV2::Stage',
  'AWS::Lambda::Function',
  'AWS::Lambda::Permission',
  'AWS::Logs::LogGroup',
  'AWS::S3::Bucket',
]);

/**
 * The values the login UI's client bundle is built with (Vite inlines `PUBLIC_*` at build time):
 * the login client id, the issuer, and the login host's own origin as the API base (the UI calls
 * the API on its own host in both layouts: through its distribution's API behaviours on a login
 * host of its own, and directly on the issuer host when they are one).
 */
export function loginUiBuildEnvironment(oidc) {
  return {
    PUBLIC_LOGIN_UI_CLIENT_ID: LOGIN_UI_CLIENT_ID,
    PUBLIC_AUTHRIM_ISSUER: oidc.issuerOrigin,
    PUBLIC_API_BASE_URL: oidc.loginUiOrigin,
  };
}

/** `freshEnvironment.loginUi` checked against the target and the login UI stack, or undefined. */
export function normalizeSetupLoginUi(input) {
  const value = input.freshEnvironment?.loginUi;
  if (value === undefined) return undefined;
  const { accountId, region } = input.target ?? {};
  if (
    !value ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).sort().join() !== 'package,secretArn,secretVersionId' ||
    typeof value.secretArn !== 'string' ||
    !new RegExp(
      `^arn:aws:secretsmanager:${region}:${accountId}:secret:${loginUiSecretName(
        input.stacks?.[LOGIN_UI_STACK]?.name ?? ''
      )}-[A-Za-z0-9]{6}$`,
      'u'
    ).test(value.secretArn) ||
    !UUID.test(value.secretVersionId ?? '')
  )
    fail();
  return {
    secretArn: value.secretArn,
    secretVersionId: value.secretVersionId,
    package: normalizeConsolePackage(value.package),
  };
}
