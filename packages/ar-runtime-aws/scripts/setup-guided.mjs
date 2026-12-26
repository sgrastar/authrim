/**
 * The guided AWS setup: non-interactive, JSON-in/JSON-out steps that a front end sequences, from
 * nothing to a new environment whose first administrator has enrolled a passkey.
 *
 *   derive        --bootstrap-profile <p> [--region <r>] [--console-host <h>
 *                 [--issuer-host <h>] [--login-host <h>]]      read-only account facts; with a
 *                                                              host also `dns` (automatic|manual)
 *                                                              and `hostedZone` {id, name}, and
 *                                                              `hosts` (each distinct host's)
 *   configure     --answers <file> [--expected-account <id>] [--expected-principal <arn>]
 *                 [--writes <set>]                             (the write set a later finalize
 *                                                              without --writes takes, saved once)
 *                                                              the console package (pinned), the
 *                                                              input and origin-verify secrets,
 *                                                              every public host's zone and
 *                                                              certificates, config.json; with
 *                                                              --expected-account (or
 *                                                              --expected-principal) it refuses
 *                                                              (expected_account_mismatch,
 *                                                              expected_principal_mismatch)
 *                                                              before any write when the profile
 *                                                              resolves to another account (or
 *                                                              bootstrap principal)
 *   domain        --name <n>                                   the public hosts' DNS records
 *   domain-status --name <n>                                   certificates issued? hosts resolve?
 *   run           --name <n> [--through <stage>]               plan, apply and resume to the end,
 *                                                              the console and the tenant
 *                                                              included (`--through console-ready`
 *                                                              stops before the tenant stages)
 *   signing-keys  --name <n>                                   initialize-signing-keys (idempotent)
 *   issue-admin   --name <n> --email <e> [--display-name <d>] [--ttl-seconds <s>]
 *   admin-status  --name <n>                                   enrolled? pending token?
 *   close-admin   --name <n>                                   close-admin-setup
 *   finalize      --name <n> [--writes users|clients|directory|administration|settings|none]   phase two
 *                 (default users; users only in a new environment, and never narrowed after)
 *   status        --name <n>                                   where the environment is (and
 *                                                              `adminEmail` once a link is issued)
 *   adopt-source  --name <n>                                   local only, no AWS request: pins
 *                                                              the checkout's source in the plans
 *                                                              when only the source digest and
 *                                                              templates no stage used changed;
 *                                                              any other difference is refused
 *                                                              with `differences` (key paths,
 *                                                              setup-guided-adopt-source.mjs)
 *
 * The public hosts (console, issuer, login: setup-guided-hosts.mjs) are chosen once at configure
 * and are permanent: a re-run with other hosts is refused, and an environment configured before
 * they existed is refused as `aws_setup_guided_environment_predates_oidc` (new environments only;
 * there is no update path).
 *
 * Commands that act as the operator also take `--mfa-serial <arn> --mfa-code <123456>` when the
 * bootstrap principal is an IAM user (the operator role's trust requires MFA); the code is used
 * once and never stored.
 *
 * Every command prints exactly one JSON line on stdout; a refusal is `{ status: 'blocked', code }`
 * with exit status 2, plus `addresses` (`{ url, expected, statusCode }`) when public addresses do
 * not answer as declared (`aws_setup_guided_address_mismatch`), or when the run gave up waiting for
 * one (`aws_setup_guided_run_timeout`; that entry also has `waiting: true`, and `statusCode` 0 when
 * nothing answered).
 * Ctrl+C / SIGTERM: see setup-guided-interrupt.mjs (the request in flight finishes, the locks are released, `aws_setup_guided_interrupted`; the same command resumes). `run` and `finalize` also print progress lines `{ stage, status }` on stderr.
 * The setup token appears only in `issue-admin`'s stdout line; operator credentials appear nowhere.
 * Files live in the fixed layout of setup-guided-layout.mjs; digests are carried internally and
 * every apply/resume still re-derives the plan (verifyExecutionPlan).
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AwsSetupError, createAwsSetupCli } from './setup-aws-cli.mjs';
import {
  canonicalSetupJson,
  lockSetupState,
  readSetupJson,
  setupDigest,
} from './setup-execution-state.mjs';
import {
  createExecutionPlan,
  ENVIRONMENT_NAME,
  EXECUTION_STAGES,
  normalizeExecutionConfig,
} from './setup-execution-plan.mjs';
import { executeAwsSetup } from './setup-executor.mjs';
import { assertSetupIdentity } from './setup-cloudformation.mjs';
import { normalizeSetupSigningKeyStore } from './setup-signing-key-store.mjs';
import {
  normalizeSetupAdminApi,
  SETUP_USERS_REQUIRES_NEW_ENVIRONMENT,
} from './setup-admin-api.mjs';
import { ADMIN_TASK_ROLES_RECORD, ADMIN_TASK_ROLES_STACK } from './setup-database-engine.mjs';
import {
  guidedPaths,
  prepareGuidedDirectory,
  readGuidedFile,
  readGuidedRecord,
  writeGuidedFile,
} from './setup-guided-layout.mjs';
import {
  deriveGuidedTarget,
  ensureGuidedSecrets,
  guidedConfiguration,
  normalizeGuidedAnswers,
} from './setup-guided-environment.mjs';
import { createOperatorSession } from './setup-operator-session.mjs';
import { adoptGuidedSource } from './setup-guided-adopt-source.mjs';
import { interruptibleDependencies, runWithSignals } from './setup-guided-interrupt.mjs';
import {
  aliasRecords,
  domainTransports,
  findHostedZone,
  guidedDomains,
  hostResolvesTo,
  manualRecords,
  prepareGuidedDomain,
  prepareGuidedHosts,
  readCertificates,
  validationRecords,
} from './setup-guided-domain.mjs';
import {
  EDGE_STACK,
  guidedHostLayout,
  hostDistribution,
  normalizeSetupOidc,
  TENANT_EDGE_RECORD,
  TENANT_EDGE_STACK,
} from './setup-guided-hosts.mjs';
import { CONSOLE_STACK } from './setup-console-config.mjs';
import { loginUiBuildEnvironment } from './setup-login-ui-config.mjs';
import {
  CONSOLE_READY_STAGE,
  CONSOLE_STAGES,
  consolePackagePins,
  GUIDED_STAGES,
  LOGIN_UI_COPY,
  TENANT_STAGES,
  packageGuidedConsole,
  packageGuidedLoginUi,
  withPackageBuildLock,
  verifyConsolePackage,
  consoleStateSaver,
  readConsoleState,
  runGuidedStages,
} from './setup-guided-console.mjs';
import {
  checkGuidedJobFunction,
  closeGuidedAdminSetup,
  guidedAdminSetupStatus,
  initializeGuidedSigningKeys,
  issueGuidedAdminSetup,
} from './setup-guided-maintenance.mjs';
import {
  assertPhaseTwoPlan,
  DEFAULT_FINALIZE_WRITES,
  FINALIZE_WRITES,
  phaseTwoConfig,
  phaseTwoState,
  phaseTwoWrites,
} from './setup-guided-phase-two.mjs';
import {
  EGRESS_RELAY_STACK,
  ENVIRONMENT_PREDATES_EGRESS_RELAY,
  hasEgressRelay,
} from './setup-egress-relay.mjs';
import {
  ENVIRONMENT_PREDATES_TEMPLATE_STORE,
  TEMPLATE_STORE_STACK,
} from './setup-template-store.mjs';

const fail = (code) => {
  throw new AwsSetupError(`aws_setup_guided_${code}`);
};
const same = (left, right) => canonicalSetupJson(left) === canonicalSetupJson(right);
const digest = (value) => setupDigest(canonicalSetupJson(value));
/** A run never loops forever: two hours of observations at most, then a named refusal. */
export const GUIDED_RUN_TIMEOUT_MS = 2 * 60 * 60_000;
const GUIDED_POLL_MS = 15_000;
const MFA = ['mfa-serial', 'mfa-code'];
/** A bootstrap principal as derive reports it: an IAM role or an IAM user of an account. */
const PRINCIPAL_ARN = /^arn:aws:iam::\d{12}:(?:role|user)\/[A-Za-z0-9/+=,.@_-]{1,512}$/u;
const CONSOLE_HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;
const COMMANDS = {
  derive: ['bootstrap-profile', 'region', 'console-host', 'issuer-host', 'login-host'],
  configure: ['answers', 'expected-account', 'expected-principal', 'writes'],
  domain: ['name'],
  'domain-status': ['name'],
  run: ['name', 'through', ...MFA],
  'signing-keys': ['name', ...MFA],
  'issue-admin': ['name', 'email', 'display-name', 'ttl-seconds', ...MFA],
  'admin-status': ['name', ...MFA],
  'close-admin': ['name', ...MFA],
  finalize: ['name', 'writes', ...MFA],
  status: ['name', ...MFA],
  'adopt-source': ['name'],
};

function parseArguments(args) {
  const [command, ...rest] = args;
  const allowed = COMMANDS[command];
  if (!allowed || rest.length % 2) fail('arguments_invalid');
  const options = {};
  for (let index = 0; index < rest.length; index += 2) {
    const key = rest[index]?.slice(2);
    if (
      !rest[index]?.startsWith('--') ||
      !allowed.includes(key) ||
      options[key] !== undefined ||
      !rest[index + 1]
    )
      fail('arguments_invalid');
    options[key] = rest[index + 1];
  }
  if (allowed.includes('name') && !options.name) fail('arguments_invalid');
  if ((options['mfa-serial'] === undefined) !== (options['mfa-code'] === undefined))
    fail('arguments_invalid');
  return { command, options };
}

/** The environment as written by configure; the config is required for every later step. */
async function loadEnvironment(home, name) {
  const paths = guidedPaths(home, name);
  const config = await readGuidedFile(paths.config);
  if (!config) fail('not_configured');
  // Configured before the public hosts existed: no update path (new environments only).
  if (config.freshEnvironment?.console !== undefined && config.freshEnvironment.oidc === undefined)
    fail('environment_predates_oidc');
  return { paths, config: normalizeExecutionConfig(config), record: await readGuidedRecord(paths) };
}

/**
 * The deployment token family id, generated once with the setup package's generator and kept in
 * guided.json (`oidc.tokenFamilyId`): every re-run of configure finds the same one. Not a secret
 * (every token carries it), but never printed.
 */
async function ensureTokenFamilyId(record, save, dependencies) {
  if (record.oidc?.tokenFamilyId !== undefined) {
    if (!/^[A-Za-z0-9_-]{22}$/u.test(record.oidc.tokenFamilyId)) fail('record_invalid');
    return record.oidc.tokenFamilyId;
  }
  const generate =
    dependencies.generateTokenFamilyId ??
    (await import('../../setup/src/core/token-family-id.ts')).generateTokenFamilyId;
  record.oidc = { tokenFamilyId: generate() };
  await save();
  return record.oidc.tokenFamilyId;
}

/** The lock taken; `run` then reads what it writes (guided.json included) again under it. */
async function withGuidedLock(paths, dependencies, run) {
  await prepareGuidedDirectory(paths);
  const unlock = await (dependencies.lockSetupState ?? lockSetupState)(paths.guided);
  try {
    return await run();
  } finally {
    await unlock();
  }
}

function operatorSession(config, options, dependencies) {
  return createOperatorSession({
    config,
    ...(options['mfa-serial']
      ? { mfa: { serialNumber: options['mfa-serial'], tokenCode: options['mfa-code'] } }
      : {}),
    ...(dependencies.createAws ? { createAws: dependencies.createAws } : {}),
    ...(dependencies.now ? { now: dependencies.now } : {}),
  });
}

/** A plan file, written once; a later call refuses a config that no longer matches it. */
async function pinnedPlan(path, config, root, dependencies) {
  let plan = await readGuidedFile(path);
  if (plan) {
    if (!same(plan.config, normalizeExecutionConfig(config))) fail('inputs_changed');
  } else {
    plan = await (dependencies.createPlan ?? createExecutionPlan)(config, root);
    await writeGuidedFile(path, plan);
  }
  return { plan, planSha256: digest(plan) };
}

/** Apply, then resume until complete (or `through`), blocked or out of time. Resumable. */
async function executePhase({ plan, planSha256, statePath, root, through, session, dependencies }) {
  const now = dependencies.now ?? Date.now;
  const sleep = dependencies.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  const progress = dependencies.progress ?? (() => undefined);
  const deadline = now() + (dependencies.timeoutMs ?? GUIDED_RUN_TIMEOUT_MS);
  const throughStages = EXECUTION_STAGES.slice(0, EXECUTION_STAGES.indexOf(through) + 1);
  for (;;) {
    if (now() > deadline) fail('run_timeout');
    const exists = (await readGuidedFile(statePath)) !== undefined;
    const result = await executeAwsSetup(
      { mode: exists ? 'resume' : 'apply', plan, planSha256, statePath, root, through },
      {
        verifyPlan: dependencies.verifyPlan,
        createAws: dependencies.createAws,
        prepare: dependencies.prepare,
        progress: ({ stage, status }) => progress({ stage, status }),
        assumedOperator: () => session.operator(),
      }
    );
    if (result.status === 'complete') {
      progress({ stage: 'complete', status: 'complete' });
      return result;
    }
    const state = await readGuidedFile(statePath);
    if (
      through !== 'complete' &&
      throughStages.every((stage) => state.stages[stage]?.status === 'complete')
    )
      return { status: 'inProgress', stage: through, operationId: result.operationId };
    progress({ stage: result.stage, status: 'waiting' });
    await sleep(dependencies.pollMs ?? GUIDED_POLL_MS);
  }
}

/**
 * The run's ordered stages: the executor's, with the console host's around them (see
 * setup-guided-console.mjs): `domain` first, `certificates` after `manifest` (only the workload
 * needs the regional certificate), the console stages after `complete`.
 */
export function guidedRunStages(config) {
  if (config.freshEnvironment?.console === undefined) return [...EXECUTION_STAGES];
  const split = EXECUTION_STAGES.indexOf('manifest') + 1;
  return [
    'domain',
    ...EXECUTION_STAGES.slice(0, split),
    'certificates',
    ...EXECUTION_STAGES.slice(split),
    ...CONSOLE_STAGES,
    ...TENANT_STAGES,
  ];
}

/** Consecutive runs of executor stages and of guided stages. */
function runSegments(stages) {
  const segments = [];
  for (const stage of stages) {
    const kind = EXECUTION_STAGES.includes(stage) ? 'executor' : 'guided';
    if (segments.at(-1)?.kind === kind) segments.at(-1).stages.push(stage);
    else segments.push({ kind, stages: [stage] });
  }
  return segments;
}

/**
 * The guided stages, polled until complete, blocked or out of time: `observe(progress)` runs them
 * once (runGuidedStages) and the phase waits between two observations. Out of time while a public
 * address was not ready, the refusal names it.
 */
async function guidedPhase({ observe, dependencies }) {
  const now = dependencies.now ?? Date.now;
  const sleep = dependencies.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  const progress = dependencies.progress ?? (() => undefined);
  const deadline = now() + (dependencies.timeoutMs ?? GUIDED_RUN_TIMEOUT_MS);
  let waitingFor;
  for (;;) {
    if (now() > deadline) {
      const error = new AwsSetupError('aws_setup_guided_run_timeout');
      if (waitingFor) error.addresses = [{ ...waitingFor, waiting: true }];
      throw error;
    }
    const result = await observe(progress);
    if (result.status === 'complete') return result;
    waitingFor = result.waitingFor;
    progress({ stage: result.stage, status: 'waiting' });
    await sleep(dependencies.pollMs ?? GUIDED_POLL_MS);
  }
}

/** What the guided stages read: the run's plan and session, the files as they are now. */
async function guidedStageContext({
  paths,
  plan,
  consoleState,
  record,
  root,
  session,
  dependencies,
}) {
  return {
    plan,
    phaseOne: (await readGuidedFile(paths.state)) ?? { stages: {} },
    state: consoleState,
    save: consoleStateSaver(paths.console, consoleState),
    root,
    directory: `${paths.console}.assets`,
    record,
    // The tenant stages' job function: the deployment it currently follows.
    job: () => jobContext(paths, session),
    session,
    dependencies,
  };
}

/**
 * The tenant stages, polled without holding the guided lock while waiting: the administrator's
 * commands (issue-admin, admin-status, close-admin, finalize) take it meanwhile. Each observation
 * takes the lock and reads the console state and guided.json again under it (another command or
 * another run may have changed them in between), so a stage another run completed is skipped and
 * no stage state is written over a later one; the maintenance actions behind the stages are
 * idempotent and each stage asks `tenant-status` first. When another live command holds the lock
 * at the moment of an observation (`aws_setup_locked`), that observation is pending: the phase
 * waits without the lock and observes again, within the same deadline. A stale or unreadable lock
 * still stops the run.
 */
function tenantPhase({ stages, paths, plan, planSha256, root, session, dependencies }) {
  let stage = stages[0];
  let waitingFor;
  return guidedPhase({
    dependencies,
    observe: async (progress) => {
      let entered = false;
      let result;
      try {
        result = await withGuidedLock(paths, dependencies, async () => {
          entered = true;
          const record = await readGuidedRecord(paths);
          if (!record.domain) fail('domain_not_prepared');
          const consoleState = await readConsoleState(paths.console, planSha256);
          const context = await guidedStageContext({
            paths,
            plan,
            consoleState,
            record,
            root,
            session,
            dependencies,
          });
          return runGuidedStages(stages, { ...context, progress });
        });
      } catch (error) {
        // Only the lock's own refusal for a live holder: this observation never started.
        if (!entered && error instanceof AwsSetupError && error.code === 'aws_setup_locked')
          return { status: 'inProgress', stage, waitingFor };
        throw error;
      }
      if (result.stage) stage = result.stage;
      waitingFor = result.waitingFor;
      return result;
    },
  });
}

/**
 * The public hosts' certificates, records and resolution, as the bootstrap identity. The top-level
 * fields are the console host's (as before); `hosts` has every distinct host, the console host
 * first, each with its roles, its own records and its distribution (or why there is none yet).
 */
async function describeDomain({ paths, config, record, dependencies, full }) {
  const domain = record.domain;
  if (!domain || config.freshEnvironment?.console === undefined) fail('domain_not_prepared');
  const oidc = normalizeSetupOidc(config, normalizeSetupAdminApi(config).origin);
  const layout = oidc.layout;
  const consoleState = await readGuidedFile(paths.console);
  const edge = consoleState?.stages?.[EDGE_STACK]?.outputs;
  const domains = guidedDomains(record);
  if (domains.length !== layout.hosts.length) fail('domain_not_prepared');
  const hosts = [];
  for (const host of domains) {
    const transports = domainTransports({
      createAws: dependencies.createAws ?? createAwsSetupCli,
      profile: config.identities.bootstrap.profile,
      region: config.target.region,
      domain: host,
    });
    if (host === domain)
      await assertSetupIdentity(transports.regional, config.identities.bootstrap, config.target);
    const certificates = await readCertificates(transports, host);
    const statuses = Object.fromEntries(
      Object.entries(certificates).map(([which, item]) => [which, item.status])
    );
    const roles = layout.hosts.find((item) => item.host === host.host)?.roles;
    if (!roles) fail('domain_not_prepared');
    const distribution = hostDistribution(layout, edge, host.host);
    const tenantDistribution =
      host.host === layout.issuer
        ? consoleState?.stages?.[TENANT_EDGE_RECORD]?.outputs?.TenantDistributionDomainName
        : undefined;
    const purpose =
      host === domain ? 'console-host' : host.host === layout.issuer ? 'issuer-host' : 'login-host';
    const zone = host.mode === 'route53' ? { hostedZoneId: host.hostedZoneId } : {};
    if (full) {
      hosts.push({
        host: host.host,
        roles,
        mode: host.mode,
        ...zone,
        certificates: statuses,
        // route53: what the tool creates in the zone; manual: what the owner must create.
        records:
          host.mode === 'manual'
            ? manualRecords(certificates, host.host, distribution, purpose, tenantDistribution)
            : [
                ...validationRecords(certificates),
                ...(distribution ? aliasRecords(host.host, distribution, purpose) : []),
                ...(tenantDistribution
                  ? aliasRecords(`*.${host.host}`, tenantDistribution, 'tenant-wildcard')
                  : []),
              ],
        ...(distribution ? { distribution } : { pending: 'distribution' }),
      });
      continue;
    }
    const resolves = distribution
      ? await hostResolvesTo(host.host, distribution, dependencies.resolver)
      : false;
    const issued = Object.values(statuses).every((status) => status === 'ISSUED');
    hosts.push({
      host: host.host,
      roles,
      mode: host.mode,
      certificates: statuses,
      distribution: distribution ?? null,
      resolves,
      ready: issued && resolves,
    });
  }
  const own = hosts[0];
  if (full)
    return {
      status: domain.mode,
      host: domain.host,
      ...(domain.mode === 'route53' ? { hostedZoneId: domain.hostedZoneId } : {}),
      certificates: own.certificates,
      records: own.records,
      ...(own.distribution ? { distribution: own.distribution } : { pending: 'distribution' }),
      hosts,
    };
  return {
    status: 'domain-status',
    host: domain.host,
    mode: domain.mode,
    certificates: own.certificates,
    distribution: own.distribution,
    resolves: own.resolves,
    ready: hosts.every((item) => item.ready),
    hosts,
  };
}

/** The deployment the job function currently follows: phase two once its database stage ran. */
async function currentDeployment(paths) {
  const plan = await readGuidedFile(paths.plan);
  const state = await readGuidedFile(paths.state);
  if (!plan || state?.status !== 'complete' || state.planSha256 !== digest(plan))
    fail('run_incomplete');
  const plan2 = await readGuidedFile(paths.plan2);
  const state2 = await readGuidedFile(paths.state2);
  if (plan2 && state2?.stages?.database?.status === 'complete') {
    if (state2.planSha256 !== digest(plan2)) fail('finalize_state_invalid');
    return { phase: 2, plan: plan2, state: state2, statePath: paths.state2, started: true };
  }
  return { phase: 1, plan, state, statePath: paths.state, started: state2 !== undefined };
}

async function jobContext(paths, session) {
  const deployment = await currentDeployment(paths);
  const aws = await session.operator();
  const functionArn = await checkGuidedJobFunction(aws, deployment.plan.config, deployment.state);
  return { deployment, aws, functionArn, directory: `${deployment.statePath}.assets` };
}

/** The sizing the saved configuration holds; none for an environment on the template defaults. */
function configuredCapacity(config) {
  const databaseClass = config.stacks.foundation.parameters?.DatabaseInstanceClass;
  const workload = config.stacks.workload.parameters;
  if (databaseClass === undefined || workload?.ReservedConcurrency === undefined) return undefined;
  const ui = config.stacks[CONSOLE_STACK]?.parameters?.ReservedConcurrency;
  return {
    databaseClass,
    servingConcurrency: Number(workload.ReservedConcurrency),
    apiRateLimit: Number(workload.ApiRateLimit),
    apiBurstLimit: Number(workload.ApiBurstLimit),
    ...(ui === undefined ? {} : { uiConcurrency: Number(ui) }),
  };
}

const commands = {
  async derive({ options, dependencies }) {
    if (!options['bootstrap-profile']) fail('arguments_invalid');
    const host = options['console-host'];
    // The hosts as `configure` will read them from the origins (lowercase, no port or dot).
    for (const key of ['console-host', 'issuer-host', 'login-host'])
      if (options[key] !== undefined && !CONSOLE_HOST.test(options[key])) fail('arguments_invalid');
    // The issuer and login hosts only beside the console host they default to.
    if (host === undefined && (options['issuer-host'] || options['login-host']))
      fail('arguments_invalid');
    let layout;
    if (host !== undefined) {
      const issuer = options['issuer-host'] ?? host;
      layout = guidedHostLayout({
        consoleOrigin: `https://${host}`,
        issuerOrigin: `https://${issuer}`,
        loginUiOrigin: `https://${options['login-host'] ?? issuer}`,
      });
    }
    const derived = await deriveGuidedTarget(
      { bootstrapProfile: options['bootstrap-profile'], region: options.region },
      dependencies
    );
    if (host === undefined) return derived;
    // Read-only, nothing recorded: whether configure will find a zone for each host (automatic
    // certificates and DNS) or list the records for the owner (manual). One transport per host,
    // scoped to it.
    const hosts = [];
    for (const item of layout.hosts) {
      const zone = await findHostedZone(
        (dependencies.createAws ?? createAwsSetupCli)({
          region: derived.region,
          profile: options['bootstrap-profile'],
          scope: { host: item.host },
        }),
        item.host
      );
      hosts.push({
        host: item.host,
        roles: item.roles,
        ...(zone
          ? { dns: 'automatic', hostedZone: { id: zone.hostedZoneId, name: zone.zoneName } }
          : { dns: 'manual' }),
      });
    }
    const { host: _host, roles: _roles, ...own } = hosts[0];
    return { ...derived, ...own, hosts };
  },

  async configure({ options, root, home, dependencies }) {
    if (!options.answers) fail('arguments_invalid');
    const expectedAccount = options['expected-account'];
    if (expectedAccount !== undefined && !/^\d{12}$/u.test(expectedAccount))
      fail('arguments_invalid');
    const expectedPrincipal = options['expected-principal'];
    if (expectedPrincipal !== undefined && !PRINCIPAL_ARN.test(expectedPrincipal))
      fail('arguments_invalid');
    if (options.writes !== undefined && !FINALIZE_WRITES.includes(options.writes))
      fail('arguments_invalid');
    const given = await readSetupJson(resolve(options.answers));
    let answers = normalizeGuidedAnswers(given);
    const paths = guidedPaths(home, answers.name);
    // A name only an environment older than the template store or the egress relay can have: never
    // a new one's.
    if (!ENVIRONMENT_NAME.test(answers.name)) {
      const older = await readGuidedFile(paths.config);
      if (older === undefined) fail('answers_invalid');
      throw new AwsSetupError(
        older.stacks?.[TEMPLATE_STORE_STACK] === undefined
          ? ENVIRONMENT_PREDATES_TEMPLATE_STORE
          : ENVIRONMENT_PREDATES_EGRESS_RELAY
      );
    }
    return withGuidedLock(paths, dependencies, async () => {
      const saved = await readGuidedFile(paths.answers);
      // Read again beside the saved answers: what they never held is not defaulted in now.
      answers = normalizeGuidedAnswers(given, saved);
      if (saved && !same(saved, answers)) fail('answers_changed');
      const derived = await deriveGuidedTarget(
        { bootstrapProfile: answers.bootstrapProfile, region: answers.region },
        dependencies
      );
      // The account the operator confirmed: the profile's credentials may have changed since.
      // Checked before anything is written, locally or in AWS.
      if (expectedAccount !== undefined && derived.accountId !== expectedAccount)
        fail('expected_account_mismatch');
      // The same for the bootstrap principal: the operator role created later trusts it.
      if (expectedPrincipal !== undefined && derived.bootstrapPrincipalArn !== expectedPrincipal)
        fail('expected_principal_mismatch');
      const record = await readGuidedRecord(paths);
      // A record (or config) from before the public hosts existed is not updated: new
      // environments only. Checked before anything is written.
      if (
        record.oidc === undefined &&
        (record.inputSecret !== undefined ||
          record.domain !== undefined ||
          (await readGuidedFile(paths.config)) !== undefined)
      )
        fail('environment_predates_oidc');
      if (!saved) await writeGuidedFile(paths.answers, answers);
      await ensureTokenFamilyId(record, () => writeGuidedFile(paths.guided, record), dependencies);
      // The write set chosen for finalize, kept in the guided record (not the config, so no plan
      // digest changes): set once; a re-run may repeat it or leave it out, not change it. Only
      // checked here; saved once every check of configure has passed.
      if (
        options.writes !== undefined &&
        record.requestedWrites !== undefined &&
        record.requestedWrites !== options.writes
      )
        fail('answers_changed');
      const existing = await readGuidedFile(paths.config);
      // An environment configured before the admin task existed has no admin task roles stack:
      // its re-run keeps it absent (the saved config still compares equal), and it cannot take
      // `users`.
      const olderThanAdminTask =
        existing !== undefined && existing.stacks?.[ADMIN_TASK_ROLES_STACK] === undefined;
      const olderThanTenantEdge =
        existing !== undefined && existing.stacks?.[TENANT_EDGE_STACK] === undefined;
      const olderThanTemplateStore =
        existing !== undefined && existing.stacks?.[TEMPLATE_STORE_STACK] === undefined;
      const olderThanEgressRelay =
        existing !== undefined && existing.stacks?.[EGRESS_RELAY_STACK] === undefined;
      if (olderThanAdminTask && (options.writes === 'users' || options.writes === 'tenants'))
        throw new AwsSetupError(SETUP_USERS_REQUIRES_NEW_ENVIRONMENT);
      // The console package first, before any AWS write: its digests go into the config and so
      // into the plan. A configure re-run keeps the pinned copy while it still matches.
      const assets = `${paths.console}.assets`;
      let consolePackage = existing?.freshEnvironment?.console?.package;
      let loginUiPackage = existing?.freshEnvironment?.loginUi?.package;
      if (consolePackage) await verifyConsolePackage(assets, consolePackage);
      if (loginUiPackage) await verifyConsolePackage(assets, loginUiPackage, LOGIN_UI_COPY);
      // What is not pinned yet is packaged under the checkout's packaging lock: the builds write
      // to directories every environment of this checkout shares.
      if (!consolePackage || !loginUiPackage)
        await withPackageBuildLock(
          {
            root: dependencies.packageBuildLockRoot ?? root,
            lock: dependencies.lockSetupState ?? lockSetupState,
          },
          async () => {
            if (!consolePackage)
              consolePackage = consolePackagePins(
                await (dependencies.packageConsole ?? packageGuidedConsole)({
                  root,
                  directory: assets,
                })
              );
            // The login UI the same way, built with this environment's values (the client
            // bundle carries them), into the same private directory.
            if (!loginUiPackage)
              loginUiPackage = consolePackagePins(
                await (dependencies.packageLoginUi ?? packageGuidedLoginUi)({
                  root,
                  directory: assets,
                  buildEnvironment: loginUiBuildEnvironment(answers),
                })
              );
          }
        );
      const bootstrap = (dependencies.createAws ?? createAwsSetupCli)({
        region: answers.region,
        profile: answers.bootstrapProfile,
      });
      const secrets = await ensureGuidedSecrets({
        aws: bootstrap,
        record,
        save: () => writeGuidedFile(paths.guided, record),
        target: { accountId: derived.accountId, region: derived.region },
        name: answers.name,
      });
      const secret = secrets.input;
      const saveRecord = () => writeGuidedFile(paths.guided, record);
      const layout = guidedHostLayout(answers);
      const certificates = await prepareGuidedDomain({
        record,
        save: saveRecord,
        answers,
        accountId: derived.accountId,
        createAws: dependencies.createAws ?? createAwsSetupCli,
        wildcard: layout.issuer === layout.admin,
        now: dependencies.now,
      });
      const hostCertificates = await prepareGuidedHosts({
        record,
        save: saveRecord,
        answers,
        layout,
        accountId: derived.accountId,
        createAws: dependencies.createAws ?? createAwsSetupCli,
        now: dependencies.now,
      });
      const config = guidedConfiguration(
        answers,
        derived,
        secret,
        certificates,
        paths.config,
        { originVerifySecret: secrets.originVerify, package: consolePackage },
        { tokenFamilyId: record.oidc.tokenFamilyId, hosts: hostCertificates },
        { secret: secrets.loginUi, package: loginUiPackage }
      );
      if (olderThanAdminTask) delete config.stacks[ADMIN_TASK_ROLES_STACK];
      if (olderThanTenantEdge) delete config.stacks[TENANT_EDGE_STACK];
      // Compares equal as before; its next `run` is refused by name (createExecutionPlan).
      if (olderThanTemplateStore) delete config.stacks[TEMPLATE_STORE_STACK];
      if (olderThanEgressRelay) delete config.stacks[EGRESS_RELAY_STACK];
      if (existing && !same(existing, config)) fail('config_changed');
      // Every check has passed. The choice is saved before the config: a configure stopped between
      // the two is run again (no config yet) and repeats the choice, instead of leaving a
      // configured environment without it.
      if (options.writes !== undefined && record.requestedWrites !== options.writes) {
        record.requestedWrites = options.writes;
        await writeGuidedFile(paths.guided, record);
      }
      if (!existing) await writeGuidedFile(paths.config, config);
      return {
        status: 'configured',
        name: answers.name,
        accountId: derived.accountId,
        region: derived.region,
        configSha256: digest(config),
        inputSecret: { arn: secret.arn, versionId: secret.versionId },
        originVerifySecret: {
          arn: secrets.originVerify.arn,
          versionId: secrets.originVerify.versionId,
        },
        loginUiSecret: { arn: secrets.loginUi.arn, versionId: secrets.loginUi.versionId },
        console: { packageSha256: consolePackage.sha256 },
        loginUi: { packageSha256: loginUiPackage.sha256 },
        domain: {
          host: record.domain.host,
          mode: record.domain.mode,
          ...(record.domain.hostedZoneId ? { hostedZoneId: record.domain.hostedZoneId } : {}),
        },
        hosts: guidedDomains(record).map((host) => ({
          host: host.host,
          roles: layout.hosts.find((item) => item.host === host.host).roles,
          mode: host.mode,
          ...(host.hostedZoneId ? { hostedZoneId: host.hostedZoneId } : {}),
        })),
      };
    });
  },

  async run({ options, root, home, dependencies }) {
    const through = options.through ?? 'complete';
    if (![...EXECUTION_STAGES, ...GUIDED_STAGES].includes(through)) fail('arguments_invalid');
    const { paths, config, record } = await loadEnvironment(home, options.name);
    // Refused before any stage: the first one (domain) already writes DNS records.
    if (config.stacks?.[TEMPLATE_STORE_STACK] === undefined)
      throw new AwsSetupError(ENVIRONMENT_PREDATES_TEMPLATE_STORE);
    if (!hasEgressRelay(config)) throw new AwsSetupError(ENVIRONMENT_PREDATES_EGRESS_RELAY);
    const stages = guidedRunStages(config);
    // `complete` is the end of the whole sequence (the console included).
    if (!stages.includes(through)) fail('arguments_invalid');
    const target = through === 'complete' ? stages.length - 1 : stages.indexOf(through);
    // Everything up to the tenant stages under the guided lock; the tenant stages take it per
    // observation only (tenantPhase).
    const held = await withGuidedLock(paths, dependencies, async () => {
      const { plan, planSha256 } = await pinnedPlan(paths.plan, config, root, dependencies);
      const session = operatorSession(plan.config, options, dependencies);
      let consoleState;
      let origin;
      let tenant = [];
      for (const segment of runSegments(stages)) {
        const first = stages.indexOf(segment.stages[0]);
        if (first > target) break;
        const upto = segment.stages.slice(0, target - first + 1);
        if (segment.kind === 'executor') {
          const result = await executePhase({
            plan,
            planSha256,
            statePath: paths.state,
            root,
            through: upto.at(-1),
            session,
            dependencies,
          });
          if (result.status === 'complete') origin = result.origin;
          continue;
        }
        if (!record.domain) fail('domain_not_prepared');
        // The tenant stages are the sequence's last.
        tenant = upto.filter((stage) => TENANT_STAGES.includes(stage));
        const before = upto.filter((stage) => !TENANT_STAGES.includes(stage));
        if (before.length === 0) continue;
        consoleState ??= await readConsoleState(paths.console, planSha256);
        const context = await guidedStageContext({
          paths,
          plan,
          consoleState,
          record,
          root,
          session,
          dependencies,
        });
        await guidedPhase({
          dependencies,
          observe: (progress) => runGuidedStages(before, { ...context, progress }),
        });
      }
      return { plan, planSha256, session, origin, tenant };
    });
    if (held.tenant.length > 0)
      await tenantPhase({
        stages: held.tenant,
        paths,
        plan: held.plan,
        planSha256: held.planSha256,
        root,
        session: held.session,
        dependencies,
      });
    if (target === stages.length - 1)
      return { status: 'complete', stage: 'complete', name: options.name, origin: held.origin };
    return { status: 'inProgress', stage: through, name: options.name };
  },

  async domain({ options, home, dependencies }) {
    const { paths, config, record } = await loadEnvironment(home, options.name);
    return describeDomain({ paths, config, record, dependencies, full: true });
  },

  async 'domain-status'({ options, home, dependencies }) {
    const { paths, config, record } = await loadEnvironment(home, options.name);
    return describeDomain({ paths, config, record, dependencies, full: false });
  },

  async 'signing-keys'({ options, home, dependencies }) {
    const { paths, config } = await loadEnvironment(home, options.name);
    if (normalizeSetupSigningKeyStore(config) === undefined) return { status: 'skipped' };
    return withGuidedLock(paths, dependencies, async () => {
      // Read under the lock: the copy written below must not drop another command's change.
      const record = await readGuidedRecord(paths);
      const job = await jobContext(paths, operatorSession(config, options, dependencies));
      const receipt = await initializeGuidedSigningKeys(job);
      record.signingKeys = { status: 'complete', revision: receipt.revision };
      await writeGuidedFile(paths.guided, record);
      return {
        status: 'signing-keys-initialized',
        changed: receipt.changed,
        revision: receipt.revision,
        created: receipt.created,
      };
    });
  },

  async 'issue-admin'({ options, home, dependencies }) {
    const email = options.email;
    if (typeof email !== 'string' || email.length > 254 || !email.includes('@'))
      fail('arguments_invalid');
    const ttl = options['ttl-seconds'];
    if (ttl !== undefined && !/^\d{1,6}$/u.test(ttl)) fail('arguments_invalid');
    const { paths, config } = await loadEnvironment(home, options.name);
    return withGuidedLock(paths, dependencies, async () => {
      const record = await readGuidedRecord(paths);
      if (record.closed || record.finalized) fail('admin_setup_closed');
      // The setup URL must open: the console is deployed and answers on its host. The tenant
      // stages after it are not waited for.
      if (
        config.freshEnvironment?.console !== undefined &&
        (await readGuidedFile(paths.console))?.stages?.[CONSOLE_READY_STAGE]?.status !== 'complete'
      )
        fail('console_not_ready');
      const job = await jobContext(paths, operatorSession(config, options, dependencies));
      if (
        job.deployment.started ||
        normalizeSetupAdminApi(job.deployment.plan.config).profile !== 'm0_setup'
      )
        fail('admin_setup_closed');
      const issued = await issueGuidedAdminSetup({
        ...job,
        input: {
          email,
          ...(options['display-name'] === undefined
            ? {}
            : { displayName: options['display-name'] }),
          ...(ttl === undefined ? {} : { ttlSeconds: Number(ttl) }),
        },
        ...(dependencies.now ? { now: dependencies.now } : {}),
      });
      // Public values only: never the token. The address is kept so that a front end can show
      // the one the job function accepts from now on (another one is refused as
      // aws_admin_setup_pending_admin_conflict).
      record.issueAdmin = {
        adminUserId: issued.adminUserId,
        email: issued.email,
        expiresAt: issued.expiresAt,
      };
      await writeGuidedFile(paths.guided, record);
      const origin = normalizeSetupAdminApi(config).origin;
      return {
        status: 'issued',
        adminUserId: issued.adminUserId,
        email: issued.email,
        expiresAt: issued.expiresAt,
        setupUrl: `${origin}/setup/complete?token=${encodeURIComponent(issued.token)}`,
      };
    });
  },

  async 'admin-status'({ options, home, dependencies }) {
    const { paths, config } = await loadEnvironment(home, options.name);
    return withGuidedLock(paths, dependencies, async () => {
      const record = await readGuidedRecord(paths);
      const job = await jobContext(paths, operatorSession(config, options, dependencies));
      const result = await guidedAdminSetupStatus(job);
      if (result.enrolled && !record.enrolled) {
        record.enrolled = true;
        await writeGuidedFile(paths.guided, record);
      }
      return { status: 'admin-status', ...result };
    });
  },

  async 'close-admin'({ options, home, dependencies }) {
    const { paths, config } = await loadEnvironment(home, options.name);
    return withGuidedLock(paths, dependencies, async () => {
      const record = await readGuidedRecord(paths);
      const job = await jobContext(paths, operatorSession(config, options, dependencies));
      // After phase two started, close-admin-setup would re-apply read_only over the write grant.
      if (job.deployment.started) fail('finalize_started');
      const result = await closeGuidedAdminSetup(job);
      record.enrolled = true;
      record.closed = { revokedTokens: result.revokedTokens };
      await writeGuidedFile(paths.guided, record);
      return { status: 'closed', revokedTokens: result.revokedTokens };
    });
  },

  async finalize({ options, root, home, dependencies }) {
    if (options.writes !== undefined && !FINALIZE_WRITES.includes(options.writes))
      fail('arguments_invalid');
    const { paths, config } = await loadEnvironment(home, options.name);
    return withGuidedLock(paths, dependencies, async () => {
      const record = await readGuidedRecord(paths);
      if (!record.closed) fail('finalize_requires_close');
      // Without --writes a finalize that already chose (a saved phase-two plan) keeps its choice,
      // whatever the default has become since; a first finalize takes the choice saved at
      // configure, else the default.
      const saved = await readGuidedFile(paths.plan2);
      const writes =
        options.writes ??
        (saved ? phaseTwoWrites(saved) : (record.requestedWrites ?? DEFAULT_FINALIZE_WRITES));
      if (!FINALIZE_WRITES.includes(writes)) fail('arguments_invalid');
      // Leaving `users` or `tenants` would narrow grants/admin task rights phase two never withdraws.
      if (
        saved &&
        ['tenants', 'users'].includes(phaseTwoWrites(saved)) &&
        FINALIZE_WRITES.indexOf(writes) > FINALIZE_WRITES.indexOf(phaseTwoWrites(saved))
      )
        fail('writes_downgrade_unsupported');
      const session = operatorSession(config, options, dependencies);
      // Before phase two starts the job must agree: enrolled, no token pending (close-admin-setup
      // revoked them). Once state-2 exists the job's environment is phase two's while the update
      // runs, so a resumed finalize goes straight on (the check passed when state-2 was written).
      if (!(await readGuidedFile(paths.state2))) {
        const remote = await guidedAdminSetupStatus(await jobContext(paths, session));
        if (!remote.enrolled || remote.pendingToken) fail('finalize_requires_close');
      }
      const plan = await readGuidedFile(paths.plan);
      const state = await readGuidedFile(paths.state);
      // `users` needs the schedule role phase one created; an environment configured before it
      // existed is refused here, before plan-2 or any AWS change (so it can still finish narrower).
      if (
        (writes === 'users' || writes === 'tenants') &&
        state?.stages?.[ADMIN_TASK_ROLES_RECORD]?.status !== 'complete'
      )
        throw new AwsSetupError(SETUP_USERS_REQUIRES_NEW_ENVIRONMENT);
      if (writes === 'tenants' && plan?.config?.stacks?.[TENANT_EDGE_STACK] === undefined)
        throw new AwsSetupError(SETUP_USERS_REQUIRES_NEW_ENVIRONMENT);
      const planSha256 = digest(plan);
      const config2 = phaseTwoConfig(plan.config, writes);
      let plan2 = await readGuidedFile(paths.plan2);
      if (plan2 && !same(plan2.config, config2)) fail('finalize_inputs_changed');
      if (!plan2) {
        plan2 = await (dependencies.createPlan ?? createExecutionPlan)(config2, root);
        assertPhaseTwoPlan(plan, plan2);
        await writeGuidedFile(paths.plan2, plan2);
      } else assertPhaseTwoPlan(plan, plan2);
      const plan2Sha256 = digest(plan2);
      if (!(await readGuidedFile(paths.state2)))
        await writeGuidedFile(
          paths.state2,
          phaseTwoState({ plan, planSha256, state, plan2Sha256 })
        );
      const result = await executePhase({
        plan: plan2,
        planSha256: plan2Sha256,
        statePath: paths.state2,
        root,
        through: 'complete',
        session,
        dependencies,
      });
      // The edge and the tenant stages are left alone (phase two never runs them again); the
      // edge only follows the workload's API custom domains, which an in-place update keeps.
      // Should one ever differ, say so rather than leave a broken host.
      const consoleState = await readGuidedFile(paths.console);
      const edge = consoleState?.stages?.[EDGE_STACK];
      const tenantEdge = consoleState?.stages?.[TENANT_EDGE_RECORD];
      if (edge || tenantEdge) {
        const updated = (await readGuidedFile(paths.state2)).stages.workload?.outputs;
        if (
          (edge &&
            (edge.parameters?.IssuerApiDomainName !== updated?.RegionalDomainName ||
              (edge.parameters?.AdminApiDomainName || undefined) !==
                updated?.AdminRegionalDomainName)) ||
          (tenantEdge &&
            tenantEdge.parameters?.TenantWildcardApiDomainName !==
              updated?.TenantWildcardRegionalDomainName)
        )
          fail('console_dependency_changed');
      }
      record.finalized = { writes: phaseTwoWrites(plan2) };
      await writeGuidedFile(paths.guided, record);
      return {
        status: 'finalized',
        writes,
        adminApi: normalizeSetupAdminApi(plan2.config),
        origin: result.origin,
      };
    });
  },

  async status({ options, home, dependencies }) {
    const { paths, config, record } = await loadEnvironment(home, options.name);
    const state = await readGuidedFile(paths.state);
    const state2 = await readGuidedFile(paths.state2);
    const consoleState = await readGuidedFile(paths.console);
    const withConsole = config.freshEnvironment?.console !== undefined;
    // The writes finalize was started with: the saved phase-two plan (written before its first
    // AWS change), never a current argument.
    const plan2 = await readGuidedFile(paths.plan2);
    let remote;
    if (state?.status === 'complete') {
      try {
        const job = await jobContext(paths, operatorSession(config, options, dependencies));
        remote = { available: true, ...(await guidedAdminSetupStatus(job)) };
      } catch (error) {
        remote = {
          available: false,
          code: error instanceof AwsSetupError ? error.code : 'aws_setup_execution_failed',
        };
      }
    }
    const capacity = configuredCapacity(config);
    return {
      status: 'status',
      name: options.name,
      ...(capacity ? { capacity } : {}),
      steps: {
        configure: true,
        run: state?.status ?? 'absent',
        ...(withConsole
          ? {
              domain: record.domain?.mode ?? 'absent',
              // Complete once the console answers: the tenant stages after it never hold it back.
              console:
                consoleState?.stages?.[CONSOLE_READY_STAGE]?.status === 'complete'
                  ? 'complete'
                  : (consoleState?.status ?? 'absent'),
              tenant: tenantStep(consoleState),
            }
          : {}),
        signingKeys: record.signingKeys?.status === 'complete',
        issueAdmin: record.issueAdmin !== undefined,
        enrolled: remote?.available ? remote.enrolled : (record.enrolled ?? false),
        closed: record.closed !== undefined,
        finalized: state2?.status ?? 'absent',
      },
      ...(state?.currentStage && state.status !== 'complete'
        ? { stage: state.currentStage }
        : consoleState?.currentStage &&
            consoleState.status !== 'complete' &&
            consoleState.stages[consoleState.currentStage]?.status !== 'complete'
          ? { stage: consoleState.currentStage }
          : {}),
      ...(plan2 ? { writes: phaseTwoWrites(plan2) } : {}),
      // The choice saved at configure (what a finalize without --writes takes before plan-2).
      ...(record.requestedWrites ? { requestedWrites: record.requestedWrites } : {}),
      ...(typeof record.issueAdmin?.email === 'string'
        ? { adminEmail: record.issueAdmin.email }
        : {}),
      ...(remote ? { remote } : {}),
    };
  },

  async 'adopt-source'({ options, root, home, dependencies }) {
    const { paths } = await loadEnvironment(home, options.name);
    return withGuidedLock(paths, dependencies, async () => ({
      status: 'adopt-source',
      name: options.name,
      ...(await adoptGuidedSource({ paths, root, dependencies })),
    }));
  },
};

/** Where the tenant stages stand: absent, inProgress, blocked or complete. */
function tenantStep(consoleState) {
  const stages = consoleState?.stages ?? {};
  // `status` is complete once the last stage was: an environment finished before a stage was added
  // to the list stays complete (its next `run` goes through the added one).
  if (
    consoleState?.status === 'complete' ||
    TENANT_STAGES.every((stage) => stages[stage]?.status === 'complete')
  )
    return 'complete';
  const current = consoleState?.currentStage;
  if (TENANT_STAGES.includes(current))
    return consoleState.status === 'blocked' ? 'blocked' : 'inProgress';
  return TENANT_STAGES.some((stage) => stages[stage]) ? 'inProgress' : 'absent';
}

/** `home` holds `.authrim/` (the repository root by default); `root` is the source root. */
export async function runGuidedCommand(
  args,
  { root = process.cwd(), home = root, dependencies = {} } = {}
) {
  const { command, options } = parseArguments(args);
  // With an interruption (the process wiring below), no AWS call starts after Ctrl+C/SIGTERM and
  // waiting loops wake up; the command unwinds through its `finally` blocks (locks released).
  if (dependencies.interruption)
    dependencies = interruptibleDependencies(
      dependencies,
      dependencies.interruption,
      createAwsSetupCli
    );
  return commands[command]({ options, root: resolve(root), home: resolve(home), dependencies });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runWithSignals((interruption) =>
    runGuidedCommand(process.argv.slice(2), {
      dependencies: {
        interruption,
        progress: (event) => process.stderr.write(`${JSON.stringify(event)}\n`),
      },
    })
  );
}
