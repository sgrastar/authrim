// The guided path's console host against the in-memory AWS (setup-guided.test-fake.mjs): the
// zone in the account (the tool creates the validation and alias records), no zone (a manual
// list, `domain-status`, and `run` waiting for the owner), explicit certificate ARNs, resume at
// every new stage boundary, a conflicting record refused, the login UI's stacks, the edge stack
// that serves the hosts, and the origin-verify values nowhere.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { AwsSetupError, createAwsSetupCli } from './setup-aws-cli.mjs';
import { lockSetupState, readSetupJson } from './setup-execution-state.mjs';
import { CONSOLE_RESOURCE_TYPES, consoleStaticBucketName } from './setup-console-config.mjs';
import { LOGIN_UI_RESOURCE_TYPES, loginStaticBucketName } from './setup-login-ui-config.mjs';
import { guidedRunStages, runGuidedCommand } from './setup-guided.mjs';
import { GUIDED_STAGES } from './setup-guided-console.mjs';
import { runWithSignals } from './setup-guided-interrupt.mjs';
import { EDGE_RESOURCE_TYPES } from './setup-guided-hosts.mjs';
import { writeGuidedFile } from './setup-guided-layout.mjs';
import { ensureZoneRecords, zoneChangeInSync } from './setup-guided-domain.mjs';
import {
  ACCOUNT,
  ADMIN_DISTRIBUTION,
  CONSOLE,
  createFakeAws,
  DISTRIBUTION,
  HOST,
  LOGIN_DISTRIBUTION,
  NAME,
  REGION,
  TENANT_DISTRIBUTION,
  TOKEN_FAMILY_ID,
  VALIDATION,
  ZONE_ID,
} from './setup-guided.test-fake.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const LAYER = `arn:aws:lambda:${REGION}:753240598075:layer:LambdaAdapterLayerArm64:25`;
const BUCKET = consoleStaticBucketName({
  accountId: ACCOUNT,
  region: REGION,
  consoleStackName: `${NAME}-console`,
});
const LOGIN_BUCKET = loginStaticBucketName({
  accountId: ACCOUNT,
  region: REGION,
  loginStackName: `${NAME}-login`,
});

async function environment(t, options = {}, extra = {}) {
  const home = await mkdtemp(join(tmpdir(), 'authrim-guided-console-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const fake = createFakeAws(root, options);
  const progress = [];
  // A clock that each poll moves on, so a run that waits on the owner ends with run_timeout.
  let clock = 0;
  const dependencies = {
    ...fake.dependencies(home, progress),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    timeoutMs: 30 * 60_000,
  };
  const directory = join(home, '.authrim', 'aws', NAME);
  const command = (args) => runGuidedCommand(args, { root, home, dependencies });
  const refused = async (args, code) =>
    assert.rejects(command(args), (error) => {
      assert.equal(error.code, code);
      return true;
    });
  const answersPath = join(home, 'answers.json');
  await writeFile(
    answersPath,
    JSON.stringify({
      name: NAME,
      region: REGION,
      bootstrapProfile: 'bootstrap',
      consoleOrigin: CONSOLE,
      webAdapterLayerVersion: 25,
      caBundlePath: '/tmp/ca.pem',
      ...extra,
    })
  );
  const read = (file) => readSetupJson(join(directory, file), { privateFile: true });
  const calls = (operation) =>
    fake.world.calls.filter((call) => `${call.service}/${call.action}` === operation);
  const changeSet = (kind) =>
    [...fake.world.changes.values()].filter((change) => change.kind === kind);
  const advance = (ms) => {
    clock += ms;
  };
  return {
    home,
    fake,
    progress,
    directory,
    command,
    refused,
    answersPath,
    read,
    calls,
    changeSet,
    advance,
  };
}

async function filesUnder(directory) {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...(await filesUnder(path)));
    else found.push(path);
  }
  return found;
}

test('zone in the account: certificates, records, the console stack and readiness, all by the tool', async (t) => {
  const { fake, command, refused, answersPath, read, calls, changeSet, progress, home } =
    await environment(t);
  const configured = await command(['configure', '--answers', answersPath]);
  assert.deepEqual(configured.domain, { host: HOST, mode: 'route53', hostedZoneId: ZONE_ID });
  // One host serves the console, the issuer and the login UI (the defaults).
  assert.deepEqual(configured.hosts, [
    {
      host: HOST,
      roles: ['admin', 'issuer', 'login'],
      mode: 'route53',
      hostedZoneId: ZONE_ID,
    },
  ]);
  const config = await read('config.json');
  // Both certificates requested by the bootstrap identity, one per Region, DNS validation.
  const requests = calls('acm/request-certificate');
  assert.deepEqual(
    requests.map((call) => [call.args[call.args.indexOf('--region') + 1], call.profile]),
    [
      [REGION, 'bootstrap'],
      ['us-east-1', 'bootstrap'],
    ]
  );
  for (const call of requests)
    assert.deepEqual(
      { ...call.input, IdempotencyToken: undefined },
      {
        DomainName: HOST,
        SubjectAlternativeNames: [`*.${HOST}`],
        ValidationMethod: 'DNS',
        IdempotencyToken: undefined,
        Tags: [
          { Key: 'authrim:environment', Value: NAME },
          { Key: 'authrim:certificate-request', Value: call.input.IdempotencyToken },
        ],
      }
    );
  assert.match(config.freshEnvironment.certificateArn, new RegExp(`^arn:aws:acm:${REGION}:`, 'u'));
  const consoleConfig = config.freshEnvironment.console;
  assert.deepEqual(consoleConfig, {
    certificateArn: consoleConfig.certificateArn,
    webAdapterLayerArn: LAYER,
    originVerifySecretArn: `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:${NAME}-console-origin-verify-AbCdEf`,
    originVerifySecretVersionId: consoleConfig.originVerifySecretVersionId,
    package: consoleConfig.package,
  });
  // The console was packaged once, before the first AWS write, and its digests are pinned.
  assert.equal(fake.world.packaged, 1);
  assert.equal(consoleConfig.package.size, 7);
  assert.match(config.freshEnvironment.console.certificateArn, /^arn:aws:acm:us-east-1:/u);
  assert.equal(config.stacks.console.name, `${NAME}-console`);
  assert.equal(config.stacks.consoleRoles.name, `${NAME}-console-roles`);
  // The login UI: built once with this environment's values, its secret by ARN and version.
  assert.deepEqual(fake.world.loginPackaged, [
    {
      PUBLIC_LOGIN_UI_CLIENT_ID: 'login-ui',
      PUBLIC_AUTHRIM_ISSUER: CONSOLE,
      PUBLIC_API_BASE_URL: CONSOLE,
    },
  ]);
  const loginUiConfig = config.freshEnvironment.loginUi;
  assert.deepEqual(loginUiConfig, {
    secretArn: `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:${NAME}-login-ui-secret-AbCdEf`,
    secretVersionId: loginUiConfig.secretVersionId,
    package: loginUiConfig.package,
  });
  assert.equal(config.stacks.loginUi.name, `${NAME}-login`);
  assert.equal(config.stacks.loginUiRoles.name, `${NAME}-login-roles`);
  // configure again: nothing new requested.
  await command(['configure', '--answers', answersPath]);
  assert.equal(calls('acm/request-certificate').length, 2);
  // Nor rebuilt: the pinned private copy still matches.
  assert.equal(fake.world.loginPackaged.length, 1);
  // `domain` lists what the tool will create; no distribution yet.
  const listed = await command(['domain', '--name', NAME]);
  assert.equal(listed.status, 'route53');
  assert.equal(listed.pending, 'distribution');
  assert.deepEqual(listed.records, [
    {
      purpose: 'certificate-validation',
      certificates: ['regional', 'global'],
      name: VALIDATION.name,
      type: 'CNAME',
      value: VALIDATION.value,
    },
  ]);

  // The workload runs before the console: issue-admin is refused until the console answers.
  await command(['run', '--name', NAME, '--through', 'console-upload']);
  await refused(
    ['issue-admin', '--name', NAME, '--email', 'first@example.test'],
    'aws_setup_guided_console_not_ready'
  );
  assert.deepEqual(await command(['run', '--name', NAME]), {
    status: 'complete',
    stage: 'complete',
    name: NAME,
    origin: CONSOLE,
  });
  // One validation CNAME (shared by both certificates) and the two aliases, CREATE only.
  const changes = calls('route53/change-resource-record-sets');
  assert.deepEqual(
    changes.flatMap((call) =>
      call.input.ChangeBatch.Changes.map((c) => [c.Action, c.ResourceRecordSet.Type])
    ),
    [
      ['CREATE', 'CNAME'],
      ['CREATE', 'A'],
      ['CREATE', 'AAAA'],
      ['CREATE', 'A'],
      ['CREATE', 'AAAA'],
    ]
  );
  for (const call of changes) {
    assert.equal(call.profile, 'bootstrap');
    assert.equal(call.input.HostedZoneId, ZONE_ID);
  }
  assert.deepEqual(fake.world.zone.records[1].AliasTarget, {
    HostedZoneId: 'Z2FDTNDATAQYW2',
    DNSName: `${DISTRIBUTION}.`,
    EvaluateTargetHealth: false,
  });
  // The operator never touched DNS or certificates.
  assert.ok(
    fake.world.calls
      .filter((call) => ['route53', 'acm'].includes(call.service))
      .every((call) => call.profile === 'bootstrap')
  );
  // The roles stack by the bootstrap identity; the console by the operator through its role.
  const [roles] = changeSet('console-roles');
  assert.equal(roles.RoleARN, undefined);
  const rolesParameters = Object.fromEntries(
    roles.Parameters.map((p) => [p.ParameterKey, p.ParameterValue])
  );
  assert.deepEqual(rolesParameters, {
    AssetPrefix: `${NAME}/`,
    AssetsBucketName: 'fresh-assets',
    ConsoleStackName: `${NAME}-console`,
    OperatorRoleName: `${NAME}-bootstrap-operator`,
    OriginVerifySecretVersionId: consoleConfig.originVerifySecretVersionId,
    StaticBucketName: BUCKET,
    WebAdapterLayerArn: LAYER,
  });
  const [stack] = changeSet('console');
  // The operator's policy requires the console template's exact resource types.
  // CloudFormation takes only one of ResourceTypes and Capabilities: the console stack holds no
  // IAM resource and gets no capability; the roles stack (bootstrap) is the other way round.
  assert.deepEqual(stack.ResourceTypes, [...CONSOLE_RESOURCE_TYPES]);
  assert.equal(stack.Capabilities, undefined);
  assert.equal(roles.ResourceTypes, undefined);
  assert.deepEqual(roles.Capabilities, ['CAPABILITY_NAMED_IAM']);
  // Every change set the guided path sends carries one of the two, never both; and no template
  // sent with ResourceTypes holds an IAM resource.
  for (const change of fake.world.changes.values()) {
    assert.ok(
      (change.ResourceTypes === undefined) !== (change.Capabilities === undefined),
      change.StackName
    );
    if (change.ResourceTypes !== undefined)
      assert.ok(!/Type:\s*['"]?AWS::IAM::/u.test(change.TemplateBody), change.StackName);
  }
  assert.equal(
    stack.RoleARN,
    `arn:aws:iam::${ACCOUNT}:role/authrim-dr/cfn/${NAME}-console-roles-cfn`
  );
  const parameters = Object.fromEntries(
    stack.Parameters.map((p) => [p.ParameterKey, p.ParameterValue])
  );
  const consoleState = await read('console-state.json');
  const upload = consoleState.stages['console-upload'].receipt;
  assert.deepEqual(parameters, {
    ApiBackendUrl: CONSOLE,
    AssetsBucketName: 'fresh-assets',
    AuthrimIssuer: CONSOLE,
    ConsoleArtifactKey: upload.key,
    ConsoleArtifactObjectVersion: upload.versionId,
    ConsoleOrigin: CONSOLE,
    ConsoleRoleArn: `arn:aws:iam::${ACCOUNT}:role/${NAME}-console-function`,
    StaticBucketName: BUCKET,
    PublicApiBaseUrl: CONSOLE,
    ReservedConcurrency: '20',
    WebAdapterLayerArn: LAYER,
  });
  assert.equal(
    upload.key,
    `${NAME}/${consoleConfig.package.sha256}/admin-console-${consoleConfig.package.sha256}.zip`
  );
  // Change sets only, never a replacement: the stack's safety checks are the executor's.
  const consoleOperator = calls('cloudformation/create-change-set').find(
    (call) => call.input.StackName === `${NAME}-console`
  );
  assert.equal(consoleOperator.profile, undefined);
  // Static files: the hashed names, their types and the immutable Cache-Control.
  const statics = calls('s3api/put-object').filter((call) => call.input.Bucket === BUCKET);
  assert.deepEqual(
    statics.map((call) => [call.input.Key, call.input.ContentType, call.input.CacheControl]),
    [
      [
        '_authrim_admin/immutable/app.css',
        'text/css; charset=utf-8',
        'public, max-age=31536000, immutable',
      ],
      [
        '_authrim_admin/immutable/entry/app.js',
        'text/javascript; charset=utf-8',
        'public, max-age=31536000, immutable',
      ],
    ]
  );
  assert.ok(statics.every((call) => call.profile === undefined && call.input.IfNoneMatch === '*'));
  // The edge: by the bootstrap identity (no role), the edge template's resource types only, the
  // one host for every role, the console's own origin-verify secret by ARN and version.
  const [edge] = changeSet('edge');
  assert.equal(edge.RoleARN, undefined);
  assert.equal(edge.StackName, `${NAME}-edge`);
  assert.deepEqual(edge.ResourceTypes, [...EDGE_RESOURCE_TYPES]);
  assert.deepEqual(
    Object.fromEntries(edge.Parameters.map((p) => [p.ParameterKey, p.ParameterValue])),
    {
      IssuerHost: HOST,
      LoginHost: HOST,
      AdminHost: HOST,
      IssuerCertificateArn: consoleConfig.certificateArn,
      AdminCertificateArn: '',
      LoginCertificateArn: '',
      IssuerApiDomainName: `d-abc123.execute-api.${REGION}.amazonaws.com`,
      AdminApiDomainName: '',
      OriginVerifySecretArn: consoleConfig.originVerifySecretArn,
      OriginVerifySecretVersionId: consoleConfig.originVerifySecretVersionId,
      ConsoleOriginDomainName: `consoleapi.execute-api.${REGION}.amazonaws.com`,
      ConsoleStaticBucketName: BUCKET,
      ConsoleStaticBucketDomainName: `${NAME}-console-static.s3.${REGION}.amazonaws.com`,
      // One host: the login UI's API paths go to the issuer's domain, no login domain of its own.
      LoginApiDomainName: '',
      LoginOriginDomainName: `loginapi.execute-api.${REGION}.amazonaws.com`,
      LoginStaticBucketName: LOGIN_BUCKET,
      LoginStaticBucketDomainName: `${NAME}-login-static.s3.${REGION}.amazonaws.com`,
      LoginOriginVerifySecretArn: loginUiConfig.secretArn,
      LoginOriginVerifySecretVersionId: loginUiConfig.secretVersionId,
      TenantDistributionId: 'E4234567890ABC',
    }
  );
  // The login UI: its roles stack by the bootstrap identity, the stack by the operator through
  // the login UI service role with the template's exact resource types, its static files into
  // its own bucket; before the edge.
  const [loginRoles] = changeSet('login-roles');
  assert.equal(loginRoles.RoleARN, undefined);
  assert.deepEqual(loginRoles.Capabilities, ['CAPABILITY_NAMED_IAM']);
  assert.deepEqual(
    Object.fromEntries(loginRoles.Parameters.map((p) => [p.ParameterKey, p.ParameterValue])),
    {
      AssetPrefix: `${NAME}/`,
      AssetsBucketName: 'fresh-assets',
      LoginStackName: `${NAME}-login`,
      OperatorRoleName: `${NAME}-bootstrap-operator`,
      StaticBucketName: LOGIN_BUCKET,
      WebAdapterLayerArn: LAYER,
    }
  );
  const [login] = changeSet('login');
  assert.deepEqual(login.ResourceTypes, [...LOGIN_UI_RESOURCE_TYPES]);
  assert.equal(login.Capabilities, undefined);
  assert.equal(
    login.RoleARN,
    `arn:aws:iam::${ACCOUNT}:role/authrim-dr/cfn/${NAME}-login-roles-cfn`
  );
  const loginUpload = consoleState.stages['login-ui-upload'].receipt;
  assert.deepEqual(
    Object.fromEntries(login.Parameters.map((p) => [p.ParameterKey, p.ParameterValue])),
    {
      AssetsBucketName: 'fresh-assets',
      LoginUiArtifactKey: loginUpload.key,
      LoginUiArtifactObjectVersion: loginUpload.versionId,
      WebAdapterLayerArn: LAYER,
      LoginHost: HOST,
      IssuerOrigin: CONSOLE,
      LoginUiSecretArn: loginUiConfig.secretArn,
      LoginUiSecretVersionId: loginUiConfig.secretVersionId,
      StaticBucketName: LOGIN_BUCKET,
      LoginRoleArn: `arn:aws:iam::${ACCOUNT}:role/${NAME}-login-function`,
      ReservedConcurrency: '20',
    }
  );
  assert.equal(
    loginUpload.key,
    `${NAME}/${loginUiConfig.package.sha256}/login-ui-${loginUiConfig.package.sha256}.zip`
  );
  const loginStatics = calls('s3api/put-object').filter(
    (call) => call.input.Bucket === LOGIN_BUCKET
  );
  assert.deepEqual(
    loginStatics.map((call) => [call.input.Key, call.input.CacheControl, call.profile]),
    [
      ['_authrim_login/immutable/entry/app.js', 'public, max-age=31536000, immutable', undefined],
      ['_authrim_login/immutable/entry/empty.js', 'public, max-age=31536000, immutable', undefined],
    ]
  );
  const order = [...fake.world.changes.values()].map((change) => change.kind);
  assert.ok(order.indexOf('login') > order.indexOf('console'));
  assert.ok(order.indexOf('edge') > order.indexOf('login'));
  // Neither login UI value is in any change set's parameters (only ARNs and versions).
  const loginValues = fake.world.secretValues.find((value) => 'loginUiProxySecret' in value);
  assert.deepEqual(Object.keys(loginValues).sort(), [
    'loginUiOriginVerifySecret',
    'loginUiProxySecret',
  ]);
  for (const change of fake.world.changes.values())
    for (const value of Object.values(loginValues))
      assert.ok(!JSON.stringify(change.Parameters).includes(value), change.StackName);
  // Readiness: the plan's own origin, nothing else (the issuer is the same host here).
  assert.deepEqual(
    [...new Set(fake.world.readyRequests)],
    [`${CONSOLE}/health/ready`, `${CONSOLE}/.well-known/jwks.json`]
  );
  // The tenant: bootstrapped, then enabled, for the layout's origins.
  assert.equal(fake.world.tenant.phase, 'enabled');
  assert.deepEqual(JSON.parse(fake.world.tenant.layout), {
    issuerOrigin: CONSOLE,
    loginUiOrigin: CONSOLE,
  });
  // The token family id the job recorded is guided.json's, the one the serving manifest names.
  assert.equal(fake.world.tenant.tokenFamilyId, TOKEN_FAMILY_ID);
  assert.deepEqual(JSON.parse(fake.world.tenant.deployment), {
    issuerOrigin: CONSOLE,
    loginUiOrigin: CONSOLE,
    tokenFamilyId: TOKEN_FAMILY_ID,
  });
  // Status reports the console; issue-admin now goes ahead.
  const status = await command(['status', '--name', NAME]);
  assert.equal(status.steps.console, 'complete');
  assert.equal(status.steps.domain, 'route53');
  assert.equal(
    (await command(['issue-admin', '--name', NAME, '--email', 'first@example.test'])).status,
    'issued'
  );
  const ready = await command(['domain-status', '--name', NAME]);
  assert.deepEqual(ready.certificates, { regional: 'ISSUED', global: 'ISSUED' });
  assert.equal(ready.distribution, DISTRIBUTION);
  // A rerun changes nothing: no new change set, record or package.
  const before = [fake.world.changes.size, fake.world.zone.records.length, fake.world.packaged];
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
  assert.deepEqual(
    [fake.world.changes.size, fake.world.zone.records.length, fake.world.packaged],
    before
  );

  // Phase two leaves the console alone: no console change set, the console state unchanged.
  fake.world.admin.enrolled = true;
  await command(['close-admin', '--name', NAME]);
  const consoleBefore = await readFile(
    join(home, '.authrim/aws', NAME, 'console-state.json'),
    'utf8'
  );
  const changesBefore = fake.world.changes.size;
  await command(['finalize', '--name', NAME]);
  assert.deepEqual(
    [...fake.world.changes.values()].slice(changesBefore).map((change) => change.kind),
    ['db', 'workload']
  );
  assert.equal(
    await readFile(join(home, '.authrim/aws', NAME, 'console-state.json'), 'utf8'),
    consoleBefore
  );

  // The generated secrets: never read, so in no file, argv, progress line or error code.
  for (const secret of Object.values(fake.world.secretValues[0])) {
    for (const path of await filesUnder(home))
      assert.ok(!(await readFile(path, 'utf8')).includes(secret), path);
    for (const call of fake.world.calls) assert.ok(!call.args.join(' ').includes(secret));
    assert.ok(!JSON.stringify(progress).includes(secret));
  }
  assert.ok(!fake.world.calls.some((call) => call.action === 'get-secret-value'));
  assert.ok(
    !('OriginVerifySecret' in Object.fromEntries(edge.Parameters.map((p) => [p.ParameterKey])))
  );
});

test('no zone in the account: a manual list, domain-status, and run waiting for the owner', async (t) => {
  const { fake, command, refused, answersPath, read, calls, progress } = await environment(t, {
    zone: false,
  });
  const configured = await command(['configure', '--answers', answersPath]);
  assert.deepEqual(configured.domain, { host: HOST, mode: 'manual' });
  const first = await command(['domain', '--name', NAME]);
  assert.equal(first.status, 'manual');
  assert.deepEqual(first.certificates, {
    regional: 'PENDING_VALIDATION',
    global: 'PENDING_VALIDATION',
  });
  assert.deepEqual(first.records, [
    {
      purpose: 'certificate-validation',
      certificates: ['regional', 'global'],
      name: VALIDATION.name,
      type: 'CNAME',
      value: VALIDATION.value,
    },
  ]);
  assert.deepEqual(await command(['domain-status', '--name', NAME]), {
    status: 'domain-status',
    host: HOST,
    mode: 'manual',
    certificates: { regional: 'PENDING_VALIDATION', global: 'PENDING_VALIDATION' },
    distribution: null,
    resolves: false,
    ready: false,
    hosts: [
      {
        host: HOST,
        roles: ['admin', 'issuer', 'login'],
        mode: 'manual',
        certificates: { regional: 'PENDING_VALIDATION', global: 'PENDING_VALIDATION' },
        distribution: null,
        resolves: false,
        ready: false,
      },
    ],
  });
  // run builds everything that does not need the certificates, then waits for them.
  await refused(['run', '--name', NAME], 'aws_setup_guided_run_timeout');
  const waiting = await read('console-state.json');
  assert.equal(waiting.currentStage, 'certificates');
  assert.equal((await read('state.json')).stages.manifest.status, 'complete');
  assert.equal((await read('state.json')).stages['runtime-bind'], undefined);
  assert.ok(progress.some((line) => line.stage === 'certificates' && line.status === 'waiting'));
  // The owner creates the validation record; run goes on to the console and waits for the host.
  fake.world.externalDns.validation = true;
  assert.deepEqual((await command(['domain-status', '--name', NAME])).certificates, {
    regional: 'ISSUED',
    global: 'ISSUED',
  });
  await refused(['run', '--name', NAME], 'aws_setup_guided_run_timeout');
  assert.equal((await read('console-state.json')).currentStage, 'console-dns');
  const second = await command(['domain', '--name', NAME]);
  assert.deepEqual(second.records.at(-1), {
    purpose: 'console-host',
    name: HOST,
    type: 'CNAME',
    value: DISTRIBUTION,
    note: second.records.at(-1).note,
  });
  // The owner points the host at the distribution: ready, and run completes.
  fake.world.externalDns.host = DISTRIBUTION;
  const ready = await command(['domain-status', '--name', NAME]);
  assert.equal(ready.resolves, true);
  assert.equal(ready.ready, true);
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
  // No zone: the tool never wrote a record.
  assert.equal(calls('route53/change-resource-record-sets').length, 0);
  assert.equal(calls('route53/list-resource-record-sets').length, 0);
});

test('explicit certificate ARNs are used as is: nothing requested, no validation record', async (t) => {
  const regional = `arn:aws:acm:${REGION}:${ACCOUNT}:certificate/abc-123`;
  const global = `arn:aws:acm:us-east-1:${ACCOUNT}:certificate/def-456`;
  const { command, answersPath, read, calls, changeSet } = await environment(
    t,
    {},
    { certificateArn: regional, consoleCertificateArn: global }
  );
  await command(['configure', '--answers', answersPath]);
  const config = await read('config.json');
  assert.equal(config.freshEnvironment.certificateArn, regional);
  assert.equal(config.freshEnvironment.console.certificateArn, global);
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
  assert.equal(calls('acm/request-certificate').length, 0);
  const records = calls('route53/change-resource-record-sets').flatMap(
    (call) => call.input.ChangeBatch.Changes
  );
  assert.deepEqual(
    records.map((change) => change.ResourceRecordSet.Type),
    ['A', 'AAAA', 'A', 'AAAA']
  );
  const workload = Object.fromEntries(
    changeSet('workload')[0].Parameters.map((p) => [p.ParameterKey, p.ParameterValue])
  );
  assert.equal(workload.CertificateArn, regional);
  const edgeParameters = Object.fromEntries(
    changeSet('edge')[0].Parameters.map((p) => [p.ParameterKey, p.ParameterValue])
  );
  assert.equal(edgeParameters.IssuerCertificateArn, global);
});

test('every new stage boundary is a resumable stopping point', async (t) => {
  const { command, answersPath, read, fake } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  const stages = guidedRunStages(await read('config.json'));
  assert.deepEqual(stages.slice(0, 1), ['domain']);
  assert.equal(stages[stages.indexOf('manifest') + 1], 'certificates');
  assert.deepEqual(stages.slice(-18), [
    'console-bind',
    'console-package',
    'console-upload',
    'console',
    'console-static',
    'login-ui-bind',
    'login-ui-package',
    'login-ui-upload',
    'login-ui',
    'login-ui-static',
    'edge',
    'console-dns',
    'hosts-dns',
    'console-ready',
    'tenant-bootstrap',
    'tenant-enable',
    'tenant-ready',
    'address-check',
  ]);
  // The last stage is the end of the sequence (`complete`).
  for (const stage of stages.slice(0, -1).filter((name) => name !== 'complete')) {
    const result = await command(['run', '--name', NAME, '--through', stage]);
    assert.deepEqual(result, { status: 'inProgress', stage, name: NAME }, stage);
    const file = GUIDED_STAGES.includes(stage) ? 'console-state.json' : 'state.json';
    assert.equal((await read(file)).stages[stage].status, 'complete', stage);
  }
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
  assert.equal(fake.world.packaged, 1);
  assert.equal(fake.world.loginPackaged.length, 1);
  // An interruption inside the console stack's execution resumes the same change set.
  assert.equal((await read('console-state.json')).status, 'complete');
});

test('an interrupted console change set resumes; a conflicting record is refused, never changed', async (t) => {
  const { fake, command, refused, answersPath, read, calls } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  fake.world.failOnce = (call) =>
    call.action === 'execute-change-set' && call.input.StackName.includes(`stack/${NAME}-console/`);
  await refused(['run', '--name', NAME], 'aws_setup_access_denied');
  const blocked = await read('console-state.json');
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.currentStage, 'console');
  // Someone else's record at the host: the alias stage stops and leaves it as it is.
  const theirs = {
    Name: `${HOST}.`,
    Type: 'A',
    AliasTarget: {
      HostedZoneId: 'Z2FDTNDATAQYW2',
      DNSName: 'd999999other.cloudfront.net.',
      EvaluateTargetHealth: false,
    },
  };
  fake.world.zone.records.push(theirs);
  await refused(['run', '--name', NAME], 'aws_setup_guided_domain_record_conflict');
  assert.equal((await read('console-state.json')).currentStage, 'console-dns');
  assert.deepEqual(fake.world.zone.records.at(-1), theirs);
  assert.ok(
    !calls('route53/change-resource-record-sets').some((call) =>
      call.input.ChangeBatch.Changes.some((c) => c.ResourceRecordSet.Name === `${HOST}.`)
    )
  );
  // A CNAME at the host clashes with the aliases too.
  fake.world.zone.records.pop();
  fake.world.zone.records.push({
    Name: `${HOST}.`,
    Type: 'CNAME',
    TTL: 300,
    ResourceRecords: [{ Value: 'elsewhere.example.test.' }],
  });
  await refused(['run', '--name', NAME], 'aws_setup_guided_domain_record_conflict');
  fake.world.zone.records.pop();
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
});

test('the alias change is waited for until Route 53 reports it in sync, never sent twice', async (t) => {
  const { fake, command, refused, answersPath, read, calls } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  const aliasChanges = () =>
    calls('route53/change-resource-record-sets').filter((call) =>
      call.input.ChangeBatch.Changes.some((c) => c.ResourceRecordSet.Name === `${HOST}.`)
    );
  // Still PENDING when the run runs out of time: it stops in console-dns, the id kept.
  fake.world.changePending = Number.MAX_SAFE_INTEGER;
  await refused(['run', '--name', NAME], 'aws_setup_guided_run_timeout');
  const waiting = await read('console-state.json');
  assert.equal(waiting.currentStage, 'console-dns');
  assert.equal(waiting.stages['console-dns'].aliasChange.id, '/change/C1');
  assert.equal(waiting.stages['console-ready'], undefined);
  assert.equal(aliasChanges().length, 1);
  assert.ok(calls('route53/get-change').length > 1);
  // Interrupted while asking: the same change is asked about again, nothing is re-sent.
  fake.world.changePending = 2;
  fake.world.failOnce = (call) => call.action === 'get-change';
  await refused(['run', '--name', NAME], 'aws_setup_access_denied');
  assert.equal((await read('console-state.json')).currentStage, 'console-dns');
  const asked = calls('route53/get-change').length;
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
  // Two PENDING answers, then INSYNC; the console was only checked after that.
  assert.equal(calls('route53/get-change').length, asked + 3);
  assert.ok(calls('route53/get-change').every((call) => call.input.Id === '/change/C1'));
  assert.ok(calls('route53/get-change').every((call) => call.profile === 'bootstrap'));
  assert.equal(aliasChanges().length, 1);
  const done = await read('console-state.json');
  assert.deepEqual(
    done.stages['console-dns'].records.map(({ type, state }) => [type, state]),
    [
      ['A', 'created'],
      ['AAAA', 'created'],
      ['A', 'created'],
      ['AAAA', 'created'],
    ]
  );
  assert.equal(done.stages['console-ready'].status, 'complete');
});

test('zoneChangeInSync and ensureZoneRecords against an injected AWS CLI', async () => {
  const answers = [];
  const aws = async (service, action, input) => {
    answers.push([service, action, input]);
    return answers.next.shift();
  };
  answers.next = [
    { ChangeInfo: { Id: '/change/C9', Status: 'PENDING' } },
    { ChangeInfo: { Id: '/change/C9', Status: 'INSYNC' } },
    { ChangeInfo: { Id: '/change/OTHER', Status: 'INSYNC' } },
    { ChangeInfo: { Id: '/change/C9', Status: 'FAILED' } },
    {},
  ];
  assert.equal(await zoneChangeInSync(aws, '/change/C9'), false);
  assert.equal(await zoneChangeInSync(aws, '/change/C9'), true);
  for (let i = 0; i < 3; i += 1)
    await assert.rejects(zoneChangeInSync(aws, '/change/C9'), {
      code: 'aws_setup_guided_domain_response_invalid',
    });
  assert.deepEqual(answers[0], ['route53', 'get-change', { Id: '/change/C9' }]);

  // The id of a sent change is handed over with the record states; none when nothing is sent.
  const domain = { hostedZoneId: ZONE_ID };
  const wanted = [{ purpose: 'console-host', name: HOST, type: 'A', alias: DISTRIBUTION }];
  const seen = [];
  answers.next = [
    { ResourceRecordSets: [] },
    { ChangeInfo: { Id: '/change/C7', Status: 'PENDING' } },
  ];
  const created = await ensureZoneRecords(aws, domain, wanted, 'c', async (id, states) =>
    seen.push([id, states.map((r) => r.state)])
  );
  assert.deepEqual(seen, [['/change/C7', ['created']]]);
  assert.deepEqual(
    created.map((r) => r.state),
    ['created']
  );
  answers.next = [
    {
      ResourceRecordSets: [
        {
          Name: `${HOST}.`,
          Type: 'A',
          AliasTarget: {
            HostedZoneId: 'Z2FDTNDATAQYW2',
            DNSName: `${DISTRIBUTION}.`,
            EvaluateTargetHealth: false,
          },
        },
      ],
    },
  ];
  const present = await ensureZoneRecords(aws, domain, wanted, 'c', async () => seen.push('x'));
  assert.deepEqual(
    present.map((r) => r.state),
    ['present']
  );
  assert.equal(seen.length, 1);
});

test('a validation name already holding another value is refused before any write', async (t) => {
  const { fake, command, refused, answersPath, calls } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  fake.world.zone.records.push({
    Name: `${VALIDATION.name}.`,
    Type: 'CNAME',
    TTL: 300,
    ResourceRecords: [{ Value: '_other.acm-validations.aws.' }],
  });
  await refused(['run', '--name', NAME], 'aws_setup_guided_domain_record_conflict');
  assert.equal(calls('route53/change-resource-record-sets').length, 0);
  assert.equal(calls('cloudformation/create-change-set').length, 0);
});

test('the transport: Route 53 and ACM only inside the scope, CREATE only', async () => {
  const seen = [];
  const aws = createAwsSetupCli(
    { region: REGION, profile: 'bootstrap', scope: { host: HOST, hostedZoneId: ZONE_ID } },
    {
      runProcess: async (_file, args) => {
        seen.push(args);
        return { exitCode: 0, stdout: '{}' };
      },
    }
  );
  const alias = (overrides = {}) => ({
    HostedZoneId: ZONE_ID,
    ChangeBatch: {
      Comment: 'Authrim console host alias',
      Changes: [
        {
          Action: 'CREATE',
          ResourceRecordSet: {
            Name: `${HOST}.`,
            Type: 'A',
            AliasTarget: {
              HostedZoneId: 'Z2FDTNDATAQYW2',
              DNSName: `${DISTRIBUTION}.`,
              EvaluateTargetHealth: false,
            },
          },
          ...overrides,
        },
      ],
    },
  });
  await aws('route53', 'change-resource-record-sets', alias());
  // Whether a change is in sync: its id only, read-only.
  await aws('route53', 'get-change', { Id: '/change/C2682N5HXP0BZ4' });
  for (const bad of [
    { Id: 'C2682N5HXP0BZ4' },
    { Id: '/change/../hostedzone/Z1' },
    { Id: '/change/C1', HostedZoneId: ZONE_ID },
    {},
  ])
    await assert.rejects(aws('route53', 'get-change', bad), {
      code: 'aws_setup_operation_invalid',
    });
  for (const bad of [
    alias({ Action: 'UPSERT' }),
    alias({ Action: 'DELETE' }),
    { ...alias(), HostedZoneId: 'ZOTHERZONE' },
    alias({
      ResourceRecordSet: {
        Name: 'other.example.test.',
        Type: 'A',
        AliasTarget: alias().ChangeBatch.Changes[0].ResourceRecordSet.AliasTarget,
      },
    }),
    alias({
      ResourceRecordSet: {
        Name: `${HOST}.`,
        Type: 'A',
        AliasTarget: {
          HostedZoneId: 'ZELB',
          DNSName: 'x.elb.amazonaws.com.',
          EvaluateTargetHealth: false,
        },
      },
    }),
    alias({
      ResourceRecordSet: {
        Name: `${HOST}.`,
        Type: 'TXT',
        TTL: 300,
        ResourceRecords: [{ Value: '"x"' }],
      },
    }),
  ])
    await assert.rejects(aws('route53', 'change-resource-record-sets', bad), {
      code: 'aws_setup_operation_invalid',
    });
  for (const [action, input] of [
    [
      'request-certificate',
      {
        DomainName: 'other.example.test',
        ValidationMethod: 'DNS',
        IdempotencyToken: 'a',
        Tags: [{ Key: 'authrim:environment', Value: NAME }],
      },
    ],
    [
      'request-certificate',
      {
        DomainName: HOST,
        ValidationMethod: 'EMAIL',
        IdempotencyToken: 'a',
        Tags: [{ Key: 'authrim:environment', Value: NAME }],
      },
    ],
    [
      'describe-certificate',
      { CertificateArn: `arn:aws:acm:us-east-1:${ACCOUNT}:certificate/abc` },
    ],
  ])
    await assert.rejects(aws('acm', action, input), { code: 'aws_setup_operation_invalid' });
  await assert.rejects(
    aws('route53', 'list-hosted-zones-by-name', { DNSName: 'other.test', MaxItems: '2' }),
    { code: 'aws_setup_operation_invalid' }
  );
  // Without a scope no Route 53 or ACM call is possible at all.
  const plain = createAwsSetupCli(
    { region: REGION, profile: 'bootstrap' },
    { runProcess: async () => ({ exitCode: 0, stdout: '{}' }) }
  );
  await assert.rejects(
    plain('route53', 'list-hosted-zones-by-name', { DNSName: HOST, MaxItems: '2' }),
    { code: 'aws_setup_operation_invalid' }
  );
  // One page only when listing records.
  await aws('route53', 'list-resource-record-sets', {
    HostedZoneId: ZONE_ID,
    StartRecordName: HOST,
    MaxItems: '20',
  });
  assert.ok(seen.at(-1).includes('--no-paginate'));
});

test('the origin-verify secret is its own secret; an interrupted configure reads the value back', async (t) => {
  const { fake, command, refused, answersPath, read, home } = await environment(t);
  // The input secret is created but its response is lost: configure stops before the second one.
  fake.world.loseCreate = (input) => input.Name === `${NAME}-db-input`;
  await refused(['configure', '--answers', answersPath], 'aws_setup_request_failed');
  fake.world.loseCreate = undefined;
  const configured = await command(['configure', '--answers', answersPath]);
  // The second and third secrets got the values of the first, read back once from its pinned
  // version in memory.
  assert.deepEqual(fake.world.secretReads, [configured.inputSecret.arn]);
  const [seed, verify, loginUi] = fake.world.secretValues;
  assert.deepEqual(verify, { awsAdminIngressVerifySecret: seed.awsAdminIngressVerifySecret });
  assert.deepEqual(loginUi, {
    loginUiProxySecret: seed.awsLoginUiProxySecret,
    loginUiOriginVerifySecret: seed.awsLoginUiOriginVerifySecret,
  });
  assert.equal(
    configured.loginUiSecret.arn,
    `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:${NAME}-login-ui-secret-AbCdEf`
  );
  // The input secret holds the job's keys, the login UI's two generated values included.
  assert.deepEqual(Object.keys(seed).sort(), [
    'awsAdminIngressVerifySecret',
    'awsFlowRuntimeHmacSecret',
    'awsLoginUiOriginVerifySecret',
    'awsLoginUiProxySecret',
    'awsLookupReadKeys',
  ]);
  const config = await read('config.json');
  assert.equal(
    config.freshEnvironment.console.originVerifySecretArn,
    `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:${NAME}-console-origin-verify-AbCdEf`
  );
  assert.equal(
    configured.originVerifySecret.arn,
    config.freshEnvironment.console.originVerifySecretArn
  );
  // No value is on disk or in any argv.
  for (const path of await filesUnder(home)) {
    const text = await readFile(path, 'utf8');
    for (const key of [
      'awsAdminIngressVerifySecret',
      'awsFlowRuntimeHmacSecret',
      'awsLoginUiProxySecret',
      'awsLoginUiOriginVerifySecret',
    ])
      assert.ok(!text.includes(seed[key]), `${path} ${key}`);
  }
  for (const call of fake.world.calls)
    for (const key of [
      'awsAdminIngressVerifySecret',
      'awsLoginUiProxySecret',
      'awsLoginUiOriginVerifySecret',
    ])
      assert.ok(!call.args.join(' ').includes(seed[key]), key);
  // The console and edge stacks only ever name the origin-verify secret.
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
  const consoleStack = [...fake.world.changes.values()].find((change) => change.kind === 'console');
  const edgeStack = [...fake.world.changes.values()].find((change) => change.kind === 'edge');
  const parameters = Object.fromEntries(
    edgeStack.Parameters.map((p) => [p.ParameterKey, p.ParameterValue])
  );
  assert.equal(
    parameters.OriginVerifySecretArn,
    config.freshEnvironment.console.originVerifySecretArn
  );
  assert.ok(!JSON.stringify(edgeStack.Parameters).includes(config.freshEnvironment.inputSecretArn));
  const roles = [...fake.world.changes.values()].find((change) => change.kind === 'console-roles');
  assert.ok(!JSON.stringify(roles.Parameters).includes(config.freshEnvironment.inputSecretArn));
  assert.ok(
    !JSON.stringify(consoleStack.Parameters).includes(config.freshEnvironment.inputSecretArn)
  );
  // The login UI stacks and the edge name the login UI secret only, never the input secret.
  for (const kind of ['login', 'login-roles', 'edge']) {
    const change = [...fake.world.changes.values()].find((item) => item.kind === kind);
    assert.ok(!JSON.stringify(change.Parameters).includes(config.freshEnvironment.inputSecretArn));
  }
  assert.equal(parameters.LoginOriginVerifySecretArn, configured.loginUiSecret.arn);
});

test('the login UI secret is created once; a foreign secret at its name is refused', async (t) => {
  const { fake, refused, answersPath } = await environment(t);
  fake.world.secrets.set(`${NAME}-login-ui-secret`, {
    ARN: `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:${NAME}-login-ui-secret-ZzZzZz`,
    Name: `${NAME}-login-ui-secret`,
    version: '99999999-9999-4999-8999-999999999999',
  });
  await refused(
    ['configure', '--answers', answersPath],
    'aws_setup_guided_login_ui_secret_conflict'
  );
});

test('the login UI package is pinned at configure; a changed copy cannot deploy', async (t) => {
  const { fake, command, refused, answersPath, read, directory } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  const pin = (await read('config.json')).freshEnvironment.loginUi.package;
  fake.world.loginBuild = 'login rebuilt';
  await command(['configure', '--answers', answersPath]);
  assert.equal(fake.world.loginPackaged.length, 1);
  assert.deepEqual((await read('config.json')).freshEnvironment.loginUi.package, pin);
  await command(['run', '--name', NAME, '--through', 'login-ui-package']);
  const zip = join(directory, 'console-state.json.assets', `login-ui-${pin.sha256}.zip`);
  await chmod(zip, 0o600);
  await writeFile(zip, 'tampered');
  await refused(['run', '--name', NAME], 'aws_setup_guided_login_ui_package_changed');
  assert.equal((await read('console-state.json')).currentStage, 'login-ui-upload');
  await refused(
    ['configure', '--answers', answersPath],
    'aws_setup_guided_login_ui_package_changed'
  );
  await writeFile(zip, 'login');
  await command(['run', '--name', NAME, '--through', 'login-ui']);
  // A static file changed before the static stage is refused there.
  const staticFile = join(
    directory,
    'console-state.json.assets',
    `login-ui-static-${pin.staticFilesSha256}`,
    '_authrim_login/immutable/entry/app.js'
  );
  await chmod(staticFile, 0o600);
  await writeFile(staticFile, 'changed');
  await refused(['run', '--name', NAME], 'aws_setup_guided_login_ui_package_changed');
  assert.equal((await read('console-state.json')).currentStage, 'login-ui-static');
  await writeFile(staticFile, 'app login');
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
});

test('a foreign secret at the origin-verify name is refused', async (t) => {
  const { fake, refused, answersPath } = await environment(t);
  fake.world.secrets.set(`${NAME}-console-origin-verify`, {
    ARN: `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:${NAME}-console-origin-verify-ZzZzZz`,
    Name: `${NAME}-console-origin-verify`,
    version: '99999999-9999-4999-8999-999999999999',
  });
  await refused(
    ['configure', '--answers', answersPath],
    'aws_setup_guided_origin_verify_secret_conflict'
  );
});

test('the console package is pinned at configure; a rebuild or a changed copy cannot deploy', async (t) => {
  const { fake, command, refused, answersPath, read, directory } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  const pin = (await read('config.json')).freshEnvironment.console.package;
  // A rebuild of the console after configure: configure again keeps the pinned copy.
  fake.world.consoleBuild = 'console rebuilt';
  await command(['configure', '--answers', answersPath]);
  assert.equal(fake.world.packaged, 1);
  assert.deepEqual((await read('config.json')).freshEnvironment.console.package, pin);
  await command(['run', '--name', NAME, '--through', 'console-package']);
  // The private copy changes after planning: every console stage that reads it refuses.
  const zip = join(directory, 'console-state.json.assets', `admin-console-${pin.sha256}.zip`);
  await chmod(zip, 0o600);
  await writeFile(zip, 'tampered');
  await refused(['run', '--name', NAME], 'aws_setup_guided_console_package_changed');
  assert.equal((await read('console-state.json')).currentStage, 'console-upload');
  await refused(
    ['configure', '--answers', answersPath],
    'aws_setup_guided_console_package_changed'
  );
  // Put back exactly: the run goes on with the pinned bytes.
  await writeFile(zip, 'console');
  await command(['run', '--name', NAME, '--through', 'console']);
  // A static file changed after the stack exists is refused when the run resumes.
  const staticFile = join(
    directory,
    'console-state.json.assets',
    `admin-console-static-${pin.staticFilesSha256}`,
    '_authrim_admin/immutable/app.css'
  );
  await writeFile(staticFile, 'changed');
  await refused(['run', '--name', NAME], 'aws_setup_guided_console_package_changed');
  assert.equal((await read('console-state.json')).currentStage, 'console-static');
  assert.equal(
    fake.world.calls.filter((call) => call.action === 'put-object' && call.input.Bucket === BUCKET)
      .length,
    0
  );
  await writeFile(staticFile, 'css');
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
  // The plan's pins are in the plan (through the config), so finalize's plan-2 keeps them.
  assert.deepEqual((await read('plan.json')).config.freshEnvironment.console.package, pin);
});

test('certificates: one issued and one validating keeps waiting; a failed one stops', async (t) => {
  for (const [regional, global] of [
    ['ISSUED', 'PENDING_VALIDATION'],
    ['PENDING_VALIDATION', 'ISSUED'],
  ]) {
    const { fake, command, refused, answersPath, read } = await environment(t, { zone: false });
    await command(['configure', '--answers', answersPath]);
    fake.world.certificateStatus = (found) => (found.region === 'us-east-1' ? global : regional);
    await refused(['run', '--name', NAME], 'aws_setup_guided_run_timeout');
    const waiting = await read('console-state.json');
    assert.equal(waiting.currentStage, 'certificates', `${regional}/${global}`);
    assert.notEqual(waiting.status, 'blocked');
    fake.world.certificateStatus = () => 'ISSUED';
    await refused(['run', '--name', NAME], 'aws_setup_guided_run_timeout');
    assert.equal((await read('console-state.json')).currentStage, 'console-dns');
  }
  const { fake, command, refused, answersPath } = await environment(t, { zone: false });
  await command(['configure', '--answers', answersPath]);
  fake.world.certificateStatus = (found) => (found.region === 'us-east-1' ? 'FAILED' : 'ISSUED');
  await refused(['run', '--name', NAME], 'aws_setup_guided_domain_certificate_not_issuable');
});

test('an unanswered certificate request: re-sent within the window, looked up after it', async (t) => {
  // Within the window: the same token, the same certificate.
  {
    const { fake, command, refused, answersPath, calls } = await environment(t);
    let lose = true;
    fake.world.loseCertificate = (region) => region === 'us-east-1' && lose && !(lose = false);
    await refused(['configure', '--answers', answersPath], 'aws_setup_request_failed');
    await command(['configure', '--answers', answersPath]);
    const global = calls('acm/request-certificate').filter((call) =>
      call.args.includes('us-east-1')
    );
    assert.equal(global.length, 2);
    assert.equal(global[0].input.IdempotencyToken, global[1].input.IdempotencyToken);
    assert.equal(
      [...fake.world.certificates.values()].filter((c) => c.region === 'us-east-1').length,
      1
    );
    assert.equal(calls('acm/list-certificates').length, 0);
  }
  // After the window: no re-send; the certificate is found by its tags and adopted.
  {
    const { fake, command, refused, answersPath, calls, read, advance } = await environment(t);
    let lose = true;
    fake.world.loseCertificate = (region) => region === 'us-east-1' && lose && !(lose = false);
    await refused(['configure', '--answers', answersPath], 'aws_setup_request_failed');
    // Someone else's certificate for the same host, and one of another environment.
    fake.world.certificates.set(`arn:aws:acm:us-east-1:${ACCOUNT}:certificate/ffff-1`, {
      arn: `arn:aws:acm:us-east-1:${ACCOUNT}:certificate/ffff-1`,
      region: 'us-east-1',
      host: HOST,
      tags: [{ Key: 'authrim:environment', Value: 'other-env' }],
    });
    advance(46 * 60 * 1000);
    await command(['configure', '--answers', answersPath]);
    const requests = calls('acm/request-certificate').filter((call) =>
      call.args.includes('us-east-1')
    );
    assert.equal(requests.length, 1);
    const ours = [...fake.world.certificates.values()].find(
      (c) => c.region === 'us-east-1' && c.token === requests[0].input.IdempotencyToken
    );
    assert.equal((await read('config.json')).freshEnvironment.console.certificateArn, ours.arn);
    assert.ok(calls('acm/list-tags-for-certificate').length >= 2);
  }
  // After the window with nothing to adopt: stop for a person to check, never a blind re-send.
  {
    const { fake, refused, answersPath, calls, advance } = await environment(t);
    fake.world.loseCertificate = (region) => {
      if (region !== 'us-east-1') return false;
      // The request never reached ACM.
      for (const [arn, c] of fake.world.certificates)
        if (c.region === region) fake.world.certificates.delete(arn);
      return true;
    };
    await refused(['configure', '--answers', answersPath], 'aws_setup_request_failed');
    fake.world.loseCertificate = undefined;
    advance(46 * 60 * 1000);
    await refused(
      ['configure', '--answers', answersPath],
      'aws_setup_guided_domain_certificate_request_unresolved'
    );
    assert.equal(
      calls('acm/request-certificate').filter((call) => call.args.includes('us-east-1')).length,
      1
    );
  }
});

test('derive --console-host: automatic with the zone, manual without, read-only', async (t) => {
  const zoned = await environment(t);
  const base = ['derive', '--bootstrap-profile', 'bootstrap', '--region', REGION];
  const plain = await zoned.command(base);
  assert.equal(plain.dns, undefined);
  const automatic = await zoned.command([...base, '--console-host', HOST]);
  assert.equal(automatic.dns, 'automatic');
  assert.deepEqual(automatic.hostedZone, { id: ZONE_ID, name: 'example.test' });
  assert.equal(automatic.accountId, ACCOUNT);
  const bare = await environment(t, { zone: false });
  const manual = await bare.command([...base, '--console-host', HOST]);
  assert.equal(manual.dns, 'manual');
  assert.equal(manual.hostedZone, undefined);
  for (const host of ['Console.Example.Test', 'console.example.test:443', 'localhost', 'x.test.'])
    await zoned.refused([...base, '--console-host', host], 'aws_setup_guided_arguments_invalid');
  // Nothing written, nothing changed in AWS.
  for (const env of [zoned, bare]) {
    assert.deepEqual(
      await readdir(env.home).then((names) => names.filter((n) => n !== 'answers.json')),
      []
    );
    assert.ok(
      env.fake.world.calls.every((call) =>
        [
          'get-caller-identity',
          'get-role',
          'get-user',
          'describe-managed-prefix-lists',
          'list-hosted-zones-by-name',
        ].includes(call.action)
      ),
      JSON.stringify(env.fake.world.calls.map((call) => call.action))
    );
  }
});

test('create-secret: the value on the child stdin only, through the real process runner', async (t) => {
  const bin = await mkdtemp(join(tmpdir(), 'authrim-aws-stub-'));
  t.after(() => rm(bin, { recursive: true, force: true }));
  // A stand-in `aws` that reports what it received: argv and stdin.
  await writeFile(
    join(bin, 'aws'),
    `#!${process.execPath}\nlet input='';process.stdin.on('data',(d)=>{input+=d});process.stdin.on('end',()=>{process.stdout.write(JSON.stringify({argv:process.argv.slice(2),input}))});\n`,
    { mode: 0o700 }
  );
  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous}`;
  t.after(() => {
    process.env.PATH = previous;
  });
  const aws = createAwsSetupCli({ region: REGION, profile: 'bootstrap' });
  const value = JSON.stringify({ awsAdminIngressVerifySecret: 'V'.repeat(43) });
  const echoed = await aws(
    'secretsmanager',
    'create-secret',
    { Name: 'x', ClientRequestToken: '22222222-2222-4222-8222-222222222222', Description: 'd' },
    { secretValue: value }
  );
  assert.equal(echoed.input, value);
  assert.ok(!echoed.argv.join(' ').includes('V'.repeat(43)));
  assert.equal(echoed.argv[echoed.argv.indexOf('--secret-string') + 1], 'file:///dev/stdin');
  // Every other operation gets an empty, closed stdin.
  const other = await aws('sts', 'get-caller-identity');
  assert.equal(other.input, '');
  // No other operation may carry a value, and create-secret takes no file.
  await assert.rejects(aws('sts', 'get-caller-identity', {}, { secretValue: value }), {
    code: 'aws_setup_operation_invalid',
  });
  await assert.rejects(
    aws(
      'secretsmanager',
      'create-secret',
      { Name: 'x', ClientRequestToken: '22222222-2222-4222-8222-222222222222', Description: 'd' },
      { secret: '/tmp/s.json' }
    ),
    { code: 'aws_setup_operation_invalid' }
  );
  // get-secret-value: the guided input secret's pinned version only.
  for (const input of [
    { SecretId: `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:${NAME}-db-input-AbCdEf` },
    {
      SecretId: `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:${NAME}-console-origin-verify-AbCdEf`,
      VersionId: '22222222-2222-4222-8222-222222222222',
    },
    {
      SecretId: `arn:aws:secretsmanager:us-east-1:${ACCOUNT}:secret:${NAME}-db-input-AbCdEf`,
      VersionId: '22222222-2222-4222-8222-222222222222',
    },
  ])
    await assert.rejects(aws('secretsmanager', 'get-secret-value', input), {
      code: 'aws_setup_operation_invalid',
    });
});

test('separate issuer and login hosts: certificates, the edge, the login UI, every host pointed', async (t) => {
  const ISSUER = 'auth.example.test';
  const LOGIN = 'access.example.test';
  const { fake, command, answersPath, read, calls, changeSet } = await environment(
    t,
    {},
    { issuerOrigin: `https://${ISSUER}`, loginUiOrigin: `https://${LOGIN}` }
  );
  const configured = await command(['configure', '--answers', answersPath]);
  assert.deepEqual(configured.hosts, [
    { host: HOST, roles: ['admin'], mode: 'route53', hostedZoneId: ZONE_ID },
    { host: ISSUER, roles: ['issuer'], mode: 'route53', hostedZoneId: ZONE_ID },
    { host: LOGIN, roles: ['login'], mode: 'route53', hostedZoneId: ZONE_ID },
  ]);
  // Two certificates per host: the login host's regional one is its domain on the serving API.
  const requested = calls('acm/request-certificate').map((call) => [
    call.input.DomainName,
    call.args[call.args.indexOf('--region') + 1],
  ]);
  assert.deepEqual(requested, [
    [HOST, REGION],
    [HOST, 'us-east-1'],
    [ISSUER, REGION],
    [ISSUER, 'us-east-1'],
    [LOGIN, REGION],
    [LOGIN, 'us-east-1'],
  ]);
  const config = await read('config.json');
  const { oidc } = config.freshEnvironment;
  assert.equal(config.freshEnvironment.certificateArn, oidc.certificates.issuer.regional);
  assert.equal(config.freshEnvironment.console.certificateArn, oidc.certificates.admin.global);
  assert.deepEqual(Object.keys(oidc.certificates.login).sort(), ['global', 'regional']);
  // The login UI is built for this layout: the issuer elsewhere, the API on the login host.
  assert.deepEqual(fake.world.loginPackaged, [
    {
      PUBLIC_LOGIN_UI_CLIENT_ID: 'login-ui',
      PUBLIC_AUTHRIM_ISSUER: `https://${ISSUER}`,
      PUBLIC_API_BASE_URL: `https://${LOGIN}`,
    },
  ]);
  // configure again: nothing new requested.
  await command(['configure', '--answers', answersPath]);
  assert.equal(calls('acm/request-certificate').length, 6);

  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
  // The workload serves the issuer host and the console host, and reads its keys through KMS.
  const workload = Object.fromEntries(
    changeSet('workload')[0].Parameters.map((p) => [p.ParameterKey, p.ParameterValue])
  );
  assert.equal(workload.IssuerHost, ISSUER);
  assert.equal(workload.CertificateArn, oidc.certificates.issuer.regional);
  assert.equal(workload.AdminHost, HOST);
  assert.equal(workload.AdminCertificateArn, oidc.certificates.admin.regional);
  // ... and the login host, whose distribution forwards the login UI's API paths there.
  assert.equal(workload.LoginHost, LOGIN);
  assert.equal(workload.LoginCertificateArn, oidc.certificates.login.regional);
  assert.match(workload.SigningKeyKmsKeyArn, /^arn:aws:kms:/u);
  assert.equal(workload.KmsEndpointSecurityGroupId, 'sg-kms');
  // The workload service role's rights for them: the console host's domain through the admin
  // task roles stack, the KMS endpoint group's ingress through the bootstrap roles stack.
  assert.equal(fake.parameters(`${NAME}-bootstrap-task`).AdminHost, HOST);
  assert.equal(fake.parameters(`${NAME}-bootstrap-task`).LoginHost, LOGIN);
  assert.equal(fake.parameters(`${NAME}-bootstrap`).KmsEndpointSecurityGroupId, 'sg-kms');
  assert.match(
    fake.parameters(`${NAME}-bootstrap`).DbBootstrapSigningKeyKmsKeyArn,
    /^arn:aws:kms:/u
  );
  const edge = Object.fromEntries(
    changeSet('edge')[0].Parameters.map((p) => [p.ParameterKey, p.ParameterValue])
  );
  assert.deepEqual(
    {
      IssuerHost: edge.IssuerHost,
      LoginHost: edge.LoginHost,
      AdminHost: edge.AdminHost,
      IssuerCertificateArn: edge.IssuerCertificateArn,
      AdminCertificateArn: edge.AdminCertificateArn,
      LoginCertificateArn: edge.LoginCertificateArn,
      AdminApiDomainName: edge.AdminApiDomainName,
      LoginApiDomainName: edge.LoginApiDomainName,
      LoginOriginDomainName: edge.LoginOriginDomainName,
    },
    {
      IssuerHost: ISSUER,
      LoginHost: LOGIN,
      AdminHost: HOST,
      IssuerCertificateArn: oidc.certificates.issuer.global,
      AdminCertificateArn: oidc.certificates.admin.global,
      LoginCertificateArn: oidc.certificates.login.global,
      AdminApiDomainName: `d-admin1.execute-api.${REGION}.amazonaws.com`,
      LoginApiDomainName: `d-login1.execute-api.${REGION}.amazonaws.com`,
      LoginOriginDomainName: `loginapi.execute-api.${REGION}.amazonaws.com`,
    }
  );
  // The login UI is told its own host, the issuer's origin elsewhere.
  const login = Object.fromEntries(
    changeSet('login')[0].Parameters.map((p) => [p.ParameterKey, p.ParameterValue])
  );
  assert.equal(login.LoginHost, LOGIN);
  assert.equal(login.IssuerOrigin, `https://${ISSUER}`);
  // Each host's aliases go to its own distribution, the login host's included.
  const aliases = fake.world.zone.records
    .filter((record) => record.Type === 'A')
    .map((record) => [record.Name, record.AliasTarget.DNSName]);
  assert.deepEqual(aliases, [
    [`${HOST}.`, `${ADMIN_DISTRIBUTION}.`],
    [`${ISSUER}.`, `${DISTRIBUTION}.`],
    [`*.${ISSUER}.`, `${TENANT_DISTRIBUTION}.`],
    [`${LOGIN}.`, `${LOGIN_DISTRIBUTION}.`],
  ]);
  const state = await read('console-state.json');
  assert.equal(state.stages.edge.pending, undefined);
  assert.deepEqual(
    state.stages['hosts-dns'].hosts.map((item) => [item.host, item.distribution]),
    [
      [ISSUER, DISTRIBUTION],
      [LOGIN, LOGIN_DISTRIBUTION],
    ]
  );
  // The tenant is checked on the issuer host only.
  assert.deepEqual(
    [...new Set(fake.world.readyRequests)],
    [
      `${CONSOLE}/health/ready`,
      `https://${ISSUER}/health/ready`,
      `https://${ISSUER}/.well-known/jwks.json`,
    ]
  );
  // Then the addresses of all three hosts, each with the paths of its own roles.
  const asked = fake.world.addressRequests;
  assert.deepEqual([...new Set(asked.map((url) => new URL(url).hostname))].sort(), [
    LOGIN,
    ISSUER,
    HOST,
  ]);
  assert.deepEqual(
    asked.filter((url) => new URL(url).hostname === HOST),
    [`${CONSOLE}/admin`]
  );
  assert.ok(asked.includes(`https://${ISSUER}/login`));
  assert.ok(asked.includes(`https://${LOGIN}/discover`));
  assert.ok(asked.includes(`https://${LOGIN}/discover?invite_token=address-check`));
  // The API paths the login host forwards are asked for there too, the issuer's own are not.
  assert.ok(asked.includes(`https://${LOGIN}/authorize`));
  assert.ok(!asked.includes(`https://${LOGIN}/userinfo`));
  assert.equal(state.stages['address-check'].checked, asked.length);
  const status = await command(['status', '--name', NAME]);
  assert.equal(status.steps.tenant, 'complete');
  assert.equal(status.steps.loginHost, undefined);
  const domainStatus = await command(['domain-status', '--name', NAME]);
  assert.deepEqual(
    domainStatus.hosts.map((item) => [item.host, item.distribution, item.pending]),
    [
      [HOST, ADMIN_DISTRIBUTION, undefined],
      [ISSUER, DISTRIBUTION, undefined],
      [LOGIN, LOGIN_DISTRIBUTION, undefined],
    ]
  );
  // Every Route 53 and ACM call stayed inside its own host's scope.
  for (const call of fake.world.calls.filter((c) => c.service === 'acm'))
    if (call.input.DomainName) assert.ok([HOST, ISSUER, LOGIN].includes(call.input.DomainName));
});

test('the login UI on the console host, the issuer apart: two hosts, one login distribution for both UIs', async (t) => {
  const ISSUER = 'auth.example.test';
  const { fake, command, answersPath, read, calls, changeSet } = await environment(
    t,
    {},
    { issuerOrigin: `https://${ISSUER}`, loginUiOrigin: CONSOLE }
  );
  const configured = await command(['configure', '--answers', answersPath]);
  assert.deepEqual(configured.hosts, [
    { host: HOST, roles: ['admin', 'login'], mode: 'route53', hostedZoneId: ZONE_ID },
    { host: ISSUER, roles: ['issuer'], mode: 'route53', hostedZoneId: ZONE_ID },
  ]);
  assert.deepEqual(
    calls('acm/request-certificate').map((call) => call.input.DomainName),
    [HOST, HOST, ISSUER, ISSUER]
  );
  const { oidc } = (await read('config.json')).freshEnvironment;
  assert.deepEqual(Object.keys(oidc.certificates).sort(), ['admin', 'issuer']);
  // The login UI calls the API on its own host, which the console shares.
  assert.deepEqual(fake.world.loginPackaged, [
    {
      PUBLIC_LOGIN_UI_CLIENT_ID: 'login-ui',
      PUBLIC_AUTHRIM_ISSUER: `https://${ISSUER}`,
      PUBLIC_API_BASE_URL: CONSOLE,
    },
  ]);

  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
  const parameters = (kind) =>
    Object.fromEntries(
      changeSet(kind)[0].Parameters.map((p) => [p.ParameterKey, p.ParameterValue])
    );
  // One custom domain for the shared host on the serving API: the console host's.
  const workload = parameters('workload');
  assert.equal(workload.IssuerHost, ISSUER);
  assert.equal(workload.AdminHost, HOST);
  assert.equal(workload.AdminCertificateArn, oidc.certificates.admin.regional);
  assert.ok(!workload.LoginHost);
  assert.ok(!workload.LoginCertificateArn);
  assert.equal(fake.parameters(`${NAME}-bootstrap-task`).AdminHost, HOST);
  assert.ok(!fake.parameters(`${NAME}-bootstrap-task`).LoginHost);
  // The login distribution's slot carries the console host's certificate and custom domain.
  const edge = parameters('edge');
  assert.equal(edge.IssuerHost, ISSUER);
  assert.equal(edge.LoginHost, HOST);
  assert.equal(edge.AdminHost, HOST);
  assert.equal(edge.LoginCertificateArn, oidc.certificates.admin.global);
  assert.equal(edge.LoginApiDomainName, `d-admin1.execute-api.${REGION}.amazonaws.com`);
  const login = parameters('login');
  assert.equal(login.LoginHost, HOST);
  assert.equal(login.IssuerOrigin, `https://${ISSUER}`);
  const aliases = fake.world.zone.records
    .filter((record) => record.Type === 'A')
    .map((record) => [record.Name, record.AliasTarget.DNSName]);
  assert.deepEqual(aliases, [
    [`${HOST}.`, `${LOGIN_DISTRIBUTION}.`],
    [`${ISSUER}.`, `${DISTRIBUTION}.`],
    [`*.${ISSUER}.`, `${TENANT_DISTRIBUTION}.`],
  ]);
  assert.deepEqual(
    [...new Set(fake.world.readyRequests)],
    [
      `${CONSOLE}/health/ready`,
      `https://${ISSUER}/health/ready`,
      `https://${ISSUER}/.well-known/jwks.json`,
    ]
  );
  const domainStatus = await command(['domain-status', '--name', NAME]);
  assert.deepEqual(
    domainStatus.hosts.map((item) => [item.host, item.distribution, item.pending]),
    [
      [HOST, LOGIN_DISTRIBUTION, undefined],
      [ISSUER, DISTRIBUTION, undefined],
    ]
  );
});

test('a console host of its own needs the admin task roles stack, which carries its domain right', async (t) => {
  const ISSUER = 'auth.example.test';
  const { fake, command, refused, answersPath, directory, read } = await environment(
    t,
    {},
    { issuerOrigin: `https://${ISSUER}` }
  );
  await command(['configure', '--answers', answersPath]);
  // The configuration an older setup wrote: no admin task roles stack.
  const config = await read('config.json');
  const { adminTaskRoles: _roles, ...stacks } = config.stacks;
  await writeGuidedFile(join(directory, 'config.json'), { ...config, stacks });
  const changes = fake.world.changes.size;
  await refused(['run', '--name', NAME], 'aws_setup_config_invalid');
  // Refused before any AWS change.
  assert.equal(fake.world.changes.size, changes);
});

test('the tenant: bootstrap and enable are resumable, readiness waits', async (t) => {
  const { fake, command, refused, answersPath, read } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  // The bootstrap refuses: the run stops there, the console already answers.
  fake.world.tenantRefusal = { 'tenant-bootstrap': 'aws_tenant_bootstrap_incomplete' };
  await refused(['run', '--name', NAME], 'aws_tenant_bootstrap_incomplete');
  const blocked = await read('console-state.json');
  assert.equal(blocked.currentStage, 'tenant-bootstrap');
  assert.equal(blocked.status, 'blocked');
  let status = await command(['status', '--name', NAME]);
  assert.equal(status.steps.console, 'complete');
  assert.equal(status.steps.tenant, 'blocked');
  // The administrator's link does not wait for the tenant.
  assert.equal(
    (await command(['issue-admin', '--name', NAME, '--email', 'first@example.test'])).status,
    'issued'
  );
  fake.world.tenantRefusal = undefined;
  // Enabled, but the key set holds an encryption key: tenant-ready keeps waiting.
  fake.world.jwks = { keys: [{ kty: 'RSA', kid: 'enc-1', use: 'enc' }] };
  await refused(['run', '--name', NAME], 'aws_setup_guided_run_timeout');
  const waiting = await read('console-state.json');
  assert.equal(waiting.currentStage, 'tenant-ready');
  assert.equal(waiting.stages['tenant-enable'].status, 'complete');
  status = await command(['status', '--name', NAME]);
  assert.equal(status.steps.tenant, 'inProgress');
  // An empty key set waits too.
  fake.world.jwks = { keys: [] };
  await refused(['run', '--name', NAME], 'aws_setup_guided_run_timeout');
  fake.world.jwks = { keys: [{ kty: 'EC', kid: 'sig-1', use: 'sig' }] };
  const calls = fake.world.tenant.calls.length;
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
  // Resumed at tenant-ready: no bootstrap or enable sent again.
  assert.deepEqual(fake.world.tenant.calls.slice(calls), []);
  assert.equal((await command(['status', '--name', NAME])).steps.tenant, 'complete');
  // A later run asks nothing of the tenant.
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
  assert.equal(fake.world.tenant.calls.length, calls);
  // finalize never runs the tenant stages again.
  fake.world.admin.enrolled = true;
  await command(['close-admin', '--name', NAME]);
  await command(['finalize', '--name', NAME]);
  assert.equal(fake.world.tenant.calls.length, calls);
});

test('the public addresses: all as declared completes, a wrong one blocks with its address, 5xx waits', async (t) => {
  const { fake, command, refused, answersPath, read } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  await command(['run', '--name', NAME, '--through', 'tenant-ready']);
  assert.deepEqual(fake.world.addressRequests, []);
  const blockedAt = async (addressStatus, addresses) => {
    fake.world.addressStatus = addressStatus;
    await assert.rejects(command(['run', '--name', NAME]), (error) => {
      assert.equal(error.code, 'aws_setup_guided_address_mismatch');
      assert.deepEqual(error.addresses, addresses);
      return true;
    });
    const state = await read('console-state.json');
    assert.equal(state.status, 'blocked');
    assert.equal(state.code, 'aws_setup_guided_address_mismatch');
    assert.equal(state.currentStage, 'address-check');
    assert.deepEqual(state.stages['address-check'].mismatches, addresses);
    assert.notEqual(state.stages['address-check'].status, 'complete');
    assert.equal((await command(['status', '--name', NAME])).steps.tenant, 'blocked');
  };
  // A served page that is not there, and one the static origin refuses.
  await blockedAt(
    (url) => ({ '/login': 404, '/signup': 403 })[new URL(url).pathname],
    [
      { url: `${CONSOLE}/login`, expected: 'served', statusCode: 404 },
      { url: `${CONSOLE}/signup`, expected: 'served', statusCode: 403 },
    ]
  );
  // A page declared refused that answers.
  await blockedAt(
    (url) => (url.endsWith('/discover') ? 200 : undefined),
    [{ url: `${CONSOLE}/discover`, expected: 'refused', statusCode: 200 }]
  );
  // An origin that is not up yet: waited for, with the address it waits for on record.
  for (const statusCode of [0, 503]) {
    fake.world.addressStatus = (url) => (url.endsWith('/authorize') ? statusCode : undefined);
    const waitingFor = { url: `${CONSOLE}/authorize`, expected: 'served', statusCode };
    // The refusal names the address the run was still waiting for.
    await assert.rejects(command(['run', '--name', NAME]), (error) => {
      assert.equal(error.code, 'aws_setup_guided_run_timeout');
      assert.deepEqual(error.addresses, [{ ...waitingFor, waiting: true }]);
      return true;
    });
    const waiting = await read('console-state.json');
    assert.equal(waiting.currentStage, 'address-check');
    assert.equal(waiting.status, 'inProgress');
    assert.deepEqual(waiting.stages['address-check'], { waitingFor });
  }
  fake.world.addressStatus = undefined;
  fake.world.addressRequests.length = 0;
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
  const state = await read('console-state.json');
  // Only the count stays, nothing of the earlier observations.
  assert.deepEqual(state.stages['address-check'], {
    checked: fake.world.addressRequests.length,
    status: 'complete',
  });
  assert.ok(fake.world.addressRequests.length > 25);
  assert.equal(
    new Set(fake.world.addressRequests).size,
    fake.world.addressRequests.length,
    'each address once'
  );
  // Complete: a later run asks nothing again.
  fake.world.addressRequests.length = 0;
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
  assert.deepEqual(fake.world.addressRequests, []);
});

test('an environment finished before the address check existed stays complete; its next run checks', async (t) => {
  const { fake, command, answersPath, read, directory } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  await command(['run', '--name', NAME]);
  const { 'address-check': _check, ...stages } = (await read('console-state.json')).stages;
  await writeGuidedFile(join(directory, 'console-state.json'), {
    ...(await read('console-state.json')),
    stages,
  });
  assert.equal((await command(['status', '--name', NAME])).steps.tenant, 'complete');
  fake.world.addressRequests.length = 0;
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
  assert.ok(fake.world.addressRequests.length > 0);
  assert.equal((await read('console-state.json')).stages['address-check'].status, 'complete');
});

test('the refusal line carries the mismatching addresses', async () => {
  const lines = [];
  const host = {
    on: () => undefined,
    off: () => undefined,
    exit: () => undefined,
    stdout: { write: (line) => lines.push(line) },
  };
  const addresses = [{ url: `${CONSOLE}/login`, expected: 'served', statusCode: 404 }];
  await runWithSignals(
    async () => {
      const error = new AwsSetupError('aws_setup_guided_address_mismatch');
      error.addresses = addresses;
      throw error;
    },
    { host }
  );
  assert.equal(host.exitCode, 2);
  assert.deepEqual(JSON.parse(lines[0]), {
    status: 'blocked',
    code: 'aws_setup_guided_address_mismatch',
    addresses,
  });
});

test('while a run waits for the tenant, the administrator commands and another run go through', async (t) => {
  const { fake, home, command, answersPath, read } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  await command(['run', '--name', NAME, '--through', 'console-ready']);
  // Enabled, but the issuer host does not answer for the tenant yet: tenant-ready waits.
  fake.world.jwks = { keys: [] };
  let clock = 0;
  const during = [];
  const dependencies = {
    ...fake.dependencies(home, []),
    now: () => clock,
    // Between two observations of the waiting run, with the run still in progress.
    sleep: async (ms) => {
      clock += ms;
      if (during.length > 0) return;
      const waiting = await read('console-state.json');
      assert.equal(waiting.currentStage, 'tenant-ready');
      during.push(
        (await command(['issue-admin', '--name', NAME, '--email', 'first@example.test'])).status,
        (await command(['admin-status', '--name', NAME])).status
      );
      // Another run meanwhile: the stages the first run completed are not sent again.
      const calls = fake.world.tenant.calls.length;
      assert.equal(
        (await command(['run', '--name', NAME, '--through', 'tenant-enable'])).status,
        'inProgress'
      );
      assert.equal(fake.world.tenant.calls.length, calls);
      // Now the issuer host answers for the tenant.
      fake.world.jwks = { keys: [{ kty: 'EC', kid: 'sig-1', use: 'sig' }] };
    },
    timeoutMs: 30 * 60_000,
  };
  const result = await runGuidedCommand(['run', '--name', NAME], { root, home, dependencies });
  assert.equal(result.status, 'complete');
  assert.deepEqual(during, ['issued', 'admin-status']);
  const state = await read('console-state.json');
  assert.equal(state.status, 'complete');
  for (const stage of ['tenant-bootstrap', 'tenant-enable', 'tenant-ready', 'address-check'])
    assert.equal(state.stages[stage].status, 'complete');
  assert.equal((await command(['status', '--name', NAME])).steps.tenant, 'complete');
});

test('while a run waits for the tenant, a lock another command holds at its next observation only delays it', async (t) => {
  const { fake, home, directory, command, answersPath, read } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  await command(['run', '--name', NAME, '--through', 'console-ready']);
  fake.world.jwks = { keys: [] };
  let clock = 0;
  let sleeps = 0;
  let unlock;
  const progress = [];
  const dependencies = {
    ...fake.dependencies(home, progress),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      sleeps += 1;
      // After the first observation another command takes the lock and keeps it across the
      // next observation; it lets go before the third, and the tenant answers by then.
      if (sleeps === 1) unlock = await lockSetupState(join(directory, 'guided.json'));
      if (sleeps === 2) {
        await unlock();
        fake.world.jwks = { keys: [{ kty: 'EC', kid: 'sig-1', use: 'sig' }] };
      }
    },
    timeoutMs: 30 * 60_000,
  };
  const result = await runGuidedCommand(['run', '--name', NAME], { root, home, dependencies });
  assert.equal(result.status, 'complete');
  assert.equal(sleeps, 2);
  // The observation that found the lock reported the stage it was waiting at.
  assert.deepEqual(
    progress.filter((line) => line.status === 'waiting').map((line) => line.stage),
    ['tenant-ready', 'tenant-ready']
  );
  assert.equal((await read('console-state.json')).status, 'complete');
  assert.deepEqual(
    (await readdir(directory)).filter((name) => name.endsWith('.lock')),
    []
  );
});

test('a run out of time while another command holds the lock still names the address it waited for', async (t) => {
  const { fake, home, directory, command, answersPath } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  await command(['run', '--name', NAME, '--through', 'tenant-ready']);
  fake.world.addressStatus = (url) => (url.endsWith('/authorize') ? 503 : undefined);
  let clock = 0;
  let unlock;
  const dependencies = {
    ...fake.dependencies(home, []),
    now: () => clock,
    sleep: async () => {
      // The first wait ends with the lock taken, the second one past the deadline.
      if (unlock) clock += 31 * 60_000;
      else unlock = await lockSetupState(join(directory, 'guided.json'));
    },
    timeoutMs: 30 * 60_000,
  };
  await assert.rejects(
    runGuidedCommand(['run', '--name', NAME], { root, home, dependencies }),
    (error) => {
      assert.equal(error.code, 'aws_setup_guided_run_timeout');
      assert.deepEqual(error.addresses, [
        { url: `${CONSOLE}/authorize`, expected: 'served', statusCode: 503, waiting: true },
      ]);
      return true;
    }
  );
  await unlock();
});

test('while a run waits for the tenant, a stale or unreadable lock still stops it', async (t) => {
  const { fake, home, directory, command, answersPath } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  await command(['run', '--name', NAME, '--through', 'console-ready']);
  fake.world.jwks = { keys: [] };
  const child = spawn(process.execPath, ['-e', '']);
  const pid = child.pid;
  await new Promise((resolve) => child.on('exit', resolve));
  const lockPath = join(directory, 'guided.json.lock');
  for (const [content, code] of [
    [JSON.stringify({ host: hostname(), pid, token: 'x' }), 'aws_setup_stale_lock_requires_review'],
    ['{not json', 'aws_setup_json_invalid'],
    ['{}', 'aws_setup_stale_lock_requires_review'],
    [
      JSON.stringify({ host: hostname(), pid: 0, token: 'x' }),
      'aws_setup_stale_lock_requires_review',
    ],
  ]) {
    let clock = 0;
    const dependencies = {
      ...fake.dependencies(home, []),
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        await writeFile(lockPath, content, { mode: 0o600 });
      },
      timeoutMs: 30 * 60_000,
    };
    await assert.rejects(
      runGuidedCommand(['run', '--name', NAME], { root, home, dependencies }),
      (error) => {
        assert.equal(error.code, code);
        return true;
      }
    );
    await rm(lockPath);
  }
});

test('tenant-enable: a readiness refusal is reported by its code; a skipped bootstrap is refused', async (t) => {
  const { fake, command, refused, answersPath } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  await command(['run', '--name', NAME, '--through', 'tenant-bootstrap']);
  assert.equal(fake.world.tenant.phase, 'prepared');
  fake.world.tenantRefusal = { 'tenant-enable': 'aws_login_client_unavailable' };
  await refused(['run', '--name', NAME], 'aws_login_client_unavailable');
  // Only the job's own code passes: any other text of the message does not.
  fake.world.tenantRefusal = { 'tenant-enable': 'something else entirely' };
  await refused(['run', '--name', NAME], 'aws_setup_maintenance_invocation_failed');
  fake.world.tenantRefusal = undefined;
  // The tenant was put back to bootstrapping by someone: enable refuses rather than guess.
  fake.world.tenant.phase = 'bootstrapping';
  await refused(['run', '--name', NAME], 'aws_tenant_bootstrap_incomplete');
  // An answer the tool does not know is refused.
  fake.world.tenant.phase = 'unknown';
  await refused(['run', '--name', NAME], 'aws_setup_guided_tenant_status_invalid');
});

test("tenant-bootstrap: a token family id in guided.json other than the plan's is refused before the job is asked", async (t) => {
  const { fake, command, refused, answersPath, directory } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  await command(['run', '--name', NAME, '--through', 'console-ready']);
  const guidedPath = join(directory, 'guided.json');
  const record = await readSetupJson(guidedPath, { privateFile: true });
  await chmod(guidedPath, 0o600);
  await writeFile(
    guidedPath,
    JSON.stringify({
      ...record,
      oidc: { ...record.oidc, tokenFamilyId: 'OtherFamilyIdFixture00' },
    }),
    { mode: 0o600 }
  );
  const calls = fake.world.tenant.calls.length;
  await refused(['run', '--name', NAME], 'aws_setup_guided_tenant_token_family_invalid');
  assert.deepEqual(fake.world.tenant.calls.slice(calls), ['tenant-status']);
  assert.equal(fake.world.tenant.deployment, undefined);
});

test('an environment configured before the public hosts existed is refused, never updated', async (t) => {
  const { command, refused, answersPath, directory } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  // guided.json without its `oidc` block: configure refuses before writing anything.
  const guidedPath = join(directory, 'guided.json');
  const record = await readSetupJson(guidedPath, { privateFile: true });
  const { oidc: _oidc, ...older } = record;
  await chmod(guidedPath, 0o600);
  await writeFile(guidedPath, JSON.stringify(older), { mode: 0o600 });
  await refused(
    ['configure', '--answers', answersPath],
    'aws_setup_guided_environment_predates_oidc'
  );
  await writeFile(guidedPath, JSON.stringify(record), { mode: 0o600 });
  // A config without the block: every later command refuses.
  const configPath = join(directory, 'config.json');
  const config = await readSetupJson(configPath, { privateFile: true });
  const { oidc: _hosts, ...environment_ } = config.freshEnvironment;
  await writeFile(configPath, JSON.stringify({ ...config, freshEnvironment: environment_ }), {
    mode: 0o600,
  });
  await refused(['run', '--name', NAME], 'aws_setup_guided_environment_predates_oidc');
  await refused(['status', '--name', NAME], 'aws_setup_guided_environment_predates_oidc');
});

test('derive with issuer and login hosts: each host looked up in its own scope, nothing written', async (t) => {
  const env = await environment(t);
  const base = ['derive', '--bootstrap-profile', 'bootstrap', '--region', REGION];
  const derived = await env.command([
    ...base,
    '--console-host',
    HOST,
    '--issuer-host',
    'auth.example.test',
  ]);
  assert.equal(derived.dns, 'automatic');
  assert.deepEqual(derived.hosts, [
    {
      host: HOST,
      roles: ['admin'],
      dns: 'automatic',
      hostedZone: { id: ZONE_ID, name: 'example.test' },
    },
    {
      host: 'auth.example.test',
      roles: ['issuer', 'login'],
      dns: 'automatic',
      hostedZone: { id: ZONE_ID, name: 'example.test' },
    },
  ]);
  // The login host named as the console host, the issuer apart.
  const shared = await env.command([
    ...base,
    '--console-host',
    HOST,
    '--issuer-host',
    'auth.example.test',
    '--login-host',
    HOST,
  ]);
  assert.deepEqual(
    shared.hosts.map((item) => [item.host, item.roles]),
    [
      [HOST, ['admin', 'login']],
      ['auth.example.test', ['issuer']],
    ]
  );
  // Without the console host.
  await env.refused(
    [...base, '--issuer-host', 'auth.example.test'],
    'aws_setup_guided_arguments_invalid'
  );
  assert.deepEqual(
    await readdir(env.home).then((names) => names.filter((n) => n !== 'answers.json')),
    []
  );
});

test('waits for newly attached operator IAM policies on console and login-ui stacks before failing', async (t) => {
  const { fake, command, refused, answersPath, calls } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  // Simulate ~24 s (8 attempts x 3 s) of IAM policy propagation lag right after console-bind and
  // login-ui-bind attach inline policies to OperatorRole.
  let consoleLag = 8;
  let loginLag = 8;
  fake.world.failIf = (call) => {
    if (
      call.profile === undefined &&
      call.service === 'cloudformation' &&
      call.input?.StackName === `${NAME}-console` &&
      consoleLag > 0
    ) {
      consoleLag -= 1;
      return true;
    }
    if (
      call.profile === undefined &&
      call.service === 'cloudformation' &&
      call.input?.StackName === `${NAME}-login` &&
      loginLag > 0
    ) {
      loginLag -= 1;
      return true;
    }
    return false;
  };
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
  assert.equal(consoleLag, 0);
  assert.equal(loginLag, 0);
  assert.ok(
    calls('cloudformation/describe-stacks').filter(
      (call) => call.input?.StackName === `${NAME}-console`
    ).length > 8
  );

  // A permanent permission denial still surfaces aws_setup_access_denied after one 60 s window
  // shared across pre-change-set calls (even if describe-stacks passes near the end and
  // create-change-set is permanently denied).
  const denied = await environment(t);
  await denied.command(['configure', '--answers', denied.answersPath]);
  let describeLag = 19; // 19 x 3 s = 57 s on describe-stacks, then create-change-set is denied
  denied.fake.world.failIf = (call) => {
    if (
      call.profile === undefined &&
      call.service === 'cloudformation' &&
      call.input?.StackName === `${NAME}-console`
    ) {
      if (call.action === 'describe-stacks' && describeLag > 0) {
        describeLag -= 1;
        return true;
      }
      if (call.action === 'create-change-set') return true;
    }
    return false;
  };
  await denied.refused(['run', '--name', NAME], 'aws_setup_access_denied');
  // Only the remaining 3 s of the shared 60 s budget was available for create-change-set (2 tries).
  assert.equal(
    denied
      .calls('cloudformation/create-change-set')
      .filter((call) => call.input?.StackName === `${NAME}-console`).length,
    2
  );
});
