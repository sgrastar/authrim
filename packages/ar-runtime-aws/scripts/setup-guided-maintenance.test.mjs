// The in-memory invoke (the CLI's stdout as two JSON documents), the transport's new operations
// and their argument checks, the function-error names, and the guided maintenance receipts.
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAwsSetupCli, parseInvokeStdout, STDOUT_RESPONSE } from './setup-aws-cli.mjs';
import { maintenanceReceipt } from './setup-executor.mjs';
import {
  closeGuidedAdminSetup,
  guidedAdminSetupStatus,
  initializeGuidedSigningKeys,
  invokeTenantBootstrap,
  TENANT_BOOTSTRAP_CHANGED_KEYS,
  invokeTenantEnable,
  issueGuidedAdminSetup,
  maintenanceFailureCode,
  tenantStatus,
} from './setup-guided-maintenance.mjs';

const region = 'ap-northeast-1';
const account = '123456789012';
const functionArn = `arn:aws:lambda:${region}:${account}:function:fresh-test-db-job`;
const TOKEN = 'T'.repeat(43);
// AWS CLI v2 `--output json`: the metadata document is indented by four spaces.
const meta = (extra = {}) =>
  `${JSON.stringify({ StatusCode: 200, ...extra, ExecutedVersion: '$LATEST' }, null, 4)}\n`;

test('the in-memory invoke output: the response document, then the CLI metadata, strictly', () => {
  const response = { status: 'x', nested: { brace: '}{"', list: [1, { a: '\\"}' }] } };
  assert.deepEqual(parseInvokeStdout(`${JSON.stringify(response)}${meta()}`), {
    payload: response,
    metadata: { StatusCode: 200, ExecutedVersion: '$LATEST' },
  });
  assert.deepEqual(
    parseInvokeStdout(`${JSON.stringify(response)}\n${meta({ FunctionError: 'Unhandled' })}`)
      .metadata.FunctionError,
    'Unhandled'
  );
  for (const bad of [
    '',
    meta(),
    JSON.stringify(response),
    `${JSON.stringify(response)}${meta()}trailing`,
    `${JSON.stringify(response)}${JSON.stringify({ StatusCode: 200, LogResult: 'abc' })}`,
    `${JSON.stringify(response)}${JSON.stringify({ StatusCode: '200' })}`,
    `[1]${meta()}`,
    `"text"${meta()}`,
    `{"unterminated": "${TOKEN}`,
  ])
    assert.throws(
      () => parseInvokeStdout(bad),
      (error) =>
        error.code === 'aws_setup_response_invalid' && !String(error.message).includes(TOKEN)
    );
});

test('the transport: stdout mode only with LogType None; the new operations are narrowly checked', async () => {
  const calls = [];
  const aws = createAwsSetupCli(
    { region, profile: 'operator' },
    {
      runProcess: async (_binary, args, options) => {
        if (args[0] === 'configure' && args[2] === 'cli_history')
          return { exitCode: 1, stdout: '' };
        calls.push({ args, env: options.env });
        return args[0] === 'lambda'
          ? { exitCode: 0, stdout: `{"ok":true}${meta()}` }
          : { exitCode: 0, stdout: '{"ARN":"x"}' };
      },
    }
  );
  const files = { payload: '/tmp/request.json', response: STDOUT_RESPONSE };
  const invoke = { FunctionName: functionArn, InvocationType: 'RequestResponse', LogType: 'None' };
  assert.deepEqual((await aws('lambda', 'invoke', invoke, files)).payload, { ok: true });
  assert.equal(calls[0].args.at(-1), '/dev/stdout');
  await assert.rejects(aws('lambda', 'invoke', { ...invoke, LogType: 'Tail' }, files), {
    code: 'aws_setup_operation_invalid',
  });
  const refused = [
    [
      'sts',
      'assume-role',
      {
        RoleArn: 'arn:aws:iam::123456789012:role/Admin',
        RoleSessionName: 'ab',
        DurationSeconds: 3600,
      },
    ],
    [
      'sts',
      'assume-role',
      {
        RoleArn: `arn:aws:iam::${account}:role/authrim-dr/operator/x`,
        RoleSessionName: 'ab',
        DurationSeconds: 43_200,
      },
    ],
    [
      'sts',
      'assume-role',
      {
        RoleArn: `arn:aws:iam::${account}:role/authrim-dr/operator/x`,
        RoleSessionName: 'ab',
        DurationSeconds: 3600,
        TokenCode: '908172',
      },
    ],
    [
      'sts',
      'assume-role',
      {
        RoleArn: `arn:aws:iam::${account}:role/authrim-dr/operator/x`,
        RoleSessionName: 'ab',
        DurationSeconds: 3600,
        Policy: '{}',
      },
    ],
    [
      'ec2',
      'describe-managed-prefix-lists',
      { Filters: [{ Name: 'prefix-list-name', Values: ['com.amazonaws.us-east-1.s3'] }] },
    ],
    ['ec2', 'describe-managed-prefix-lists', {}],
    ['ec2', 'describe-vpcs', {}],
    [
      'secretsmanager',
      'create-secret',
      { Name: 'x', ClientRequestToken: 'not-a-uuid', Description: 'd' },
    ],
    [
      'secretsmanager',
      'create-secret',
      {
        Name: 'x',
        ClientRequestToken: '22222222-2222-4222-8222-222222222222',
        Description: 'd',
        KmsKeyId: 'k',
      },
    ],
    ['secretsmanager', 'get-secret-value', { SecretId: 'x' }],
  ];
  for (const [service, action, input] of refused)
    await assert.rejects(
      aws(service, action, input, service === 'secretsmanager' ? { secret: '/tmp/s' } : {}),
      {
        code: 'aws_setup_operation_invalid',
      }
    );
  // create-secret takes its value on stdin only: never without one, never from a file.
  const request = {
    Name: 'x',
    ClientRequestToken: '22222222-2222-4222-8222-222222222222',
    Description: 'd',
  };
  await assert.rejects(aws('secretsmanager', 'create-secret', request), {
    code: 'aws_setup_operation_invalid',
  });
  await assert.rejects(aws('secretsmanager', 'create-secret', request, { secret: '/tmp/s.json' }), {
    code: 'aws_setup_operation_invalid',
  });
  await aws('secretsmanager', 'create-secret', request, { secretValue: '{"k":"v"}' });
  assert.ok(calls.at(-1).args.includes('file:///dev/stdin'));
  assert.ok(!calls.at(-1).args.join(' ').includes('"k"'));
});

test('session credentials go to the environment only, replacing every other credential source', async () => {
  const seen = [];
  const previous = process.env.AWS_PROFILE;
  process.env.AWS_PROFILE = 'someone-else';
  try {
    const aws = createAwsSetupCli(
      {
        region,
        credentials: async () => ({
          AccessKeyId: 'ASIAEXAMPLEEXAMPLE01',
          SecretAccessKey: 'S'.repeat(40),
          SessionToken: 'Q'.repeat(64),
        }),
      },
      {
        runProcess: async (_binary, args, options) => {
          if (args[0] === 'configure' && args[2] === 'cli_history')
            return { exitCode: 1, stdout: '' };
          seen.push({ args, env: options.env });
          return { exitCode: 0, stdout: '{}' };
        },
      }
    );
    await aws('sts', 'get-caller-identity');
    assert.ok(!seen[0].args.includes('--profile'));
    assert.equal(seen[0].env.AWS_PROFILE, undefined);
    assert.equal(seen[0].env.AWS_ACCESS_KEY_ID, 'ASIAEXAMPLEEXAMPLE01');
    assert.equal(seen[0].env.AWS_SESSION_TOKEN, 'Q'.repeat(64));
    assert.ok(!seen[0].args.join(' ').includes('S'.repeat(40)));
    const broken = createAwsSetupCli(
      {
        region,
        credentials: async () => ({
          AccessKeyId: 'AKIALONGTERMKEY00001',
          SecretAccessKey: 'x',
          SessionToken: 'y',
        }),
      },
      { runProcess: async () => ({ exitCode: 0, stdout: '{}' }) }
    );
    await assert.rejects(broken('sts', 'get-caller-identity'), {
      code: 'aws_setup_operator_session_invalid',
    });
    assert.throws(
      () => createAwsSetupCli({ region, profile: 'p', credentials: async () => ({}) }),
      {
        code: 'aws_setup_cli_target_invalid',
      }
    );
  } finally {
    if (previous === undefined) delete process.env.AWS_PROFILE;
    else process.env.AWS_PROFILE = previous;
  }
});

test('function errors are reported by their stable name only', () => {
  assert.equal(
    maintenanceFailureCode({
      errorMessage: 'aws_database_maintenance_failed:issue-admin-setup:aws_admin_setup_closed',
    }),
    'aws_admin_setup_closed'
  );
  assert.equal(
    maintenanceFailureCode({ errorMessage: 'aws_database_maintenance_failed:admin-setup-status' }),
    'aws_setup_maintenance_failed_admin_setup_status'
  );
  // The tenant actions' own codes and the readiness codes pass; nothing else of a message does.
  for (const code of [
    'aws_tenant_layout_immutable',
    'aws_tenant_bootstrap_incomplete',
    'aws_login_client_unavailable',
    'aws_tenant_deployment_mismatch',
    'aws_passkey_settings_missing',
    'aws_runtime_schema_incomplete',
    'aws_region_shard_unavailable',
    'aws_end_user_grants_invalid',
    'aws_end_user_grants_pii_invalid',
    'aws_end_user_grants_core_publication_invalid',
    'aws_end_user_grants_lookup_publication_invalid',
    'aws_settings_reader_grants_invalid',
    'aws_signing_keys_state_decrypt_failed',
    'tenant_phase_unavailable',
    'token_family_id_invalid',
    'signing_keys_unavailable',
    'oidc_protocol_surface_invalid',
    'tenant_bootstrap_incomplete',
  ])
    assert.equal(
      maintenanceFailureCode({
        errorMessage: `aws_database_maintenance_failed:tenant-enable:${code}`,
      }),
      code
    );
  for (const message of [
    `aws_database_maintenance_failed:issue-admin-setup:${TOKEN}`,
    'aws_database_maintenance_failed:tenant-enable:connection_refused_by_db_example',
    'aws_database_maintenance_failed:tenant-enable:aws_setup_guided_anything',
    // A setup-time refusal is never a code the job names.
    'aws_database_maintenance_failed:tenant-enable:aws_kms_endpoint_required',
    'connection to db.example failed: password=x',
    undefined,
  ])
    assert.equal(
      maintenanceFailureCode({ errorMessage: message }),
      'aws_setup_maintenance_invocation_failed'
    );
});

async function directoryFor(t) {
  const directory = await mkdtemp(join(tmpdir(), 'authrim-guided-maint-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function stdoutFunction(respond) {
  const requests = [];
  return {
    requests,
    aws: createAwsSetupCli(
      { region, profile: 'operator' },
      {
        runProcess: async (_binary, args) => {
          if (args[0] === 'configure' && args[2] === 'cli_history')
            return { exitCode: 1, stdout: '' };
          const { readFile } = await import('node:fs/promises');
          const event = JSON.parse(
            await readFile(args[args.indexOf('--payload') + 1].slice(8), 'utf8')
          );
          requests.push({ event, args });
          const [body, extra] = respond(event, args);
          if (args.at(-1) !== STDOUT_RESPONSE) {
            await writeFile(args.at(-1), JSON.stringify(body));
            return { exitCode: 0, stdout: JSON.stringify({ StatusCode: 200, ...extra }) };
          }
          return { exitCode: 0, stdout: `${JSON.stringify(body)}${meta(extra)}` };
        },
      }
    ),
  };
}

test('issue, status and close take their responses in memory and check them strictly', async (t) => {
  const directory = await directoryFor(t);
  const expiresAt = Date.now() + 3_600_000;
  const issued = {
    status: 'admin-setup-issued',
    adminUserId: 'u-1',
    email: 'first@example.test',
    createdAdminUser: true,
    token: TOKEN,
    expiresAt,
  };
  const ok = stdoutFunction(() => [issued]);
  assert.deepEqual(
    await issueGuidedAdminSetup({
      aws: ok.aws,
      functionArn,
      directory,
      input: { email: 'First@example.test', ttlSeconds: 600 },
    }),
    { adminUserId: 'u-1', email: 'first@example.test', expiresAt, token: TOKEN }
  );
  assert.deepEqual(ok.requests[0].event, {
    action: 'issue-admin-setup',
    email: 'First@example.test',
    ttlSeconds: 600,
  });
  assert.deepEqual(await readdir(directory), []);
  for (const bad of [
    { ...issued, token: 'short' },
    { ...issued, extra: 1 },
    { ...issued, email: 'other@example.test' },
    { ...issued, expiresAt: Date.now() - 1 },
  ]) {
    const fake = stdoutFunction(() => [bad]);
    await assert.rejects(
      issueGuidedAdminSetup({
        aws: fake.aws,
        functionArn,
        directory,
        input: { email: 'first@example.test' },
      }),
      (error) =>
        error.code === 'aws_setup_maintenance_response_invalid' && !error.message.includes(TOKEN)
    );
  }
  const refused = stdoutFunction(() => [
    {
      errorType: 'Error',
      errorMessage: 'aws_database_maintenance_failed:issue-admin-setup:aws_admin_setup_closed',
    },
    { FunctionError: 'Unhandled' },
  ]);
  await assert.rejects(
    issueGuidedAdminSetup({
      aws: refused.aws,
      functionArn,
      directory,
      input: { email: 'a@b.test' },
    }),
    { code: 'aws_admin_setup_closed' }
  );
  const status = stdoutFunction(() => [
    {
      status: 'admin-setup-status',
      enrolled: false,
      pendingToken: true,
      pendingExpiresAt: expiresAt,
    },
  ]);
  assert.deepEqual(await guidedAdminSetupStatus({ aws: status.aws, functionArn, directory }), {
    enrolled: false,
    pendingToken: true,
    pendingExpiresAt: expiresAt,
  });
  const inconsistent = stdoutFunction(() => [
    { status: 'admin-setup-status', enrolled: false, pendingToken: false, pendingExpiresAt: 1 },
  ]);
  await assert.rejects(guidedAdminSetupStatus({ aws: inconsistent.aws, functionArn, directory }), {
    code: 'aws_setup_maintenance_response_invalid',
  });
  const close = stdoutFunction(() => [
    { status: 'admin-setup-closed', runtimeProfile: 'read_only', revokedTokens: 2 },
  ]);
  assert.deepEqual(await closeGuidedAdminSetup({ aws: close.aws, functionArn, directory }), {
    revokedTokens: 2,
  });
  assert.deepEqual(await readdir(directory), []);
});

test('signing keys use the file path and the extended receipt validator', async (t) => {
  const directory = await directoryFor(t);
  const created = [
    { purpose: 'rsa', kid: 'key-1-a' },
    { purpose: 'oidcEs256', kid: 'oidc-es256-1-b' },
  ];
  const result = {
    tenantId: 'default',
    changed: true,
    previousRevision: null,
    revision: 1,
    created,
  };
  const fake = stdoutFunction((event) => {
    assert.deepEqual(event, { action: 'initialize-signing-keys', tenantId: 'default' });
    return [result];
  });
  assert.deepEqual(
    await initializeGuidedSigningKeys({ aws: fake.aws, functionArn, directory }),
    result
  );
  assert.notEqual(fake.requests[0].args.at(-1), STDOUT_RESPONSE);
  assert.deepEqual(await readdir(directory), []);
  const expected = { tenantId: 'default' };
  assert.deepEqual(
    maintenanceReceipt(
      { ...result, changed: false, previousRevision: 1, created: [] },
      'initialize-signing-keys',
      expected
    ).changed,
    false
  );
  for (const bad of [
    { ...result, tenantId: 'other' },
    { ...result, changed: false },
    { ...result, created: [{ purpose: 'vcEc', kid: 'k' }] },
    { ...result, created: [{ purpose: 'rsa', kid: 'k', jwk: {} }] },
    { ...result, revision: 0 },
    { ...result, privateKey: 'x' },
  ])
    assert.throws(() => maintenanceReceipt(bad, 'initialize-signing-keys', expected), {
      code: 'aws_setup_maintenance_response_invalid',
    });
});

test("the tenant actions send exactly the job's input and check its exact answers", async (t) => {
  const directory = await directoryFor(t);
  const FAMILY = 'TokenFamilyIdFixture00';
  const layout = {
    issuerOrigin: 'https://id.example.test',
    loginUiOrigin: 'https://login.example.test',
  };
  const bootstrapped = {
    tenantId: 'default',
    phase: 'prepared',
    changed: {
      phase: true,
      signingKeys: true,
      tenantSecrets: true,
      settings: ['oauth'],
      loginClient: true,
      approvedOrigin: true,
      loginFlow: true,
      signUpFlow: true,
      regionShard: false,
    },
  };
  const events = [];
  let answer;
  const fake = stdoutFunction((event) => {
    events.push(event);
    return [answer];
  });
  answer = bootstrapped;
  await invokeTenantBootstrap({
    aws: fake.aws,
    functionArn,
    directory,
    layout: { ...layout, adminUiOrigin: 'https://admin.example.test' },
    tokenFamilyId: FAMILY,
  });
  assert.deepEqual(events.at(-1), {
    action: 'tenant-bootstrap',
    tenantId: 'default',
    layout,
    tokenFamilyId: FAMILY,
  });
  assert.deepEqual(await readdir(directory), []);
  // No token family id (or a malformed one): refused before any invocation.
  for (const tokenFamilyId of [undefined, 'short', `${FAMILY}x`]) {
    const before = events.length;
    await assert.rejects(
      invokeTenantBootstrap({ aws: fake.aws, functionArn, directory, layout, tokenFamilyId }),
      { code: 'aws_setup_guided_tenant_token_family_invalid' }
    );
    assert.equal(events.length, before);
  }
  for (const bad of [
    { ...bootstrapped, phase: 'bootstrapping' },
    { ...bootstrapped, tenantId: 'other' },
    { ...bootstrapped, extra: true },
    { tenantId: 'default', phase: 'prepared' },
    { ...bootstrapped, changed: { ...bootstrapped.changed, loginFlow: 'yes' } },
    { ...bootstrapped, changed: { ...bootstrapped.changed, settings: [1] } },
    { ...bootstrapped, changed: { phase: true } },
  ]) {
    answer = bad;
    await assert.rejects(
      invokeTenantBootstrap({
        aws: fake.aws,
        functionArn,
        directory,
        layout,
        tokenFamilyId: FAMILY,
      }),
      { code: 'aws_setup_guided_tenant_response_invalid' }
    );
  }

  answer = { tenantId: 'default', phase: 'enabled', changed: true };
  await invokeTenantEnable({ aws: fake.aws, functionArn, directory });
  assert.deepEqual(events.at(-1), { action: 'tenant-enable', tenantId: 'default' });
  for (const bad of [
    { tenantId: 'default', phase: 'prepared', changed: true },
    { tenantId: 'default', phase: 'enabled' },
    { tenantId: 'default', phase: 'enabled', changed: 1 },
  ]) {
    answer = bad;
    await assert.rejects(invokeTenantEnable({ aws: fake.aws, functionArn, directory }), {
      code: 'aws_setup_guided_tenant_response_invalid',
    });
  }

  // Before the first tenant-bootstrap the job answers `bootstrapping`, not ready.
  answer = {
    tenantId: 'default',
    phase: 'bootstrapping',
    readiness: 'aws_tenant_bootstrap_incomplete',
  };
  assert.deepEqual(await tenantStatus({ aws: fake.aws, functionArn, directory }), {
    phase: 'bootstrapping',
    readiness: 'aws_tenant_bootstrap_incomplete',
  });
  assert.deepEqual(events.at(-1), { action: 'tenant-status', tenantId: 'default' });
  answer = { tenantId: 'default', phase: 'enabled', readiness: 'aws_tenant_deployment_mismatch' };
  assert.equal(
    (await tenantStatus({ aws: fake.aws, functionArn, directory })).readiness,
    'aws_tenant_deployment_mismatch'
  );
  for (const bad of [
    { phase: 'enabled', readiness: 'ready' },
    { tenantId: 'other', phase: 'enabled', readiness: 'ready' },
    { tenantId: 'default', phase: 'enabled', readiness: 'ready', extra: 1 },
    { tenantId: 'default', phase: 'enabled', readiness: 'connection refused' },
    { tenantId: 'default', phase: 'unknown', readiness: 'ready' },
  ]) {
    answer = bad;
    await assert.rejects(tenantStatus({ aws: fake.aws, functionArn, directory }), {
      code: 'aws_setup_guided_tenant_status_invalid',
    });
  }
});

test('the tenant-bootstrap keys setup accepts are the ones the job answers with', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(
    new URL('../src/maintenance/tenant-bootstrap.ts', import.meta.url),
    'utf8'
  );
  // The `changed` object of the job's result: the last one in the file is the returned literal.
  const block = [...source.matchAll(/\n {4}changed: \{\n([\s\S]*?)\n {4}\},\n/gu)].at(-1)?.[1];
  assert.ok(block);
  const keys = [...block.matchAll(/^ {6}([A-Za-z]+)(?::|,)/gmu)].map((match) => match[1]);
  assert.deepEqual([...keys].sort(), [...TENANT_BOOTSTRAP_CHANGED_KEYS].sort());
});

test('the answer keys setup accepts for tenant-status and tenant-enable are the ones the job returns', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(
    new URL('../src/maintenance/tenant-bootstrap.ts', import.meta.url),
    'utf8'
  );
  // The declared result type of each job function: `Promise<{ key: type; ... }>`.
  const keysOf = (name) => {
    const type = new RegExp(
      `export async function ${name}\\([^)]*\\): Promise<\\{([^}]*)\\}>`,
      'u'
    ).exec(source)?.[1];
    assert.ok(type, `${name} result type`);
    return type
      .split(';')
      .map((part) => part.trim().split(':')[0])
      .filter(Boolean)
      .sort();
  };
  assert.deepEqual(keysOf('tenantStatus'), ['phase', 'readiness', 'tenantId']);
  assert.deepEqual(keysOf('tenantEnable'), ['changed', 'phase', 'tenantId']);
  // The same keys the setup side checks: a source that drifts fails here, not on a real build.
  const setupSource = await readFile(
    new URL('./setup-guided-maintenance.mjs', import.meta.url),
    'utf8'
  );
  const accepted = (action) => {
    const block = new RegExp(
      `event: \\{ action: '${action}'[\\s\\S]*?exact\\(value, \\[([^\\]]*)\\]\\)`,
      'u'
    ).exec(setupSource)?.[1];
    assert.ok(block, `${action} accepted keys`);
    return [...block.matchAll(/'([A-Za-z]+)'/gu)].map((match) => match[1]).sort();
  };
  assert.deepEqual(accepted('tenant-status'), keysOf('tenantStatus'));
  assert.deepEqual(accepted('tenant-enable'), keysOf('tenantEnable'));
});
