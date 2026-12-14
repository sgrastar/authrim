/**
 * The guided path's operator identity, without a hand-written AWS CLI profile.
 *
 * After the bootstrap stage the operator role exists and trusts the bootstrap principal
 * (deploy/saml-idp-bootstrap-roles.yaml, OperatorRole: same account; principal type User with
 * `aws:MultiFactorAuthPresent` for an IAM user, AssumedRole otherwise). The bootstrap identity
 * assumes it (`sts assume-role`), and the temporary credentials live in this closure only: they
 * reach the AWS CLI as environment variables of each child process (createAwsSetupCli
 * `credentials`), never as arguments, files, state, logs or error codes.
 *
 * Both identities stay distinct and are each checked with assertSetupIdentity. The session is
 * refreshed by assuming again shortly before it expires; for an IAM-user principal that needs a
 * new MFA code (a code is never reused or stored), refused as `aws_setup_operator_mfa_required`.
 */
import { randomBytes } from 'node:crypto';
import { AwsSetupError, createAwsSetupCli } from './setup-aws-cli.mjs';
import { assertSetupIdentity } from './setup-cloudformation.mjs';
import { OPERATOR_ASSUME_ROLE } from './setup-execution-plan.mjs';

/** The operator role's MaxSessionDuration (the template's value). */
export const OPERATOR_SESSION_SECONDS = 3600;
const REFRESH_MARGIN_MS = 5 * 60_000;
const fail = (code) => {
  throw new AwsSetupError(`aws_setup_${code}`);
};

/**
 * `mfa` is `{ serialNumber, tokenCode }` from the front end, required exactly when the bootstrap
 * principal is an IAM user. `createAws` is the transport factory (tests pass a fake process).
 */
export function createOperatorSession({
  config,
  mfa,
  createAws = createAwsSetupCli,
  now = Date.now,
}) {
  const operator = config.identities.operator;
  const bootstrapIdentity = config.identities.bootstrap;
  if (operator.source !== OPERATOR_ASSUME_ROLE || operator.profile !== undefined)
    fail('operator_session_unsupported');
  const target = config.target;
  const userPrincipal = bootstrapIdentity.principalArn.includes(':user/');
  if (mfa !== undefined) {
    if (
      !userPrincipal ||
      !new RegExp(`^arn:aws:iam::${target.accountId}:mfa/[A-Za-z0-9+=,.@_/-]{1,512}$`, 'u').test(
        mfa.serialNumber ?? ''
      ) ||
      !/^\d{6}$/u.test(mfa.tokenCode ?? '')
    )
      fail('operator_mfa_invalid');
  }
  let bootstrap;
  let credentials;
  let codeUsed = false;
  let checkedOperator;

  async function bootstrapClient() {
    if (!bootstrap) {
      const aws = createAws({ region: target.region, profile: bootstrapIdentity.profile });
      await assertSetupIdentity(aws, bootstrapIdentity, target);
      bootstrap = aws;
    }
    return bootstrap;
  }

  async function assume() {
    // A one-time code is sent when the front end gave one that is still unused. Without one, an
    // IAM user is tried as signed in: a session from `aws login` that used MFA already satisfies
    // the role's trust, and a refusal is reported as "a code is needed" (nothing was changed).
    const withCode = userPrincipal && mfa !== undefined && !codeUsed;
    const aws = await bootstrapClient();
    const roleName = operator.principalArn.split('/').at(-1);
    if (withCode) codeUsed = true;
    let response;
    try {
      response = await aws('sts', 'assume-role', {
        RoleArn: operator.principalArn,
        RoleSessionName: `authrim-guided-${randomBytes(8).toString('hex')}`,
        DurationSeconds: OPERATOR_SESSION_SECONDS,
        ...(withCode ? { SerialNumber: mfa.serialNumber, TokenCode: mfa.tokenCode } : {}),
      });
    } catch (error) {
      // Only a refusal means "a code is needed"; an expired sign-in or a failed request keeps
      // its own code, so the front end can give the right guidance.
      if (userPrincipal && !withCode && error?.code === 'aws_setup_access_denied')
        fail('operator_mfa_required');
      throw error;
    }
    const value = response.Credentials;
    const expiresAt = Date.parse(value?.Expiration ?? '');
    if (
      !Number.isFinite(expiresAt) ||
      expiresAt <= now() ||
      !response.AssumedRoleUser?.Arn?.startsWith(
        `arn:aws:sts::${target.accountId}:assumed-role/${roleName}/`
      )
    )
      fail('operator_session_invalid');
    // Only the three values the CLI needs, and the expiry.
    credentials = {
      AccessKeyId: value.AccessKeyId,
      SecretAccessKey: value.SecretAccessKey,
      SessionToken: value.SessionToken,
      expiresAt,
    };
  }

  async function current() {
    if (!credentials || credentials.expiresAt - REFRESH_MARGIN_MS <= now()) {
      credentials = undefined;
      await assume();
    }
    const { AccessKeyId, SecretAccessKey, SessionToken } = credentials;
    return { AccessKeyId, SecretAccessKey, SessionToken };
  }

  return {
    /** The operator transport on this session, checked with assertSetupIdentity once. */
    async operator() {
      if (!checkedOperator) {
        const aws = createAws({ region: target.region, credentials: current });
        await assertSetupIdentity(aws, operator, target);
        checkedOperator = aws;
      }
      return checkedOperator;
    },
    /** The bootstrap transport (its own profile), checked with assertSetupIdentity once. */
    bootstrap: bootstrapClient,
  };
}
