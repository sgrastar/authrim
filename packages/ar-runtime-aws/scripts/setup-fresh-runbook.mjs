/**
 * The operator path of a new environment's first administrator, printed (never run) by
 * `setup-execute.mjs runbook`. Local only: it reads the plan (and, when given, the state) and
 * calls no AWS API.
 *
 * The setup token is issued by the maintenance action `issue-admin-setup` and is shown once. The
 * setup tooling never invokes that action: the operator runs the printed command, whose response
 * goes to the terminal only. So the token is in no plan, state, log or CloudFormation output.
 */
import { AwsSetupError } from './setup-aws-cli.mjs';
import { normalizeSetupAdminApi } from './setup-admin-api.mjs';
import { normalizeSetupControlDatabase } from './setup-control-database.mjs';
import { normalizeSetupAdminAudit } from './setup-admin-audit.mjs';
import { NEW_ENVIRONMENT_MODE } from './setup-execution-plan.mjs';
import { canonicalSetupJson, setupDigest } from './setup-execution-state.mjs';
import { databaseEngineWarnings } from './setup-database-engine.mjs';

const fail = (code) => {
  throw new AwsSetupError(`aws_setup_${code}`);
};

/** A `aws lambda invoke` whose response (the receipt) is written to the terminal, not a file. */
function invoke(config, functionArn, payload) {
  return [
    'aws',
    'lambda',
    'invoke',
    '--profile',
    config.identities.operator.profile,
    '--region',
    config.target.region,
    '--function-name',
    functionArn,
    '--invocation-type',
    'RequestResponse',
    '--log-type',
    'None',
    '--cli-binary-format',
    'raw-in-base64-out',
    '--payload',
    JSON.stringify(payload),
    '/dev/stdout',
  ];
}

export function freshEnvironmentRunbook({ plan, planSha256, state, paths }) {
  if (
    !/^[a-f0-9]{64}$/u.test(planSha256 ?? '') ||
    setupDigest(canonicalSetupJson(plan)) !== planSha256
  )
    fail('plan_digest_mismatch');
  const config = plan.config;
  if (config?.mode !== NEW_ENVIRONMENT_MODE) fail('runbook_mode_unsupported');
  if (state !== undefined && state.planSha256 !== planSha256) fail('state_plan_mismatch');
  const adminApi = normalizeSetupAdminApi(config);
  const open = adminApi.profile === 'm0_setup';
  // Plain text only (for example Aurora auto-pause vs the connect timeouts); none for most plans.
  const warnings = databaseEngineWarnings(config);
  const notes = warnings.length > 0 ? { warnings } : {};
  // Only when selected, so a plan without it prints exactly what it printed before.
  const control =
    normalizeSetupControlDatabase(config) === undefined
      ? {}
      : {
          controlDatabase: 'read_only',
          controlNote:
            'initialize also creates the Control database and its runtime role, which may only ' +
            "read the release rollout fence's tables. No rollout is recorded there, so the fence " +
            'finds none. ' +
            (adminApi.mode === 'read_write'
              ? 'The environment banner save passes that fence.'
              : 'This Admin API still takes no settings writes.'),
        };
  const audit =
    normalizeSetupAdminAudit(config) === undefined
      ? {}
      : {
          adminAudit: 'enabled',
          adminAuditNote:
            'initialize also generates the admin audit log store keys, storage generation and ' +
            'activation time once into the runtime secret; the encrypted admin audit records ' +
            'live in the Admin database (hot only, no archive).',
        };
  const output = (stage, key, placeholder) =>
    state?.stages?.[stage]?.status === 'complete' &&
    typeof state.stages[stage].outputs?.[key] === 'string'
      ? state.stages[stage].outputs[key]
      : placeholder;
  const jobFunctionArn = output(
    'database',
    'JobFunctionArn',
    '<database stage output JobFunctionArn>'
  );
  const regionalDomain = output(
    'workload',
    'RegionalDomainName',
    '<workload stage output RegionalDomainName>'
  );
  const steps = [
    {
      step: 1,
      id: 'deploy',
      setupEnrolment: open ? 'open' : 'closed',
      command: [
        'node',
        'packages/ar-runtime-aws/scripts/setup-execute.mjs',
        'apply',
        '--plan',
        paths.plan,
        '--plan-sha256',
        planSha256,
        '--state',
        paths.state,
      ],
      note: 'Repeat with `resume` until the status is complete.',
      ...control,
      ...audit,
    },
    {
      step: 2,
      id: 'console-ingress',
      note:
        'Deploy (or update) the admin console stack (deploy/admin-console-workload.yaml) with ' +
        'ConsoleOrigin, its us-east-1 ConsoleCertificateArn, AdminApiDomainName and the NoEcho ' +
        'AdminApiOriginVerifySecret (the awsAdminIngressVerifySecret value of your input secret; ' +
        'this tooling never reads it), then point the console host DNS at the distribution. ' +
        '/api/admin/* then reaches the serving function on the console host itself; requests ' +
        'that reach API Gateway without CloudFront are refused.',
      consoleOrigin: adminApi.origin,
      adminApiDomainName: regionalDomain,
    },
  ];
  if (!open)
    return {
      status: 'runbook',
      mode: config.mode,
      setupEnrolment: 'closed',
      consoleOrigin: adminApi.origin,
      ...notes,
      steps,
    };
  steps.push(
    {
      step: 3,
      id: 'issue-admin-setup',
      identity: 'operator',
      command: invoke(config, jobFunctionArn, {
        action: 'issue-admin-setup',
        email: '<first-admin-email>',
      }),
      note:
        'The response holds the one-time setup token (default lifetime one hour; ttlSeconds ' +
        '600-86400). It is written to your terminal only: do not redirect it to a file or paste ' +
        'it into a ticket. The setup tooling never runs this action, so the token is not in the ' +
        'plan, the state, the job logs or any stack output. Issuing again revokes the earlier token.',
    },
    {
      step: 4,
      id: 'enrol',
      consoleOrigin: adminApi.origin,
      note:
        "Open the console's first-administrator setup and enrol a passkey with the token; then " +
        'sign in once to confirm.',
    },
    {
      step: 5,
      id: 'close-admin-setup',
      identity: 'operator',
      command: invoke(config, jobFunctionArn, { action: 'close-admin-setup' }),
      note:
        'Withdraws the setup grant (the runtime role goes back to read_only) and revokes any ' +
        'pending token. Refused until an administrator with an active passkey exists.',
    },
    {
      step: 6,
      id: 'redeploy-closed',
      status: 'unsupported',
      note:
        'Redeploying with setupEnrolment "closed" (adminDatabase.profile read_only, route profile ' +
        'm0) needs an update of the database and workload stacks of this completed state, which ' +
        'the setup executor does not do yet. Without it, this stays true: the setup routes answer ' +
        '404 (the serving function checks on every setup request whether setup is closed); the ' +
        'setup grants stay withdrawn even if initialize runs again (initialize applies read_only ' +
        'instead of setup once setup is closed); only the route profile label in the manifest ' +
        'stays m0_setup.',
    }
  );
  return {
    status: 'runbook',
    mode: config.mode,
    setupEnrolment: 'open',
    consoleOrigin: adminApi.origin,
    ...notes,
    steps,
  };
}
