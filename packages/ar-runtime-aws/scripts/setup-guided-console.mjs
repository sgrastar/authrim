/**
 * The guided path's public host stages, around the executor's stages (setup-executor.mjs):
 *
 *   domain        (bootstrap) route53 mode: every host's certificate validation CNAMEs in its zone
 *   ... executor bootstrap → manifest ...
 *   certificates  (bootstrap) every host's certificates ISSUED; manual mode waits for the owner
 *   ... executor runtime-bind → complete ...
 *   console-bind     (bootstrap) deploy/admin-console-roles.yaml: the console service role and
 *                                the console function's role (the console stack has no IAM)
 *   console-package  (local)     the private copy packaged by `configure` matches the plan's pins
 *   console-upload   (operator)  its ZIP, content-addressed and version-pinned in the assets bucket
 *   console          (operator)  deploy/admin-console-workload.yaml through the console service role
 *   console-static   (operator)  the hashed static files into the stack's static bucket
 *   edge             (bootstrap) deploy/public-host-edge.yaml: one distribution per public host
 *                                (the console host's included), the static bucket's policy
 *   console-dns      (bootstrap) the console host: route53 mode A/AAAA aliases to its
 *                                distribution, then waits until Route 53 reports the change in
 *                                sync; manual mode waits until it resolves
 *   hosts-dns        (bootstrap) the same for a separate issuer host; a separate login host has no
 *                                distribution at this runtime stage (`login_host_pending`)
 *   console-ready    (none)      GET <console origin>/health/ready over HTTPS answers ready
 *   tenant-bootstrap (operator)  maintenance `tenant-bootstrap`: the tenant is `prepared`
 *   tenant-enable    (operator)  maintenance `tenant-enable`: the tenant is `enabled`
 *   tenant-ready     (none)      the issuer host's /health/ready says `tenant: "ready"` and its
 *                                /.well-known/jwks.json has signing keys only
 *
 * The console sits after the executor's `complete` because the edge needs the workload's API
 * custom domains, and before `issue-admin`, which refuses until `console-ready` is complete: the
 * setup URL it prints must open. The tenant stages come after and never hold the administrator
 * back: `issue-admin` waits for `console-ready` only, and the tenant stages wait for nothing of the
 * administrator. The regional certificates only have to be issued before the workload, so the
 * executor runs the slow foundation and database meanwhile.
 *
 * State: `console-state.json` (its own file; the executor's state and phase two are unchanged),
 * pinned to the phase-one plan digest. Each stage is resumable: stacks through executeSetupStack
 * (change sets, no replacement or removal, the expected stack id, the plan's template digest),
 * uploads content-addressed, records CREATE-only, maintenance actions idempotent (each tenant
 * stage asks `tenant-status` first and skips what is done).
 *
 * The console package: `configure` packages it before any AWS write and pins its digests in the
 * config (so in the plan); the ZIP and the static files deployed are private copies in the
 * `.assets` directory, checked against those pins by every stage that reads them, on every run.
 * A rebuild of the console after planning therefore cannot change what is deployed; a copy that
 * differs is refused as `aws_setup_guided_console_package_changed`.
 *
 * The origin-verify value never passes through this tool here: the edge stack gets the console's
 * own origin-verify secret's ARN and version (never the job input secret), and CloudFormation
 * resolves the value itself (a dynamic reference in the template, that secret and version only).
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, readdir } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { AwsSetupError, createAwsSetupCli } from './setup-aws-cli.mjs';
import { executeSetupStack } from './setup-cloudformation.mjs';
import { readSetupFile, readSetupJson, setupDigest } from './setup-execution-state.mjs';
import { normalizeSetupAdminApi } from './setup-admin-api.mjs';
import { uploadExecutionObject } from './setup-artifacts.mjs';
import {
  CONSOLE_RESOURCE_TYPES,
  CONSOLE_ROLES_STACK,
  CONSOLE_STACK,
  consoleRoleArn,
  consoleStaticBucketName,
} from './setup-console-config.mjs';
import {
  aliasRecords,
  consoleHost,
  consoleReady,
  domainTransports,
  ensureZoneRecords,
  guidedDomains,
  hostResolvesTo,
  httpsGet,
  readCertificates,
  readinessUrl,
  validationRecords,
  zoneChangeInSync,
} from './setup-guided-domain.mjs';
import {
  EDGE_RESOURCE_TYPES,
  EDGE_STACK,
  edgeStackParameters,
  hostDistribution,
  normalizeSetupOidc,
  pendingLoginHost,
} from './setup-guided-hosts.mjs';
import { readGuidedFile, writeGuidedFile } from './setup-guided-layout.mjs';
import {
  invokeTenantBootstrap,
  invokeTenantEnable,
  tenantStatus,
} from './setup-guided-maintenance.mjs';

const execute = promisify(execFile);
const fail = (code) => {
  throw new AwsSetupError(`aws_setup_guided_${code}`);
};
export const CONSOLE_STAGES = [
  'console-bind',
  'console-package',
  'console-upload',
  'console',
  'console-static',
  'edge',
  'console-dns',
  'hosts-dns',
  'console-ready',
];
/** After the console: the tenant `default`, prepared, enabled and answering on the issuer host. */
export const TENANT_STAGES = ['tenant-bootstrap', 'tenant-enable', 'tenant-ready'];
export const GUIDED_STAGES = ['domain', 'certificates', ...CONSOLE_STAGES, ...TENANT_STAGES];
/** The stage `issue-admin` waits for: the console answers on its host. */
export const CONSOLE_READY_STAGE = 'console-ready';
/** The JWKS answer may hold several keys: a larger cap than the readiness answer's. */
const JWKS_MAX_BYTES = 64 * 1024;
const STATIC_PREFIX = '_authrim_admin/immutable/';
const STATIC_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const CONTENT_TYPES = {
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  txt: 'text/plain; charset=utf-8',
  wasm: 'application/wasm',
};

/** The console state, created on first use and pinned to the phase-one plan. */
export async function readConsoleState(path, planSha256) {
  const state = (await readGuidedFile(path)) ?? {
    formatVersion: 1,
    operationId: randomUUID(),
    planSha256,
    stages: {},
    status: 'inProgress',
  };
  if (state.formatVersion !== 1 || state.planSha256 !== planSha256)
    fail('console_state_plan_mismatch');
  return state;
}

/** A plan-pinned template's body (the executor's rule: same digest, at most 51,200 bytes). */
async function pinnedTemplate(root, plan, id) {
  const pin = plan.templates[id];
  if (!pin) fail('console_not_planned');
  const body = (
    await readSetupFile(join(root, 'packages/ar-runtime-aws/deploy', pin.file), {
      maxBytes: 51_200,
    })
  ).toString();
  if (setupDigest(body) !== pin.sha256) throw new AwsSetupError('aws_setup_template_changed');
  return body;
}

/** Regular files under `directory`, as sorted POSIX paths; links and other kinds refused. */
async function listFiles(directory, base = directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const info = await lstat(path);
    if (info.isSymbolicLink()) fail('console_static_invalid');
    if (info.isDirectory()) files.push(...(await listFiles(path, base)));
    else if (info.isFile()) files.push(relative(base, path).split(sep).join('/'));
    else fail('console_static_invalid');
  }
  return files.sort();
}

/** package-console.mjs's static digest: `<name>\n<sha256>\n` for each file, in order. */
export async function staticDigest(directory) {
  const files = await listFiles(directory);
  const lines = [];
  const entries = [];
  for (const name of files) {
    if (!name.startsWith(STATIC_PREFIX) || !/^[A-Za-z0-9!_.()/-]+$/u.test(name))
      fail('console_static_invalid');
    const bytes = await readSetupFile(join(directory, name), { maxBytes: 32 * 1024 * 1024 });
    const sha256 = setupDigest(bytes);
    lines.push(`${name}\n${sha256}\n`);
    entries.push({ name, sha256, size: bytes.length });
  }
  return { filesSha256: setupDigest(lines.join('')), files: entries };
}

/**
 * Packages the console with the existing script and keeps a private, content-named copy of the ZIP
 * and the static files in the console state's asset directory. The admin console's node build
 * (`pnpm --filter @authrim/ar-admin-console run build:node`, a workspace build this tool does not
 * run) must exist: refused as `aws_setup_guided_console_build_missing` otherwise.
 */
export async function packageGuidedConsole({ root, directory }) {
  const exists = async (path) => {
    try {
      return (await lstat(path)).isFile();
    } catch {
      return false;
    }
  };
  if (!(await exists(join(root, 'packages/ar-admin-console/build-node/index.js'))))
    fail('console_build_missing');
  try {
    // The console's start entry (dist/admin-console-start.mjs) comes from this package's build.
    await execute(process.execPath, [join(root, 'packages/ar-runtime-aws/scripts/build.mjs')], {
      cwd: root,
      shell: false,
      timeout: 180_000,
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch {
    fail('console_start_build_failed');
  }
  if (!(await exists(join(root, 'packages/ar-runtime-aws/dist/admin-console-start.mjs'))))
    fail('console_start_missing');
  try {
    // A fixed Node entry point; its output is not forwarded.
    await execute(
      process.execPath,
      [join(root, 'packages/ar-runtime-aws/scripts/package-admin-console.mjs')],
      { cwd: root, shell: false, timeout: 300_000, maxBuffer: 4 * 1024 * 1024 }
    );
  } catch {
    fail('console_package_failed');
  }
  const dist = join(root, 'packages/ar-runtime-aws/dist');
  const receipt = await readSetupJson(join(dist, 'admin-console-artifact.json'));
  if (
    receipt.formatVersion !== 2 ||
    receipt.file !== 'admin-console.zip' ||
    receipt.static?.directory !== 'admin-console-static' ||
    receipt.static.prefix !== STATIC_PREFIX ||
    receipt.static.cacheControl !== STATIC_CACHE_CONTROL
  )
    fail('console_package_invalid');
  const zip = await readSetupFile(join(dist, receipt.file), { maxBytes: 64 * 1024 * 1024 });
  const sha256 = setupDigest(zip);
  if (sha256 !== receipt.sha256) fail('console_package_invalid');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // Private copies (0600), as every file of the environment directory.
  const zipPath = consolePackagePaths(directory, { sha256 }).zip;
  await copyFile(join(dist, receipt.file), zipPath);
  await chmod(zipPath, 0o600);
  const source = join(dist, receipt.static.directory);
  const { filesSha256, files } = await staticDigest(source);
  if (filesSha256 !== receipt.static.filesSha256 || files.length !== receipt.static.fileCount)
    fail('console_package_invalid');
  const staticPath = consolePackagePaths(directory, { staticFilesSha256: filesSha256 }).static;
  for (const file of files) {
    await mkdir(dirname(join(staticPath, file.name)), { recursive: true, mode: 0o700 });
    await copyFile(join(source, file.name), join(staticPath, file.name));
    await chmod(join(staticPath, file.name), 0o600);
  }
  return {
    zip: { path: zipPath, sha256, size: zip.length },
    static: { path: staticPath, filesSha256, fileCount: files.length },
  };
}

/** Where `configure` keeps the private copies, named by their digests. */
export function consolePackagePaths(directory, pin) {
  return {
    zip: join(directory, `admin-console-${pin.sha256}.zip`),
    static: join(directory, `admin-console-static-${pin.staticFilesSha256}`),
  };
}

/** The plan's pins of a packageGuidedConsole result (no local paths). */
export function consolePackagePins(receipt) {
  return {
    sha256: receipt.zip.sha256,
    size: receipt.zip.size,
    staticFilesSha256: receipt.static.filesSha256,
    staticFileCount: receipt.static.fileCount,
  };
}

/**
 * The private copies checked against the plan's pins: the ZIP's bytes and every static file.
 * Returns `{ zip, static }` as the later stages use them; refuses a copy that differs.
 */
export async function verifyConsolePackage(directory, pin) {
  const paths = consolePackagePaths(directory, pin);
  let zip;
  let files;
  try {
    zip = await readSetupFile(paths.zip, { maxBytes: 64 * 1024 * 1024 });
    files = await staticDigest(paths.static);
  } catch (error) {
    if (error instanceof AwsSetupError && error.code === 'aws_setup_guided_console_static_invalid')
      throw error;
    fail('console_package_changed');
  }
  if (
    setupDigest(zip) !== pin.sha256 ||
    zip.length !== pin.size ||
    files.filesSha256 !== pin.staticFilesSha256 ||
    files.files.length !== pin.staticFileCount
  )
    fail('console_package_changed');
  return {
    zip: { path: paths.zip, sha256: pin.sha256, size: pin.size },
    static: {
      path: paths.static,
      filesSha256: pin.staticFilesSha256,
      fileCount: pin.staticFileCount,
    },
    files: files.files,
  };
}

/** One hashed static file, immutable: written once, otherwise the exact object is confirmed. */
async function putStaticFile({ aws, bucket, owner, directory, file }) {
  const extension = file.name.split('.').at(-1).toLowerCase();
  const checksum = Buffer.from(file.sha256, 'hex').toString('base64');
  let result;
  try {
    result = await aws(
      's3api',
      'put-object',
      {
        Bucket: bucket,
        Key: file.name,
        ExpectedBucketOwner: owner,
        ChecksumSHA256: checksum,
        ContentLength: file.size,
        ContentType: CONTENT_TYPES[extension] ?? 'application/octet-stream',
        CacheControl: STATIC_CACHE_CONTROL,
        ServerSideEncryption: 'AES256',
        IfNoneMatch: '*',
      },
      { body: join(directory, file.name) }
    );
  } catch (error) {
    if (!error.ambiguous && error.code !== 'aws_setup_object_exists') throw error;
    result = await aws('s3api', 'head-object', {
      Bucket: bucket,
      Key: file.name,
      ExpectedBucketOwner: owner,
      ChecksumMode: 'ENABLED',
    });
    if (result.ContentLength !== file.size) fail('console_static_mismatch');
  }
  if (result.ChecksumSHA256 !== checksum) fail('console_static_mismatch');
}

/**
 * Runs the given guided stages in order, each at most once per call. Returns
 * `{ status: 'complete' }` or `{ status: 'inProgress', stage }` (something to wait for).
 */
export async function runGuidedStages(stages, context) {
  const { state, save, progress = () => undefined } = context;
  for (const stage of stages) {
    if (state.stages[stage]?.status === 'complete') continue;
    state.currentStage = stage;
    state.status = 'inProgress';
    delete state.code;
    await save();
    progress({ stage, status: 'running' });
    try {
      const result = await runStage(stage, context);
      if (result.status === 'inProgress') return { status: 'inProgress', stage };
      state.stages[stage] = { ...state.stages[stage], ...result, status: 'complete' };
      await save();
    } catch (error) {
      state.status = 'blocked';
      state.code = error instanceof AwsSetupError ? error.code : 'aws_setup_execution_failed';
      await save();
      throw error instanceof AwsSetupError
        ? error
        : new AwsSetupError('aws_setup_execution_failed');
    }
  }
  if (stages.at(-1) === GUIDED_STAGES.at(-1)) {
    state.status = 'complete';
    delete state.currentStage;
    await save();
  }
  return { status: 'complete' };
}

async function runStage(stage, context) {
  const { plan, phaseOne, state, save, root, directory, record, session, dependencies } = context;
  const domain = record.domain;
  const config = plan.config;
  const origin = normalizeSetupAdminApi(config).origin;
  const consoleConfig = config.freshEnvironment.console;
  const oidc = normalizeSetupOidc(config, origin);
  const output = (record, key) => record?.outputs?.[key] ?? fail(`console_output_missing_${key}`);
  const foundation = (key) => output(phaseOne.stages.foundation, key);
  const consoleStackName = config.stacks[CONSOLE_STACK].name;
  // Exact names, granted exactly by the console roles stack (no prefix another environment shares).
  const staticBucketName = consoleStaticBucketName({
    accountId: config.target.accountId,
    region: config.target.region,
    consoleStackName,
  });
  const transports = async (host = domain) => {
    // The bootstrap identity is checked once by the session; the scoped transports share its profile.
    await session.bootstrap();
    return domainTransports({
      createAws: dependencies.createAws ?? createAwsSetupCli,
      profile: config.identities.bootstrap.profile,
      region: config.target.region,
      domain: host,
    });
  };
  // Every public host's domain record (guided.json), the console host's first.
  const domains = guidedDomains(record);
  const stack = async (kind, parameters, aws, roleArn, resourceTypes) =>
    executeSetupStack({
      aws,
      state,
      stage,
      save,
      spec: config.stacks[kind],
      body: await pinnedTemplate(root, plan, kind),
      parameters,
      roleArn,
      resourceTypes,
    });

  if (stage === 'domain') {
    const done = [];
    for (const host of domains) {
      if (host.mode !== 'route53') continue;
      const aws = await transports(host);
      const certificates = await readCertificates(aws, host);
      // ACM adds the validation record a few seconds after the request.
      if (Object.values(certificates).some((item) => item.managed && !item.validation))
        return { status: 'inProgress' };
      const records = await ensureZoneRecords(
        aws.regional,
        host,
        validationRecords(certificates),
        host === domain
          ? 'Authrim console host certificate validation'
          : 'Authrim public host certificate validation'
      );
      done.push(...records.map(({ name, type, state: s }) => ({ name, type, state: s })));
    }
    return {
      mode: domain.mode,
      ...(domains.length > 1 ? { modes: domains.map(({ host, mode }) => ({ host, mode })) } : {}),
      records: done,
    };
  }
  if (stage === 'certificates') {
    const statuses = {};
    const byHost = [];
    for (const host of domains) {
      const certificates = await readCertificates(await transports(host), host);
      const own = Object.fromEntries(
        Object.entries(certificates).map(([which, item]) => [which, item.status])
      );
      if (host === domain) Object.assign(statuses, own);
      byHost.push({ host: host.host, statuses: own });
    }
    const all = byHost.flatMap((item) => Object.values(item.statuses));
    const result = { statuses, ...(byHost.length > 1 ? { hosts: byHost } : {}) };
    if (all.every((status) => status === 'ISSUED')) return result;
    // One issued and another still validating is a normal wait (ACM validates each Region and
    // host on its own); only a state that will never become ISSUED stops the run.
    if (all.some((status) => !['ISSUED', 'PENDING_VALIDATION'].includes(status)))
      fail('domain_certificate_not_issuable');
    return { status: 'inProgress' };
  }
  if (stage === 'console-bind')
    return stack(
      CONSOLE_ROLES_STACK,
      {
        OperatorRoleName: config.identities.operator.principalArn.split('/').at(-1),
        ConsoleStackName: consoleStackName,
        StaticBucketName: staticBucketName,
        AssetsBucketName: foundation('AssetsBucketName'),
        AssetPrefix: config.assets.prefix,
        WebAdapterLayerArn: consoleConfig.webAdapterLayerArn,
        OriginVerifySecretVersionId: consoleConfig.originVerifySecretVersionId,
      },
      await session.bootstrap()
    );
  // Every stage that reads the package checks the private copy against the plan first.
  const pinned = () => verifyConsolePackage(directory, consoleConfig.package);
  if (stage === 'console-package') {
    const { zip, static: files } = await pinned();
    return { receipt: { zip, static: files } };
  }
  if (stage === 'console-upload') {
    const { zip } = await pinned();
    const aws = await session.operator();
    const versioning = await aws('s3api', 'get-bucket-versioning', {
      Bucket: foundation('AssetsBucketName'),
      ExpectedBucketOwner: config.target.accountId,
    });
    if (versioning.Status !== 'Enabled')
      throw new AwsSetupError('aws_setup_bucket_versioning_required');
    return {
      receipt: await uploadExecutionObject({
        aws,
        bucket: foundation('AssetsBucketName'),
        owner: config.target.accountId,
        prefix: config.assets.prefix,
        path: zip.path,
        expectedSha256: zip.sha256,
      }),
    };
  }
  if (stage === 'console') {
    await pinned();
    const artifact = state.stages['console-upload'].receipt;
    if (artifact.sha256 !== undefined && artifact.sha256 !== consoleConfig.package.sha256)
      fail('console_package_changed');
    const bind = state.stages['console-bind'];
    // The roles stack's function role, checked against the name the plan derives.
    const functionRoleArn = output(bind, 'ConsoleFunctionRoleArn');
    if (
      functionRoleArn !== consoleRoleArn({ accountId: config.target.accountId, consoleStackName })
    )
      fail('console_output_invalid');
    return stack(
      CONSOLE_STACK,
      {
        AssetsBucketName: foundation('AssetsBucketName'),
        ConsoleArtifactKey: artifact.key,
        ConsoleArtifactObjectVersion: artifact.versionId,
        WebAdapterLayerArn: consoleConfig.webAdapterLayerArn,
        ConsoleOrigin: origin,
        // On the console host /api/admin/* and /health/ready go to the serving function through
        // that host's distribution (the edge stack), the rest to the console.
        ApiBackendUrl: origin,
        PublicApiBaseUrl: origin,
        AuthrimIssuer: origin,
        StaticBucketName: staticBucketName,
        ConsoleRoleArn: functionRoleArn,
      },
      await session.operator(),
      output(bind, 'ConsoleCfnServiceRoleArn'),
      // The operator's console policy requires exactly this list (admin-console-roles.yaml).
      [...CONSOLE_RESOURCE_TYPES]
    );
  }
  if (stage === 'console-static') {
    const { static: pin, files } = await pinned();
    const aws = await session.operator();
    const bucket = output(state.stages.console, 'StaticBucketName');
    if (bucket !== staticBucketName) fail('console_output_invalid');
    // Uploaded at the bucket root: the stack is deployed with the default (empty) prefix.
    if ((state.stages.console.outputs?.StaticAssetsPrefix ?? '') !== '')
      fail('console_output_invalid');
    const filesSha256 = pin.filesSha256;
    for (const file of files)
      await putStaticFile({
        aws,
        bucket,
        owner: config.target.accountId,
        directory: pin.path,
        file,
      });
    return { bucket, fileCount: files.length, filesSha256 };
  }
  if (stage === 'edge') {
    const consoleOutputs = state.stages.console;
    const bucket = output(consoleOutputs, 'StaticBucketName');
    if (bucket !== staticBucketName) fail('console_output_invalid');
    const workload = phaseOne.stages.workload;
    const separateAdmin = oidc.layout.admin !== oidc.layout.issuer;
    const parameters = edgeStackParameters({
      oidc,
      consoleConfig,
      workload: {
        issuer: output(workload, 'RegionalDomainName'),
        ...(separateAdmin ? { admin: output(workload, 'AdminRegionalDomainName') } : {}),
      },
      console: {
        originDomainName: output(consoleOutputs, 'ConsoleOriginDomainName'),
        bucketName: bucket,
        bucketDomainName: output(consoleOutputs, 'StaticBucketDomainName'),
      },
    });
    // The bootstrap identity deploys it, as it does the console roles stack: no deployment role
    // may create CloudFront distributions or set the static bucket's policy. The change set
    // carries exactly the edge template's resource types.
    const result = await stack(EDGE_STACK, parameters, await session.bootstrap(), undefined, [
      ...EDGE_RESOURCE_TYPES,
    ]);
    const pending = pendingLoginHost(oidc.layout);
    return pending ? { ...result, pending: [pending] } : result;
  }
  const distributionOf = (host) => {
    const value = hostDistribution(oidc.layout, state.stages.edge?.outputs, host);
    if (!/^d[a-z0-9]{1,32}\.cloudfront\.net$/u.test(value ?? '')) fail('console_output_invalid');
    return value;
  };
  // `key` names the host's slot in the stage's state; the console host's record sits at the
  // stage's top (its earlier shape).
  const pointHost = async (host, distribution, purpose, key) => {
    if (host.mode === 'route53') {
      const aws = (await transports(host)).regional;
      const listed = (records) =>
        records.map(({ name, type, state: s }) => ({ name, type, state: s }));
      const slot = () => (key ? state.stages[stage]?.[key] : state.stages[stage]);
      // The change sent by an earlier poll (or an interrupted run): only waited for, never re-sent.
      let change = slot()?.aliasChange;
      if (!change) {
        const records = await ensureZoneRecords(
          aws,
          host,
          aliasRecords(host.host, distribution, purpose),
          purpose === 'console-host' ? 'Authrim console host alias' : 'Authrim public host alias',
          async (id, states) => {
            const aliasChange = { id, records: listed(states) };
            state.stages[stage] = key
              ? { ...state.stages[stage], [key]: { aliasChange } }
              : { ...state.stages[stage], aliasChange };
            await save();
          }
        );
        // Nothing sent: the aliases were already there (no change of this run to wait for).
        change = slot()?.aliasChange ?? { records: listed(records) };
      }
      // Bounded by the run's deadline: each poll asks once, and the run waits between polls.
      if (change.id !== undefined && !(await zoneChangeInSync(aws, change.id))) return undefined;
      return { mode: host.mode, distribution, records: change.records };
    }
    if (!(await hostResolvesTo(host.host, distribution, dependencies.resolver))) return undefined;
    return { mode: host.mode, distribution };
  };
  if (stage === 'console-dns') {
    const host = consoleHost(origin);
    if (host !== domain.host) fail('console_output_invalid');
    const result = await pointHost(domain, distributionOf(host), 'console-host');
    return result ?? { status: 'inProgress' };
  }
  if (stage === 'hosts-dns') {
    const pending = pendingLoginHost(oidc.layout);
    const hosts = [];
    for (const key of ['issuer', 'login']) {
      const host = record.hosts?.[key];
      if (!host) continue;
      if (pending?.host === host.host) {
        hosts.push({ host: host.host, pending: pending.pending });
        continue;
      }
      const result = await pointHost(host, distributionOf(host.host), `${key}-host`, key);
      if (!result) return { status: 'inProgress' };
      hosts.push({ host: host.host, ...result });
    }
    return { hosts };
  }
  if (stage === 'console-ready') {
    if (!(await consoleReady(origin, dependencies.httpsGet))) return { status: 'inProgress' };
    return { origin };
  }
  if (TENANT_STAGES.includes(stage)) {
    // The job function of the deployment it currently follows (phase two once finalize started).
    const job = await context.job();
    const status = () => tenantStatus(job);
    if (stage === 'tenant-bootstrap') {
      let current = await status();
      if (current.phase === 'bootstrapping') {
        // The token family id of guided.json, which the plan's config (and so the serving
        // manifest's `oidc` block) carries: both must be the one the job records.
        if (record.oidc?.tokenFamilyId !== oidc.tokenFamilyId) fail('tenant_token_family_invalid');
        await invokeTenantBootstrap({
          ...job,
          layout: { issuerOrigin: oidc.issuerOrigin, loginUiOrigin: oidc.loginUiOrigin },
          tokenFamilyId: oidc.tokenFamilyId,
        });
        current = await status();
      }
      if (current.phase === 'bootstrapping') fail('tenant_status_invalid');
      return { phase: current.phase };
    }
    if (stage === 'tenant-enable') {
      let current = await status();
      if (current.phase === 'bootstrapping')
        throw new AwsSetupError('aws_tenant_bootstrap_incomplete');
      if (current.phase === 'prepared') {
        await invokeTenantEnable(job);
        current = await status();
      }
      if (current.phase !== 'enabled') fail('tenant_status_invalid');
      if (current.readiness !== 'ready') throw new AwsSetupError(current.readiness);
      return { phase: current.phase };
    }
    // tenant-ready: the issuer host answers for the tenant (a pending login host is not waited for).
    const issuer = oidc.issuerOrigin;
    if (!(await tenantReady(issuer, dependencies.httpsGet))) return { status: 'inProgress' };
    return { origin: issuer };
  }
  fail('stage_unknown');
}
/**
 * The issuer host answers for the tenant: `/health/ready` 200 with `tenant: "ready"`, and
 * `/.well-known/jwks.json` 200 with a non-empty key set none of whose keys is an encryption key.
 * Only the plan's own issuer origin, the same request rules as the console probe.
 */
export async function tenantReady(issuerOrigin, get = httpsGet) {
  const json = (result) => {
    if (result?.statusCode !== 200 || typeof result.body !== 'string') return undefined;
    try {
      return JSON.parse(result.body);
    } catch {
      return undefined;
    }
  };
  const health = json(await get(readinessUrl(issuerOrigin)));
  if (health?.tenant !== 'ready') return false;
  const jwks = json(
    await get(`${issuerOrigin}/.well-known/jwks.json`, { maxBytes: JWKS_MAX_BYTES })
  );
  return (
    Array.isArray(jwks?.keys) &&
    jwks.keys.length > 0 &&
    jwks.keys.every((key) => key && typeof key === 'object' && key.use !== 'enc')
  );
}

/** Saves the console state (0600, atomic). */
export const consoleStateSaver = (path, state) => () => writeGuidedFile(path, state);
