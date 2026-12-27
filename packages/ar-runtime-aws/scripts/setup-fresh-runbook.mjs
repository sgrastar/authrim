/**
 * The operator path of a new environment's first administrator, printed (never run) by
 * `setup-execute.mjs runbook`. Local only: it reads the plan (and, when given, the state) and
 * calls no AWS API.
 *
 * The setup token is issued by the maintenance action `issue-admin-setup`: invoked, in memory
 * only, and shown once. The guided path (`setup-guided.mjs issue-admin`) invokes it and receives
 * the response on the AWS CLI's stdout, never a file, printing the token only in its own result.
 * On this low-level path the operator runs the printed command, whose response goes to the
 * terminal only. Either way the token is in no plan, state, log or CloudFormation output.
 */
import { AwsSetupError } from './setup-aws-cli.mjs';
import { normalizeSetupAdminApi } from './setup-admin-api.mjs';
import { normalizeSetupControlDatabase } from './setup-control-database.mjs';
import { normalizeSetupAdminAudit } from './setup-admin-audit.mjs';
import { normalizeSetupSigningKeyStore } from './setup-signing-key-store.mjs';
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
    // A guided plan's operator has no profile (its session is assumed in memory).
    config.identities.operator.profile ?? '<operator-profile>',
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

/** The fresh environment's own tenant (src/admin/admin-setup-state.ts PLATFORM_TENANT_ID). */
const PLATFORM_TENANT_ID = 'default';

/**
 * The signing-key store's two operator commands, appended after the other steps only when the
 * plan selects the store (so a plan without it prints exactly what it printed before).
 */
function signingKeySteps(config, jobFunctionArn, first) {
  if (normalizeSetupSigningKeyStore(config) === undefined) return [];
  return [
    {
      step: first,
      id: 'initialize-signing-keys',
      identity: 'operator',
      command: invoke(config, jobFunctionArn, {
        action: 'initialize-signing-keys',
        tenantId: PLATFORM_TENANT_ID,
      }),
      note:
        'Creates the OIDC signing keys of the platform tenant, sealed under a KMS-wrapped data key ' +
        'in the core database, with an audit record in the same commit. Running it again changes ' +
        'nothing. The response holds only revisions, purposes and key ids.',
    },
    {
      step: first + 1,
      id: 'rotate-signing-keys',
      identity: 'operator',
      command: invoke(config, jobFunctionArn, {
        action: 'rotate-signing-keys',
        tenantId: PLATFORM_TENANT_ID,
        mode: 'routine',
      }),
      note:
        'When a rotation is due: each previous key keeps verifying for 24 hours. For a suspected ' +
        'exposure use "mode": "emergency" with a "reason" (1-200 characters): the previous keys ' +
        'are revoked at once. Optional "purposes" limits the rotation (rsa, oidcEs256, oidcPs256, ' +
        'requestObjectEnc). A concurrent change is refused (aws_signing_keys_conflict); run it ' +
        'again.',
    },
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
      note:
        'Repeat with `resume` until the status is complete. The first stage creates the templates ' +
        "bucket (`<foundation stack name>-<account>-<region>-tmpl`), which every other stack's " +
        'template is read from. Like the assets bucket it is retained when its stack is deleted: ' +
        'on teardown, empty it (all object versions and delete markers) and delete it last. The ' +
        'relay stage creates `<foundation stack name>-relay`, the function outside the VPC that ' +
        'reaches external identity providers and its private Lambda endpoint (billed per hour): ' +
        'delete that stack after the workload stack and before the foundation.',
      ...control,
      ...audit,
    },
    {
      step: 2,
      id: 'console-ingress',
      note:
        'The guided path (setup-guided.mjs run) does this step itself. Otherwise deploy (or ' +
        'update) the admin console stack (deploy/admin-console-workload.yaml; it holds no IAM ' +
        'resource, so first deploy deploy/admin-console-function-role.yaml and pass its ' +
        'ConsoleRoleArn) with ConsoleOrigin, then the public host edge stack ' +
        '(deploy/public-host-edge.yaml) with the hosts, their us-east-1 certificates, ' +
        'IssuerApiDomainName (and AdminApiDomainName for a separate console host), the console ' +
        "stack's ConsoleOriginDomainName and static bucket outputs, and the origin secret: " +
        'preferably OriginVerifySecretArn and OriginVerifySecretVersionId (a secret holding only ' +
        'the awsAdminIngressVerifySecret key, with the same value as your input secret; not the ' +
        'input secret itself, whose other keys the stack role must not read), or the NoEcho ' +
        'OriginVerifySecret value (this tooling never reads it). Before the edge stack, deploy ' +
        'the login UI: deploy/login-ui-roles.yaml, then deploy/login-ui-workload.yaml with a ' +
        'secret holding exactly loginUiProxySecret and loginUiOriginVerifySecret (the same values ' +
        "as your input secret's awsLoginUiProxySecret and awsLoginUiOriginVerifySecret), and " +
        'upload its static files; then give the edge stack its LoginOriginDomainName, static ' +
        'bucket outputs and LoginOriginVerifySecretArn and LoginOriginVerifySecretVersionId (and ' +
        "LoginApiDomainName, the workload's LoginRegionalDomainName, for a separate login host; for " +
        "one the console shares, LoginApiDomainName and LoginCertificateArn are the console host's). " +
        'Then point each host at its distribution. /api/admin/* then reaches the serving ' +
        'function on the console host itself; requests that reach API Gateway without ' +
        'CloudFront are refused.',
      consoleOrigin: adminApi.origin,
      adminApiDomainName: regionalDomain,
    },
  ];
  if (!open) {
    steps.push(...signingKeySteps(config, jobFunctionArn, steps.length + 1));
    return {
      status: 'runbook',
      mode: config.mode,
      setupEnrolment: 'closed',
      consoleOrigin: adminApi.origin,
      ...notes,
      steps,
    };
  }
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
        'it into a ticket. The guided path (setup-guided.mjs issue-admin) runs the same action ' +
        'in memory and shows the token once; neither path puts it in the plan, the state, the ' +
        'job logs or any stack output. Issuing again revokes the earlier token.',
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
        'this low-level path does not do; the guided path does it (setup-guided.mjs finalize, ' +
        'after close-admin). Without it, this stays true: the setup routes answer ' +
        '404 (the serving function checks on every setup request whether setup is closed); the ' +
        'setup grants stay withdrawn even if initialize runs again (initialize applies read_only ' +
        'instead of setup once setup is closed); only the route profile label in the manifest ' +
        'stays m0_setup.',
    }
  );
  steps.push(...signingKeySteps(config, jobFunctionArn, steps.length + 1));
  return {
    status: 'runbook',
    mode: config.mode,
    setupEnrolment: 'open',
    consoleOrigin: adminApi.origin,
    ...notes,
    steps,
  };
}
