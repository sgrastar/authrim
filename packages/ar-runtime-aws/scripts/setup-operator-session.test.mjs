// The guided operator session: both identities checked, credentials in memory only (environment
// of the child process, never argv), refresh by assuming again, and one-time MFA codes.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAwsSetupCli } from './setup-aws-cli.mjs';
import { createOperatorSession } from './setup-operator-session.mjs';
import { OPERATOR_ASSUME_ROLE } from './setup-execution-plan.mjs';

const account = '123456789012';
const region = 'ap-northeast-1';
const operatorArn = `arn:aws:iam::${account}:role/authrim-dr/operator/fresh-test-bootstrap-operator`;
const secret = 'S'.repeat(40);
const sessionToken = (n) => `Token${n}`.padEnd(32, 'x');

function world({ user = false, sessionMfa = false } = {}) {
  let clock = 1_800_000_000_000;
  let issued = 0;
  const calls = [];
  const bootstrapArn = user
    ? `arn:aws:iam::${account}:user/admin`
    : `arn:aws:iam::${account}:role/Admin`;
  const runProcess = async (_binary, args, options) => {
    if (args[0] === 'configure' && args[2] === 'cli_history') return { exitCode: 1, stdout: '' };
    const [service, action] = args;
    const input = JSON.parse(args[args.indexOf('--cli-input-json') + 1] ?? '{}');
    const profile = args.includes('--profile') ? args[args.indexOf('--profile') + 1] : undefined;
    calls.push({ service, action, input, args, profile, token: options.env.AWS_SESSION_TOKEN });
    const okay = (value) => ({ exitCode: 0, stdout: JSON.stringify(value) });
    if (action === 'assume-role') {
      issued += 1;
      if (user && !sessionMfa && input.TokenCode !== '908172')
        return { exitCode: 254, stderr: 'AccessDenied' };
      return okay({
        Credentials: {
          AccessKeyId: `ASIA${'A'.repeat(16)}`,
          SecretAccessKey: secret,
          SessionToken: sessionToken(issued),
          Expiration: new Date(clock + 3_600_000).toISOString(),
        },
        AssumedRoleUser: {
          Arn: `arn:aws:sts::${account}:assumed-role/fresh-test-bootstrap-operator/${input.RoleSessionName}`,
        },
      });
    }
    if (action === 'get-caller-identity')
      return okay(
        profile
          ? user
            ? { Account: account, Arn: bootstrapArn }
            : {
                Account: account,
                Arn: `arn:aws:sts::${account}:assumed-role/Admin/me`,
                UserId: 'AROAB:me',
              }
          : {
              Account: account,
              Arn: `arn:aws:sts::${account}:assumed-role/fresh-test-bootstrap-operator/s`,
              UserId: 'AROAO:s',
            }
      );
    if (action === 'get-role')
      return okay({
        Role:
          input.RoleName === 'Admin'
            ? { Arn: bootstrapArn, RoleId: 'AROAB' }
            : { Arn: operatorArn, RoleId: 'AROAO' },
      });
    if (action === 'describe-stacks') return okay({ Stacks: [] });
    throw new Error(`unexpected ${action}`);
  };
  const config = {
    target: { accountId: account, region },
    identities: {
      bootstrap: { profile: 'bootstrap', principalArn: bootstrapArn },
      operator: { source: OPERATOR_ASSUME_ROLE, principalArn: operatorArn },
    },
  };
  return {
    calls,
    config,
    advance: (ms) => {
      clock += ms;
    },
    now: () => clock,
    createAws: (target) => createAwsSetupCli(target, { runProcess }),
  };
}

test('the bootstrap identity assumes the operator role; credentials reach the CLI by environment only', async () => {
  const w = world();
  const session = createOperatorSession({ config: w.config, createAws: w.createAws, now: w.now });
  const aws = await session.operator();
  await aws('cloudformation', 'describe-stacks', { StackName: 'x' });
  const assume = w.calls.find((call) => call.action === 'assume-role');
  assert.equal(assume.profile, 'bootstrap');
  assert.equal(assume.input.RoleArn, operatorArn);
  assert.equal(assume.input.DurationSeconds, 3600);
  assert.match(assume.input.RoleSessionName, /^authrim-guided-[a-f0-9]{16}$/u);
  const operatorCalls = w.calls.filter((call) => call.profile === undefined);
  assert.ok(operatorCalls.length >= 3);
  for (const call of operatorCalls) {
    assert.equal(call.token, sessionToken(1));
    assert.ok(!call.args.join(' ').includes(secret));
    assert.ok(!call.args.join(' ').includes(sessionToken(1)));
  }
  // Both identities were checked (get-caller-identity + get-role each).
  assert.equal(w.calls.filter((call) => call.action === 'get-caller-identity').length, 2);
  // Refreshed by assuming again shortly before expiry.
  w.advance(56 * 60_000);
  await aws('cloudformation', 'describe-stacks', { StackName: 'x' });
  assert.equal(w.calls.filter((call) => call.action === 'assume-role').length, 2);
  assert.equal(w.calls.at(-1).token, sessionToken(2));
});

test('an IAM-user principal needs an MFA code, used once; a role principal takes none', async () => {
  const w = world({ user: true });
  await assert.rejects(
    createOperatorSession({ config: w.config, createAws: w.createAws, now: w.now }).operator(),
    { code: 'aws_setup_operator_mfa_required' }
  );
  const mfa = { serialNumber: `arn:aws:iam::${account}:mfa/admin`, tokenCode: '908172' };
  const session = createOperatorSession({
    config: w.config,
    mfa,
    createAws: w.createAws,
    now: w.now,
  });
  const aws = await session.operator();
  // The attempt without a code went out as signed in, with no MFA fields, and was refused.
  const [first, assume] = w.calls.filter((call) => call.action === 'assume-role');
  assert.equal(first.input.SerialNumber, undefined);
  assert.equal(first.input.TokenCode, undefined);
  assert.equal(assume.input.SerialNumber, mfa.serialNumber);
  assert.equal(assume.input.TokenCode, '908172');
  w.advance(56 * 60_000);
  await assert.rejects(aws('cloudformation', 'describe-stacks', { StackName: 'x' }), {
    code: 'aws_setup_operator_mfa_required',
  });
  // The used code is never sent again: the refresh was tried as signed in.
  assert.equal(w.calls.filter((call) => call.input?.TokenCode === '908172').length, 1);
  for (const bad of [
    { serialNumber: `arn:aws:iam::999999999999:mfa/admin`, tokenCode: '908172' },
    { serialNumber: mfa.serialNumber, tokenCode: '12345' },
  ])
    assert.throws(
      () => createOperatorSession({ config: w.config, mfa: bad, createAws: w.createAws }),
      { code: 'aws_setup_operator_mfa_invalid' }
    );
  // A sign-in that already carries MFA (`aws login`) needs no code at all.
  const signedIn = world({ user: true, sessionMfa: true });
  await createOperatorSession({
    config: signedIn.config,
    createAws: signedIn.createAws,
    now: signedIn.now,
  }).operator();
  const role = world();
  assert.throws(
    () => createOperatorSession({ config: role.config, mfa, createAws: role.createAws }),
    { code: 'aws_setup_operator_mfa_invalid' }
  );
});

test('a profile-based operator is not a session; a wrong assumed role is refused', async () => {
  const w = world();
  assert.throws(
    () =>
      createOperatorSession({
        config: {
          ...w.config,
          identities: {
            ...w.config.identities,
            operator: { profile: 'op', principalArn: operatorArn },
          },
        },
      }),
    { code: 'aws_setup_operator_session_unsupported' }
  );
  const wrong = {
    ...w.config,
    identities: {
      ...w.config.identities,
      operator: {
        source: OPERATOR_ASSUME_ROLE,
        principalArn: `arn:aws:iam::${account}:role/authrim-dr/operator/other-operator`,
      },
    },
  };
  await assert.rejects(
    createOperatorSession({ config: wrong, createAws: w.createAws, now: w.now }).operator(),
    { code: 'aws_setup_operator_session_invalid' }
  );
});
