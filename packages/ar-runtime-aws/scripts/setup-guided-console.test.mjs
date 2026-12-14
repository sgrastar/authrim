// The guided path's console host against the in-memory AWS (setup-guided.test-fake.mjs): the
// zone in the account (the tool creates the validation and alias records), no zone (a manual
// list, `domain-status`, and `run` waiting for the owner), explicit certificate ARNs, resume at
// every new stage boundary, a conflicting record refused, and the origin-verify secret nowhere.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createAwsSetupCli } from './setup-aws-cli.mjs';
import { readSetupJson } from './setup-execution-state.mjs';
import { guidedRunStages, runGuidedCommand } from './setup-guided.mjs';
import {
  ACCOUNT,
  CONSOLE,
  createFakeAws,
  DISTRIBUTION,
  HOST,
  NAME,
  REGION,
  VALIDATION,
  ZONE_ID,
} from './setup-guided.test-fake.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const LAYER = `arn:aws:lambda:${REGION}:753240598075:layer:LambdaAdapterLayerArm64:25`;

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
  return { home, fake, progress, directory, command, refused, answersPath, read, calls, changeSet };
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
        ValidationMethod: 'DNS',
        IdempotencyToken: undefined,
        Tags: [{ Key: 'authrim:environment', Value: NAME }],
      }
    );
  assert.match(config.freshEnvironment.certificateArn, new RegExp(`^arn:aws:acm:${REGION}:`, 'u'));
  assert.deepEqual(config.freshEnvironment.console, {
    certificateArn: config.freshEnvironment.console.certificateArn,
    webAdapterLayerArn: LAYER,
  });
  assert.match(config.freshEnvironment.console.certificateArn, /^arn:aws:acm:us-east-1:/u);
  assert.equal(config.stacks.console.name, `${NAME}-console`);
  assert.equal(config.stacks.consoleRoles.name, `${NAME}-console-roles`);
  // configure again: nothing new requested.
  await command(['configure', '--answers', answersPath]);
  assert.equal(calls('acm/request-certificate').length, 2);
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
    ConsoleCertificateArn: config.freshEnvironment.console.certificateArn,
    ConsoleStackName: `${NAME}-console`,
    OperatorRoleName: `${NAME}-bootstrap-operator`,
    OriginVerifySecretArn: config.freshEnvironment.inputSecretArn,
    OriginVerifySecretVersionId: config.freshEnvironment.inputSecretVersionId,
    WebAdapterLayerArn: LAYER,
  });
  const [stack] = changeSet('console');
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
    AdminApiDomainName: `d-abc123.execute-api.${REGION}.amazonaws.com`,
    AdminApiOriginVerifySecretArn: config.freshEnvironment.inputSecretArn,
    AdminApiOriginVerifySecretVersionId: config.freshEnvironment.inputSecretVersionId,
    ApiBackendUrl: CONSOLE,
    AssetsBucketName: 'fresh-assets',
    AuthrimIssuer: CONSOLE,
    ConsoleArtifactKey: upload.key,
    ConsoleArtifactObjectVersion: upload.versionId,
    ConsoleCertificateArn: config.freshEnvironment.console.certificateArn,
    ConsoleOrigin: CONSOLE,
    PermissionsBoundaryArn: `arn:aws:iam::${ACCOUNT}:policy/authrim-dr/boundary/${NAME}-console-roles-boundary`,
    PublicApiBaseUrl: CONSOLE,
    WebAdapterLayerArn: LAYER,
  });
  assert.match(upload.key, new RegExp(`^${NAME}/[a-f0-9]{64}/[a-z-]+\\.zip$`, 'u'));
  // Change sets only, never a replacement: the stack's safety checks are the executor's.
  const consoleOperator = calls('cloudformation/create-change-set').find(
    (call) => call.input.StackName === `${NAME}-console`
  );
  assert.equal(consoleOperator.profile, undefined);
  // Static files: the hashed names, their types and the immutable Cache-Control.
  const statics = calls('s3api/put-object').filter((call) =>
    call.input.Bucket.startsWith(`${NAME}-console-staticbucket-`)
  );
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
  // Readiness: the plan's own origin, nothing else.
  assert.deepEqual([...new Set(fake.world.readyRequests)], [`${CONSOLE}/health/ready`]);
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

  // The origin-verify secret: never read, so in no file, argv, progress line or error code.
  const secret = fake.world.secretValues[0].awsAdminIngressVerifySecret;
  for (const path of await filesUnder(home))
    assert.ok(!(await readFile(path, 'utf8')).includes(secret), path);
  for (const call of fake.world.calls) assert.ok(!call.args.join(' ').includes(secret));
  assert.ok(!JSON.stringify(progress).includes(secret));
  assert.ok(!fake.world.calls.some((call) => call.action === 'get-secret-value'));
  assert.ok(!('AdminApiOriginVerifySecret' in parameters));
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
    ['A', 'AAAA']
  );
  const workload = Object.fromEntries(
    changeSet('workload')[0].Parameters.map((p) => [p.ParameterKey, p.ParameterValue])
  );
  assert.equal(workload.CertificateArn, regional);
  const consoleParameters = Object.fromEntries(
    changeSet('console')[0].Parameters.map((p) => [p.ParameterKey, p.ParameterValue])
  );
  assert.equal(consoleParameters.ConsoleCertificateArn, global);
});

test('every new stage boundary is a resumable stopping point', async (t) => {
  const { command, answersPath, read, fake } = await environment(t);
  await command(['configure', '--answers', answersPath]);
  const stages = guidedRunStages(await read('config.json'));
  assert.deepEqual(stages.slice(0, 1), ['domain']);
  assert.equal(stages[stages.indexOf('manifest') + 1], 'certificates');
  assert.deepEqual(stages.slice(-7), [
    'console-bind',
    'console-package',
    'console-upload',
    'console',
    'console-static',
    'console-dns',
    'console-ready',
  ]);
  // The last stage is the end of the sequence (`complete`).
  for (const stage of stages.slice(0, -1).filter((name) => name !== 'complete')) {
    const result = await command(['run', '--name', NAME, '--through', stage]);
    assert.deepEqual(result, { status: 'inProgress', stage, name: NAME }, stage);
    const file =
      ['domain', 'certificates'].includes(stage) || stage.startsWith('console')
        ? 'console-state.json'
        : 'state.json';
    assert.equal((await read(file)).stages[stage].status, 'complete', stage);
  }
  assert.equal((await command(['run', '--name', NAME])).status, 'complete');
  assert.equal(fake.world.packaged, 1);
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
